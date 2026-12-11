import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { Store } from './db.js';

/* ---------- Teil 1: Store.search (temporäre Datenbank) ---------- */

const dirs: string[] = [];
const stores: Store[] = [];
const store = () => {
  const d = mkdtempSync(join(tmpdir(), 'inbox-search-')); dirs.push(d);
  const s = new Store(d, randomBytes(32)); stores.push(s); return s;
};
let n = 0;
const chat = (s: Store, accountId: string, unread: number) =>
  s.upsertChat({ accountId, network: 'signal', remoteId: 'c' + ++n, title: 'Chat ' + n, kind: 'direct', lastTs: 0, lastText: '', unread } as any);
const msg = (s: Store, chatId: string, text: string, ts: number, o: { fromMe?: boolean; deleted?: boolean } = {}) =>
  s.upsertMessage({ chatId, remoteId: 'r' + ++n, senderId: o.fromMe ? 'me' : 'x', senderName: 'X', fromMe: !!o.fromMe, ts, text,
    replyToRemoteId: null, edited: false, deleted: !!o.deleted, attachments: [], status: o.fromMe ? 'sent' : 'received' }).msg;
const texts = (r: { text: string }[]) => r.map((m) => m.text);

test('Suche ohne opts: alle Treffer inklusive eigener und gelesener, neueste zuerst', () => {
  const s = store(); const a = s.createAccount('signal', 'A');
  const c = chat(s, a, 0);
  msg(s, c.id, 'foo eins', 100); msg(s, c.id, 'foo zwei', 200, { fromMe: true }); msg(s, c.id, 'foo drei', 300);
  assert.deepEqual(texts(s.search('foo')), ['foo drei', 'foo zwei', 'foo eins']);
});

test('Suche unreadOnly: bei unread=2 und vier eingehenden Treffern kommen nur die neuesten zwei', () => {
  const s = store(); const a = s.createAccount('signal', 'A');
  const c = chat(s, a, 2);
  for (let i = 1; i <= 4; i++) msg(s, c.id, 'foo ' + i, i * 100);
  assert.deepEqual(texts(s.search('foo', 50, undefined, undefined, { unreadOnly: true })), ['foo 4', 'foo 3']);
});

test('Suche unreadOnly: eigene Nachrichten zählen nicht mit und werden nicht geliefert', () => {
  const s = store(); const a = s.createAccount('signal', 'A');
  const c = chat(s, a, 2);
  msg(s, c.id, 'foo alt', 100); msg(s, c.id, 'foo in1', 200); msg(s, c.id, 'foo ich', 300, { fromMe: true }); msg(s, c.id, 'foo in2', 400);
  assert.deepEqual(texts(s.search('foo', 50, undefined, undefined, { unreadOnly: true })), ['foo in2', 'foo in1']);
});

test('Suche unreadOnly: gelöschte eingehende Nachricht zählt nicht, das Fenster rutscht weiter', () => {
  const s = store(); const a = s.createAccount('signal', 'A');
  const c = chat(s, a, 2);
  msg(s, c.id, 'foo 1', 100); msg(s, c.id, 'foo 2', 200); msg(s, c.id, 'foo 3', 300);
  msg(s, c.id, 'foo weg', 400, { deleted: true });
  assert.deepEqual(texts(s.search('foo', 50, undefined, undefined, { unreadOnly: true })), ['foo 3', 'foo 2']);
});

test('Suche unreadOnly: Chats mit unread=0 liefern nichts', () => {
  const s = store(); const a = s.createAccount('signal', 'A');
  const gelesen = chat(s, a, 0); const neu = chat(s, a, 1);
  msg(s, gelesen.id, 'foo gelesen', 100); msg(s, neu.id, 'foo neu', 50);
  assert.deepEqual(texts(s.search('foo', 50, undefined, undefined, { unreadOnly: true })), ['foo neu']);
});

