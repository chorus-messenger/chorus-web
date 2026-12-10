import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Store } from './db.js';
import { Hub, type AdapterFactory } from './hub.js';
import { FORWARD_MARKER, MAX_MAIL_ATTACHMENT_BYTES, conservativeMailSize, logServerError, safeErrorLog } from './forward.js';
import type { Adapter, AdapterEvents, Attachment, DirectTarget, Network, OutgoingFile } from './types.js';

// Der Hub plant beim Verbinden nach 20 s einen Profilabgleich; mit Fake-Zeitgeber läuft er nicht in den Test hinein
mock.timers.enable({ apis: ['setTimeout'] });
after(() => mock.timers.reset());

const tmpDirs: string[] = [];
const mkTmp = () => { const d = mkdtempSync(join(tmpdir(), 'inbox-test-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });

interface ForwardArgs { chat: string; text: string; html?: string; files: OutgoingFile[]; subjectPrefix?: string }
interface FileArgs { chat: string; file: OutgoingFile; caption?: string }

/** Fake-Messenger: zeichnet Aufrufe auf. Mit `forward` hat er sendForward (wie der E-Mail-Adapter), sonst nicht. */
class Fake implements Adapter {
  readonly forwards: ForwardArgs[] = [];
  readonly files: FileArgs[] = [];
  readonly texts: { chat: string; text: string }[] = [];
  readonly fetched: number[] = [];
  /** Reihenfolge aller Sendeaufrufe ('text' oder 'file') */
  readonly order: string[] = [];
  failForward: Error | null = null;
  failFile: Error | null = null;
  failText: Error | null = null;
  /** Antwort von fetchAttachment je Index; Standard: wirft */
  fetchImpl: (i: number) => Buffer = () => { throw new Error('Server nicht erreichbar'); };
  /** Hält fetchAttachment an, bis das Promise erfüllt ist (für Tests, die den Zustand „Anhang wird geladen“ brauchen) */
  fetchGate: Promise<void> | null = null;
  sendForward?: Adapter['sendForward'];
  /** Signatur des Kontos (Adapter.mailSignature), Standard: keine */
  signature: string | undefined;
  constructor(readonly network: Network, readonly ev: AdapterEvents, private self: string, forward: boolean) {
    if (forward) {
      this.sendForward = async (chat, f) => {
        this.forwards.push({ chat, text: f.text, html: f.html, files: f.files, subjectPrefix: f.subjectPrefix });
        if (this.failForward) throw this.failForward;
        return 'fwd-' + this.forwards.length;
      };
    }
  }
  mailSignature() { return this.signature; }
  async start() { this.ev.status({ state: 'connected', self: this.self }); }
  async stop() {}
  async input() {}
  async sendText(chat: string, text: string) { this.order.push('text'); this.texts.push({ chat, text }); if (this.failText) throw this.failText; return 'txt-' + this.texts.length; }
  async sendFile(chat: string, file: OutgoingFile, caption?: string): Promise<string> {
    this.order.push('file'); this.files.push({ chat, file, caption });
    if (this.failFile) throw this.failFile;
    return 'file-' + this.files.length;
  }
  async react() {}
  async edit() {}
  async delete() {}
  async markRead() {}
  async loadHistory() {}
  async fetchAttachment(_c: string, _r: string, i: number): Promise<Buffer> { this.fetched.push(i); if (this.fetchGate) await this.fetchGate; return this.fetchImpl(i); }
  async logout() {}
  async retitle(chatRemoteId: string, subject: string): Promise<DirectTarget> { return { remoteId: chatRemoteId, title: subject }; }
}

interface Spec { label: string; network: Network; forward?: boolean; /** false = Konto anlegen, aber nicht starten (kein Adapter) */ start?: boolean }
let counter = 0;

function createEnv(specs: Spec[]) {
  const store = new Store(mkTmp(), randomBytes(32));
  const fakes = new Map<string, Fake>();
  const factory: AdapterFactory = ({ accountId, events }) => {
    const spec = specs.find((s) => s.label === store.getAccountRow(accountId)!.label)!;
    const f = new Fake(spec.network, events, spec.network === 'email' ? 'me@example.org' : 'self', !!spec.forward);
    fakes.set(accountId, f);
    return f;
  };
  const hub = new Hub(store, { whatsapp: factory, signal: factory, telegram: factory, email: factory, demo: factory }, mkTmp());
  const ids: Record<string, string> = {};
  const boot = async () => {
    for (const s of specs) { ids[s.label] = store.createAccount(s.network, s.label); if (s.start !== false) await hub.startAccount(ids[s.label]); }
  };
  const fake = (label: string) => fakes.get(ids[label])!;
  const chat = (label: string, remoteId: string, extra: Record<string, unknown> = {}) => {
    const network = specs.find((s) => s.label === label)!.network;
    const mail = network === 'email';
    return store.upsertChat({
      accountId: ids[label], network, remoteId, title: mail ? 'Angebot' : remoteId, kind: 'direct', lastTs: 1, lastText: '',
      ...(mail ? { peer: { id: 'anna@example.de', name: 'Anna' } } : {}), ...extra,
    } as any);
  };
  const att = (name: string, over: Partial<Attachment> = {}, data?: Buffer): Attachment => {
    const buf = data ?? Buffer.from(`inhalt-${name}`);
    return { fileId: store.storeFile(buf), name, mime: 'application/pdf', size: buf.length, kind: 'file', ...over };
  };
  const msg = (chatId: string, over: Record<string, unknown> = {}) => store.upsertMessage({
    chatId, remoteId: `r${++counter}`, senderId: 'anna@example.de', senderName: 'Anna', fromMe: false, ts: Date.UTC(2026, 0, 15, 13, 5), text: 'Bitte ansehen',
    replyToRemoteId: null, edited: false, deleted: false, attachments: [], status: 'received', ...over,
  } as any).msg;
  const sendingLeft = () => (hub as any).sending.size as number;
  return { hub, store, ids, fake, chat, att, msg, boot, sendingLeft, stop: async () => { await hub.stopAll(); store.close(); } };
}
type Env = ReturnType<typeof createEnv>;

async function withHub(specs: Spec[], fn: (e: Env) => Promise<void>) {
  const e = createEnv(specs);
  try { await e.boot(); await fn(e); }
  finally { await e.stop(); }
}

function captureConsole() {
  const lines: string[] = [];
  const spies = (['error', 'warn', 'log', 'info'] as const).map((m) => mock.method(console, m, (...a: unknown[]) => { lines.push(a.map(String).join(' ')); }));
  return {
    text: () => lines.join('\n'),
    has: (needle: string) => lines.join('\n').toLowerCase().includes(needle.toLowerCase()),
    restore: () => { for (const sp of spies) sp.mock.restore(); },
  };
}

const code = (n: number) => (e: any) => e?.statusCode === n;
/** Realistische SMTP-Ablehnung: der Freitext enthält die Adresse des Empfängers */
const smtpError = () => Object.assign(new Error('550 <bert@example.de> unbekannt'), { responseCode: 550 });
const MAIL_SPECS: Spec[] = [{ label: 'quelle', network: 'email', forward: true }, { label: 'ziel', network: 'email', forward: true }, { label: 'signal', network: 'signal' }];

/** Quelle: Mail mit drei Anhängen. Gibt Nachricht und Zielchats zurück. */
function mailWithThree(e: Env, text = 'Bitte ansehen') {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { text, attachments: [e.att('a.pdf'), e.att('b.pdf'), e.att('c.pdf')] });
  const mailTarget = e.chat('ziel', 'bert@example.de|b1', { peer: { id: 'bert@example.de', name: 'Bert' } });
  const sig = e.chat('signal', '+491701234567');
  return { src, m, mailTarget, sig };
}

// ---------- Mail-Ziel ----------

test('forwardMessage: Mail mit 3 Anhängen an ein Mail-Ziel ergibt genau ein sendForward mit 3 Dateien, Kopfblock und WG', () => withHub(MAIL_SPECS, async (e) => {
  const { m, mailTarget } = mailWithThree(e);
  const { count, done } = await e.hub.forwardMessage(m.id, [mailTarget.id]);
  await done;
  assert.equal(count, 1);
  const f = e.fake('ziel');
  assert.equal(f.forwards.length, 1);
  assert.equal(f.files.length, 0);
  assert.equal(f.texts.length, 0);
  const call = f.forwards[0];
  assert.equal(call.chat, 'bert@example.de|b1');
  assert.deepEqual(call.files.map((x) => x.name), ['a.pdf', 'b.pdf', 'c.pdf']);
  assert.deepEqual(call.files.map((x) => x.data.toString()), ['inhalt-a.pdf', 'inhalt-b.pdf', 'inhalt-c.pdf']);
  assert.equal(call.subjectPrefix, 'WG');
  assert.ok(call.text.startsWith(FORWARD_MARKER));
  assert.match(call.text, /^Von: Anna <anna@example\.de>$/m);
  assert.match(call.text, /^Betreff: Angebot$/m);
  assert.match(call.text, /^An: me@example\.org$/m);
  assert.ok(call.text.endsWith('\n\nBitte ansehen'));
}));

test('forwardMessage: nach dem Mail-Ziel steht genau eine Nachricht mit 3 Anhängen im Chat und ist „gesendet“', () => withHub(MAIL_SPECS, async (e) => {
  const { m, mailTarget } = mailWithThree(e);
  await (await e.hub.forwardMessage(m.id, [mailTarget.id])).done;
  const msgs = e.store.listMessages(mailTarget.id);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].status, 'sent');
  assert.equal(msgs[0].remoteId, 'fwd-1');
  assert.equal(msgs[0].fromMe, true);
  assert.equal(msgs[0].attachments.length, 3);
  assert.ok(msgs[0].text.startsWith(FORWARD_MARKER));
  assert.equal(e.sendingLeft(), 0);
}));

test('forwardMessage: Original-HTML der Quelle geht mit Kopfblock als html an sendForward', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const html = e.store.storeFile(Buffer.from('<html><body><p>Original</p></body></html>'));
  const m = e.msg(src.id, { html });
  const t = e.chat('ziel', 'bert@example.de|b1');
  await (await e.hub.forwardMessage(m.id, [t.id])).done;
  const call = e.fake('ziel').forwards[0];
  const sent = call.html ?? '';
  assert.ok(sent.startsWith('<html><body><div>'));
  assert.ok(sent.includes(FORWARD_MARKER));
  assert.match(sent, /Von: Anna &lt;anna@example\.de&gt;/);
  assert.ok(sent.endsWith('</div><br><p>Original</p></body></html>'));
}));

test('forwardMessage: Textmail ohne Anhang an ein Mail-Ziel geht ebenfalls über sendForward', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { text: 'Nur Text' });
  const t = e.chat('ziel', 'bert@example.de|b1');
  await (await e.hub.forwardMessage(m.id, [t.id])).done;
  const f = e.fake('ziel');
  assert.equal(f.forwards.length, 1);
  assert.equal(f.texts.length, 0);
  assert.deepEqual(f.forwards[0].files, []);
  assert.equal(f.forwards[0].subjectPrefix, 'WG');
  assert.ok(f.forwards[0].text.endsWith('\n\nNur Text'));
  assert.equal(e.store.listMessages(t.id)[0].status, 'sent');
}));

test('forwardMessage: mehrere Ziele werden ohne Doppelte bedient, jedes Mail-Ziel bekommt eine eigene Mail', () => withHub([...MAIL_SPECS, { label: 'ziel2', network: 'email', forward: true }], async (e) => {
  const { m, mailTarget } = mailWithThree(e);
  const t2 = e.chat('ziel2', 'carl@example.de|c1');
  const { count, done } = await e.hub.forwardMessage(m.id, [mailTarget.id, t2.id, mailTarget.id]);
  await done;
  assert.equal(count, 2);
  assert.equal(e.fake('ziel').forwards.length, 1);
  assert.equal(e.fake('ziel2').forwards.length, 1);
}));

