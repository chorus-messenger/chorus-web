import { test, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Ai, AiError, type AiSettings } from './ai.js';
import type { Store } from './db.js';
import type { Message } from './types.js';

const KEY = 'dummy-key-12345678';
const MB = 1024 * 1024;
const SECRET_FIELDS = ['anthropicKey', 'elevenKey', 'openaiKey', 'openrouterKey', 'mistralKey'] as const;
const MODEL_FIELDS = ['openaiModel', 'openrouterModel', 'mistralModel'] as const;
/** Dienst, Anzeigename, feste Basis-URL, Standardmodell */
const SERVICES = [
  ['openai', 'OpenAI', 'https://api.openai.com/v1', 'gpt-5-mini'],
  ['openrouter', 'OpenRouter', 'https://openrouter.ai/api/v1', 'openrouter/auto'],
  ['mistral', 'Mistral', 'https://api.mistral.ai/v1', 'mistral-medium-latest'],
] as const;
/** Die beiden Dienste mit fester Adresse */
const COMPAT = SERVICES.filter(([p]) => p !== 'openai');
const enc = (s: string) => new TextEncoder().encode(s);

// ---------- Hilfsmittel ----------

interface Call { url: string; init: RequestInit & { headers: Record<string, string> }; body: any }
type Handler = (call: Call, n: number) => Response | Promise<Response>;

let handler: Handler;
let calls: Call[];

/** Netzschutz: ohne ausdrücklichen mockFetch() schlägt jeder fetch-Aufruf fehl, nichts verlässt den Test */
beforeEach(() => {
  calls = [];
  handler = () => { throw new TypeError('Netzwerk im Test'); };
  mock.method(globalThis, 'fetch', async (url: string, init: any) => {
    const call: Call = { url: String(url), init, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined };
    calls.push(call);
    return handler(call, calls.length);
  });
});
afterEach(() => mock.restoreAll());

function mockFetch(h: Handler): Call[] { handler = h; return calls; }

const chatOk = (content: unknown, finish?: string) => new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: finish }] }), { status: 200 });
const modelsOk = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });
const errResp = (status: number, body: string) => new Response(body, { status });
const bytesStream = (chunks: Uint8Array[], failAfter = false) => {
  let i = 0;
  return new ReadableStream<Uint8Array>({ pull(c) { if (i < chunks.length) c.enqueue(chunks[i++]); else if (failAfter) c.error(new Error('Abbruch')); else c.close(); } });
};

const fakeMessage = (text: string): Message => ({ id: 'c:1', chatId: 'c', remoteId: '1', senderId: 's', senderName: 'Anna', fromMe: false, ts: 1_700_000_000_000, text, edited: false, deleted: false, attachments: [], reactions: [], status: 'received' });

type Initial = Record<string, unknown>;
/** Fake-Store im Speicher; initial = null: es gibt noch gar keinen Eintrag „ai“ */
function newAi(initial: Partial<AiSettings> | Initial | null = {}) {
  const data: Record<string, unknown> = initial === null ? {} : { ai: initial };
  const writes: string[] = [];
  const store = {
    data, writes,
    getSetting: <T>(k: string, def: T): T => (k in data ? (data[k] as T) : def),
    setSetting: (k: string, v: unknown) => { writes.push(k); data[k] = v; },
    getChat: () => undefined,
    listMessages: () => [fakeMessage('Hallo, wann treffen wir uns?')],
  };
  return { ai: new Ai(store as unknown as Store), store, saved: () => data.ai as AiSettings };
}

async function expectAiError(p: Promise<unknown>, status: number): Promise<AiError> {
  const e = await p.then(() => undefined, (err: unknown) => err);
  assert.ok(e instanceof AiError, `AiError erwartet, bekam ${String(e)}`);
  assert.equal(e.statusCode, status, e.message);
  return e;
}
function expectAiErrorSync(fn: () => unknown, status: number): AiError {
  try { fn(); } catch (e) {
    assert.ok(e instanceof AiError, `AiError erwartet, bekam ${String(e)}`);
    assert.equal(e.statusCode, status, e.message);
    return e;
  }
  return assert.fail('AiError erwartet, aber nichts geworfen');
}

// ---------- update: Schlüssel ----------

test('update speichert neue Schlüssel für OpenRouter und Mistral (getrimmt)', () => {
  const { ai, saved } = newAi();
  ai.update({ openrouterKey: ' or-dummy-key-1 ', mistralKey: 'mi-dummy-key-1' });
  assert.equal(saved().openrouterKey, 'or-dummy-key-1');
  assert.equal(saved().mistralKey, 'mi-dummy-key-1');
});

for (const f of SECRET_FIELDS) {
  test(`update: leerer ${f} lässt den bisherigen unverändert`, () => {
    const { ai, saved } = newAi({ [f]: 'old-key-123456' });
    ai.update({ [f]: '' });
    assert.equal(saved()[f], 'old-key-123456');
  });

  test(`update: ${f} nur aus Leerzeichen lässt den bisherigen unverändert`, () => {
    const { ai, saved } = newAi({ [f]: 'old-key-123456' });
    ai.update({ [f]: ' \t  ' });
    assert.equal(saved()[f], 'old-key-123456');
  });

  test(`update: null löscht ${f}`, () => {
    const { ai, saved } = newAi({ [f]: 'old-key-123456' });
    ai.update({ [f]: null });
    assert.equal(saved()[f], '');
  });

  test(`update: ${f} über 512 Zeichen ergibt 400 ohne den Schlüssel in der Meldung`, () => {
    const { ai } = newAi();
    const long = 'k'.repeat(513);
    const e = expectAiErrorSync(() => ai.update({ [f]: long }), 400);
    assert.ok(!e.message.includes('kkkkk'), e.message);
  });

  test(`update: ${f} mit genau 512 Zeichen wird gespeichert`, () => {
    const { ai, saved } = newAi();
    ai.update({ [f]: 'k'.repeat(512) });
    assert.equal(saved()[f].length, 512);
  });

  for (const bad of ['ab cd1234', 'schlüssel1234', 'ab\ncd1234', 'ab\tcd1234']) {
    test(`update: ${f} mit ungültigen Zeichen (${JSON.stringify(bad)}) ergibt 400`, () => {
      const { ai, saved } = newAi({ [f]: 'old-key-123456' });
      const e = expectAiErrorSync(() => ai.update({ [f]: bad }), 400);
      assert.equal(e.message, 'Der Schlüssel enthält ungültige Zeichen.');
      assert.equal(saved()[f], 'old-key-123456');
    });
  }
}