test('Suche unreadOnly: ist unread größer als die Zahl eingehender Nachrichten, kommen alle eingehenden', () => {
  const s = store(); const a = s.createAccount('signal', 'A');
  const c = chat(s, a, 10);
  msg(s, c.id, 'foo 1', 100); msg(s, c.id, 'foo ich', 150, { fromMe: true }); msg(s, c.id, 'foo 2', 200);
  assert.deepEqual(texts(s.search('foo', 50, undefined, undefined, { unreadOnly: true })), ['foo 2', 'foo 1']);
});

test('Suche unreadOnly: bei gleichem Zeitstempel zählt die höhere id als neuer', () => {
  const s = store(); const a = s.createAccount('signal', 'A');
  const c = chat(s, a, 2);
  const ms = ['a', 'b', 'c', 'd'].map((t) => msg(s, c.id, 'foo ' + t, 500));
  const expected = [...ms].sort((x, y) => (x.id < y.id ? 1 : -1)).slice(0, 2).map((m) => m.id).sort();
  const got = s.search('foo', 50, undefined, undefined, { unreadOnly: true }).map((m) => m.id).sort();
  assert.deepEqual(got, expected);
});

test('Suche unreadOnly: Ungelesen-Fenster wird über alle Nachrichten des Chats gerechnet, nicht nur über Treffer', () => {
  const s = store(); const a = s.createAccount('signal', 'A');
  const c = chat(s, a, 1);
  msg(s, c.id, 'foo alt', 100);
  msg(s, c.id, 'ganz anderer Text', 200); // neueste eingehende, passt nicht zum Suchbegriff
  assert.deepEqual(s.search('foo', 50, undefined, undefined, { unreadOnly: true }), []);
});

function twoAccounts() {
  const s = store(); const a1 = s.createAccount('signal', 'A1'); const a2 = s.createAccount('telegram', 'A2');
  const c1 = chat(s, a1, 0); const c2 = chat(s, a2, 0);
  msg(s, c1.id, 'foo a1', 100); msg(s, c2.id, 'foo a2', 200);
  return { s, a1, a2 };
}

test('Suche accountIds: leere Liste und undefined filtern nicht', () => {
  const { s } = twoAccounts();
  assert.deepEqual(texts(s.search('foo', 50, undefined, undefined, { accountIds: [] })), ['foo a2', 'foo a1']);
  assert.deepEqual(texts(s.search('foo', 50, undefined, undefined, { accountIds: undefined })), ['foo a2', 'foo a1']);
});

test('Suche accountIds: der Filter greift auf die Chats der genannten Konten', () => {
  const { s, a1, a2 } = twoAccounts();
  assert.deepEqual(texts(s.search('foo', 50, undefined, undefined, { accountIds: [a1] })), ['foo a1']);
  assert.deepEqual(texts(s.search('foo', 50, undefined, undefined, { accountIds: [a1, a2] })), ['foo a2', 'foo a1']);
  assert.deepEqual(s.search('foo', 50, undefined, undefined, { accountIds: ['gibt-es-nicht'] }), []);
});

test('Suche unreadOnly: das Fenster gilt je Chat, zwei Chats desselben Kontos mit unread=2 liefern je die neuesten zwei', () => {
  const s = store(); const a = s.createAccount('signal', 'A');
  const c1 = chat(s, a, 2); const c2 = chat(s, a, 2);
  for (let i = 1; i <= 3; i++) { msg(s, c1.id, 'foo c1 ' + i, i * 100); msg(s, c2.id, 'foo c2 ' + i, i * 100 + 50); }
  const r = s.search('foo', 50, undefined, undefined, { unreadOnly: true });
  assert.equal(r.length, 4);
  assert.deepEqual(texts(r).sort(), ['foo c1 2', 'foo c1 3', 'foo c2 2', 'foo c2 3']);
});