// ---------- Messenger-Ziel ----------

test('forwardMessage: Mail mit 3 Anhängen an einen Messenger ohne sendForward ergibt 3 sendFile, Caption nur am ersten', () => withHub(MAIL_SPECS, async (e) => {
  const { m, sig } = mailWithThree(e);
  await (await e.hub.forwardMessage(m.id, [sig.id])).done;
  const f = e.fake('signal');
  assert.equal(f.files.length, 3);
  assert.deepEqual(f.files.map((x) => x.file.name), ['a.pdf', 'b.pdf', 'c.pdf']);
  assert.ok(f.files[0].caption?.startsWith(FORWARD_MARKER));
  assert.ok(f.files[0].caption?.endsWith('Bitte ansehen'));
  assert.equal(f.files[1].caption, undefined);
  assert.equal(f.files[2].caption, undefined);
  assert.equal(f.texts.length, 0);
  assert.equal(e.store.listMessages(sig.id).length, 3);
  assert.equal(e.sendingLeft(), 0);
}));

test('forwardMessage: Mail-Quelle ohne Anhang an einen Messenger geht als sendText mit Kopfblock', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id);
  const sig = e.chat('signal', '+491701234567');
  await (await e.hub.forwardMessage(m.id, [sig.id])).done;
  const f = e.fake('signal');
  assert.equal(f.texts.length, 1);
  assert.equal(f.files.length, 0);
  assert.ok(f.texts[0].text.startsWith(FORWARD_MARKER));
}));

/** Sprachnachrichten kodiert der Hub vor dem Senden mit ffmpeg neu; ohne ffmpeg auf dem Rechner wird der Test übersprungen */
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
/** Kurzes gültiges WAV (0,2 s Stille, 8 kHz, 16 Bit mono) */
function silentWav(): Buffer {
  const n = 1600; const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + n * 2, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(8000, 24); h.writeUInt32LE(16000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(n * 2, 40);
  return Buffer.concat([h, Buffer.alloc(n * 2)]);
}

test('forwardMessage: ist der erste Anhang eine Sprachnachricht, entfällt die Caption und der Text geht zuerst raus, dann die Dateien', { skip: hasFfmpeg ? false : 'ffmpeg fehlt' }, () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { attachments: [e.att('s.wav', { kind: 'voice', mime: 'audio/wav', durationSec: 1 }, silentWav()), e.att('b.pdf')] });
  const sig = e.chat('signal', '+491701234567');
  await (await e.hub.forwardMessage(m.id, [sig.id])).done;
  const f = e.fake('signal');
  assert.equal(f.files.length, 2);
  assert.ok(f.files.every((x) => x.caption === undefined));
  assert.equal(f.files[0].file.voice, true);
  assert.equal(f.texts.length, 1);
  assert.ok(f.texts[0].text.endsWith('Bitte ansehen'));
  assert.deepEqual(f.order, ['text', 'file', 'file']);
}));

test('forwardMessage: ist der erste Anhang Audio (kein voice), entfällt die Caption, und der Text geht vor dem Anhang raus', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { attachments: [e.att('lied.mp3', { kind: 'audio', mime: 'audio/mpeg' })] });
  const sig = e.chat('signal', '+491701234567');
  await (await e.hub.forwardMessage(m.id, [sig.id])).done;
  const f = e.fake('signal');
  assert.equal(f.files[0].caption, undefined);
  assert.equal(f.texts.length, 1);
  assert.deepEqual(f.order, ['text', 'file']);
}));

test('forwardMessage: Mail-Quelle mit langem Text (über 1024 Zeichen mit Kopfblock) und Bild an ein Messenger-Ziel: zuerst sendText mit dem ganzen Text, dann sendFile ohne Caption', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const long = 'x'.repeat(1000);
  const m = e.msg(src.id, { text: long, attachments: [e.att('foto.jpg', { kind: 'image', mime: 'image/jpeg' })] });
  const sig = e.chat('signal', '+491701234567');
  await (await e.hub.forwardMessage(m.id, [sig.id])).done;
  const f = e.fake('signal');
  assert.deepEqual(f.order, ['text', 'file']);
  assert.ok(f.texts[0].text.length > 1024);
  assert.ok(f.texts[0].text.startsWith(FORWARD_MARKER));
  assert.ok(f.texts[0].text.endsWith(long));
  assert.equal(f.files[0].caption, undefined);
}));

test('forwardMessage: kurzer Text mit Bild bleibt eine Caption, es geht nur die Datei raus', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { text: 'kurz', attachments: [e.att('foto.jpg', { kind: 'image', mime: 'image/jpeg' })] });
  const sig = e.chat('signal', '+491701234567');
  await (await e.hub.forwardMessage(m.id, [sig.id])).done;
  const f = e.fake('signal');
  assert.deepEqual(f.order, ['file']);
  assert.ok((f.files[0].caption ?? '').endsWith('kurz'));
}));

test('forwardMessage: Anhang ohne Text aus einem Chat-Dienst wird ohne Caption und ohne separaten Text gesendet', () => withHub([{ label: 'wa', network: 'whatsapp' }, ...MAIL_SPECS], async (e) => {
  const src = e.chat('wa', '4917011112222@s.whatsapp.net');
  const m = e.msg(src.id, { text: '', attachments: [e.att('foto.jpg', { kind: 'image', mime: 'image/jpeg' })] });
  const sig = e.chat('signal', '+491701234567');
  await (await e.hub.forwardMessage(m.id, [sig.id])).done;
  const f = e.fake('signal');
  assert.equal(f.files.length, 1);
  assert.equal(f.files[0].caption, undefined);
  assert.equal(f.texts.length, 0);
}));

test('forwardMessage: Quelle aus einem Chat-Dienst: das Mail-Ziel bekommt einen Kopfblock ohne Betreff, das Messenger-Ziel den unveränderten Text', () => withHub([{ label: 'wa', network: 'whatsapp' }, ...MAIL_SPECS], async (e) => {
  const src = e.chat('wa', '4917011112222@s.whatsapp.net');
  const m = e.msg(src.id, { text: 'Hallo aus WhatsApp', attachments: [e.att('foto.jpg', { kind: 'image', mime: 'image/jpeg' })] });
  const mailT = e.chat('ziel', 'bert@example.de|b1');
  const sig = e.chat('signal', '+491701234567');
  await (await e.hub.forwardMessage(m.id, [mailT.id, sig.id])).done;
  const mail = e.fake('ziel').forwards[0];
  assert.ok(mail.text.startsWith(FORWARD_MARKER));
  assert.match(mail.text, /^Von: Anna$/m);
  assert.match(mail.text, /^Datum: .+$/m);
  assert.doesNotMatch(mail.text, /^Betreff:/m);
  assert.ok(mail.text.endsWith('\n\nHallo aus WhatsApp'));
  assert.equal(mail.html, undefined);
  const sigFile = e.fake('signal').files[0];
  assert.equal(sigFile.caption, 'Hallo aus WhatsApp');
  assert.ok(!(sigFile.caption ?? '').includes(FORWARD_MARKER));
}));

test('forwardMessage: Messenger-Quelle an ein Messenger-Ziel ohne Anhang geht als unveränderter Text', () => withHub([{ label: 'wa', network: 'whatsapp' }, ...MAIL_SPECS], async (e) => {
  const src = e.chat('wa', '4917011112222@s.whatsapp.net');
  const m = e.msg(src.id, { text: 'Hallo aus WhatsApp' });
  const sig = e.chat('signal', '+491701234567');
  await (await e.hub.forwardMessage(m.id, [sig.id])).done;
  assert.deepEqual(e.fake('signal').texts.map((x) => x.text), ['Hallo aus WhatsApp']);
}));

test('forwardMessage: eine eigene Mail wird mit der Kontoadresse als Von weitergeleitet', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { fromMe: true, senderId: 'me', senderName: 'Ich', text: 'Mein Text' });
  const t = e.chat('ziel', 'bert@example.de|b1');
  await (await e.hub.forwardMessage(m.id, [t.id])).done;
  const text = e.fake('ziel').forwards[0].text;
  assert.match(text, /^Von: me@example\.org$/m);
  assert.match(text, /^An: Anna <anna@example\.de>$/m);
}));

test('forwardMessage: HTML der Quelle geht nicht an ein Messenger-Ziel, nur an das Mail-Ziel', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const html = e.store.storeFile(Buffer.from('<html><body><p>Original</p></body></html>'));
  const m = e.msg(src.id, { html, text: 'Klartext' });
  const mailT = e.chat('ziel', 'bert@example.de|b1');
  const sig = e.chat('signal', '+491701234567');
  await (await e.hub.forwardMessage(m.id, [mailT.id, sig.id])).done;
  assert.ok((e.fake('ziel').forwards[0].html ?? '').includes('<p>Original</p>'));
  assert.equal(e.fake('signal').texts.length, 1);
  assert.doesNotMatch(e.fake('signal').texts[0].text, /<p>|<html|<div>/);
}));

test('forwardMessage: ist das gespeicherte HTML nicht mehr lesbar, geht die Weiterleitung ohne HTML trotzdem raus', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { html: 'ffffffff-ffff-ffff-ffff-ffffffffffff', text: 'Klartext' });
  const t = e.chat('ziel', 'bert@example.de|b1');
  await (await e.hub.forwardMessage(m.id, [t.id])).done;
  const call = e.fake('ziel').forwards[0];
  assert.equal(call.html, undefined);
  assert.ok(call.text.endsWith('Klartext'));
}));

// Ein Quell-Chat ohne Nachricht ist nicht herstellbar: mit dem Chat verschwinden auch seine Nachrichten (der Store löscht sie mit). Der Hub antwortet dann sauber mit 404.
test('forwardMessage: wurde der Quell-Chat gelöscht, ergibt das 404 statt eines Absturzes, nichts bleibt reserviert', () => withHub(MAIL_SPECS, async (e) => {
  const { src, m, mailTarget } = mailWithThree(e);
  e.store.deleteChat(src.id);
  assert.equal(e.store.getMessage(m.id), null);
  await assert.rejects(e.hub.forwardMessage(m.id, [mailTarget.id]), code(404));
  await assertFree(e, mailTarget.id);
}));

// ---------- Fehler ----------

/** Nach einer Abweisung ist nichts mehr reserviert (internes `sending` leer), in den Zielchats steht keine Nachricht, und kein Adapter hat etwas gesendet (Mail, Datei oder Text). Dass ein leeres Mail-Ziel wieder umbenennbar ist, prüfen die Tests selbst. */
async function assertFree(e: Env, ...chatIds: string[]) {
  assert.equal(e.sendingLeft(), 0);
  for (const id of chatIds) {
    assert.equal(e.store.listMessages(id).length, 0);
  }
  for (const label of ['ziel', 'signal']) {
    const f = e.fake(label);
    assert.equal(f.forwards.length + f.files.length + f.texts.length, 0);
  }
  // Verhaltensbasiert: Mail-Ziele lassen sich noch umbenennen (nicht reserviert), Messenger-Ziele nehmen ein folgendes sendText an
  for (const id of chatIds) {
    const c = e.store.getChat(id)!;
    if (c.network === 'email') assert.equal((await e.hub.renameSubject(id, 'Frei')).title, 'Frei');
    else {
      // Der Fake des Kontos, zu dem dieser Chat gehört (nicht pauschal „signal“)
      const label = Object.entries(e.ids).find(([, accountId]) => accountId === c.accountId)![0];
      const fake = e.fake(label);
      const before = fake.texts.length;
      await e.hub.sendText(id, 'danach');
      assert.deepEqual(fake.texts.slice(before).map((t) => t.text), ['danach']);
      fake.texts.length = before;
    }
  }
}