for (const ch of ['.', '_', '~', '+', '/', '=', ':', '-', '"', '\\', "'", '<', '>', '&', '%', '#', '?', '!', '@', ',']) {
  test(`update: Schlüssel mit druckbarem ASCII-Zeichen ${JSON.stringify(ch)} wird akzeptiert`, () => {
    const { ai, saved } = newAi();
    ai.update({ openrouterKey: `abc${ch}def1234` });
    assert.equal(saved().openrouterKey, `abc${ch}def1234`);
  });
}

for (const ch of [' ', '\t', '\n', 'ä', '😀']) {
  test(`update: Schlüssel mit unzulässigem Zeichen ${JSON.stringify(ch)} ergibt 400`, () => {
    const { ai, saved } = newAi({ mistralKey: 'old-key-123456' });
    const e = expectAiErrorSync(() => ai.update({ mistralKey: `abc${ch}def1234` }), 400);
    assert.equal(e.message, 'Der Schlüssel enthält ungültige Zeichen.');
    assert.equal(saved().mistralKey, 'old-key-123456');
  });
}

test('update: ungültiger Altwert blockiert keine unbeteiligte Änderung und bleibt erhalten', () => {
  const longKey = 'k'.repeat(600);
  const { ai, saved } = newAi({ openrouterModel: 'kaputt mit Leerzeichen', mistralKey: longKey });
  ai.update({ quickReplies: 'off' });
  assert.equal(saved().quickReplies, 'off');
  assert.equal(saved().mistralKey, longKey);
  assert.equal(saved().openrouterModel, 'openrouter/auto');
});

for (const f of SECRET_FIELDS) {
  for (const legacy of ['legacy key', 'k'.repeat(600)]) {
    const label = legacy.length > 20 ? `${legacy.length} Zeichen` : JSON.stringify(legacy);
    for (const empty of ['', '   ']) {
      test(`update: ungültiger Altschlüssel ${f} (${label}) bleibt bei Patch ${JSON.stringify(empty)} erhalten und provider wird gesetzt`, () => {
        const { ai, saved } = newAi({ [f]: legacy, provider: 'mistral' });
        ai.update({ [f]: empty, provider: 'anthropic' });
        assert.equal(saved()[f], legacy);
        assert.equal(saved().provider, 'anthropic');
      });
    }

    test(`update: neuer ungültiger Wert für ${f} ergibt 400, Altwert (${label}) bleibt`, () => {
      const { ai, saved, store } = newAi({ [f]: legacy, provider: 'mistral' });
      expectAiErrorSync(() => ai.update({ [f]: 'neu mit Leerzeichen', provider: 'anthropic' }), 400);
      assert.equal(saved()[f], legacy);
      assert.equal(saved().provider, 'mistral');
      assert.deepEqual(store.writes, []);
    });
  }
}

// ---------- update: Provider, Modelle, Adresse, Form ----------

test('update: unbekannter Provider ergibt 400', () => {
  expectAiErrorSync(() => newAi().ai.update({ provider: 'gemini' }), 400);
});

test('update: provider "" ergibt 400', () => {
  expectAiErrorSync(() => newAi({ provider: 'mistral' }).ai.update({ provider: '' }), 400);
});

test('update: provider null setzt auf anthropic', () => {
  const { ai, saved } = newAi({ provider: 'mistral' });
  ai.update({ provider: null });
  assert.equal(saved().provider, 'anthropic');
});

for (const p of ['anthropic', 'openai', 'openrouter', 'mistral'] as const) {
  test(`update akzeptiert den Provider ${p}`, () => {
    assert.equal(newAi().ai.update({ provider: p }).provider, p);
  });
}

for (const [name, patch] of [['String', 'x'], ['Array', []], ['null', null], ['Zahl', 5], ['undefined', undefined]] as const) {
  test(`update: ${name} als Patch ergibt 400`, () => {
    expectAiErrorSync(() => newAi().ai.update(patch), 400);
  });
}

for (const f of ['anthropicKey', 'openaiKey', 'mistralKey', 'openaiModel', 'openrouterModel', 'openaiBase', 'provider', 'lang', 'quickReplies', 'voiceId']) {
  for (const v of [5, true, {}, ['x']]) {
    test(`update: Nicht-String ${JSON.stringify(v)} für ${f} ergibt 400`, () => {
      expectAiErrorSync(() => newAi().ai.update({ [f]: v }), 400);
    });
  }
}

for (const f of MODEL_FIELDS) {
  for (const bad of ['mistral large', 'a"b', '<b>', 'modell-ä', 'm'.repeat(201)]) {
    test(`update: ${f} mit ungültigem Namen (${bad.length > 20 ? `${bad.length} Zeichen` : JSON.stringify(bad)}) ergibt 400`, () => {
      expectAiErrorSync(() => newAi().ai.update({ [f]: bad }), 400);
    });
  }

  test(`update: ${f} mit 200 Zeichen wird gespeichert`, () => {
    const { ai, saved } = newAi();
    ai.update({ [f]: 'm'.repeat(200) });
    assert.equal(saved()[f].length, 200);
  });

  test(`update: leerer ${f} setzt den Standard`, () => {
    const { ai, saved } = newAi({ [f]: 'x/y' });
    ai.update({ [f]: '  ' });
    assert.equal(saved()[f], { openaiModel: 'gpt-5-mini', openrouterModel: 'openrouter/auto', mistralModel: 'mistral-medium-latest' }[f]);
  });
}