test('Suche: unreadOnly mit accountIds, chatIds und beforeTs zusammen (Reihenfolge der Platzhalter)', () => {
  const s = store(); const a1 = s.createAccount('signal', 'A1'); const a2 = s.createAccount('telegram', 'A2');
  const c1 = chat(s, a1, 3); const c1b = chat(s, a1, 3); const c2 = chat(s, a2, 3);
  msg(s, c1.id, 'foo c1 alt', 100); msg(s, c1.id, 'foo c1 mitte', 200); msg(s, c1.id, 'foo c1 neu', 300);
  msg(s, c1b.id, 'foo c1b', 150); msg(s, c2.id, 'foo c2', 160);
  const o = { unreadOnly: true, accountIds: [a1] };
  assert.deepEqual(texts(s.search('foo', 50, undefined, undefined, o)), ['foo c1 neu', 'foo c1 mitte', 'foo c1b', 'foo c1 alt']);
  assert.deepEqual(texts(s.search('foo', 50, [c1.id], undefined, o)), ['foo c1 neu', 'foo c1 mitte', 'foo c1 alt']);
  assert.deepEqual(texts(s.search('foo', 50, [c1.id], 300, o)), ['foo c1 mitte', 'foo c1 alt']);
  // Chat des anderen Kontos in chatIds wird durch das Konto ausgefiltert
  assert.deepEqual(texts(s.search('foo', 50, [c1.id, c2.id], 250, o)), ['foo c1 mitte', 'foo c1 alt']);
});

test('Suche: limit gilt nach den Filtern, ungelesene ältere Treffer kommen trotz vieler neuerer gelesener', () => {
  const s = store(); const a = s.createAccount('signal', 'A');
  const gelesen = chat(s, a, 0); const neu = chat(s, a, 2);
  for (let i = 0; i < 10; i++) msg(s, gelesen.id, 'foo gelesen ' + i, 1000 + i);
  msg(s, neu.id, 'foo ungelesen 1', 10); msg(s, neu.id, 'foo ungelesen 2', 20);
  assert.deepEqual(texts(s.search('foo', 2, undefined, undefined, { unreadOnly: true })), ['foo ungelesen 2', 'foo ungelesen 1']);
  assert.equal(s.search('foo', 2).length, 2);
  assert.ok(texts(s.search('foo', 2)).every((t) => t.startsWith('foo gelesen')));
});

/* ---------- Teil 2: GET /api/search (echter Server als Kindprozess, DEMO=1) ---------- */
// index.ts startet beim Import und exportiert die App nicht, daher kein app.inject; wie in forward-route.test.ts über echtes HTTP auf 127.0.0.1.

const srcDir = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'chorus-search-'));
let child: ChildProcess | null = null;
after(async () => {
  for (const s of stores) { try { s.close(); } catch { /* schon geschlossen */ } }
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
  if (child && child.exitCode === null) { child.kill('SIGKILL'); await new Promise((r) => setTimeout(r, 300)); }
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});
const T = { timeout: 60_000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise<number>((res, rej) => {
  const s = createServer(); s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); });
});
let base = '';
async function startServer() {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const pass = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG'].filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]!]));
  const c = spawn(process.execPath, ['--import', 'tsx', join(srcDir, 'index.ts')], {
    cwd: join(srcDir, '..'),
    env: { ...pass, DATA_DIR: join(root, 'data'), PORT: String(port), HOST: '127.0.0.1', DEMO: '1', LOG_LEVEL: 'info', WEB_DIR: join(root, 'web') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child = c;
  const log: string[] = []; let exited = false; let listening = false;
  c.once('exit', () => { exited = true; });
  c.stdout!.on('data', (d) => { const t = String(d); log.push(t); if (t.includes('Server listening at') && t.includes(`127.0.0.1:${port}`)) listening = true; });
  c.stderr!.on('data', (d) => log.push(String(d)));
  for (let i = 0; i < 300 && !listening; i++) {
    if (exited) throw new Error('Server vorzeitig beendet:\n' + log.slice(-20).join('\n'));
    await sleep(100);
  }
  if (!listening) throw new Error('Server startet nicht:\n' + log.slice(-20).join('\n'));
}
const api = async (cookie: string | null, method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, {
    method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5_000),
  });
  const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* kein JSON */ }
  return { status: r.status, json, setCookie: r.headers.get('set-cookie') };
};
async function waitFor<T>(fn: () => Promise<T | null | false>, what: string): Promise<T> {
  for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await sleep(100); }
  throw new Error('Zeitüberschreitung: ' + what);
}