test('forwardMessage: unbekannte Nachricht ergibt 404', () => withHub(MAIL_SPECS, async (e) => {
  const { mailTarget } = mailWithThree(e);
  await assert.rejects(e.hub.forwardMessage('gibtsnicht', [mailTarget.id]), code(404));
  await assertFree(e, mailTarget.id);
}));

test('forwardMessage: gelöschte Nachricht ergibt 404', () => withHub(MAIL_SPECS, async (e) => {
  const { src, mailTarget } = mailWithThree(e);
  const gone = e.msg(src.id, { deleted: true, text: '' });
  await assert.rejects(e.hub.forwardMessage(gone.id, [mailTarget.id]), code(404));
  await assertFree(e, mailTarget.id);
}));

test('forwardMessage: ohne gültiges Ziel ergibt 400', () => withHub(MAIL_SPECS, async (e) => {
  const { m, mailTarget } = mailWithThree(e);
  await assert.rejects(e.hub.forwardMessage(m.id, []), code(400));
  await assert.rejects(e.hub.forwardMessage(m.id, ['gibtsnicht']), code(400));
  assert.equal(e.fake('quelle').fetched.length, 0);
  await assertFree(e, mailTarget.id);
}));

test('forwardMessage: Nachricht ohne Text und ohne Anhang ergibt 400 „Nichts zum Weiterleiten“ und gibt die Ziele frei', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const empty = e.msg(src.id, { text: '   ' });
  const t = e.chat('ziel', 'bert@example.de|b1');
  const sig = e.chat('signal', '+491701234567');
  await assert.rejects(e.hub.forwardMessage(empty.id, [t.id, sig.id]), (err: any) => err.statusCode === 400 && /Nichts zum Weiterleiten/.test(err.message));
  await assertFree(e, t.id, sig.id);
}));

test('forwardMessage: lädt ein Anhang nicht, ergibt das 502 und die Ziele sind wieder frei', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { attachments: [e.att('ok.pdf'), { fileId: null, name: 'weg.pdf', mime: 'application/pdf', size: 10, kind: 'file' }] });
  const t = e.chat('ziel', 'bert@example.de|b1');
  const sig = e.chat('signal', '+491701234567');
  await assert.rejects(e.hub.forwardMessage(m.id, [t.id, sig.id]), code(502));
  assert.deepEqual(e.fake('quelle').fetched, [1]);
  await assertFree(e, t.id, sig.id);
}));

test('forwardMessage: zu große Anhänge nach angegebener Größe ergeben 413, bevor irgendetwas geladen wird', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const big = (n: string): Attachment => ({ fileId: null, name: n, mime: 'application/zip', size: 13 * 1024 * 1024, kind: 'file' });
  // 2 x 13 MB sind Base64-kodiert über 25 MB
  const m = e.msg(src.id, { attachments: [big('a.zip'), big('b.zip')] });
  const t = e.chat('ziel', 'bert@example.de|b1');
  await assert.rejects(e.hub.forwardMessage(m.id, [t.id]), code(413));
  assert.equal(e.fake('quelle').fetched.length, 0);
  await assertFree(e, t.id);
}));

test('forwardMessage: große Anhänge an ein Ziel ohne Mail werden nicht mit 413 abgewiesen', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { attachments: [{ fileId: null, name: 'a.zip', mime: 'application/zip', size: 30 * 1024 * 1024, kind: 'file' }] });
  e.fake('quelle').fetchImpl = () => Buffer.from('klein');
  const sig = e.chat('signal', '+491701234567');
  await (await e.hub.forwardMessage(m.id, [sig.id])).done;
  assert.equal(e.fake('signal').files.length, 1);
}));

test('forwardMessage: zu große Anhänge nach angegebener Größe: gemischte Zielliste ergibt 413, auch das Messenger-Ziel bekommt nichts', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const big = (n: string): Attachment => ({ fileId: null, name: n, mime: 'application/zip', size: 13 * 1024 * 1024, kind: 'file' });
  const m = e.msg(src.id, { attachments: [big('a.zip'), big('b.zip')] });
  const t = e.chat('ziel', 'bert@example.de|b1');
  const sig = e.chat('signal', '+491701234567');
  await assert.rejects(e.hub.forwardMessage(m.id, [t.id, sig.id]), code(413));
  assert.equal(e.fake('quelle').fetched.length, 0);
  await assertFree(e, t.id, sig.id);
}));

test('forwardMessage: stimmt die angegebene Größe nicht: gemischte Zielliste ergibt 413 nach dem Laden, auch das Messenger-Ziel bekommt nichts', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const lying = (n: string): Attachment => ({ fileId: null, name: n, mime: 'application/zip', size: 0, kind: 'file' });
  const m = e.msg(src.id, { attachments: [lying('a.zip'), lying('b.zip')] });
  // Einziger Test mit echten großen Daten für die Prüfung nach dem Laden (die Vorprüfung arbeitet nur mit `size`)
  e.fake('quelle').fetchImpl = () => Buffer.alloc(14 * 1024 * 1024, 1);
  const t = e.chat('ziel', 'bert@example.de|b1');
  const sig = e.chat('signal', '+491701234567');
  await assert.rejects(e.hub.forwardMessage(m.id, [sig.id, t.id]), code(413));
  assert.equal(e.fake('quelle').fetched.length, 2);
  await assertFree(e, t.id, sig.id);
}));

test('forwardMessage: kleiner Anhang plus großes Original-HTML ergibt 413', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const html = e.store.storeFile(Buffer.from('<p>' + 'a'.repeat(26 * 1024 * 1024) + '</p>'));
  const m = e.msg(src.id, { html, attachments: [e.att('klein.pdf')] });
  const t = e.chat('ziel', 'bert@example.de|b1');
  await assert.rejects(e.hub.forwardMessage(m.id, [t.id]), code(413));
  await assertFree(e, t.id);
}));

// ---------- Reservierung der Ziele ----------

test('forwardMessage: solange der Anhang lädt, ist das Ziel reserviert (Betreff nicht änderbar); nach dem Senden ist es wegen der Nachricht weiter gesperrt', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { attachments: [{ fileId: null, name: 'x.pdf', mime: 'application/pdf', size: 5, kind: 'file' }] });
  const t = e.chat('ziel', 'bert@example.de|b1');
  let release!: () => void;
  e.fake('quelle').fetchGate = new Promise<void>((r) => { release = r; });
  e.fake('quelle').fetchImpl = () => Buffer.from('klein');
  const p = e.hub.forwardMessage(m.id, [t.id]);
  await assert.rejects(e.hub.renameSubject(t.id, 'X'), code(409));
  release();
  await (await p).done;
  assert.equal(e.fake('ziel').forwards.length, 1);
  // Jetzt steht eine Nachricht im Chat: der Betreff bleibt aus diesem Grund gesperrt
  await assert.rejects(e.hub.renameSubject(t.id, 'X'), code(409));
}));

test('forwardMessage: scheitert das Laden, während das Ziel reserviert war, ist es danach wieder frei (Betreff änderbar)', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { attachments: [{ fileId: null, name: 'x.pdf', mime: 'application/pdf', size: 5, kind: 'file' }] });
  const t = e.chat('ziel', 'bert@example.de|b1');
  let release!: () => void;
  e.fake('quelle').fetchGate = new Promise<void>((r) => { release = r; });
  // fetchImpl wirft (Standard)
  const p = e.hub.forwardMessage(m.id, [t.id]);
  const settled = assert.rejects(p, code(502));
  await assert.rejects(e.hub.renameSubject(t.id, 'X'), code(409));
  release();
  await settled;
  assert.equal((await e.hub.renameSubject(t.id, 'X')).title, 'X');
}));

// ---------- Ziel-Konto nicht verbunden ----------

// Verhalten des Codes: Beim Mail-Ziel ohne laufendes Konto kommt schon bei der Vorprüfung ein 409, beim Messenger-Ziel scheitert nur die Sendung im Hintergrund. Es hängt nichts, und es bleibt nichts reserviert.
test('forwardMessage: Mail-Ziel ohne laufendes Konto ergibt 409 „Dieses Konto ist gerade nicht verbunden.“, nichts bleibt reserviert', () => withHub([...MAIL_SPECS, { label: 'aus', network: 'email', forward: true, start: false }], async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { text: 'Hallo' });
  const t = e.chat('aus', 'bert@example.de|b1');
  await assert.rejects(e.hub.forwardMessage(m.id, [t.id]), (err: any) => err.statusCode === 409 && err.message === 'Dieses Konto ist gerade nicht verbunden.');
  assert.equal(e.sendingLeft(), 0);
  assert.equal(e.store.listMessages(t.id).length, 0);
}));

test('forwardMessage: Messenger-Ziel ohne laufendes Konto ergibt 409, es entsteht keine Nachricht, nichts bleibt reserviert', () => withHub([...MAIL_SPECS, { label: 'aus', network: 'signal', start: false }], async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { text: 'Hallo' });
  const t = e.chat('aus', '+491700000000');
  await assert.rejects(e.hub.forwardMessage(m.id, [t.id]), (err: any) => err.statusCode === 409 && err.message === 'Dieses Konto ist gerade nicht verbunden.');
  assert.equal(e.store.listMessages(t.id).length, 0);
  assert.equal(e.sendingLeft(), 0);
}));

test('forwardMessage: gemischte Zielliste [Signal, Mail-Ziel ohne laufendes Konto] ergibt 409, Signal bekommt nichts', () => withHub([...MAIL_SPECS, { label: 'aus', network: 'email', forward: true, start: false }], async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { text: 'Hallo', attachments: [e.att('a.pdf')] });
  const sig = e.chat('signal', '+491701234567');
  const off = e.chat('aus', 'bert@example.de|b1');
  await assert.rejects(e.hub.forwardMessage(m.id, [sig.id, off.id]), code(409));
  assert.equal(e.store.listMessages(sig.id).length, 0);
  assert.equal(e.fake('signal').order.length, 0);
  assert.equal(e.sendingLeft(), 0);
}));

test('forwardMessage: gemischte Zielliste [Mail-Ziel verbunden, Mail-Ziel nicht verbunden] ergibt 409, das verbundene bekommt nichts', () => withHub([...MAIL_SPECS, { label: 'aus', network: 'email', forward: true, start: false }], async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { text: 'Hallo', attachments: [e.att('a.pdf')] });
  const ok = e.chat('ziel', 'bert@example.de|b1');
  const off = e.chat('aus', 'carl@example.de|c1');
  await assert.rejects(e.hub.forwardMessage(m.id, [ok.id, off.id]), (err: any) => err.statusCode === 409 && err.message === 'Dieses Konto ist gerade nicht verbunden.');
  assert.equal(e.fake('ziel').forwards.length, 0);
  assert.equal(e.store.listMessages(ok.id).length, 0);
  assert.equal(e.sendingLeft(), 0);
}));

// ---------- Messenger-Ziel: Teilfehler ----------

test('forwardMessage: scheitert der vorangestellte Text (langer Text, 2 Bilder), gehen beide Dateien trotzdem raus, done endet und nichts bleibt reserviert', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const src = e.chat('quelle', 'anna@example.de|a1');
      const m = e.msg(src.id, { text: 'y'.repeat(1100), attachments: [e.att('1.jpg', { kind: 'image', mime: 'image/jpeg' }), e.att('2.jpg', { kind: 'image', mime: 'image/jpeg' })] });
      const sig = e.chat('signal', '+491701234567');
      e.fake('signal').failText = new Error('Netz weg');
      await (await e.hub.forwardMessage(m.id, [sig.id])).done;
      const f = e.fake('signal');
      assert.deepEqual(f.order, ['text', 'file', 'file']);
      assert.deepEqual(f.files.map((x) => x.file.name), ['1.jpg', '2.jpg']);
      assert.ok(f.files.every((x) => x.caption === undefined));
      assert.equal(e.sendingLeft(), 0);
    });
  } finally { log.restore(); }
});