test('update: Modellname mit Anbieter-Präfix und Doppelpunkt wird gespeichert', () => {
  const { ai, saved } = newAi();
  ai.update({ openrouterModel: 'anthropic/claude-sonnet-4.5:beta' });
  assert.equal(saved().openrouterModel, 'anthropic/claude-sonnet-4.5:beta');
});

for (const bad of ['javascript:x', 'ftp://x', 'localhost:11434/v1']) {
  test(`update: openaiBase ${JSON.stringify(bad)} ergibt 400`, () => {
    expectAiErrorSync(() => newAi().ai.update({ openaiBase: bad }), 400);
  });
}

test('update: openaiBase über 2048 Zeichen ergibt 400, genau 2048 gehen', () => {
  const { ai, saved } = newAi();
  const e = expectAiErrorSync(() => ai.update({ openaiBase: `http://${'a'.repeat(2042)}` }), 400);
  assert.equal(e.message, 'Die Adresse ist zu lang.');
  ai.update({ openaiBase: `http://${'a'.repeat(2041)}` });
  assert.equal(saved().openaiBase.length, 2048);
});

test('update: abschließende Slashes der openaiBase werden entfernt', () => {
  const { ai, saved } = newAi();
  ai.update({ openaiBase: 'http://localhost:11434/v1///' });
  assert.equal(saved().openaiBase, 'http://localhost:11434/v1');
});

test('update: openaiBase null leert das Feld', () => {
  const { ai, saved } = newAi({ openaiBase: 'http://localhost:11434/v1' });
  ai.update({ openaiBase: null });
  assert.equal(saved().openaiBase, '');
});

test('update: abgelehnte Eingabe speichert nichts, auch nicht den Provider', () => {
  const before = { provider: 'openai', openaiKey: KEY };
  const { ai, store, saved } = newAi({ ...before });
  expectAiErrorSync(() => ai.update({ provider: 'mistral', openrouterKey: 'k'.repeat(513) }), 400);
  assert.deepEqual(saved(), before);
  assert.deepEqual(store.writes, []);
});

test('update: __proto__ im Patch ist wirkungslos', () => {
  const { ai, saved } = newAi();
  ai.update(JSON.parse('{"__proto__":{"provider":"mistral","mistralKey":"evil-key-123456"}}'));
  assert.equal(saved().provider, 'anthropic');
  assert.equal(saved().mistralKey, '');
  assert.equal(({} as Record<string, unknown>).provider, undefined);
});