interface World { cookie: string; accountId: string; unreadMsg: { id: string; text: string }; readMsg: { id: string; text: string } }
let world: Promise<World> | null = null;
const setup = () => (world ??= (async () => {
  await startServer();
  const r = await api(null, 'POST', '/api/vault/setup', { name: 'Admin', salt: 'c2FsdA==', key: randomBytes(32).toString('base64') });
  assert.equal(r.status, 200, 'Anmeldung im Demo-Server');
  const cookie = /sid=[^;]+/.exec(r.setCookie ?? '')![0];
  // Je ungelesenem Chat die neueste eingehende Textnachricht; warten, bis es mindestens zwei solche Chats gibt
  const cands = await waitFor(async () => {
    const x = await api(cookie, 'GET', '/api/chats');
    if (x.status !== 200) return false;
    const found: { chat: any; m: { id: string; text: string } }[] = [];
    for (const c of (x.json as any[]).filter((c) => c.unread > 0)) {
      const ms = (await api(cookie, 'GET', `/api/chats/${encodeURIComponent(c.id)}/messages`)).json as any[] | null;
      const m = [...(ms ?? [])].reverse().find((m) => !m.fromMe && typeof m.text === 'string' && m.text.trim().length >= 4);
      if (m) found.push({ chat: c, m });
    }
    return found.length >= 2 ? found : false;
  }, 'zwei ungelesene Demo-Chats mit eingehendem Text');
  const [u, rd] = cands;
  const read = await api(cookie, 'POST', `/api/chats/${encodeURIComponent(rd.chat.id)}/read`);
  assert.equal(read.status, 200, 'POST /read');
  const after = (await api(cookie, 'GET', '/api/chats')).json as any[];
  assert.equal(after.find((c) => c.id === rd.chat.id)?.unread, 0, 'Chat ist gelesen');
  return { cookie, accountId: u.chat.accountId as string, unreadMsg: u.m, readMsg: rd.m };
})());
const search = async (qs: Record<string, string>, w?: World) => {
  const ww = w ?? await setup();
  return api(ww.cookie, 'GET', '/api/search?' + new URLSearchParams(qs));
};
const ids = (r: { json: any }) => (r.json as any[]).map((m) => m.id);
const many = (k: number, len = 5) => Array.from({ length: k }, (_, i) => String(i).padStart(len, 'x')).join(',');

test('Route search: ohne Sitzung 401', T, async () => {
  await setup();
  assert.equal((await api(null, 'GET', '/api/search?q=hallo')).status, 401);
});

test('Route search: unread=1 und unread=true liefern nur Ungelesenes', T, async () => {
  const w = await setup();
  for (const v of ['1', 'true']) {
    const u = await search({ q: w.unreadMsg.text, unread: v }, w);
    const r = await search({ q: w.readMsg.text, unread: v }, w);
    assert.equal(u.status, 200);
    assert.ok(ids(u).includes(w.unreadMsg.id), `unread=${v}: ungelesene Nachricht fehlt`);
    assert.ok(!ids(r).includes(w.readMsg.id), `unread=${v}: gelesene Nachricht darf nicht kommen`);
  }
});