test('forwardMessage: scheitert die zweite von 3 Dateien schon vor der Blase, geht die dritte trotzdem raus', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const { m, sig } = mailWithThree(e);
      const orig = e.hub.sendFile.bind(e.hub);
      let k = 0;
      const mock1 = mock.method(e.hub, 'sendFile', (...a: Parameters<Hub['sendFile']>) => (++k === 2 ? Promise.reject(new Error('Konvertierung kaputt')) : orig(...a)));
      try {
        await (await e.hub.forwardMessage(m.id, [sig.id])).done;
      } finally { mock1.mock.restore(); }
      assert.deepEqual(e.fake('signal').files.map((x) => x.file.name), ['a.pdf', 'c.pdf']);
      assert.match(log.text(), /\[forward\] Datei weiterleiten fehlgeschlagen \(signal\)/);
      assert.ok(!log.has('Konvertierung kaputt'));
      assert.equal(e.sendingLeft(), 0);
    });
  } finally { log.restore(); }
});

// ---------- Anzahl der Ziele ----------

test('forwardMessage: 25 Ziele ergeben count 20, es gehen genau 20 Mails raus', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { text: 'An alle' });
  const ids = Array.from({ length: 25 }, (_, i) => e.chat('ziel', `p${i}@example.de|z${i}`, { peer: { id: `p${i}@example.de`, name: `P${i}` } }).id);
  const { count, done } = await e.hub.forwardMessage(m.id, ids);
  await done;
  assert.equal(count, 20);
  assert.equal(e.fake('ziel').forwards.length, 20);
  // Als Menge verglichen: die Ziele laufen parallel, die Reihenfolge der Aufrufe ist kein Vertrag
  assert.deepEqual(new Set(e.fake('ziel').forwards.map((x) => x.chat)), new Set(Array.from({ length: 20 }, (_, i) => `p${i}@example.de|z${i}`)));
  assert.equal(e.sendingLeft(), 0);
}));

test('forwardMessage: nach einem Fehler blockiert ein folgendes sendText das Ziel nicht', () => withHub(MAIL_SPECS, async (e) => {
  const { src, mailTarget, sig } = mailWithThree(e);
  // Nicht ladbarer Anhang (fileId null, der Fake-Server wirft) löst den Fehler aus
  const bad = e.msg(src.id, { attachments: [{ fileId: null, name: 'x.pdf', mime: 'application/pdf', size: 1, kind: 'file' }] });
  await assert.rejects(e.hub.forwardMessage(bad.id, [mailTarget.id, sig.id]), code(502));
  await e.hub.sendText(sig.id, 'danach');
  await e.hub.sendText(mailTarget.id, 'danach');
  assert.deepEqual(e.fake('signal').texts.map((t) => t.text), ['danach']);
  assert.deepEqual(e.fake('ziel').texts.map((t) => t.text), ['danach']);
  assert.equal(e.sendingLeft(), 0);
}));

// ---------- Sendefehler, Retry ----------

test('forwardMessage: scheitert sendForward, steht die Nachricht auf „failed“ und done endet trotzdem; die Ziele sind frei', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const { m, mailTarget } = mailWithThree(e);
      e.fake('ziel').failForward = smtpError();
      await (await e.hub.forwardMessage(m.id, [mailTarget.id])).done;
      const msgs = e.store.listMessages(mailTarget.id);
      assert.equal(msgs.length, 1);
      assert.equal(msgs[0].status, 'failed');
      assert.ok(msgs[0].remoteId.startsWith('local-'));
      assert.equal(msgs[0].attachments.length, 3);
      assert.equal(e.sendingLeft(), 0);
    });
  } finally { log.restore(); }
});

test('forwardMessage: scheitert ein Ziel, wird das andere trotzdem bedient', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const { m, mailTarget, sig } = mailWithThree(e);
      e.fake('ziel').failForward = smtpError();
      await (await e.hub.forwardMessage(m.id, [mailTarget.id, sig.id])).done;
      assert.equal(e.fake('signal').files.length, 3);
      assert.ok(e.store.listMessages(sig.id).every((x) => x.status === 'sent'));
      assert.equal(e.store.listMessages(mailTarget.id)[0].status, 'failed');
      assert.equal(e.sendingLeft(), 0);
    });
  } finally { log.restore(); }
});

test('retry: eine fehlgeschlagene Weiterleitung ruft sendForward erneut mit allen Dateien auf und wird „sent“', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const { m, mailTarget } = mailWithThree(e);
      const f = e.fake('ziel');
      f.failForward = smtpError();
      await (await e.hub.forwardMessage(m.id, [mailTarget.id])).done;
      const failed = e.store.listMessages(mailTarget.id)[0];
      assert.equal(f.forwards.length, 1);
      f.failForward = null;
      await e.hub.retry(failed.id);
      assert.equal(f.forwards.length, 2);
      assert.equal(f.files.length, 0);
      assert.deepEqual(f.forwards[1].files.map((x) => x.name), ['a.pdf', 'b.pdf', 'c.pdf']);
      assert.equal(f.forwards[1].subjectPrefix, 'WG');
      assert.equal(f.forwards[1].text, f.forwards[0].text);
      const msgs = e.store.listMessages(mailTarget.id);
      assert.equal(msgs.length, 1);
      assert.equal(msgs[0].status, 'sent');
      assert.equal(e.sendingLeft(), 0);
    });
  } finally { log.restore(); }
});

test('retry: eine fehlgeschlagene Weiterleitung mit nur einem Anhang geht über den Kopfblock am Textanfang wieder über sendForward', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const src = e.chat('quelle', 'anna@example.de|a1');
      const m = e.msg(src.id, { attachments: [e.att('a.pdf')] });
      const t = e.chat('ziel', 'bert@example.de|b1');
      const f = e.fake('ziel');
      f.failForward = smtpError();
      await (await e.hub.forwardMessage(m.id, [t.id])).done;
      f.failForward = null;
      await e.hub.retry(e.store.listMessages(t.id)[0].id);
      assert.equal(f.forwards.length, 2);
      assert.equal(f.files.length, 0);
      assert.equal(e.store.listMessages(t.id)[0].status, 'sent');
      assert.deepEqual(f.forwards[1].files.map((x) => x.name), ['a.pdf']);
      assert.equal(f.forwards[1].subjectPrefix, 'WG');
      assert.equal(f.forwards[1].text, f.forwards[0].text);
    });
  } finally { log.restore(); }
});

test('retry: eine fehlgeschlagene Weiterleitung aus WhatsApp mit einem Anhang an ein Mail-Ziel geht wieder über sendForward mit WG', async () => {
  const log = captureConsole();
  try {
    await withHub([{ label: 'wa', network: 'whatsapp' }, ...MAIL_SPECS], async (e) => {
      const src = e.chat('wa', '4917011112222@s.whatsapp.net');
      const m = e.msg(src.id, { text: 'Foto', attachments: [e.att('foto.jpg', { kind: 'image', mime: 'image/jpeg' })] });
      const t = e.chat('ziel', 'bert@example.de|b1');
      const f = e.fake('ziel');
      f.failForward = smtpError();
      await (await e.hub.forwardMessage(m.id, [t.id])).done;
      assert.ok(f.forwards[0].text.startsWith(FORWARD_MARKER));
      f.failForward = null;
      await e.hub.retry(e.store.listMessages(t.id)[0].id);
      assert.equal(f.forwards.length, 2);
      assert.equal(f.files.length, 0);
      assert.equal(f.forwards[1].subjectPrefix, 'WG');
      assert.deepEqual(f.forwards[1].files.map((x) => x.name), ['foto.jpg']);
      assert.equal(e.store.listMessages(t.id)[0].status, 'sent');
    });
  } finally { log.restore(); }
});

test('retry: ist der Anhang nicht mehr vorhanden, ergibt das 410 und die Nachricht bleibt „failed“', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const { m, mailTarget } = mailWithThree(e);
      const f = e.fake('ziel');
      f.failForward = smtpError();
      await (await e.hub.forwardMessage(m.id, [mailTarget.id])).done;
      const failed = e.store.listMessages(mailTarget.id)[0];
      for (const a of failed.attachments) e.store.deleteFile(a.fileId!);
      f.failForward = null;
      await assert.rejects(e.hub.retry(failed.id), code(410));
      assert.equal(e.store.getMessage(failed.id)!.status, 'failed');
      assert.equal(f.forwards.length, 1);
      assert.equal(e.sendingLeft(), 0);
    });
  } finally { log.restore(); }
});

test('retry: eine fehlgeschlagene Weiterleitung ohne Anhang geht wieder über sendForward mit 0 Dateien und WG-Präfix', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const src = e.chat('quelle', 'anna@example.de|a1');
      const m = e.msg(src.id, { text: 'Nur Text' });
      const t = e.chat('ziel', 'bert@example.de|b1');
      const f = e.fake('ziel');
      f.failForward = smtpError();
      await (await e.hub.forwardMessage(m.id, [t.id])).done;
      const failed = e.store.listMessages(t.id)[0];
      assert.equal(failed.status, 'failed');
      f.failForward = null;
      await e.hub.retry(failed.id);
      assert.equal(e.store.listMessages(t.id)[0].status, 'sent');
      assert.equal(f.forwards.length, 2);
      assert.deepEqual(f.forwards[1].files, []);
      assert.equal(f.forwards[1].subjectPrefix, 'WG');
      assert.ok(f.forwards[1].text.startsWith(FORWARD_MARKER));
      assert.equal(f.texts.length, 0);
    });
  } finally { log.restore(); }
});

test('retry: eine normale fehlgeschlagene Nachricht ohne Marker und ohne Anhang in einem Mail-Chat geht weiter über sendText ohne WG', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const t = e.chat('ziel', 'bert@example.de|b1');
      const f = e.fake('ziel');
      const orig = f.sendText.bind(f);
      let fail = true;
      f.sendText = async (c: string, x: string) => { if (fail) throw new Error('Netz weg'); return orig(c, x); };
      await assert.rejects(e.hub.sendText(t.id, 'Hallo Bert'), (err: any) => err.statusCode === 502 && err.message === 'Die Nachricht konnte nicht gesendet werden.' && err.cause?.message === 'Netz weg');
      const failed = e.store.listMessages(t.id)[0];
      assert.equal(failed.status, 'failed');
      fail = false;
      await e.hub.retry(failed.id);
      assert.equal(e.store.listMessages(t.id)[0].status, 'sent');
      assert.deepEqual(f.texts.map((x) => x.text), ['Hallo Bert']);
      assert.equal(f.forwards.length, 0);
    });
  } finally { log.restore(); }
});

test('forwardMessage: der 502-Fehler beim nicht ladbaren Anhang ist quiet, hat eine cause, und safeErrorLog verrät weder Dateinamen noch Freitext', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { attachments: [{ fileId: null, name: 'streng-geheim.pdf', mime: 'application/pdf', size: 1, kind: 'file' }] });
  const t = e.chat('ziel', 'bert@example.de|b1');
  e.fake('quelle').fetchImpl = () => { throw Object.assign(new Error('550 <bert@example.de> Datei streng-geheim.pdf fehlt'), { responseCode: 550 }); };
  let err: any;
  try { await e.hub.forwardMessage(m.id, [t.id]); } catch (x) { err = x; }
  assert.equal(err?.statusCode, 502);
  assert.equal(err.quiet, true);
  assert.ok(err.cause instanceof Error);
  const safe = safeErrorLog(err);
  assert.deepEqual(safe, { status: 502, code: '550', name: 'Error' });
  const json = JSON.stringify(safe);
  for (const needle of ['streng-geheim', 'bert@example.de', 'fehlt']) assert.ok(!json.includes(needle));
}));

// ---------- Retry: normale Nachricht mit einem Anhang im Mail-Chat ----------