test('update: alte Einstellungen mit provider openai und openaiKey funktionieren weiter', async () => {
  const { ai, saved } = newAi({ provider: 'openai', openaiKey: 'sk-altschluessel-1' });
  assert.equal(ai.publicSettings().features.text, true);
  ai.update({ catchUp: 'off' });
  assert.equal(saved().provider, 'openai');
  assert.equal(saved().openaiKey, 'sk-altschluessel-1');
  const c = mockFetch(() => chatOk('Antwort'));
  assert.equal(await ai.summarize('c'), 'Antwort');
  assert.equal(c[0].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(c[0].init.headers.authorization, 'Bearer sk-altschluessel-1');
});

test('Ohne gespeicherten Eintrag gelten die Standardwerte', () => {
  const { ai, store } = newAi(null);
  assert.equal('ai' in store.data, false);
  const p = ai.publicSettings();
  assert.equal(p.provider, 'anthropic');
  assert.equal(p.openrouterModel, 'openrouter/auto');
  assert.equal(p.features.text, false);
});

// ---------- publicSettings ----------

test('publicSettings und Rückgabe von update enthalten keinen Schlüssel, aber hasXKey', () => {
  const { ai } = newAi({ anthropicKey: 'sk-ant-geheim-111', openaiKey: 'sk-oai-geheim-222', elevenKey: 'el-geheim-555' });
  const fromUpdate = ai.update({ openrouterKey: 'or-geheim-333', mistralKey: 'mi-geheim-444' });
  for (const p of [fromUpdate, ai.publicSettings()]) {
    assert.ok(!JSON.stringify(p).includes('geheim'));
    for (const f of SECRET_FIELDS) assert.ok(!(f in p), `${f} darf nicht enthalten sein`);
    assert.equal(p.hasAnthropicKey, true);
    assert.equal(p.hasOpenaiKey, true);
    assert.equal(p.hasElevenKey, true);
    assert.equal(p.hasOpenrouterKey, true);
    assert.equal(p.hasMistralKey, true);
  }
});

test('publicSettings meldet fehlende Schlüssel und Standardmodelle', () => {
  const p = newAi().ai.publicSettings();
  assert.equal(p.hasOpenrouterKey, false);
  assert.equal(p.hasMistralKey, false);
  assert.equal(p.openrouterModel, 'openrouter/auto');
  assert.equal(p.mistralModel, 'mistral-medium-latest');
});

for (const [provider, field] of [['anthropic', 'anthropicKey'], ['openai', 'openaiKey'], ['openrouter', 'openrouterKey'], ['mistral', 'mistralKey']] as const) {
  test(`features.text bei ${provider}: mit passendem Schlüssel an`, () => {
    assert.equal(newAi({ provider, [field]: KEY }).ai.publicSettings().features.text, true);
  });
  test(`features.text bei ${provider}: ohne Schlüssel aus`, () => {
    assert.equal(newAi({ provider }).ai.publicSettings().features.text, false);
  });
}

test('features.text: Schlüssel eines anderen Dienstes zählt nicht', () => {
  assert.equal(newAi({ provider: 'mistral', openrouterKey: KEY }).ai.publicSettings().features.text, false);
  assert.equal(newAi({ provider: 'openrouter', mistralKey: KEY }).ai.publicSettings().features.text, false);
});

test('features.text bei openai: eigene Adresse genügt ohne Schlüssel', () => {
  assert.equal(newAi({ provider: 'openai', openaiBase: 'http://localhost:11434/v1' }).ai.publicSettings().features.text, true);
});

// ---------- ask: OpenAI-Pfad ----------

test('OpenAI mit Standardmodell: reasoning_effort und max_completion_tokens statt max_tokens', async () => {
  const { ai } = newAi({ provider: 'openai', openaiKey: KEY });
  const c = mockFetch(() => chatOk('ok'));
  await ai.summarize('c');
  assert.equal(c[0].body.model, 'gpt-5-mini');
  assert.equal(c[0].body.reasoning_effort, 'low');
  assert.equal(c[0].body.max_completion_tokens, 2000 * 4);
  assert.ok(!('max_tokens' in c[0].body));
});

test('OpenAI mit eigener Adresse: base + /chat/completions, max_tokens, ohne Schlüssel kein authorization', async () => {
  const { ai } = newAi({ provider: 'openai', openaiBase: 'http://localhost:11434/v1', openaiModel: 'llama3' });
  const c = mockFetch(() => chatOk('ok'));
  await ai.summarize('c');
  assert.equal(c[0].url, 'http://localhost:11434/v1/chat/completions');
  assert.equal(c[0].body.model, 'llama3');
  assert.equal(c[0].body.max_tokens, 2000);
  assert.ok(!('reasoning_effort' in c[0].body));
  assert.ok(!('max_completion_tokens' in c[0].body));
  assert.equal(c[0].init.headers.authorization, undefined);
});

test('OpenAI mit eigener Adresse und Schlüssel: Bearer-Header wird gesendet', async () => {
  const { ai } = newAi({ provider: 'openai', openaiBase: 'http://localhost:11434/v1', openaiKey: KEY, openaiModel: 'gpt-5-mini' });
  const c = mockFetch(() => chatOk('ok'));
  await ai.summarize('c');
  assert.equal(c[0].init.headers.authorization, `Bearer ${KEY}`);
  assert.ok(!('reasoning_effort' in c[0].body), 'eigene Adresse: kein reasoning_effort, auch bei gpt-5-Namen');
});

// ---------- ask: OpenRouter und Mistral ----------

test('Mistral: richtige URL, Bearer-Schlüssel und Modell, kein reasoning_effort', async () => {
  const { ai } = newAi({ provider: 'mistral', mistralKey: KEY, mistralModel: 'mistral-small-latest' });
  const c = mockFetch(() => chatOk('ok'));
  await ai.summarize('c');
  assert.equal(c.length, 1);
  assert.equal(c[0].url, 'https://api.mistral.ai/v1/chat/completions');
  assert.equal(c[0].init.method, 'POST');
  assert.equal(c[0].init.headers.authorization, `Bearer ${KEY}`);
  assert.equal(c[0].init.headers['X-Title'], undefined);
  assert.equal(c[0].body.model, 'mistral-small-latest');
  assert.ok(!('reasoning_effort' in c[0].body));
  assert.ok(!('max_completion_tokens' in c[0].body));
  assert.equal(c[0].body.max_tokens, 2000);
});

test('OpenRouter: richtige URL, Bearer-Schlüssel, Modell und X-Title', async () => {
  const { ai } = newAi({ provider: 'openrouter', openrouterKey: KEY, openrouterModel: 'anthropic/claude-sonnet-4.5' });
  const c = mockFetch(() => chatOk('ok'));
  await ai.summarize('c');
  assert.equal(c[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(c[0].init.headers.authorization, `Bearer ${KEY}`);
  assert.equal(c[0].init.headers['X-Title'], 'Chorus');
  assert.equal(c[0].body.model, 'anthropic/claude-sonnet-4.5');
  assert.ok(!('reasoning_effort' in c[0].body));
});

const TASKS: [string, (ai: Ai) => Promise<unknown>][] = [
  ['catchUp', (ai) => ai.catchUp('c', 3)],
  ['quick', (ai) => ai.quick('c')],
  ['voiceSummary', (ai) => ai.voiceSummary('Hallo zusammen', 'Anna')],
  ['extract', (ai) => ai.extract(fakeMessage('Bis morgen!'), 'Chat', null)],
];
for (const [provider, , , expected] of COMPAT) {
  for (const [name, run] of TASKS) {
    test(`${provider}/${name}: statt eines Claude-Kurznamens wird das eingestellte Modell gesendet`, async () => {
      const { ai } = newAi({ provider, [`${provider}Key`]: KEY, model: 'claude-sonnet-5-5' });
      const c = mockFetch(() => chatOk('{"suggestions":["a"],"events":[],"tasks":[],"shopping":[]}'));
      await run(ai);
      assert.equal(c.length, 1);
      assert.equal(c[0].body.model, expected);
    });
  }
}

for (const [provider, , url] of COMPAT) {
  test(`${provider}: eigene openaiBase und openaiKey ändern URL und Schlüssel des Chat-Aufrufs nicht`, async () => {
    const { ai } = newAi({ provider, [`${provider}Key`]: KEY, openaiBase: 'http://localhost:11434/v1', openaiKey: 'openai-key-9999' });
    const c = mockFetch(() => chatOk('ok'));
    await ai.summarize('c');
    assert.equal(c[0].url, `${url}/chat/completions`);
    assert.equal(c[0].init.headers.authorization, `Bearer ${KEY}`);
  });

  test(`${provider}: models() geht trotz openaiBase und openaiKey an die feste Adresse`, async () => {
    const { ai } = newAi({ [`${provider}Key`]: KEY, openaiBase: 'http://localhost:11434/v1', openaiKey: 'openai-key-9999' });
    const c = mockFetch(() => modelsOk([{ id: 'a/b', capabilities: { completion_chat: true } }]));
    assert.deepEqual(await ai.models(provider), ['a/b']);
    assert.equal(c[0].url, `${url}/models`);
    assert.equal(c[0].init.headers.authorization, `Bearer ${KEY}`);
  });
}

// ---------- Antworten ----------

test('Antwort als String wird übernommen und getrimmt', async () => {
  const { ai } = newAi({ provider: 'mistral', mistralKey: KEY });
  mockFetch(() => chatOk('  Zusammenfassung \n'));
  assert.equal(await ai.summarize('c'), 'Zusammenfassung');
});

test('Antwort als Array übernimmt nur text-Teile, nicht thinking', async () => {
  const { ai } = newAi({ provider: 'mistral', mistralKey: KEY });
  mockFetch(() => chatOk([{ type: 'thinking', thinking: [{ type: 'text', text: 'GEHEIMES DENKEN' }] }, { type: 'text', text: 'Hallo ' }, { type: 'text', text: 'Welt' }]));
  assert.equal(await ai.summarize('c'), 'Hallo Welt');
});

test('Antwort nur mit thinking-Teilen ergibt 502 „keine Antwort“', async () => {
  const { ai } = newAi({ provider: 'mistral', mistralKey: KEY });
  mockFetch(() => chatOk([{ type: 'thinking', thinking: 'x' }]));
  const e = await expectAiError(ai.summarize('c'), 502);
  assert.match(e.message, /keine Antwort/);
});

for (const [name, content] of [['leer', ''], ['null', null], ['Zahl', 5], ['leeres Array', []]] as const) {
  test(`Antwort mit Inhalt ${name} ergibt 502 „keine Antwort“`, async () => {
    const { ai } = newAi({ provider: 'openrouter', openrouterKey: KEY });
    mockFetch(() => chatOk(content));
    const e = await expectAiError(ai.summarize('c'), 502);
    assert.match(e.message, /keine Antwort/);
  });
}

test('Leerer Inhalt mit finish_reason length ergibt 502 „zu lang“', async () => {
  const { ai } = newAi({ provider: 'mistral', mistralKey: KEY });
  mockFetch(() => chatOk('', 'length'));
  const e = await expectAiError(ai.summarize('c'), 502);
  assert.match(e.message, /zu lang/);
});

test('Antwort ohne choices ergibt 502 „keine Antwort“', async () => {
  const { ai } = newAi({ provider: 'openrouter', openrouterKey: KEY });
  mockFetch(() => new Response('{}', { status: 200 }));
  const e = await expectAiError(ai.summarize('c'), 502);
  assert.match(e.message, /keine Antwort/);
});

test('Kaputtes JSON in der Antwort ergibt 502 „unlesbar“ mit Dienstnamen', async () => {
  const { ai } = newAi({ provider: 'openrouter', openrouterKey: KEY });
  mockFetch(() => new Response('<html>nope', { status: 200 }));
  const e = await expectAiError(ai.summarize('c'), 502);
  assert.match(e.message, /OpenRouter.*unlesbare/);
});

test('Ablehnung (refusal) ergibt 422', async () => {
  const { ai } = newAi({ provider: 'mistral', mistralKey: KEY });
  mockFetch(() => new Response(JSON.stringify({ choices: [{ message: { content: '', refusal: 'nein' } }] })));
  await expectAiError(ai.summarize('c'), 422);
});

test('suggest sendet ein response_format-Schema und liest die Vorschläge', async () => {
  const { ai } = newAi({ provider: 'mistral', mistralKey: KEY });
  const c = mockFetch(() => chatOk('{"suggestions":["Ja","Nein","Später"]}'));
  assert.deepEqual(await ai.suggest('c'), ['Ja', 'Nein', 'Später']);
  assert.equal(c[0].body.response_format.type, 'json_schema');
});

for (const status of [400, 422]) {
  test(`Nach ${status} mit Schema wird ohne response_format wiederholt, der erste Body nur abgebrochen`, async () => {
    const { ai } = newAi({ provider: 'openrouter', openrouterKey: KEY });
    const first = unreadable(status, '{"error":{"message":"response_format unsupported"}}');
    const c = mockFetch((_c, n) => n === 1 ? first.response : chatOk('{"suggestions":["A","B"]}'));
    assert.deepEqual(await ai.suggest('c'), ['A', 'B']);
    assert.equal(c.length, 2);
    assert.ok('response_format' in c[0].body);
    assert.ok(!('response_format' in c[1].body));
    assert.equal(first.state.pulled, false);
    assert.equal(first.state.cancelled, true);
  });

  test(`Scheitert auch der Wiederholversuch nach ${status}, kommt die feste Meldung`, async () => {
    const { ai } = newAi({ provider: 'openrouter', openrouterKey: KEY });
    const c = mockFetch(() => errResp(status, 'Fremdtext'));
    const e = await expectAiError(ai.suggest('c'), 400);
    assert.equal(c.length, 2);
    assert.equal(e.message, `OpenRouter hat die Anfrage abgelehnt (${status}).`);
  });
}

for (const [status, mapped] of [[401, 400], [404, 400], [429, 429], [500, 502]] as const) {
  test(`Kein Wiederholversuch bei ${status} mit Schema`, async () => {
    const { ai } = newAi({ provider: 'openrouter', openrouterKey: KEY });
    const c = mockFetch(() => errResp(status, 'boom'));
    await expectAiError(ai.suggest('c'), mapped);
    assert.equal(c.length, 1);
  });
}

test('Kein Wiederholversuch bei 400 ohne Schema', async () => {
  const { ai } = newAi({ provider: 'openrouter', openrouterKey: KEY });
  const c = mockFetch(() => errResp(400, 'bad'));
  await expectAiError(ai.summarize('c'), 400);
  assert.equal(c.length, 1);
});

test('Schema-Antwort in Markdown-Zaun wird bereinigt', async () => {
  const { ai } = newAi({ provider: 'mistral', mistralKey: KEY });
  mockFetch(() => chatOk('```json\n{"suggestions":["X"]}\n```'));
  assert.deepEqual(await ai.suggest('c'), ['X']);
});

// ---------- Fehler ----------

for (const [provider, label] of COMPAT) {
  test(`${label}: 401 ergibt 400 mit festem Text`, async () => {
    const { ai } = newAi({ provider, [`${provider}Key`]: KEY });
    mockFetch(() => errResp(401, '{"error":{"message":"unauthorized"}}'));
    const e = await expectAiError(ai.summarize('c'), 400);
    assert.equal(e.message, `Der ${label}-API-Schlüssel ist ungültig oder hat keine Berechtigung.`);
  });

  test(`${label}: fehlender Schlüssel ergibt 400 ohne Netzwerkaufruf`, async () => {
    const { ai } = newAi({ provider });
    const c = mockFetch(() => chatOk('x'));
    const e = await expectAiError(ai.summarize('c'), 400);
    assert.match(e.message, new RegExp(label));
    assert.equal(c.length, 0);
  });

  test(`${label}: Netzwerkfehler ergibt 502 „nicht erreichbar“ ohne Rohfehler`, async () => {
    const { ai } = newAi({ provider, [`${provider}Key`]: KEY });
    mockFetch(() => { throw new TypeError('fetch failed: ECONNREFUSED'); });
    const e = await expectAiError(ai.summarize('c'), 502);
    assert.match(e.message, new RegExp(`${label} ist gerade nicht erreichbar`));
    assert.ok(!e.message.includes('ECONNREFUSED'));
  });
}

test('Netzwerkfehler bei eigener openaiBase nennt nur den Origin', async () => {
  const { ai } = newAi({ provider: 'openai', openaiBase: 'https://nutzer:passwort@meine.host:8443/geheimer/pfad/v1?api_key=querygeheim' });
  mockFetch(() => { throw new TypeError('fetch failed'); });
  const e = await expectAiError(ai.summarize('c'), 502);
  assert.equal(e.message, 'https://meine.host:8443 ist nicht erreichbar.');
});

test('Netzwerkfehler bei unlesbarer openaiBase nennt „Der Dienst“', async () => {
  const { ai } = newAi({ provider: 'openai', openaiBase: 'http://[kaputt' });
  mockFetch(() => { throw new TypeError('fetch failed'); });
  const e = await expectAiError(ai.summarize('c'), 502);
  assert.equal(e.message, 'Der Dienst ist nicht erreichbar.');
});

// ---------- HTTP-Fehler: nur feste Meldungen, Body wird nie gelesen ----------

/** Fehlerantwort mit Stream: pull (Lesen) darf nie laufen, cancel muss laufen. 304 darf keinen Body haben. */
const unreadable = (status: number, text: string) => {
  const state = { cancelled: false, pulled: false };
  if (status === 304) return { state, hasBody: false, response: new Response(null, { status }) };
  const body = new ReadableStream<Uint8Array>({
    pull(c) { state.pulled = true; c.enqueue(enc(text)); c.close(); },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 });
  return { state, hasBody: true, response: new Response(body, { status }) };
};

const HOSTILE_BODY = `<html>Schlüssel ${KEY} Authorization: Bearer abc.def-123 https://u:p@host/x?api_key=zzzzzz sk-proj-abcdef123456</html>`;
const NOT_AUTH = 'Der {label}-API-Schlüssel ist ungültig oder hat keine Berechtigung.';
const TOO_MANY = 'Zu viele KI-Anfragen oder kein Guthaben bei {label}.';
const NO_CREDIT = 'Kein Guthaben bei {label}. Bitte das Konto aufladen.';

/** Wörtliche Tabellen [Status, abgebildeter Status, Text mit {label}] getrennt für Chat und models() */
const CHAT_ERRORS: [number, number, string][] = [
  [300, 502, '{label} meldet einen Fehler (300).'],
  [304, 502, '{label} meldet einen Fehler (304).'],
  [400, 400, '{label} hat die Anfrage abgelehnt (400).'],
  [401, 400, NOT_AUTH], [402, 400, NO_CREDIT], [403, 400, NOT_AUTH],
  [404, 400, 'Modell nicht gefunden. Bitte in den Einstellungen ein anderes Modell wählen.'],
  [408, 400, '{label} hat die Anfrage abgelehnt (408).'],
  [418, 400, '{label} hat die Anfrage abgelehnt (418).'],
  [422, 400, '{label} hat die Anfrage abgelehnt (422).'],
  [429, 429, TOO_MANY],
  [499, 400, '{label} hat die Anfrage abgelehnt (499).'],
  [500, 502, '{label} meldet einen Fehler (500).'],
  [501, 502, '{label} meldet einen Fehler (501).'],
  [503, 502, '{label} meldet einen Fehler (503).'],
  [599, 502, '{label} meldet einen Fehler (599).'],
];
const MODEL_ERRORS: [number, number, string][] = CHAT_ERRORS.map(([status, mapped, text]) =>
  status === 404 ? [404, 400, 'Die Modellliste von {label} wurde nicht gefunden. Bitte die Adresse prüfen.'] : [status, mapped, text]);

for (const [provider, label] of SERVICES) {
  for (const [status, mapped, template] of CHAT_ERRORS) {
    test(`${label}: Chat-Status ${status} ergibt die feste Meldung, der Body wird nur abgebrochen`, async () => {
      const { ai } = newAi({ provider, [`${provider}Key`]: KEY });
      const r = unreadable(status, HOSTILE_BODY);
      mockFetch(() => r.response);
      const e = await expectAiError(ai.summarize('c'), mapped);
      assert.equal(e.message, template.replaceAll('{label}', label));
      assert.equal(e.raw, status);
      assert.equal(r.state.pulled, false, 'Body darf nicht gelesen werden');
      assert.equal(r.state.cancelled, r.hasBody, 'Body muss abgebrochen werden');
    });
  }

  for (const [status, mapped, template] of MODEL_ERRORS) {
    test(`${label}: models() bei Status ${status} ergibt die feste Meldung, der Body wird nur abgebrochen`, async () => {
      const { ai } = newAi({ [`${provider}Key`]: KEY });
      const r = unreadable(status, HOSTILE_BODY);
      mockFetch(() => r.response);
      const e = await expectAiError(ai.models(provider), mapped);
      assert.equal(e.message, template.replaceAll('{label}', label));
      assert.equal(e.raw, status);
      assert.equal(r.state.pulled, false);
      assert.equal(r.state.cancelled, r.hasBody);
    });
  }
}

test('HTTP-Fehler einer eigenen Adresse ohne Schlüssel: feste Meldung ohne Fremdtext', async () => {
  const { ai } = newAi({ provider: 'openai', openaiBase: 'http://localhost:11434/v1', openaiModel: 'llama3' });
  const r = unreadable(500, 'Ollama: Bearer abc123def ?api_key=zzzzzz boom');
  mockFetch(() => r.response);
  const e = await expectAiError(ai.summarize('c'), 502);
  assert.equal(e.message, 'OpenAI meldet einen Fehler (500).');
  assert.equal(r.state.pulled, false);
});

test('Altschlüssel mit " und \\ im Store: Fehlerbody wird nicht gelesen (Schutz vor erneutem Lesen)', async () => {
  const key = 'abcd"ef\\gh12';
  const { ai } = newAi({ provider: 'mistral', mistralKey: key });
  const r = unreadable(500, JSON.stringify({ error: { message: `Schlüssel ${key}` } }));
  mockFetch(() => r.response);
  const e = await expectAiError(ai.summarize('c'), 502);
  assert.equal(e.message, 'Mistral meldet einen Fehler (500).');
  assert.equal(r.state.pulled, false);
});

// ---------- readText (über models und Chat) ----------


test('Stream bricht mitten im Lesen ab: 502 „nicht erreichbar“', async () => {
  const { ai } = newAi({ openrouterKey: KEY });
  mockFetch(() => new Response(bytesStream([enc('{"data":[')], true), { status: 200 }));
  const e = await expectAiError(ai.models('openrouter'), 502);
  assert.match(e.message, /OpenRouter ist gerade nicht erreichbar/);
});

test('Mehrbyte-UTF-8 über Chunk-Grenzen wird korrekt gelesen', async () => {
  const { ai } = newAi({ provider: 'mistral', mistralKey: KEY });
  const bytes = enc(JSON.stringify({ choices: [{ message: { content: 'Grüße 😀 äöü €' } }] }));
  const chunks = Array.from(bytes, (b) => Uint8Array.of(b));
  mockFetch(() => new Response(bytesStream(chunks), { status: 200 }));
  assert.equal(await ai.summarize('c'), 'Grüße 😀 äöü €');
});

const padded = (size: number) => {
  const head = '{"data":[],"p":"', tail = '"}';
  return enc(head + 'a'.repeat(size - head.length - tail.length) + tail);
};

test('models: Antwort mit genau 8 MB geht durch', async () => {
  const { ai } = newAi({ openrouterKey: KEY });
  mockFetch(() => new Response(bytesStream([padded(8 * MB)]), { status: 200 }));
  assert.deepEqual(await ai.models('openrouter'), []);
});

test('models: Antwort mit 8 MB plus einem Byte ergibt 502', async () => {
  const { ai } = newAi({ openrouterKey: KEY });
  mockFetch(() => new Response(bytesStream([padded(8 * MB + 1)]), { status: 200 }));
  const e = await expectAiError(ai.models('openrouter'), 502);
  assert.match(e.message, /zu große Antwort/);
});

test('models: content-length über 8 MB ergibt 502', async () => {
  const { ai } = newAi({ mistralKey: KEY });
  mockFetch(() => new Response('{"data":[]}', { status: 200, headers: { 'content-length': String(9 * MB) } }));
  const e = await expectAiError(ai.models('mistral'), 502);
  assert.match(e.message, /zu große Antwort/);
});

test('models: großer Stream über 8 MB ergibt 502', async () => {
  const { ai } = newAi({ openrouterKey: KEY });
  mockFetch(() => new Response(bytesStream(Array.from({ length: 10 }, () => new Uint8Array(MB).fill(32))), { status: 200 }));
  const e = await expectAiError(ai.models('openrouter'), 502);
  assert.match(e.message, /zu große Antwort/);
});

test('Chat-Antwort über 4 MB ergibt 502', async () => {
  const { ai } = newAi({ provider: 'openrouter', openrouterKey: KEY });
  mockFetch(() => chatOk('a'.repeat(5 * MB)));
  const e = await expectAiError(ai.summarize('c'), 502);
  assert.match(e.message, /zu große Antwort/);
});

// ---------- models() ----------

test('models Mistral: filtert auf capabilities.completion_chat und ruft /models mit GET', async () => {
  const { ai } = newAi({ mistralKey: KEY });
  const c = mockFetch(() => modelsOk([
    { id: 'mistral-large-latest', capabilities: { completion_chat: true } },
    { id: 'mistral-embed', capabilities: { completion_chat: false } },
    { id: 'ohne-capabilities' },
  ]));
  assert.deepEqual(await ai.models('mistral'), ['mistral-large-latest']);
  assert.equal(c[0].url, 'https://api.mistral.ai/v1/models');
  assert.equal(c[0].init.method, 'GET');
  assert.equal(c[0].init.headers.authorization, `Bearer ${KEY}`);
});

test('models OpenRouter: liefert IDs ohne Duplikate und sendet X-Title', async () => {
  const { ai } = newAi({ openrouterKey: KEY });
  const c = mockFetch(() => modelsOk([{ id: 'a/x' }, { id: 'c/z' }, { id: 'b/y' }, { id: 'a/x' }]));
  assert.deepEqual(await ai.models('openrouter'), ['c/z', 'b/y', 'a/x']);
  assert.equal(c[0].url, 'https://openrouter.ai/api/v1/models');
  assert.equal(c[0].init.headers['X-Title'], 'Chorus');
});

test('models: neueste zuerst, Versionsnummern numerisch sortiert', async () => {
  const { ai } = newAi({ openrouterKey: KEY });
  mockFetch(() => modelsOk([{ id: 'gpt-9' }, { id: 'gpt-10' }, { id: 'gpt-5' }]));
  assert.deepEqual(await ai.models('openrouter'), ['gpt-10', 'gpt-9', 'gpt-5']);
});

test('models: ungültige IDs und Nicht-Objekte werden verworfen', async () => {
  const { ai } = newAi({ openrouterKey: KEY });
  mockFetch(() => modelsOk([{ id: 'gut/modell' }, { id: 'mit leerzeichen' }, { id: '<script>' }, { id: 5 }, { id: 'x'.repeat(201) }, null, 'text', 7, {}]));
  assert.deepEqual(await ai.models('openrouter'), ['gut/modell']);
});

for (const bad of ['anthropic', 'gemini', '']) {
  test(`models(${JSON.stringify(bad)}) ergibt 400 ohne Netzwerkaufruf`, async () => {
    const { ai } = newAi({ openrouterKey: KEY });
    const c = mockFetch(() => modelsOk([]));
    await expectAiError(ai.models(bad), 400);
    assert.equal(c.length, 0);
  });
}

for (const provider of ['mistral', 'openrouter']) {
  test(`models(${provider}) ohne Schlüssel ergibt 400 ohne Netzwerkaufruf`, async () => {
    const { ai } = newAi();
    const c = mockFetch(() => modelsOk([]));
    await expectAiError(ai.models(provider), 400);
    assert.equal(c.length, 0);
  });
}

for (const [name, body] of [['fehlt', '{}'], ['null', '{"data":null}'], ['kein Array', '{"data":{"a":1}}'], ['Body null', 'null'], ['kein JSON', 'xx']] as const) {
  test(`models: data ${name} ergibt 502`, async () => {
    const { ai } = newAi({ mistralKey: KEY });
    mockFetch(() => new Response(body, { status: 200 }));
    await expectAiError(ai.models('mistral'), 502);
  });
}

test('models OpenAI: Standarddienst filtert auf Chat-Modelle', async () => {
  const { ai } = newAi({ openaiKey: KEY });
  const c = mockFetch(() => modelsOk([{ id: 'gpt-5' }, { id: 'text-embedding-3-small' }, { id: 'o3' }, { id: 'whisper-1' }, { id: 'chatgpt-4o-latest' }, { id: 'gpt-image-1' }]));
  assert.deepEqual(await ai.models('openai'), ['o3', 'gpt-5', 'chatgpt-4o-latest']);
  assert.equal(c[0].url, 'https://api.openai.com/v1/models');
});

for (const excluded of ['gpt-5-codex', 'gpt-4o-mini-tts', 'gpt-4o-realtime-preview', 'gpt-4o-transcribe', 'gpt-4o-search-preview', 'gpt-3.5-turbo-instruct', 'gpt-4o-audio-preview']) {
  test(`models OpenAI: ${excluded} wird herausgefiltert`, async () => {
    const { ai } = newAi({ openaiKey: KEY });
    mockFetch(() => modelsOk([{ id: 'gpt-5' }, { id: excluded }]));
    assert.deepEqual(await ai.models('openai'), ['gpt-5']);
  });
}

test('models OpenAI: eigene Adresse filtert nicht und braucht keinen Schlüssel', async () => {
  const { ai } = newAi({ openaiBase: 'http://localhost:11434/v1' });
  const c = mockFetch(() => modelsOk([{ id: 'llama3:8b' }, { id: 'whisper-1' }]));
  assert.deepEqual(await ai.models('openai'), ['whisper-1', 'llama3:8b']);
  assert.equal(c[0].url, 'http://localhost:11434/v1/models');
  assert.equal(c[0].init.headers.authorization, undefined);
});

test('models: mehr als 1000 Modelle werden gekappt', async () => {
  const { ai } = newAi({ openrouterKey: KEY });
  mockFetch(() => modelsOk(Array.from({ length: 3000 }, (_, i) => ({ id: `m/${i}` }))));
  assert.equal((await ai.models('openrouter')).length, 1000);
});

test('Netzschutz: ohne mockFetch scheitert jeder Aufruf lokal', async () => {
  const { ai } = newAi({ provider: 'mistral', mistralKey: KEY });
  const e = await expectAiError(ai.summarize('c'), 502);
  assert.match(e.message, /nicht erreichbar/);
});