test('Route search: unread=0, unread=yes oder fehlend schaltet den Filter nicht ein', T, async () => {
  const w = await setup();
  for (const extra of [{ unread: '0' }, { unread: 'yes' }, { unread: 'TRUE' }, {}]) {
    const r = await search({ q: w.readMsg.text, ...extra }, w);
    assert.equal(r.status, 200);
    assert.ok(ids(r).includes(w.readMsg.id), `${JSON.stringify(extra)}: gelesene Nachricht muss kommen`);
  }
});

test('Route search: accounts filtert auf das Konto, leere Einträge werden verworfen', T, async () => {
  const w = await setup();
  const q = w.unreadMsg.text;
  const mit = await search({ q, accounts: w.accountId }, w);
  assert.ok(ids(mit).includes(w.unreadMsg.id));
  assert.ok(ids(await search({ q, accounts: `,,${w.accountId},` }, w)).includes(w.unreadMsg.id));
  assert.deepEqual(ids(await search({ q, accounts: 'gibt-es-nicht' }, w)), []);
  // nur leere Einträge: kein Filter, also wie ohne accounts
  assert.deepEqual(ids(await search({ q, accounts: ',,' }, w)), ids(await search({ q }, w)));
});

test('Route search: chats und accounts mit 200 Einträgen sind erlaubt, mit 201 gibt es 400', T, async () => {
  const w = await setup();
  for (const name of ['chats', 'accounts']) {
    assert.equal((await search({ q: 'xx', [name]: many(200) }, w)).status, 200, `${name}: 200 Einträge`);
    const r = await search({ q: 'xx', [name]: many(201) }, w);
    assert.equal(r.status, 400, `${name}: 201 Einträge`);
    assert.deepEqual(r.json, { error: `Parameter „${name}“ ist zu lang.` });
  }
});

test('Route search: ein Eintrag mit mehr als 200 Zeichen gibt 400, genau 200 Zeichen sind erlaubt', T, async () => {
  const w = await setup();
  for (const name of ['chats', 'accounts']) {
    assert.equal((await search({ q: 'xx', [name]: 'a'.repeat(200) }, w)).status, 200, `${name}: 200 Zeichen`);
    const r = await search({ q: 'xx', [name]: 'ok,' + 'a'.repeat(201) }, w);
    assert.equal(r.status, 400, `${name}: 201 Zeichen`);
    assert.deepEqual(r.json, { error: `Parameter „${name}“ ist zu lang.` });
  }
});

test('Route search: ein zweites Profil sieht die Treffer des ersten nicht, auch nicht mit unread=1 oder accounts', T, async () => {
  const w = await setup();
  const inv = await api(w.cookie, 'POST', '/api/profiles', { name: 'Zweite' });
  assert.equal(inv.status, 200, 'Profil anlegen');
  const o = await api(null, 'POST', '/api/vault/setup', { profileId: inv.json.profile.id, invite: inv.json.invite, salt: 'c2FsdA==', key: randomBytes(32).toString('base64') });
  assert.equal(o.status, 200, 'Anmeldung des zweiten Profils');
  const other = { ...w, cookie: /sid=[^;]+/.exec(o.setCookie ?? '')![0] };
  // Das zweite Profil bekommt eigene Demo-Daten (gleiche Texte, andere IDs): erst warten, bis sie da sind
  const own = await waitFor(async () => { const r = await search({ q: w.readMsg.text }, other); return r.status === 200 && ids(r).length > 0 ? r : false; }, 'Demo-Daten des zweiten Profils');
  const mine = new Set([...ids(await search({ q: w.readMsg.text }, w)), ...ids(await search({ q: w.unreadMsg.text }, w))]);
  for (const qs of [{ q: w.readMsg.text }, { q: w.unreadMsg.text }, { q: w.unreadMsg.text, unread: '1' }]) {
    for (const id of ids(await search(qs, other))) assert.ok(!mine.has(id), `Nachricht ${id} des ersten Profils sichtbar`);
  }
  assert.ok(ids(own).length > 0);
  assert.deepEqual(ids(await search({ q: w.unreadMsg.text, accounts: w.accountId }, other)), []);
});