test('retry: eine normale Mail-Nachricht mit einem Anhang ohne Marker (hub.sendFile) wird mit sendFile wiederholt, sendForward 0-mal', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const t = e.chat('ziel', 'bert@example.de|b1');
      const f = e.fake('ziel');
      f.failFile = new Error('Netz weg');
      await (await e.hub.sendFile(t.id, { data: Buffer.from('%PDF-x'), name: 'a.pdf', mime: 'application/pdf' }, 'Hier')).done;
      const failed = e.store.listMessages(t.id)[0];
      assert.equal(failed.status, 'failed');
      f.failFile = null;
      await e.hub.retry(failed.id);
      assert.equal(f.files.length, 2);
      assert.equal(f.forwards.length, 0);
      assert.equal(f.files[1].file.name, 'a.pdf');
      assert.equal(f.files[1].caption, 'Hier');
      assert.equal(e.store.listMessages(t.id)[0].status, 'sent');
    });
  } finally { log.restore(); }
});

test('retry: scheitert der Retry erneut, bleibt die Nachricht „failed“ und nichts bleibt reserviert', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const { m, mailTarget } = mailWithThree(e);
      const f = e.fake('ziel');
      f.failForward = smtpError();
      await (await e.hub.forwardMessage(m.id, [mailTarget.id])).done;
      const failed = e.store.listMessages(mailTarget.id)[0];
      await assert.rejects(e.hub.retry(failed.id), (err: any) => err.statusCode === 502 && err.quiet === true && err.cause?.responseCode === 550 && !err.message.includes('example.de'));
      assert.equal(f.forwards.length, 2);
      assert.equal(e.store.getMessage(failed.id)!.status, 'failed');
      assert.equal(e.store.listMessages(mailTarget.id).length, 1);
      assert.equal(e.sendingLeft(), 0);
    });
  } finally { log.restore(); }
});

// ---------- Retry: GIF, Aufräumen ----------

test('retry: eine normale fehlgeschlagene Nachricht mit GIF-Anhang wird mit gif: true an sendFile übergeben', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const sig = e.chat('signal', '+491701234567');
      const f = e.fake('signal');
      f.failFile = new Error('Netz weg');
      const { done } = await e.hub.sendFile(sig.id, { data: Buffer.from('GIF89a-demo'), name: 'lustig.gif', mime: 'image/gif', gif: true }, 'Schau');
      await done;
      const failed = e.store.listMessages(sig.id)[0];
      assert.equal(failed.status, 'failed');
      assert.equal(failed.attachments[0].gif, true);
      assert.ok(!failed.text.startsWith(FORWARD_MARKER));
      f.failFile = null;
      await e.hub.retry(failed.id);
      assert.equal(f.files.length, 2);
      assert.equal(f.files[1].file.gif, true);
      assert.equal(f.files[1].file.name, 'lustig.gif');
      assert.equal(f.files[1].caption, 'Schau');
      assert.equal(e.store.listMessages(sig.id)[0].status, 'sent');
    });
  } finally { log.restore(); }
});

test('forwardMessage: wirft das Ablegen eines Anhangs mitten in der Schleife, werden die schon abgelegten Dateien gelöscht und es entsteht keine Nachricht', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const { m, mailTarget } = mailWithThree(e);
      const orig = e.store.storeFile.bind(e.store);
      const origDel = e.store.deleteFile.bind(e.store);
      const stored: string[] = [];
      const deleted: string[] = [];
      // Der dritte Aufruf von storeFile während der Weiterleitung ist das Ablegen des dritten Anhangs (die Quell-Dateien liegen schon im Store, das Laden schreibt nichts)
      let n = 0;
      const mStore = mock.method(e.store, 'storeFile', (d: Buffer) => { if (++n === 3) throw new Error('Platte voll'); const id = orig(d); stored.push(id); return id; });
      const mDel = mock.method(e.store, 'deleteFile', (id: string) => { deleted.push(id); origDel(id); });
      // Der Speicherfehler kommt jetzt noch vor der Erfolgsantwort (500, quiet), statt still im Hintergrund zu enden
      try {
        await assert.rejects(e.hub.forwardMessage(m.id, [mailTarget.id]), (err: any) => err.statusCode === 500 && err.quiet === true && err.cause?.message === 'Platte voll');
      } finally { mStore.mock.restore(); mDel.mock.restore(); }
      assert.equal(stored.length, 2);
      assert.deepEqual(deleted.sort(), [...stored].sort());
      for (const id of stored) assert.equal(e.store.readFile(id), null);
      assert.equal(e.store.listMessages(mailTarget.id).length, 0);
      assert.equal(e.fake('ziel').forwards.length, 0);
      assert.equal(e.sendingLeft(), 0);
    });
  } finally { log.restore(); }
});

// ---------- Logging ----------

/** Weiterleitung mit Fehlern (Mail-Ziel, nicht ladbarer Anhang, optional Messenger-Ziel) mit realistischer SMTP-Meldung samt Adresse; liefert die Konsolenausgabe (console.*). Was der HTTP-Fehler-Handler loggt, deckt safeErrorLog ab (eigene Tests). */
async function logOfFailingForward(opts: { messengerFails?: boolean } = {}) {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const { src, mailTarget, sig } = mailWithThree(e, 'Geheimer Inhalt 4711');
      const ok = e.store.listMessages(src.id)[0];
      e.fake('ziel').failForward = smtpError();
      if (opts.messengerFails) e.fake('signal').failFile = smtpError();
      await (await e.hub.forwardMessage(ok.id, [mailTarget.id, ...(opts.messengerFails ? [sig.id] : [])])).done;
      const bad = e.msg(src.id, { text: 'Geheimer Inhalt 4711', attachments: [{ fileId: null, name: 'streng-geheim.pdf', mime: 'application/pdf', size: 1, kind: 'file' }] });
      await assert.rejects(e.hub.forwardMessage(bad.id, [mailTarget.id]), code(502));
    });
    return log.text();
  } finally { log.restore(); }
}

test('forwardMessage: bei Sendefehler schreibt der Hub etwas auf die Konsole (Fehlercode, Netz), aber weder Text, Dateinamen, Inhalt noch Adressen noch SMTP-Freitext', async () => {
  const text = await logOfFailingForward();
  assert.match(text, /\[email\] Senden fehlgeschlagen \(550\)/);
  assert.match(text, /\[forward\] Weiterleiten fehlgeschlagen \(email\)/);
  const lower = text.toLowerCase();
  for (const needle of ['geheimer inhalt', 'a.pdf', 'streng-geheim', 'inhalt-', 'anna@example.de', 'me@example.org', 'bert@example.de', 'unbekannt', '+491701234567']) {
    assert.ok(!lower.includes(needle), `Konsole enthält „${needle}“: ${text}`);
  }
});

// Messenger-Ziel: sendFileNow loggt nur noch den Fehlercode, nicht den Freitext der Meldung
test('forwardMessage: auch beim Sendefehler eines Messenger-Ziels steht der Freitext der Fehlermeldung (Adresse) nicht auf der Konsole', async () => {
  const text = await logOfFailingForward({ messengerFails: true });
  assert.match(text, /Datei senden fehlgeschlagen \(550\)/);
  for (const needle of ['bert@example.de', 'unbekannt']) assert.ok(!text.includes(needle), `Log enthält „${needle}“: ${text}`);
});

// ---------- Neuversuch mit HTML ----------

test('retry: eine Weiterleitung mit HTML sendet beim Neuversuch dasselbe HTML und WG', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const src = e.chat('quelle', 'anna@example.de|a1', { peer: { id: 'anna@example.de', name: 'Anna' } });
      const html = e.store.storeFile(Buffer.from('<html><body><p>Original</p></body></html>'));
      const m = e.msg(src.id, { text: 'Original', html } as any);
      const t = e.chat('ziel', 'bert@example.de|b1', { peer: { id: 'bert@example.de', name: 'Bert' } });
      const f = e.fake('ziel');
      f.failForward = smtpError();
      await (await e.hub.forwardMessage(m.id, [t.id])).done;
      const failed = e.store.listMessages(t.id)[0];
      assert.equal(failed.status, 'failed');
      assert.ok(failed.html);
      f.failForward = null;
      await e.hub.retry(failed.id);
      assert.equal(f.forwards.length, 2);
      assert.equal(f.forwards[1].subjectPrefix, 'WG');
      assert.equal(f.forwards[1].html, f.forwards[0].html);
      assert.ok(f.forwards[1].html!.includes('<p>Original</p>'));
    });
  } finally { log.restore(); }
});

test('forwardMessage: zu große Anhänge nach der Schätzung inklusive Kodierung ergeben 413, nichts wird gesendet', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const big = { ...e.att('gross.bin'), size: 19 * 1024 * 1024 };
  const m = e.msg(src.id, { text: 'x', attachments: [big, { ...big, name: 'zwei.bin' }] });
  const t = e.chat('ziel', 'bert@example.de|b1', { peer: { id: 'bert@example.de', name: 'Bert' } });
  await assert.rejects(e.hub.forwardMessage(m.id, [t.id]), (err: any) => err.statusCode === 413);
  assert.equal(e.fake('ziel').fetched.length, 0);
  assert.equal(e.sendingLeft(), 0);
}));

test('forwardMessage: scheitert die Konvertierung vor der Blase, entsteht eine fehlgeschlagene Nachricht zum erneuten Senden', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const { m, sig } = mailWithThree(e);
      const orig = e.hub.sendFile.bind(e.hub);
      let k = 0;
      const mock1 = mock.method(e.hub, 'sendFile', (...a: Parameters<Hub['sendFile']>) => (++k === 2 ? Promise.reject(new Error('Konvertierung kaputt')) : orig(...a)));
      try { await (await e.hub.forwardMessage(m.id, [sig.id])).done; } finally { mock1.mock.restore(); }
      const failed = e.store.listMessages(sig.id).filter((x) => x.status === 'failed');
      assert.equal(failed.length, 1);
      assert.equal(failed[0].attachments[0].name, 'b.pdf');
      assert.ok(failed[0].remoteId.startsWith('local-'));
    });
  } finally { log.restore(); }
});

test('forwardMessage: Ziel mit Status disconnected ergibt 409, nichts wird gesendet oder geladen', () => withHub(MAIL_SPECS, async (e) => {
  const { m, mailTarget } = mailWithThree(e);
  // Adapter existiert, ist aber nicht (mehr) verbunden
  e.fake('ziel').ev.status({ state: 'disconnected' });
  await assert.rejects(e.hub.forwardMessage(m.id, [mailTarget.id]), (err: any) => err.statusCode === 409 && err.message === 'Dieses Konto ist gerade nicht verbunden.');
  assert.equal(e.fake('ziel').forwards.length, 0);
  assert.equal(e.fake('quelle').fetched.length, 0);
  assert.equal(e.sendingLeft(), 0);
}));

test('Hub.delete für alle: auch die HTML-Datei ist weg, mailhtml findet nichts mehr', () => withHub(MAIL_SPECS, async (e) => {
  const t = e.chat('ziel', 'bert@example.de|b1');
  const html = e.store.storeFile(Buffer.from('<p>x</p>'));
  const m = e.msg(t.id, { html, remoteId: 'local-x', fromMe: true } as any);
  await e.hub.delete(m.id, true);
  assert.equal(e.store.readFile(html), null);
  assert.equal(e.store.getMessage(m.id)?.html ?? null, null);
}));

test('Store: deleteChat und purgeMessage löschen auch die HTML-Datei', () => withHub(MAIL_SPECS, async (e) => {
  const t = e.chat('ziel', 'bert@example.de|b1');
  const h1 = e.store.storeFile(Buffer.from('<p>1</p>'));
  const h2 = e.store.storeFile(Buffer.from('<p>2</p>'));
  const m1 = e.msg(t.id, { html: h1 } as any);
  e.msg(t.id, { html: h2 } as any);
  e.store.purgeMessage(m1.id);
  assert.equal(e.store.readFile(h1), null);
  e.store.deleteChat(t.id);
  assert.equal(e.store.readFile(h2), null);
}));

// ---------- finish(): 502 auch außerhalb des Weiterleitens ----------

const fixedMsg = 'Die Nachricht konnte nicht gesendet werden.';

test('sendText: ein SMTP-Fehler wird zu quiet 502 mit fester Meldung, die cause bleibt, die Blase steht auf „failed“', () => withHub(MAIL_SPECS, async (e) => {
  const log = captureConsole();
  try {
    const t = e.chat('ziel', 'bert@example.de|b1');
    const original = smtpError();
    e.fake('ziel').failText = original;
    await assert.rejects(e.hub.sendText(t.id, 'Hallo'), (err: any) => {
      assert.equal(err.statusCode, 502);
      assert.equal(err.quiet, true);
      assert.equal(err.message, fixedMsg);
      assert.equal(err.cause, original);
      assert.equal(err.shown, true);
      return true;
    });
    const msgs = e.store.listMessages(t.id);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].status, 'failed');
    assert.equal(e.sendingLeft(), 0);
  } finally { log.restore(); }
}));

test('sendText: safeErrorLog und logServerError des 502 enthalten nur Status, Code und Klassenname, nicht den SMTP-Text oder die Adresse', () => withHub(MAIL_SPECS, async (e) => {
  const log = captureConsole();
  try {
    const t = e.chat('ziel', 'bert@example.de|b1');
    e.fake('ziel').failText = smtpError();
    const err: any = await e.hub.sendText(t.id, 'Hallo Geheimtext').then(() => null, (x) => x);
    assert.deepEqual(safeErrorLog(err), { status: 502, code: '550', name: 'Error' });
    const lines: unknown[][] = [];
    logServerError({ error: (...a: unknown[]) => lines.push(a) }, err);
    assert.equal(lines.length, 1);
    const logged = JSON.stringify(lines);
    assert.ok(!logged.includes('bert@example.de'));
    assert.ok(!logged.includes('unbekannt'));
    assert.ok(!logged.includes('Geheimtext'));
    assert.deepEqual(lines[0][0], { status: 502, code: '550', name: 'Error' });
    // Auch die Konsole des Hubs bleibt frei von Adresse und SMTP-Text
    assert.ok(!log.has('bert@example.de'));
    assert.ok(!log.has('unbekannt'));
    assert.ok(log.has('550'));
  } finally { log.restore(); }
}));

test('sendText: ein Fehler ohne Code und ohne Klasse (geworfener String) wird ebenfalls zu quiet 502, ohne Absturz', () => withHub(MAIL_SPECS, async (e) => {
  const log = captureConsole();
  try {
    const t = e.chat('ziel', 'bert@example.de|b1');
    e.fake('ziel').failText = 'Verbindung zu bert@example.de verloren' as unknown as Error;
    const err: any = await e.hub.sendText(t.id, 'Hallo').then(() => null, (x) => x);
    assert.equal(err.statusCode, 502);
    assert.equal(err.quiet, true);
    assert.equal(err.message, fixedMsg);
    assert.deepEqual(safeErrorLog(err), { status: 502 });
    assert.ok(!log.has('bert@example.de'));
  } finally { log.restore(); }
}));

test('sendText: ein Fehler mit 5xx-statusCode des Adapters wird ebenfalls zu 502 verpackt (nur 4xx bleibt)', () => withHub(MAIL_SPECS, async (e) => {
  const log = captureConsole();
  try {
    const t = e.chat('ziel', 'bert@example.de|b1');
    e.fake('ziel').failText = Object.assign(new Error('Interner Fehler für bert@example.de'), { statusCode: 500 });
    const err: any = await e.hub.sendText(t.id, 'Hallo').then(() => null, (x) => x);
    assert.equal(err.statusCode, 502);
    assert.equal(err.message, fixedMsg);
    assert.equal(err.quiet, true);
  } finally { log.restore(); }
}));

for (const status of [400, 404, 429, 499]) {
  test(`sendText: ein eigener ${status}-Fehler des Adapters bleibt unverändert (gleiches Objekt, Meldung, nicht quiet, keine cause), die Blase steht auf „failed“`, () => withHub(MAIL_SPECS, async (e) => {
    const log = captureConsole();
    try {
      const t = e.chat('ziel', 'bert@example.de|b1');
      const own = Object.assign(new Error('Bitte kurz warten'), { statusCode: status });
      e.fake('ziel').failText = own;
      const err: any = await e.hub.sendText(t.id, 'Hallo').then(() => null, (x) => x);
      assert.equal(err, own);
      assert.equal(err.statusCode, status);
      assert.equal(err.message, 'Bitte kurz warten');
      assert.equal(err.quiet, undefined);
      assert.equal(err.cause, undefined);
      assert.equal(safeErrorLog(err), null);
      assert.equal(e.store.listMessages(t.id)[0].status, 'failed');
    } finally { log.restore(); }
  }));
}

test('sendText: ein statusCode als String (\'404\') zählt nicht als 4xx und wird zu 502', () => withHub(MAIL_SPECS, async (e) => {
  const log = captureConsole();
  try {
    const t = e.chat('ziel', 'bert@example.de|b1');
    e.fake('ziel').failText = Object.assign(new Error('x'), { statusCode: '404' });
    const err: any = await e.hub.sendText(t.id, 'Hallo').then(() => null, (x) => x);
    assert.equal(err.statusCode, 502);
  } finally { log.restore(); }
}));

test('sendText: gelingt das Senden, gibt es keinen Fehler und die Nachricht steht auf „sent“', () => withHub(MAIL_SPECS, async (e) => {
  const t = e.chat('ziel', 'bert@example.de|b1');
  const m = await e.hub.sendText(t.id, 'Hallo');
  assert.equal(m?.status, 'sent');
}));

test('sendFile: scheitert das Senden mit SMTP-Fehler, endet done ohne Ausnahme, die Blase steht auf „failed“, das Log hat nur den Code', () => withHub(MAIL_SPECS, async (e) => {
  const log = captureConsole();
  try {
    const t = e.chat('ziel', 'bert@example.de|b1');
    e.fake('ziel').failFile = smtpError();
    const r = await e.hub.sendFile(t.id, { data: Buffer.from('x'), name: 'a.pdf', mime: 'application/pdf' }, 'Anbei bert@example.de');
    assert.equal(await r.done, null);
    assert.equal(e.store.listMessages(t.id)[0].status, 'failed');
    assert.ok(log.has('550'));
    assert.ok(!log.has('bert@example.de'));
    assert.ok(!log.has('unbekannt'));
    assert.ok(!log.has('a.pdf'));
    assert.equal(e.sendingLeft(), 0);
  } finally { log.restore(); }
}));

test('retry: scheitert der erneute Versand mit SMTP-Fehler, kommt quiet 502 mit cause, die Nachricht bleibt „failed“', () => withHub(MAIL_SPECS, async (e) => {
  const log = captureConsole();
  try {
    const t = e.chat('ziel', 'bert@example.de|b1');
    const f = e.fake('ziel');
    f.failText = smtpError();
    await e.hub.sendText(t.id, 'Hallo').catch(() => {});
    const failed = e.store.listMessages(t.id)[0];
    const second = smtpError();
    f.failText = second;
    const err: any = await e.hub.retry(failed.id).then(() => null, (x) => x);
    assert.equal(err.statusCode, 502);
    assert.equal(err.quiet, true);
    assert.equal(err.cause, second);
    assert.equal(e.store.getMessage(failed.id)?.status, 'failed');
  } finally { log.restore(); }
}));

// ---------- prepareForward: Verbindungsstatus ----------

for (const state of ['connecting', 'error'] as const) {
  test(`forwardMessage: Mail-Ziel mit Status ${state} ergibt 409, nichts wird gesendet, geladen oder reserviert`, () => withHub(MAIL_SPECS, async (e) => {
    const { m, mailTarget } = mailWithThree(e);
    e.fake('ziel').ev.status({ state } as any);
    await assert.rejects(e.hub.forwardMessage(m.id, [mailTarget.id]), (err: any) => err.statusCode === 409 && err.message === 'Dieses Konto ist gerade nicht verbunden.');
    assert.equal(e.fake('ziel').forwards.length, 0);
    assert.equal(e.fake('quelle').fetched.length, 0);
    assert.equal(e.store.listMessages(mailTarget.id).length, 0);
    assert.equal(e.sendingLeft(), 0);
  }));

  test(`forwardMessage: Messenger-Ziel mit Status ${state} ergibt 409 und das gesunde Mail-Ziel bekommt auch nichts`, () => withHub(MAIL_SPECS, async (e) => {
    const { m, mailTarget, sig } = mailWithThree(e);
    e.fake('signal').ev.status({ state } as any);
    await assert.rejects(e.hub.forwardMessage(m.id, [mailTarget.id, sig.id]), code(409));
    assert.equal(e.fake('ziel').forwards.length, 0);
    assert.equal(e.fake('signal').files.length, 0);
    assert.equal(e.store.listMessages(mailTarget.id).length, 0);
    assert.equal(e.sendingLeft(), 0);
  }));
}

/** Speicherfehler erzeugen: der n-te Aufruf von upsertMessage (so legt der Hub Blasen an) wirft, die übrigen laufen normal */
function failNthUpsert(e: Env, n: number, message = 'Platte voll') {
  const orig = e.store.upsertMessage.bind(e.store);
  let k = 0;
  return mock.method(e.store, 'upsertMessage', (...a: Parameters<Store['upsertMessage']>) => { if (++k === n) throw new Error(message); return orig(...a); });
}

// ---------- prepareBodies: Speicherfehler, Aufräumen ----------

test('forwardMessage: scheitert das Anlegen der ersten Blase, kommt quiet 500 mit fester Meldung und cause, nichts bleibt zurück', () => withHub(MAIL_SPECS, async (e) => {
  const { m, mailTarget } = mailWithThree(e);
  const mPw = failNthUpsert(e, 1, 'Platte voll bei bert@example.de');
  try {
    const err: any = await e.hub.forwardMessage(m.id, [mailTarget.id]).then(() => null, (x) => x);
    assert.equal(err.statusCode, 500);
    assert.equal(err.quiet, true);
    assert.equal(err.message, 'Die Weiterleitung konnte nicht zwischengespeichert werden.');
    assert.equal(err.cause.message, 'Platte voll bei bert@example.de');
    assert.deepEqual(safeErrorLog(err), { status: 500, name: 'Error' });
  } finally { mPw.mock.restore(); }
  assert.equal(e.store.listMessages(mailTarget.id).length, 0);
  assert.equal(e.fake('ziel').forwards.length, 0);
  assert.equal(e.sendingLeft(), 0);
}));

test('forwardMessage: scheitert die dritte Blase, werden die ersten beiden samt Dateien wieder entfernt', () => withHub(MAIL_SPECS, async (e) => {
  const { m, mailTarget } = mailWithThree(e);
  const t2 = e.chat('ziel', 'cora@example.de|c1', { peer: { id: 'cora@example.de', name: 'Cora' } });
  const t3 = e.chat('ziel', 'dora@example.de|d1', { peer: { id: 'dora@example.de', name: 'Dora' } });
  const mPw = failNthUpsert(e, 3);
  const removed: string[] = [];
  const off = (e.hub as any).emit.bind(e.hub);
  const mEmit = mock.method(e.hub as any, 'emit', (ev: any) => { if (ev.type === 'message_removed') removed.push(ev.id); return off(ev); });
  try {
    await assert.rejects(e.hub.forwardMessage(m.id, [mailTarget.id, t2.id, t3.id]), code(500));
  } finally { mPw.mock.restore(); mEmit.mock.restore(); }
  for (const c of [mailTarget, t2, t3]) assert.equal(e.store.listMessages(c.id).length, 0);
  assert.equal(removed.length, 2);
  assert.equal(e.sendingLeft(), 0);
}));

test('forwardMessage: scheitert das Entfernen einer Blase, werden die übrigen trotzdem entfernt und der Originalfehler kommt an', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const { m, mailTarget } = mailWithThree(e);
      const t2 = e.chat('ziel', 'cora@example.de|c1', { peer: { id: 'cora@example.de', name: 'Cora' } });
      const t3 = e.chat('ziel', 'dora@example.de|d1', { peer: { id: 'dora@example.de', name: 'Dora' } });
      const mPw = failNthUpsert(e, 3);
      const realPurge = e.store.purgeMessage.bind(e.store);
      let p = 0;
      const mPurge = mock.method(e.store, 'purgeMessage', (id: string) => { if (++p === 1) throw new Error('Platte defekt'); return realPurge(id); });
      try {
        await assert.rejects(e.hub.forwardMessage(m.id, [mailTarget.id, t2.id, t3.id]), (err: any) => err.statusCode === 500 && err.cause?.message === 'Platte voll');
      } finally { mPw.mock.restore(); mPurge.mock.restore(); }
      assert.equal(p, 2); // beide Blasen wurden versucht
      const left = [mailTarget, t2, t3].map((c) => e.store.listMessages(c.id).length).sort();
      assert.deepEqual(left, [0, 0, 1]); // nur die, deren Entfernen scheiterte
      assert.equal(e.sendingLeft(), 0);
    });
  } finally { log.restore(); }
});

test('forwardMessage: bei Speicherfehler nach dem Laden bleiben Gates frei, ein folgendes Senden an dasselbe Ziel geht durch', () => withHub(MAIL_SPECS, async (e) => {
  const { m, mailTarget } = mailWithThree(e);
  const mPw = failNthUpsert(e, 1);
  try { await assert.rejects(e.hub.forwardMessage(m.id, [mailTarget.id]), code(500)); } finally { mPw.mock.restore(); }
  const sent = await e.hub.sendText(mailTarget.id, 'danach');
  assert.equal(sent?.status, 'sent');
}));

// ---------- failedBubble: Sprachnachricht ----------

test('forwardMessage: scheitert die Konvertierung einer Sprachnachricht vor der Blase, wird sie als normales Audio (nicht voice) wiederholbar abgelegt', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const src = e.chat('quelle', 'anna@example.de|a1');
      const m = e.msg(src.id, { text: '', attachments: [e.att('sprache.ogg', { mime: 'audio/ogg', kind: 'voice', durationSec: 3 })] });
      const sig = e.chat('signal', '+491701234567');
      const mSend = mock.method(e.hub, 'sendFile', () => Promise.reject(new Error('Konvertierung kaputt')));
      try { await (await e.hub.forwardMessage(m.id, [sig.id])).done; } finally { mSend.mock.restore(); }
      const failed = e.store.listMessages(sig.id).filter((x) => x.status === 'failed');
      assert.equal(failed.length, 1);
      assert.ok(failed[0].remoteId.startsWith('local-'));
      assert.equal(failed[0].attachments.length, 1);
      assert.equal(failed[0].attachments[0].kind, 'audio');
      assert.equal(failed[0].attachments[0].name, 'sprache.ogg');
      assert.ok(e.store.readFile(failed[0].attachments[0].fileId!));
    });
  } finally { log.restore(); }
});

// ---------- retry: HTML fehlt ----------

test('retry: ist das gespeicherte HTML der Weiterleitung weg, ergibt das 410 „Der Mailtext ist nicht mehr vorhanden“, nichts wird gesendet, die Nachricht bleibt „failed“', async () => {
  const log = captureConsole();
  try {
    await withHub(MAIL_SPECS, async (e) => {
      const src = e.chat('quelle', 'anna@example.de|a1', { peer: { id: 'anna@example.de', name: 'Anna' } });
      const html = e.store.storeFile(Buffer.from('<html><body><p>Original</p></body></html>'));
      const m = e.msg(src.id, { text: 'Original', html } as any);
      const t = e.chat('ziel', 'bert@example.de|b1', { peer: { id: 'bert@example.de', name: 'Bert' } });
      const f = e.fake('ziel');
      f.failForward = smtpError();
      await (await e.hub.forwardMessage(m.id, [t.id])).done;
      const failed = e.store.listMessages(t.id)[0];
      e.store.deleteFile(failed.html!);
      f.failForward = null;
      await assert.rejects(e.hub.retry(failed.id), (err: any) => err.statusCode === 410 && err.message === 'Der Mailtext ist nicht mehr vorhanden');
      assert.equal(f.forwards.length, 1);
      assert.equal(e.store.getMessage(failed.id)?.status, 'failed');
      assert.equal(e.sendingLeft(), 0);
    });
  } finally { log.restore(); }
});

// ---------- Dateinamen ----------

test('forwardMessage: Anhangsnamen mit CR/LF, NUL und mehr als 255 Zeichen gehen bereinigt an sendForward und stehen bereinigt in der Blase', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { attachments: [e.att('a\r\nBcc: x@example.de\0.pdf'), e.att('y'.repeat(400) + '.pdf'), e.att('\r\n')] });
  const t = e.chat('ziel', 'bert@example.de|b1', { peer: { id: 'bert@example.de', name: 'Bert' } });
  await (await e.hub.forwardMessage(m.id, [t.id])).done;
  const names = e.fake('ziel').forwards[0].files.map((f) => f.name);
  assert.equal(names[0], 'aBcc: x@example.de.pdf');
  assert.equal(names[1].length, 255);
  assert.equal(names[2], 'datei');
  for (const n of names) assert.doesNotMatch(n, /[\r\n\0]/);
  const stored = e.store.listMessages(t.id)[0].attachments.map((a) => a.name);
  assert.deepEqual(stored, names);
}));

// ---------- mailSlot: hubweit höchstens 2 Mails gleichzeitig ----------

test('forwardMessage: zwei gleichzeitige Weiterleitungen an je 3 Mail-Ziele senden hubweit nie mehr als 2 Mails zugleich, alle 6 gehen raus', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m1 = e.msg(src.id, { text: 'Eins' });
  const m2 = e.msg(src.id, { text: 'Zwei' });
  const mk = (p: string) => ['x', 'y', 'z'].map((k) => e.chat('ziel', `${p}${k}@example.de|${p}${k}`, { peer: { id: `${p}${k}@example.de`, name: p + k } }));
  const [g1, g2] = [mk('a'), mk('b')];
  const f = e.fake('ziel');
  let active = 0, peak = 0, started = 0;
  const gates: (() => void)[] = [];
  f.sendForward = async () => {
    active++; started++; peak = Math.max(peak, active);
    await new Promise<void>((r) => gates.push(r));
    active--;
    return `fwd-slot-${started}`;
  };
  const r1 = await e.hub.forwardMessage(m1.id, g1.map((c) => c.id));
  const r2 = await e.hub.forwardMessage(m2.id, g2.map((c) => c.id));
  let released = 0;
  for (let guard = 0; guard < 200 && released < 6; guard++) {
    await new Promise((r) => setImmediate(r));
    assert.ok(active <= 2, `gleichzeitig ${active}`);
    const g = gates.shift();
    if (g) { g(); released++; }
  }
  await Promise.all([r1.done, r2.done]);
  assert.equal(released, 6);
  assert.equal(started, 6);
  assert.equal(peak, 2);
  for (const c of [...g1, ...g2]) assert.equal(e.store.listMessages(c.id)[0].status, 'sent');
  assert.equal(e.sendingLeft(), 0);
}));

test('forwardMessage: scheitert eine Mail, geben die wartenden Mail-Ziele den Platz trotzdem weiter und werden bedient', () => withHub(MAIL_SPECS, async (e) => {
  const log = captureConsole();
  try {
    const src = e.chat('quelle', 'anna@example.de|a1');
    const m = e.msg(src.id, { text: 'Eins' });
    const ts = ['p', 'q', 'r', 's'].map((k) => e.chat('ziel', `${k}@example.de|${k}`, { peer: { id: `${k}@example.de`, name: k } }));
    const f = e.fake('ziel');
    let n = 0;
    f.sendForward = async () => { if (++n <= 2) throw smtpError(); return `fwd-ok-${n}`; };
    await (await e.hub.forwardMessage(m.id, ts.map((c) => c.id))).done;
    const st = ts.map((c) => e.store.listMessages(c.id)[0].status).sort();
    assert.deepEqual(st, ['failed', 'failed', 'sent', 'sent']);
  } finally { log.restore(); }
}));

// ---------- Store: renameMessage und dropFilesOf ----------

test('renameMessage: gibt es die echte Nachricht schon, fällt die ausstehende weg, ihre eigenen Dateien und ihr HTML werden gelöscht, die der verbleibenden bleiben', () => withHub(MAIL_SPECS, async (e) => {
  const t = e.chat('ziel', 'bert@example.de|b1');
  const shared = e.att('geteilt.pdf');
  const own = e.att('eigen.pdf');
  const keepHtml = e.store.storeFile(Buffer.from('<p>bleibt</p>'));
  const oldHtml = e.store.storeFile(Buffer.from('<p>weg</p>'));
  const keep = e.msg(t.id, { remoteId: 'echt-1', fromMe: true, attachments: [shared], html: keepHtml } as any);
  const old = e.msg(t.id, { remoteId: 'local-1', fromMe: true, status: 'pending', attachments: [shared, own], html: oldHtml } as any);
  const res = e.store.renameMessage(old.id, 'echt-1', t.id);
  assert.equal(res?.id, keep.id);
  assert.equal(e.store.getMessage(old.id), null);
  assert.ok(e.store.readFile(shared.fileId!), 'Datei der verbleibenden Zeile wurde zu Unrecht gelöscht');
  assert.equal(e.store.readFile(own.fileId!), null);
  assert.ok(e.store.readFile(keepHtml));
  assert.equal(e.store.readFile(oldHtml), null);
  assert.ok(e.store.getMessage(keep.id));
}));

test('renameMessage: nutzen beide Zeilen dasselbe HTML, bleibt es erhalten', () => withHub(MAIL_SPECS, async (e) => {
  const t = e.chat('ziel', 'bert@example.de|b1');
  const html = e.store.storeFile(Buffer.from('<p>gemeinsam</p>'));
  const keep = e.msg(t.id, { remoteId: 'echt-2', fromMe: true, html } as any);
  const old = e.msg(t.id, { remoteId: 'local-2', fromMe: true, status: 'pending', html } as any);
  e.store.renameMessage(old.id, 'echt-2', t.id);
  assert.ok(e.store.readFile(html));
  assert.equal(e.store.getMessage(keep.id)?.html, html);
}));

test('renameMessage: gibt es die echte Nachricht noch nicht, wird nur die ID ersetzt, Dateien und HTML bleiben', () => withHub(MAIL_SPECS, async (e) => {
  const t = e.chat('ziel', 'bert@example.de|b1');
  const a = e.att('a.pdf');
  const html = e.store.storeFile(Buffer.from('<p>x</p>'));
  const old = e.msg(t.id, { remoteId: 'local-3', fromMe: true, status: 'pending', attachments: [a], html } as any);
  const res = e.store.renameMessage(old.id, 'echt-3', t.id);
  assert.equal(res?.id, `${t.id}:echt-3`);
  assert.equal(res?.remoteId, 'echt-3');
  assert.equal(e.store.getMessage(old.id), null);
  assert.ok(e.store.readFile(a.fileId!));
  assert.ok(e.store.readFile(html));
  assert.equal(res?.html, html);
}));

test('renameMessage: gibt es die echte Nachricht schon und die ausstehende ist schon weg, kommt die echte unverändert zurück', () => withHub(MAIL_SPECS, async (e) => {
  const t = e.chat('ziel', 'bert@example.de|b1');
  const keep = e.msg(t.id, { remoteId: 'echt-4', fromMe: true, attachments: [e.att('k.pdf')] } as any);
  const res = e.store.renameMessage(`${t.id}:local-gibt-es-nicht`, 'echt-4', t.id);
  assert.equal(res?.id, keep.id);
  assert.ok(e.store.readFile(keep.attachments[0].fileId!));
}));

test('dropFilesOf: löscht das HTML und setzt den Verweis auf NULL, getMessage liefert kein html mehr (mailhtml ergibt 404)', () => withHub(MAIL_SPECS, async (e) => {
  const t = e.chat('ziel', 'bert@example.de|b1');
  const html = e.store.storeFile(Buffer.from('<p>x</p>'));
  const m = e.msg(t.id, { html } as any);
  assert.equal(e.store.getMessage(m.id)?.html, html);
  e.store.dropFilesOf(m);
  assert.equal(e.store.readFile(html), null);
  assert.ok(!e.store.getMessage(m.id)?.html);
}));

test('dropFilesOf: ein Anhang, den eine andere Nachricht auch nutzt, bleibt, ein eigener wird gelöscht', () => withHub(MAIL_SPECS, async (e) => {
  const t = e.chat('ziel', 'bert@example.de|b1');
  const shared = e.att('geteilt.pdf');
  const own = e.att('eigen.pdf');
  const m1 = e.msg(t.id, { attachments: [shared, own] } as any);
  const m2 = e.msg(t.id, { attachments: [shared] } as any);
  e.store.dropFilesOf(m1);
  assert.ok(e.store.readFile(shared.fileId!));
  assert.equal(e.store.readFile(own.fileId!), null);
  // Wie Hub.delete: die erste Nachricht verliert danach ihren Anhangsverweis, erst dann ist die Datei frei
  e.store.patchMessage(m1.id, { attachments: [] });
  e.store.dropFilesOf(m2);
  assert.equal(e.store.readFile(shared.fileId!), null);
}));

test('dropFilesOf: eine Nachricht ohne HTML und ohne Anhänge wirft nicht', () => withHub(MAIL_SPECS, async (e) => {
  const t = e.chat('ziel', 'bert@example.de|b1');
  const m = e.msg(t.id, {});
  assert.doesNotThrow(() => e.store.dropFilesOf(m));
}));

test('Hub.delete nur für mich: eingegangene Mail verliert HTML und Anhänge, readFile und mailhtml-Verweis liefern nichts mehr', () => withHub(MAIL_SPECS, async (e) => {
  const t = e.chat('ziel', 'bert@example.de|b1');
  const html = e.store.storeFile(Buffer.from('<p>x</p>'));
  const a = e.att('a.pdf');
  const m = e.msg(t.id, { html, attachments: [a] } as any);
  await e.hub.delete(m.id, false);
  assert.equal(e.store.readFile(html), null);
  assert.equal(e.store.readFile(a.fileId!), null);
  const after = e.store.getMessage(m.id)!;
  assert.ok(!after.html);
  assert.equal(after.deleted, true);
  assert.deepEqual(after.attachments, []);
}));

test('Hub.delete: eine fehlgeschlagene, nie gesendete Weiterleitung verliert HTML und Dateien ebenfalls', () => withHub(MAIL_SPECS, async (e) => {
  const log = captureConsole();
  try {
    const { m, mailTarget } = mailWithThree(e);
    e.fake('ziel').failForward = smtpError();
    await (await e.hub.forwardMessage(m.id, [mailTarget.id])).done;
    const failed = e.store.listMessages(mailTarget.id)[0];
    const fileIds = failed.attachments.map((a) => a.fileId!);
    assert.equal(fileIds.length, 3);
    await e.hub.delete(failed.id, false);
    for (const id of fileIds) assert.equal(e.store.readFile(id), null);
    assert.ok(!e.store.getMessage(failed.id)?.html);
  } finally { log.restore(); }
}));

// ---------- Signatur des Kontos und Größenlimit ----------

/** Größte Anhangsgröße, die mit großzügig angesetztem Text (2000 Bytes) und ohne Signatur noch unter das Limit passt */
function sizeJustBelowLimit(name: string): number {
  const nameBytes = Buffer.byteLength(name);
  let lo = 0, hi = MAX_MAIL_ATTACHMENT_BYTES;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (conservativeMailSize([{ size: mid, nameBytes }], 2000) <= MAX_MAIL_ATTACHMENT_BYTES) lo = mid; else hi = mid - 1;
  }
  return lo;
}

function mailNearLimit(e: Env) {
  const size = sizeJustBelowLimit('gross.bin');
  assert.ok(conservativeMailSize([{ size, nameBytes: 9 }], 2000) > MAX_MAIL_ATTACHMENT_BYTES - 5000, 'der Anhang liegt nicht knapp unter dem Limit');
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { text: 'Bitte ansehen', attachments: [e.att('gross.bin', { mime: 'application/octet-stream' }, Buffer.alloc(size, 1))] });
  const t = e.chat('ziel', 'bert@example.de|b1', { peer: { id: 'bert@example.de', name: 'Bert' } });
  return { m, t, size };
}

test('forwardMessage: eine Mail knapp unter dem Limit ohne Signatur geht durch (Randfall nach oben)', () => withHub(MAIL_SPECS, async (e) => {
  const { m, t, size } = mailNearLimit(e);
  e.fake('quelle').fetchImpl = () => Buffer.alloc(size, 1);
  await (await e.hub.forwardMessage(m.id, [t.id])).done;
  assert.equal(e.fake('ziel').forwards.length, 1);
  assert.equal(e.fake('ziel').forwards[0].files[0].data.length, size);
  assert.equal(e.store.listMessages(t.id)[0].status, 'sent');
}));

test('forwardMessage: dieselbe Mail mit großer Signatur des Zielkontos ergibt 413, nichts wird geladen, gesendet oder gespeichert', () => withHub(MAIL_SPECS, async (e) => {
  const { m, t } = mailNearLimit(e);
  e.fake('ziel').signature = 'Mit freundlichen Grüßen\n' + 'S'.repeat(100_000);
  await assert.rejects(e.hub.forwardMessage(m.id, [t.id]), (err: any) => err.statusCode === 413 && err.message === 'Die Anhänge sind zusammen zu groß für eine E-Mail.');
  assert.equal(e.fake('ziel').forwards.length, 0);
  assert.equal(e.fake('quelle').fetched.length, 0);
  assert.equal(e.store.listMessages(t.id).length, 0);
  assert.equal(e.sendingLeft(), 0);
}));

test('forwardMessage: eine kurze Signatur wird mitgerechnet, aber eine kleine Mail bleibt zulässig', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { text: 'Hallo', attachments: [e.att('a.pdf')] });
  const t = e.chat('ziel', 'bert@example.de|b1', { peer: { id: 'bert@example.de', name: 'Bert' } });
  e.fake('ziel').signature = 'Max Muster';
  await (await e.hub.forwardMessage(m.id, [t.id])).done;
  assert.equal(e.fake('ziel').forwards.length, 1);
}));

test('forwardMessage: die Signatur zählt nur für Mail-Ziele; ein Messenger-Ziel bekommt den Anhang trotz großer Signatur anderer Konten', () => withHub(MAIL_SPECS, async (e) => {
  const { m, size } = mailNearLimit(e);
  e.fake('quelle').fetchImpl = () => Buffer.alloc(size, 1);
  e.fake('ziel').signature = 'S'.repeat(100_000); // nur wirksam, wenn ein Mail-Ziel dieses Kontos gewählt ist
  const sig = e.chat('signal', '+491701234567');
  await (await e.hub.forwardMessage(m.id, [sig.id])).done;
  assert.equal(e.fake('signal').files.length, 1);
}));

// ---------- hubweit höchstens 2 Mails gleichzeitig ----------

/** Alle sendForward-Aufrufe der Fakes zählen gemeinsam und halten an einem Gate, bis der Test sie öffnet */
function gateForwards(e: Env, labels: string[]) {
  const st = { active: 0, peak: 0, started: 0, gates: [] as (() => void)[] };
  for (const l of labels) {
    e.fake(l).sendForward = async () => {
      st.active++; st.started++; st.peak = Math.max(st.peak, st.active);
      await new Promise<void>((r) => st.gates.push(r));
      st.active--;
      return `fwd-${l}-${st.started}`;
    };
  }
  return st;
}
const tick = () => new Promise((r) => setImmediate(r));

test('forwardMessage: zwei verschiedene E-Mail-Konten mit je 2 und 3 Zielen senden zusammen nie mehr als 2 Mails zugleich', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { text: 'Hallo' });
  const mk = (label: string, k: string) => e.chat(label, `${k}@example.de|${k}`, { peer: { id: `${k}@example.de`, name: k } });
  const targets = [mk('quelle', 'a1x'), mk('quelle', 'a2x'), mk('ziel', 'b1x'), mk('ziel', 'b2x'), mk('ziel', 'b3x')];
  const st = gateForwards(e, ['quelle', 'ziel']);
  const r = await e.hub.forwardMessage(m.id, targets.map((c) => c.id));
  let released = 0;
  for (let guard = 0; guard < 300 && released < 5; guard++) {
    await tick();
    assert.ok(st.active <= 2, `gleichzeitig ${st.active}`);
    const g = st.gates.shift();
    if (g) { g(); released++; }
  }
  await r.done;
  assert.equal(released, 5);
  assert.equal(st.started, 5);
  assert.equal(st.peak, 2);
  for (const c of targets) assert.equal(e.store.listMessages(c.id)[0].status, 'sent');
  assert.equal(e.sendingLeft(), 0);
}));

test('forwardMessage: ein Messenger-Ziel wartet nicht auf einen vollen mailSlot', () => withHub(MAIL_SPECS, async (e) => {
  const src = e.chat('quelle', 'anna@example.de|a1');
  const m = e.msg(src.id, { text: 'Hallo' });
  const mails = ['p', 'q', 'r'].map((k) => e.chat('ziel', `${k}@example.de|${k}`, { peer: { id: `${k}@example.de`, name: k } }));
  const sig = e.chat('signal', '+491701234567');
  const st = gateForwards(e, ['ziel']);
  const r = await e.hub.forwardMessage(m.id, [...mails.map((c) => c.id), sig.id]);
  for (let i = 0; i < 20; i++) await tick();
  // Beide Plätze sind belegt, das dritte Mail-Ziel wartet, das Messenger-Ziel ist längst durch
  assert.equal(st.active, 2);
  assert.equal(st.started, 2);
  assert.equal(e.fake('signal').texts.length, 1);
  assert.equal(e.store.listMessages(sig.id)[0].status, 'sent');
  for (let guard = 0; guard < 300 && (st.started < 3 || st.gates.length > 0); guard++) { await tick(); st.gates.shift()?.(); }
  await r.done;
  assert.equal(st.started, 3);
  assert.equal(st.peak, 2);
}));

// ---------- Weiterleitung in einen Chat, der schon eine Mail hat ----------

test('forwardMessage: in einen Mail-Chat mit schon gesendeter Mail geht sendForward mit subjectPrefix „WG“; ob der Betreff geändert wird, entscheidet der Adapter', () => withHub(MAIL_SPECS, async (e) => {
  const { m, mailTarget } = mailWithThree(e);
  // Der Chat hat schon eine eigene, gesendete Mail
  e.msg(mailTarget.id, { fromMe: true, status: 'sent', text: 'Erste Mail', remoteId: 'bereits-gesendet' } as any);
  await (await e.hub.forwardMessage(m.id, [mailTarget.id])).done;
  const f = e.fake('ziel').forwards;
  assert.equal(f.length, 1);
  assert.equal(f[0].subjectPrefix, 'WG');
  assert.equal(f[0].chat, 'bert@example.de|b1');
  assert.equal(e.store.listMessages(mailTarget.id).filter((x) => x.status === 'sent').length, 2);
}));
