import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from './db.js';
import { DemoAdapter } from './adapters/demo.js';
import { Hub, type AdapterFactory, type HubEvent } from './hub.js';
import { threadKey } from './mailtext.js';
import type { Adapter, AdapterEvents, DirectTarget, Network, Recipient } from './types.js';

// Der Hub plant beim Verbinden nach 20 s einen Profilabgleich; mit Fake-Zeitgeber läuft er nicht in den Test hinein
mock.timers.enable({ apis: ['setTimeout'] });
after(() => mock.timers.reset());

// Temporäre Datenbankverzeichnisse sammeln und am Ende entfernen
const tmpDirs: string[] = [];
const mkTmp = () => { const d = mkdtempSync(join(tmpdir(), 'inbox-test-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });

/** Direkter SQL-Zugriff für Testaufbau, wo der Store keinen Setter hat (Profil, Feldersatz, kaputte Einstellung) */
function setRaw(store: Store, sql: string, ...params: unknown[]) { (store as any).q(sql).run(...params); }

const UUID = '0b0a7e0e-6a3c-4f63-9d79-1c2f7f4a9c11';
const PHONE = '+491701234567';
const WA_JID = '491701234567@s.whatsapp.net';

/** Fake-Messenger: zählt Aufrufe, verbindet sich in start() sofort, Verhalten über Felder steuerbar */
class Fake implements Adapter {
  readonly calls: Record<string, unknown[][]> = {};
  startImpl: (r: Recipient, subject?: string) => Promise<DirectTarget>;
  /** Schlüssel (Gegenüber|Betreff) der Threads dieses Fake-Kontos: id -> Betreff; simuliert die Kollisionsprüfung des echten Adapters mit 409 */
  readonly subjects = new Map<string, string>();
  gate: Promise<void> | null = null;
  constructor(readonly network: Network, private ev: AdapterEvents, private self: string, private connect: boolean) {
    this.startImpl = async (r, subject) => this.network === 'email'
      ? this.mailTarget(r.value, subject ?? '')
      : { remoteId: r.kind === 'phone' ? r.value : `u-${r.value}`, title: r.value };
  }
  private mailTarget(peer: string, subject: string): DirectTarget {
    const remoteId = threadKey(peer, subject);
    this.subjects.set(remoteId, subject);
    return { remoteId, title: subject, peer: { id: peer, name: peer.split('@')[0] } };
  }
  private rec(name: string, ...args: unknown[]) { (this.calls[name] ??= []).push(args); }
  count(name: string) { return this.calls[name]?.length ?? 0; }
  async start() { if (this.connect) this.ev.status({ state: 'connected', self: this.self }); }
  async stop() {}
  async input() {}
  async sendText(chatRemoteId: string, text: string) { this.rec('sendText', chatRemoteId, text); await this.gate; return 'sent-' + this.count('sendText'); }
  async sendFile(): Promise<string> { throw new Error('nicht benötigt'); }
  async react() {}
  async edit() {}
  async delete() {}
  async markRead() {}
  async loadHistory() {}
  async fetchAttachment(): Promise<Buffer> { return Buffer.alloc(0); }
  async logout() {}
  async startDirect(r: Recipient, opts?: { subject?: string }) { this.rec('startDirect', r, opts); return this.startImpl(r, opts?.subject); }
  async retitle(chatRemoteId: string, subject: string): Promise<DirectTarget> {
    this.rec('retitle', chatRemoteId, subject);
    const peer = chatRemoteId.split('|')[0];
    const clash = [...this.subjects.entries()].some(([id, subj]) => id !== chatRemoteId && id.split('|')[0] === peer && threadKey(peer, subj) === threadKey(peer, subject));
    if (clash) throw Object.assign(new Error('Zu diesem Betreff gibt es mit diesem Kontakt schon einen Chat.'), { statusCode: 409 });
    this.subjects.set(chatRemoteId, subject);
    // Die Chat-ID bleibt gleich, auch wenn der Betreff einen anderen Schlüssel ergibt
    return { remoteId: chatRemoteId, title: subject, peer: { id: peer, name: peer.split('@')[0] } };
  }
}

interface Spec { network: Network; label?: string; connect?: boolean }

let counter = 0;

/** Hub und Store anlegen (ohne Konten zu starten); boot() startet die Konten, stop() beendet den Hub */
function createEnv(specs: Spec[]) {
  const store = new Store(mkTmp(), randomBytes(32));
  const fakes = new Map<string, Fake>();
  const factory: AdapterFactory = ({ accountId, events }) => {
    const spec = specs.find((s) => (s.label ?? s.network) === store.getAccountRow(accountId)!.label)!;
    const f = new Fake(spec.network, events, spec.network === 'email' ? 'me@example.org' : 'self', spec.connect !== false);
    fakes.set(accountId, f);
    return f;
  };
  const hub = new Hub(store, { whatsapp: factory, signal: factory, telegram: factory, email: factory, demo: factory }, tmpdir());
  const events: HubEvent[] = [];
  hub.subscribe((e) => events.push(e));
  const ids: Record<string, string> = {};
  const boot = async () => {
    for (const s of specs) {
      const label = s.label ?? s.network;
      ids[label] = store.createAccount(s.network, label);
      if (s.network !== 'notes') await hub.startAccount(ids[label]);
    }
  };
  const fake = (label: string) => fakes.get(ids[label])!;
  const chat = (label: string, remoteId: string, extra: Record<string, unknown> = {}) => {
    const { info, ...rest } = extra;
    const c = store.upsertChat({
      accountId: ids[label], network: specs.find((s) => (s.label ?? s.network) === label)!.network, remoteId, title: remoteId, kind: 'direct', lastTs: 1, lastText: '', ...rest,
    } as any);
    // upsertChat speichert kein Profil: info wie nach einem Profilabruf direkt setzen
    if (info) setRaw(store, 'UPDATE chats SET info=? WHERE id=?', JSON.stringify(info), c.id);
    return store.getChat(c.id)!;
  };
  const msg = (chatId: string, fromMe: boolean) => store.upsertMessage({ chatId, remoteId: `r${++counter}`, senderId: fromMe ? 'me' : 'other', senderName: fromMe ? 'Ich' : 'Anna', fromMe, ts: Date.now(), text: 'hallo',
    replyToRemoteId: null, edited: false, deleted: false, attachments: [], status: fromMe ? 'sent' : 'received' });
  const own = (chatId: string) => msg(chatId, true);
  return { hub, store, ids, events, fake, chat, own, incoming: (chatId: string) => msg(chatId, false), boot, stop: () => hub.stopAll() };
}
type Env = ReturnType<typeof createEnv>;

/** Läuft fn mit einem Hub samt Fake-Konten. Die Assertions stehen im Aufrufer; stopAll läuft immer, sonst halten die Timer des Hubs den Testlauf offen */
async function withHub(specs: Spec[], fn: (e: Env) => Promise<void>) {
  const e = createEnv(specs);
  try { await e.boot(); await fn(e); }
  finally { await e.stop(); }
}

/** Fängt alle Konsolenausgaben ab (nichts erscheint im Testlauf); text() liefert alles zusammen */
function captureConsole() {
  const lines: string[] = [];
  // Nur diese Spies werden einzeln gelöst; die Timer-Mocks der Datei bleiben unberührt
  const spies = (['error', 'warn', 'log', 'info'] as const).map((m) => mock.method(console, m, (...a: unknown[]) => { lines.push(a.map(String).join(' ')); }));
  return {
    text: () => lines.join('\n'),
    /** Log kleingeschrieben durchsucht, damit auch eine andere Schreibweise des Empfängers auffiele */
    has: (needle: string) => lines.join('\n').toLowerCase().includes(needle.toLowerCase()),
    restore: () => { for (const sp of spies) sp.mock.restore(); },
  };
}

/** Nach einer Abweisung darf weder ein Chat noch ein chat-Ereignis entstanden sein */
function assertNoChat(e: Env) {
  assert.equal(e.store.listChats().length, 0);
  assert.ok(!e.events.some((ev) => ev.type === 'chat'));
}

const code = (n: number) => (e: any) => e?.statusCode === n;
const SUBJ = { subject: 'Angebot' };

// ---------- startDirect: Abweisung ----------

test('startDirect: E-Mail-Adresse über Signal wird mit 400 abgewiesen, der Adapter nicht gefragt', () => withHub([{ network: 'signal' }], async (e) => {
  await assert.rejects(e.hub.startDirect(e.ids.signal, 'anna@example.de', SUBJ), code(400));
  assert.equal(e.fake('signal').count('startDirect'), 0);
  assertNoChat(e);
}));

test('startDirect: Nummer über E-Mail wird mit 400 abgewiesen', () => withHub([{ network: 'email' }], async (e) => {
  await assert.rejects(e.hub.startDirect(e.ids.email, PHONE, SUBJ), code(400));
  assert.equal(e.fake('email').count('startDirect'), 0);
  assertNoChat(e);
}));

test('startDirect: @Name über WhatsApp wird mit 400 abgewiesen', () => withHub([{ network: 'whatsapp' }], async (e) => {
  await assert.rejects(e.hub.startDirect(e.ids.whatsapp, '@max_m'), code(400));
  assert.equal(e.fake('whatsapp').count('startDirect'), 0);
  assertNoChat(e);
}));

test('startDirect: ungültiger Empfänger wird mit 400 abgewiesen', () => withHub([{ network: 'signal' }], async (e) => {
  await assert.rejects(e.hub.startDirect(e.ids.signal, '12'), code(400));
  await assert.rejects(e.hub.startDirect(e.ids.signal, 42), code(400));
  assert.equal(e.fake('signal').count('startDirect'), 0);
  assertNoChat(e);
}));

test('startDirect: unbekanntes Konto ergibt 404', () => withHub([{ network: 'signal' }], async (e) => {
  await assert.rejects(e.hub.startDirect('gibtsnicht', PHONE), code(404));
  assertNoChat(e);
}));

test('startDirect: nicht verbundenes Konto ergibt 409, der Adapter wird nicht gefragt', () => withHub([{ network: 'signal', connect: false }], async (e) => {
  await assert.rejects(e.hub.startDirect(e.ids.signal, PHONE), code(409));
  assert.equal(e.fake('signal').count('startDirect'), 0);
  assertNoChat(e);
}));

test('startDirect: E-Mail ohne Betreff ergibt 400', () => withHub([{ network: 'email' }], async (e) => {
  await assert.rejects(e.hub.startDirect(e.ids.email, 'anna@example.de'), code(400));
  await assert.rejects(e.hub.startDirect(e.ids.email, 'anna@example.de', { subject: '   ' }), code(400));
  await assert.rejects(e.hub.startDirect(e.ids.email, 'anna@example.de', { subject: 'Re:' }), code(400));
  assert.equal(e.fake('email').count('startDirect'), 0);
  assertNoChat(e);
}));

test('startDirect: E-Mail an die eigene Adresse ergibt 400', () => withHub([{ network: 'email' }], async (e) => {
  await assert.rejects(e.hub.startDirect(e.ids.email, 'ME@Example.ORG', SUBJ), code(400));
  assert.equal(e.fake('email').count('startDirect'), 0);
  assertNoChat(e);
}));

test('startDirect: Notizen-Konto nimmt keinen Empfänger an', () => withHub([{ network: 'notes' }], async (e) => {
  // Das Konto wird nicht gestartet: der Netz-Abgleich greift vor der Verbindungsprüfung
  await assert.rejects(e.hub.startDirect(e.ids.notes, PHONE), code(400));
  assertNoChat(e);
}));

// ---------- startDirect: Fehler des Adapters ----------

test('startDirect: Adapterfehler mit Status 422 wird unverändert durchgereicht', () => withHub([{ network: 'signal' }], async (e) => {
  e.fake('signal').startImpl = async () => { throw Object.assign(new Error('Nicht registriert'), { statusCode: 422 }); };
  await assert.rejects(e.hub.startDirect(e.ids.signal, PHONE), (err: any) => err.statusCode === 422 && err.message === 'Nicht registriert');
  assertNoChat(e);
}));

test('startDirect: Adapterfehler ohne Status wird 502, die Meldung enthält den Empfänger nicht', () => withHub([{ network: 'signal' }], async (e) => {
  const errors = mock.method(console, 'error', () => {});
  try {
    e.fake('signal').startImpl = async () => { throw new Error(`Fehler bei ${PHONE}`); };
    await assert.rejects(e.hub.startDirect(e.ids.signal, PHONE), (err: any) => {
      assert.equal(err.statusCode, 502);
      assert.ok(!err.message.includes('1701234567'));
      return true;
    });
    // Auch das Log darf die Nummer nicht enthalten
    assert.ok(!errors.mock.calls.some((c) => c.arguments.join(' ').includes('1701234567')));
  } finally { errors.mock.restore(); }
  assertNoChat(e);
}));

// ---------- startDirect: Erfolg ----------

test('startDirect: Erfolg legt den Chat mit der Chat-ID Konto:remoteId an und meldet ihn', () => withHub([{ network: 'signal' }], async (e) => {
  const chat = await e.hub.startDirect(e.ids.signal, '+49 170 1234567');
  assert.equal(chat.id, `${e.ids.signal}:${PHONE}`);
  assert.equal(e.store.getChat(chat.id)?.kind, 'direct');
  assert.ok(e.events.some((ev) => ev.type === 'chat' && ev.chat.id === chat.id));
  assert.deepEqual(e.fake('signal').calls.startDirect[0][0], { kind: 'phone', value: PHONE });
}));

test('startDirect: bei E-Mail ist peer gesetzt und der Betreff steht im Titel', () => withHub([{ network: 'email' }], async (e) => {
  const chat = await e.hub.startDirect(e.ids.email, 'Anna@Example.DE', { subject: 'Re: Angebot' });
  assert.equal(chat.id, `${e.ids.email}:${threadKey('anna@example.de', 'Angebot')}`);
  assert.deepEqual(chat.peer, { id: 'anna@example.de', name: 'anna' });
  assert.equal(chat.title, 'Angebot');
  assert.deepEqual(e.fake('email').calls.startDirect[0][1], { subject: 'Angebot' });
}));

test('startDirect: zweiter Aufruf legt keinen Doppel-Chat an', () => withHub([{ network: 'signal' }], async (e) => {
  const a = await e.hub.startDirect(e.ids.signal, PHONE);
  const b = await e.hub.startDirect(e.ids.signal, PHONE);
  assert.equal(b.id, a.id);
  assert.equal(e.store.listChats().length, 1);
}));

test('startDirect: vorhandener Chat mit der Nummer als ID wird gefunden, wenn der Messenger eine UUID liefert', () => withHub([{ network: 'signal' }], async (e) => {
  const existing = e.chat('signal', PHONE);
  e.fake('signal').startImpl = async () => ({ remoteId: UUID, title: 'Anna' });
  const chat = await e.hub.startDirect(e.ids.signal, '+49 170 1234567');
  assert.equal(chat.id, existing.id);
  assert.equal(e.store.listChats().length, 1);
  assert.equal(e.store.getChat(`${e.ids.signal}:${UUID}`), null);
}));

test('startDirect: Abgleich über info.phone eines vorhandenen Chats mit UUID', () => withHub([{ network: 'signal' }], async (e) => {
  const existing = e.chat('signal', UUID, { info: { phone: PHONE } });
  e.fake('signal').startImpl = async () => ({ remoteId: 'u-andere', title: 'Anna' });
  const chat = await e.hub.startDirect(e.ids.signal, PHONE);
  assert.equal(chat.id, existing.id);
  assert.equal(e.store.listChats().length, 1);
  assert.equal(e.store.getChat(`${e.ids.signal}:u-andere`), null);
}));

test('startDirect: Chat mit anderer Nummer wird nicht verwechselt', () => withHub([{ network: 'signal' }], async (e) => {
  e.chat('signal', '+4915112345678');
  e.fake('signal').startImpl = async () => ({ remoteId: UUID, title: 'Anna' });
  const chat = await e.hub.startDirect(e.ids.signal, PHONE);
  assert.equal(chat.id, `${e.ids.signal}:${UUID}`);
  assert.equal(e.store.listChats().length, 2);
}));

// ---------- sendFrom ----------

test('sendFrom: WhatsApp-Chat über Signal legt einen neuen Chat an, verknüpft beide und setzt sendVia', () => withHub([{ network: 'whatsapp' }, { network: 'signal' }], async (e) => {
  const wa = e.chat('whatsapp', WA_JID);
  e.fake('signal').startImpl = async () => ({ remoteId: UUID, title: 'Anna' });
  const out = await e.hub.sendFrom(wa.id, e.ids.signal);
  const sigId = `${e.ids.signal}:${UUID}`;
  assert.deepEqual(e.fake('signal').calls.startDirect[0][0], { kind: 'phone', value: PHONE });
  assert.deepEqual(out.map((c) => c.id).sort(), [wa.id, sigId].sort());
  const a = e.store.getChat(wa.id)!, b = e.store.getChat(sigId)!;
  assert.ok(a.link);
  assert.equal(a.link, b.link);
  assert.equal(a.sendVia, sigId);
  assert.equal(b.sendVia, sigId);
}));

test('sendFrom: bereits verknüpfter Chat auf dem Zielkonto setzt nur sendVia, der Adapter wird nicht gefragt', () => withHub([{ network: 'whatsapp' }, { network: 'signal' }], async (e) => {
  const wa = e.chat('whatsapp', WA_JID);
  const sig = e.chat('signal', UUID);
  e.hub.linkChats(wa.id, sig.id);
  await e.hub.sendFrom(wa.id, e.ids.signal);
  assert.equal(e.fake('signal').count('startDirect'), 0);
  assert.equal(e.store.getChat(wa.id)!.sendVia, sig.id);
  assert.equal(e.store.getChat(sig.id)!.sendVia, sig.id);
}));

test('sendFrom: vorhandener, noch nicht verknüpfter Chat auf dem Zielkonto wird verknüpft statt neu angelegt', () => withHub([{ network: 'whatsapp' }, { network: 'signal' }], async (e) => {
  const wa = e.chat('whatsapp', WA_JID);
  const sig = e.chat('signal', UUID);
  // Ohne Verknüpfung gehören die beiden nicht zusammen: der Chat auf dem Zielkonto wird aus der Nummer gesucht
  e.fake('signal').startImpl = async () => ({ remoteId: UUID, title: 'Anna' });
  await e.hub.sendFrom(wa.id, e.ids.signal);
  assert.equal(e.store.getChat(wa.id)!.link, e.store.getChat(sig.id)!.link);
  assert.equal(e.store.listChats().filter((c) => c.accountId === e.ids.signal).length, 1);
}));

test('sendFrom: @lid ohne bekannte Nummer ergibt 422 und der Adapter wird nicht gefragt', () => withHub([{ network: 'whatsapp' }, { network: 'signal' }], async (e) => {
  const wa = e.chat('whatsapp', '123456789012345@lid');
  await assert.rejects(e.hub.sendFrom(wa.id, e.ids.signal), code(422));
  assert.equal(e.fake('signal').count('startDirect'), 0);
}));

test('sendFrom: Gruppe ergibt 400', () => withHub([{ network: 'whatsapp' }, { network: 'signal' }], async (e) => {
  const g = e.chat('whatsapp', '120363@g.us', { kind: 'group' });
  await assert.rejects(e.hub.sendFrom(g.id, e.ids.signal), code(400));
  assert.equal(e.fake('signal').count('startDirect'), 0);
}));

test('sendFrom: Notizen-Konto und unbekanntes Konto ergeben 404', () => withHub([{ network: 'whatsapp' }, { network: 'notes' }], async (e) => {
  const wa = e.chat('whatsapp', WA_JID);
  await assert.rejects(e.hub.sendFrom(wa.id, e.ids.notes), code(404));
  await assert.rejects(e.hub.sendFrom(wa.id, 'gibtsnicht'), code(404));
}));

test('sendFrom: von einem E-Mail-Chat über WhatsApp ohne bekannte Nummer ergibt 422', () => withHub([{ network: 'email' }, { network: 'whatsapp' }], async (e) => {
  const mail = e.chat('email', threadKey('anna@example.de', 'Angebot'), { peer: { id: 'anna@example.de', name: 'Anna' } });
  await assert.rejects(e.hub.sendFrom(mail.id, e.ids.whatsapp), code(422));
}));

// ---------- senderOptions ----------

test('senderOptions: ohne Notizen, connected und to/needsSubject stimmen', () => withHub([
  { network: 'whatsapp' }, { network: 'signal', connect: false }, { network: 'email', label: 'mail1' }, { network: 'email', label: 'mail2' }, { network: 'notes' },
], async (e) => {
  const wa = e.chat('whatsapp', WA_JID, { lastTs: 5 });
  const mail = e.chat('mail1', threadKey('anna@example.de', 'Angebot'), { title: 'Angebot', peer: { id: 'anna@example.de', name: 'Anna' }, lastTs: 9 });
  e.hub.linkChats(wa.id, mail.id);
  // Ein verknüpfter Chat im Notizen-Konto: ohne die Auslassung käme dafür eine Option
  const note = e.chat('notes', 'self');
  e.hub.linkChats(wa.id, note.id);
  const { options, subject } = e.hub.senderOptions(wa.id);
  const by = (acc: string) => options.find((o) => o.accountId === e.ids[acc]);
  assert.ok(e.store.getChat(note.id)!.link);
  assert.equal(by('notes'), undefined);
  assert.ok(options.every((o) => o.network !== 'notes'));
  assert.equal(by('whatsapp')?.chatId, wa.id);
  assert.equal(by('whatsapp')?.connected, true);
  assert.deepEqual([by('signal')?.to, by('signal')?.connected, by('signal')?.needsSubject], [PHONE, false, false]);
  assert.equal(by('mail1')?.chatId, mail.id);
  assert.deepEqual([by('mail2')?.to, by('mail2')?.needsSubject, by('mail2')?.connected], ['anna@example.de', true, true]);
  assert.equal(subject, 'Angebot');
}));

test('senderOptions: Konten, zu denen keine Adresse bekannt ist, fehlen; ohne E-Mail-Chat ist der Betreff leer', () => withHub([{ network: 'whatsapp' }, { network: 'email' }, { network: 'telegram' }], async (e) => {
  const wa = e.chat('whatsapp', '123456789012345@lid');
  const { options, subject } = e.hub.senderOptions(wa.id);
  assert.deepEqual(options.map((o) => o.accountId), [e.ids.whatsapp]);
  assert.equal(subject, '');
}));

test('senderOptions: Gruppe ergibt 400', () => withHub([{ network: 'whatsapp' }], async (e) => {
  const g = e.chat('whatsapp', '120363@g.us', { kind: 'group' });
  assert.throws(() => e.hub.senderOptions(g.id), code(400));
}));

// ---------- renameSubject ----------

const MAIL = [{ network: 'email' as const }];
const OTHER = [{ network: 'email' as const }, { network: 'signal' as const }];
const mailChat = (e: Env, subject = 'Alt') => e.hub.startDirect(e.ids.email, 'anna@example.de', { subject });

test('renameSubject: vor dem ersten Senden bleibt die Chat-ID gleich, der Titel ändert sich, es kommt ein chat-Ereignis und kein chat_removed', () => withHub(OTHER, async (e) => {
  const old = await mailChat(e);
  e.events.length = 0;

  const out = await e.hub.renameSubject(old.id, 'Neu');

  assert.equal(out.id, old.id);
  assert.equal(out.title, 'Neu');
  assert.equal(e.store.getChat(old.id)!.title, 'Neu');
  assert.equal(e.store.listChats().length, 1);
  assert.deepEqual(e.fake('email').calls.retitle, [[old.remoteId, 'Neu']]);
  assert.ok(e.events.some((ev) => ev.type === 'chat' && ev.chat.id === old.id && ev.chat.title === 'Neu'));
  assert.ok(!e.events.some((ev) => ev.type === 'chat_removed'));
  assert.ok(!e.events.some((ev) => ev.type === 'planned'));
}));

test('renameSubject: Entwurf, Verknüpfung, sendVia, Anheften und Peer bleiben am selben Chat unverändert', () => withHub(OTHER, async (e) => {
  const old = await mailChat(e);
  const sig = e.chat('signal', UUID);
  e.hub.linkChats(old.id, sig.id);
  e.store.setSendVia(e.store.getChat(old.id)!.link!, old.id);
  e.store.setDraft(old.id, 'Entwurf', 1234);
  e.store.setPinned(old.id, true);
  const link = e.store.getChat(old.id)!.link;

  const out = await e.hub.renameSubject(old.id, 'Neu');

  assert.equal(out.draft, 'Entwurf');
  assert.equal(out.draftTs, 1234);
  assert.equal(out.pinned, true);
  assert.equal(out.link, link);
  assert.equal(out.sendVia, old.id);
  assert.equal(e.store.getChat(sig.id)!.sendVia, old.id);
  assert.deepEqual(out.peer, { id: 'anna@example.de', name: 'anna' });
}));

test('renameSubject: Einstellungen des Chats (Alias, Notiz, Stumm, Archiv, Übersetzung) bleiben erhalten', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  setRaw(e.store, `UPDATE chats SET muted=1, alias='Al', note='Notiz', archived=1, translate=? WHERE id=?`, '{"on":true,"lang":"en"}', old.id);
  const out = await e.hub.renameSubject(old.id, 'Neu');
  assert.equal(out.muted, true);
  assert.equal(out.alias, 'Al');
  assert.equal(out.note, 'Notiz');
  assert.equal(out.archived, true);
  assert.deepEqual(out.translate, { on: true, lang: 'en' });
}));

test('renameSubject: geplante Sendungen bleiben unverändert und es kommt kein planned-Ereignis', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  e.store.setSetting('planned', [{ chatId: old.id, at: 2 }, { chatId: 'anderer', at: 1 }]);
  e.events.length = 0;
  await e.hub.renameSubject(old.id, 'Neu');
  assert.deepEqual(e.store.getSetting<{ chatId: string }[]>('planned', []).map((p) => p.chatId), [old.id, 'anderer']);
  assert.ok(!e.events.some((ev) => ev.type === 'planned'));
}));

test('renameSubject: gleicher Betreff nach der Normalisierung ändert nur den Titel', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  e.events.length = 0;
  const out = await e.hub.renameSubject(old.id, 'Re: ALT');
  assert.equal(out.id, old.id);
  assert.equal(out.title, 'ALT');
  assert.equal(e.store.getChat(old.id)!.title, 'ALT');
  assert.ok(!e.events.some((ev) => ev.type === 'chat_removed'));
}));

test('renameSubject: mehrfaches Umbenennen behält die Chat-ID und den zuletzt gesetzten Titel', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  await e.hub.renameSubject(old.id, 'Eins');
  const out = await e.hub.renameSubject(old.id, 'Zwei');
  assert.equal(out.id, old.id);
  assert.equal(out.title, 'Zwei');
  assert.equal(e.store.listChats().length, 1);
}));

test('renameSubject: liefert der Adapter eine abweichende remoteId, kommt 500, der Chat bleibt unverändert und es gibt kein Ereignis', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  e.store.setDraft(old.id, 'Entwurf', 1);
  const log = captureConsole();
  e.fake('email').retitle = async (_id, subject) => ({ remoteId: threadKey('anna@example.de', subject), title: subject, peer: { id: 'anna@example.de', name: 'anna' } });
  e.events.length = 0;
  try {
    await assert.rejects(e.hub.renameSubject(old.id, 'Neu'), code(500));
  } finally { log.restore(); }
  const kept = e.store.getChat(old.id)!;
  assert.equal(kept.title, 'Alt');
  assert.equal(kept.draft, 'Entwurf');
  assert.equal(e.store.listChats().length, 1);
  assert.equal(e.events.length, 0);
}));

test('renameSubject: Chat mit Nachricht ergibt 409 und der Adapter wird nicht gefragt', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  e.own(old.id);
  await assert.rejects(e.hub.renameSubject(old.id, 'Neu'), code(409));
  assert.equal(e.fake('email').count('retitle'), 0);
  assert.ok(e.store.getChat(old.id));
}));

test('renameSubject: Kollision im Adapter ergibt 409, beide Chats, Titel und Entwurf bleiben, kein Ereignis', () => withHub(MAIL, async (e) => {
  const a = await mailChat(e, 'A');
  const b = await mailChat(e, 'B');
  e.store.setDraft(b.id, 'Entwurf B', Date.now());
  e.events.length = 0;
  await assert.rejects(e.hub.renameSubject(b.id, 'a'), code(409));
  assert.equal(e.store.getChat(a.id)!.title, 'A');
  assert.equal(e.store.getChat(b.id)!.title, 'B');
  assert.equal(e.store.getChat(b.id)!.draft, 'Entwurf B');
  assert.equal(e.store.listChats().length, 2);
  assert.equal(e.events.length, 0);
}));

test('renameSubject: leerer Betreff ergibt 400', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  await assert.rejects(e.hub.renameSubject(old.id, '  '), code(400));
  await assert.rejects(e.hub.renameSubject(old.id, 'Re:'), code(400));
  assert.equal(e.fake('email').count('retitle'), 0);
}));

test('renameSubject: kein E-Mail-Chat ergibt 400', () => withHub(OTHER, async (e) => {
  const sig = e.chat('signal', UUID);
  await assert.rejects(e.hub.renameSubject(sig.id, 'Neu'), code(400));
}));

test('renameSubject: unbekannter Chat ergibt 404', () => withHub(MAIL, async (e) => {
  await assert.rejects(e.hub.renameSubject('x:y', 'Neu'), code(404));
}));

test('renameSubject: nicht verbundenes Konto ergibt 409', () => withHub([{ network: 'email', connect: false }], async (e) => {
  const c = e.chat('email', threadKey('anna@example.de', 'Alt'), { peer: { id: 'anna@example.de', name: 'Anna' } });
  await assert.rejects(e.hub.renameSubject(c.id, 'Neu'), code(409));
}));

test('renameSubject: Adapterfehler 409 (schon gesendet) wird durchgereicht', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  e.fake('email').retitle = async () => { throw Object.assign(new Error('schon gesendet'), { statusCode: 409 }); };
  await assert.rejects(e.hub.renameSubject(old.id, 'Neu'), code(409));
  assert.ok(e.store.getChat(old.id));
}));

test('renameSubject: solange eine Sendung läuft ergibt 409, danach geht es wieder', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  let release!: () => void;
  const running = e.hub.hold(old.id, () => new Promise<void>((res) => { release = res; }));
  await assert.rejects(e.hub.renameSubject(old.id, 'Neu'), code(409));
  assert.equal(e.fake('email').count('retitle'), 0);
  release();
  await running;
  assert.equal((await e.hub.renameSubject(old.id, 'Neu')).title, 'Neu');
}));

test('renameSubject: nach einer Exception in der Sendung wird die Sperre freigegeben', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  await assert.rejects(e.hub.hold(old.id, async () => { throw new Error('kaputt'); }), /kaputt/);
  assert.equal((await e.hub.renameSubject(old.id, 'Neu')).title, 'Neu');
}));

test('renameSubject: verschachteltes Halten gibt erst nach dem äußeren Ende frei', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  await e.hub.hold(old.id, async () => {
    await e.hub.hold(old.id, async () => {});
    await assert.rejects(e.hub.renameSubject(old.id, 'Neu'), code(409));
  });
  assert.equal((await e.hub.renameSubject(old.id, 'Neu')).title, 'Neu');
}));

test('renameSubject: eine laufende sendText-Sendung sperrt über den Zähler, auch ohne Nachricht im Chat', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  const log = captureConsole();
  let release!: () => void;
  e.fake('email').gate = new Promise<void>((res) => { release = res; });
  const sending = e.hub.sendText(old.id, 'Hallo');
  try {
    // Die Blase der laufenden Sendung entfernen: ab jetzt kann nur noch der Zähler das Umbenennen sperren
    const pending = e.events.find((ev) => ev.type === 'message');
    assert.ok(pending && pending.type === 'message');
    e.store.purgeMessage(pending.message.id);
    assert.equal(e.store.oldestMessage(old.id), null);
    await assert.rejects(e.hub.renameSubject(old.id, 'Neu'), code(409));
    assert.equal(e.fake('email').count('retitle'), 0);
  } finally { release(); await sending.catch(() => {}); log.restore(); }
  assert.equal((await e.hub.renameSubject(old.id, 'Neu')).title, 'Neu');
}));

// ---------- renameSubject: Wettläufe während retitle ----------

/** retitle des Fake-E-Mail-Kontos: erst normal arbeiten, dann während des „Netzwerkaufrufs“ etwas geschehen lassen */
const afterRetitle = (e: Env, hook: () => void) => {
  const f = e.fake('email');
  const orig = f.retitle.bind(f);
  f.retitle = async (id, s) => { const r = await orig(id, s); hook(); return r; };
};

test('renameSubject: Nachricht während retitle ergibt 409, der Titel wird nachgezogen (ein chat-Ereignis), der aktuelle Stand des Chats (peer, Entwurf, lastText) wird nicht durch einen veralteten ersetzt', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  e.store.setDraft(old.id, 'Entwurf', Date.now());
  const f = e.fake('email');
  // Der Adapter liefert kein peer: der Hub muss das peer des aktuellen Chats nehmen, nicht das aus dem Snapshot vor dem Netzwerkaufruf
  f.retitle = async (id, subject) => {
    e.own(old.id);
    e.store.upsertChat({ accountId: e.ids.email, network: 'email', remoteId: old.remoteId, title: 'Alt', kind: 'direct', lastTs: 1, lastText: '', peer: { id: 'anna@example.de', name: 'Anna Berger' } });
    return { remoteId: id, title: subject };
  };
  e.events.length = 0;
  await assert.rejects(e.hub.renameSubject(old.id, 'Neu'), code(409));
  const after = e.store.getChat(old.id)!;
  assert.equal(after.draft, 'Entwurf');
  assert.equal(after.title, 'Neu');
  assert.deepEqual(after.peer, { id: 'anna@example.de', name: 'Anna Berger' });
  const chatEvents = e.events.filter((ev) => ev.type === 'chat');
  assert.equal(chatEvents.length, 1);
  assert.equal((chatEvents[0] as any).chat.title, 'Neu');
  assert.deepEqual((chatEvents[0] as any).chat.peer, { id: 'anna@example.de', name: 'Anna Berger' });
}));

test('renameSubject: liefert der Adapter kein peer, bleibt das peer des Chats erhalten', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  e.fake('email').retitle = async (id, subject) => ({ remoteId: id, title: subject });
  const out = await e.hub.renameSubject(old.id, 'Neu');
  assert.equal(out.title, 'Neu');
  assert.deepEqual(out.peer, { id: 'anna@example.de', name: 'anna' });
}));

test('renameSubject: Chat, der während retitle gelöscht wird, ergibt 404 und der Chat wird nicht wieder angelegt', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  afterRetitle(e, () => { e.store.deleteChat(old.id); });
  e.events.length = 0;
  await assert.rejects(e.hub.renameSubject(old.id, 'Neu'), code(404));
  assert.equal(e.store.listChats().length, 0);
  assert.ok(!e.events.some((ev) => ev.type === 'chat'));
}));

test('renameSubject: Reservierung, die während retitle genommen wird, ergibt 409, der Titel wird trotzdem nachgezogen (ein chat-Ereignis), der Entwurf bleibt', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  e.store.setDraft(old.id, 'Entwurf', Date.now());
  let release: (() => void) | undefined;
  let held: Promise<void> | undefined;
  afterRetitle(e, () => { held = e.hub.hold(old.id, () => new Promise<void>((res) => { release = res; })); });
  e.events.length = 0;
  try {
    await assert.rejects(e.hub.renameSubject(old.id, 'Neu'), code(409));
    assert.equal(e.store.getChat(old.id)!.title, 'Neu');
    assert.equal(e.store.getChat(old.id)!.draft, 'Entwurf');
    const chatEvents = e.events.filter((ev) => ev.type === 'chat');
    assert.equal(chatEvents.length, 1);
    assert.equal((chatEvents[0] as any).chat.title, 'Neu');
  } finally { release?.(); await held; }
}));

test('renameSubject: eingehende Nachricht sperrt das Umbenennen mit 409', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  e.incoming(old.id);
  await assert.rejects(e.hub.renameSubject(old.id, 'Neu'), code(409));
  assert.equal(e.fake('email').count('retitle'), 0);
}));

// ---------- Kopfzeilen-Einschleusung über den Hub ----------

const CRLF_SUBJECT = 'Hi\r\nBcc: x@y.de';

test('startDirect: Betreff mit CR/LF erreicht den Adapter bereinigt', () => withHub([{ network: 'email' }], async (e) => {
  await e.hub.startDirect(e.ids.email, 'anna@example.de', { subject: CRLF_SUBJECT });
  const seen = (e.fake('email').calls.startDirect[0][1] as { subject: string }).subject;
  assert.equal(seen, 'Hi Bcc: x@y.de');
  assert.doesNotMatch(seen, /[\r\n]/);
}));

test('renameSubject: Betreff mit CR/LF erreicht den Adapter bereinigt', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  const out = await e.hub.renameSubject(old.id, CRLF_SUBJECT);
  const seen = e.fake('email').calls.retitle[0][1] as string;
  assert.equal(seen, 'Hi Bcc: x@y.de');
  assert.equal(out.title, 'Hi Bcc: x@y.de');
}));

// ---------- adapterError: Grenzen des Statuscodes ----------

// Tatsächliches Verhalten (hub.ts, adapterError): nur ganzzahlige Codes von 400 bis 599 werden durchgereicht, alles andere wird 502
for (const [statusCode, expected] of [[200, 502], [399, 502], [400, 400], [429, 429], [599, 599], [600, 502], ['422', 502], [422.5, 502], [NaN, 502]] as [unknown, number][]) {
  test(`startDirect: Adapterfehler mit statusCode ${String(statusCode)} ergibt ${expected}`, () => withHub([{ network: 'signal' }], async (e) => {
    const log = captureConsole();
    try {
      e.fake('signal').startImpl = async () => { throw Object.assign(new Error('Fehler'), { statusCode }); };
      await assert.rejects(e.hub.startDirect(e.ids.signal, PHONE), code(expected));
    } finally { log.restore(); }
  }));
}

// ---------- Logging ohne Empfänger ----------

const RECIPIENTS = [
  { net: 'signal' as const, raw: '+491701234567', to: '+49 170 1234567', subject: undefined },
  { net: 'email' as const, raw: 'anna@example.de', to: 'Anna@Example.de', subject: 'Angebot' },
  { net: 'telegram' as const, raw: '@max_m', to: '@max_m', subject: undefined },
];
/** Fehler, in dem der Empfänger in Meldung, name, code und errorMessage steckt */
const leaky = (raw: string) => Object.assign(new Error(`Fehler bei ${raw}`), { name: raw, code: raw, errorMessage: raw });

for (const c of RECIPIENTS) {
  test(`Log: startDirect (${c.net}) schreibt den Empfänger weder in die Meldung noch ins Log`, () => withHub([{ network: c.net }], async (e) => {
    const log = captureConsole();
    try {
      e.fake(c.net).startImpl = async () => { throw leaky(c.raw); };
      await assert.rejects(e.hub.startDirect(e.ids[c.net], c.to, { subject: c.subject }), (err: any) => err.statusCode === 502 && !err.message.includes(c.raw));
      assert.match(log.text(), new RegExp(`\\[${c.net}\\]`));
      assert.ok(!log.has(c.raw), log.text());
    } finally { log.restore(); }
  }));
}

test('Log: renameSubject schreibt den Empfänger nicht ins Log', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  const log = captureConsole();
  try {
    e.fake('email').retitle = async () => { throw leaky('anna@example.de'); };
    await assert.rejects(e.hub.renameSubject(old.id, 'Neu'), (err: any) => err.statusCode === 502 && !err.message.includes('anna@example.de'));
    assert.match(log.text(), /\[email\]/);
    assert.ok(!log.has('anna@example.de'), log.text());
  } finally { log.restore(); }
}));

test('Log: sendFrom schreibt die Nummer nicht ins Log', () => withHub([{ network: 'whatsapp' }, { network: 'signal' }], async (e) => {
  const wa = e.chat('whatsapp', WA_JID);
  const log = captureConsole();
  try {
    e.fake('signal').startImpl = async () => { throw leaky(PHONE); };
    await assert.rejects(e.hub.sendFrom(wa.id, e.ids.signal), code(502));
    assert.match(log.text(), /\[signal\]/);
    assert.ok(!log.has(PHONE), log.text());
  } finally { log.restore(); }
}));

test('Log: sendFrom zu E-Mail schreibt die Adresse nicht ins Log', () => withHub([{ network: 'signal' }, { network: 'email', label: 'mail1' }, { network: 'email', label: 'mail2' }], async (e) => {
  const sig = e.chat('signal', UUID);
  const mail = e.chat('mail1', threadKey('anna@example.de', 'Angebot'), { peer: { id: 'anna@example.de', name: 'Anna' } });
  e.hub.linkChats(sig.id, mail.id);
  const log = captureConsole();
  try {
    e.fake('mail2').startImpl = async () => { throw leaky('anna@example.de'); };
    await assert.rejects(e.hub.sendFrom(sig.id, e.ids.mail2, 'Neu'), code(502));
    assert.match(log.text(), /\[email\]/);
    assert.ok(!log.has('anna@example.de'), log.text());
  } finally { log.restore(); }
}));

test('Log: harmlose Kennungen (name, code, errorMessage) stehen im Log, damit sich Fehler diagnostizieren lassen', () => withHub([{ network: 'signal' }], async (e) => {
  const log = captureConsole();
  try {
    e.fake('signal').startImpl = async () => { throw Object.assign(new Error('x'), { name: 'FloodWaitError', code: 'ECONNRESET', errorMessage: 'FLOOD_WAIT_X' }); };
    await assert.rejects(e.hub.startDirect(e.ids.signal, PHONE), code(502));
    for (const part of ['FloodWaitError', 'ECONNRESET', 'FLOOD_WAIT_X']) assert.ok(log.text().includes(part), part);
  } finally { log.restore(); }
}));

// ---------- startDirect: Abgleich über die Nummer nur im eigenen Konto ----------

test('startDirect: Chat eines anderen Kontos mit derselben Nummer wird nicht als vorhandener Chat genommen', () => withHub([{ network: 'signal', label: 'sig1' }, { network: 'signal', label: 'sig2' }], async (e) => {
  const other = e.chat('sig1', PHONE);
  e.fake('sig2').startImpl = async () => ({ remoteId: UUID, title: 'Anna' });
  const chat = await e.hub.startDirect(e.ids.sig2, PHONE);
  assert.equal(chat.accountId, e.ids.sig2);
  assert.notEqual(chat.id, other.id);
  assert.equal(e.store.listChats().length, 2);
}));

// ---------- eigene Adresse in gemischter Schreibweise ----------

test('startDirect: eigene Adresse in gemischter Schreibweise wird abgelehnt', () => withHub([{ network: 'email' }], async (e) => {
  await assert.rejects(e.hub.startDirect(e.ids.email, 'mE@exAmple.ORG', SUBJ), code(400));
  assert.equal(e.fake('email').count('startDirect'), 0);
  assertNoChat(e);
}));

// ---------- sendFrom zu E-Mail und Telegram ----------

const MIXED: Spec[] = [{ network: 'signal' }, { network: 'email', label: 'mail1' }, { network: 'email', label: 'mail2' }];
/** Signal-Chat und E-Mail-Chat desselben Kontakts, verknüpft */
function linkedContact(e: Env) {
  const sig = e.chat('signal', UUID, { info: { phone: PHONE } });
  const mail = e.chat('mail1', threadKey('anna@example.de', 'Angebot'), { title: 'Angebot', peer: { id: 'anna@example.de', name: 'Anna' } });
  e.hub.linkChats(sig.id, mail.id);
  return { sig, mail };
}

test('sendFrom: zu E-Mail mit Betreff legt einen neuen Mail-Chat an, verknüpft ihn und setzt sendVia', () => withHub(MIXED, async (e) => {
  const { sig } = linkedContact(e);
  const out = await e.hub.sendFrom(sig.id, e.ids.mail2, 'Neu');
  const newId = `${e.ids.mail2}:${threadKey('anna@example.de', 'Neu')}`;
  assert.ok(out.some((c) => c.id === newId));
  const created = e.store.getChat(newId)!;
  assert.equal(created.link, e.store.getChat(sig.id)!.link);
  assert.equal(created.sendVia, newId);
  assert.equal(e.store.getChat(sig.id)!.sendVia, newId);
  assert.deepEqual(created.peer, { id: 'anna@example.de', name: 'anna' });
}));

test('sendFrom: zu E-Mail ohne Betreff ergibt 400 und legt nichts an', () => withHub(MIXED, async (e) => {
  const { sig } = linkedContact(e);
  await assert.rejects(e.hub.sendFrom(sig.id, e.ids.mail2), code(400));
  assert.equal(e.fake('mail2').count('startDirect'), 0);
  assert.equal(e.store.listChats().filter((c) => c.accountId === e.ids.mail2).length, 0);
}));

test('sendFrom: Zielkonto nicht verbunden ergibt 409 und legt nichts an', () => withHub([{ network: 'signal' }, { network: 'email', label: 'mail1' }, { network: 'email', label: 'mail2', connect: false }], async (e) => {
  const { sig } = linkedContact(e);
  await assert.rejects(e.hub.sendFrom(sig.id, e.ids.mail2, 'Neu'), code(409));
  assert.equal(e.store.listChats().filter((c) => c.accountId === e.ids.mail2).length, 0);
}));

test('sendFrom: das eigene Konto ohne Verknüpfung liefert nur den Chat, ohne den Adapter zu fragen', () => withHub([{ network: 'signal' }], async (e) => {
  const sig = e.chat('signal', UUID);
  const out = await e.hub.sendFrom(sig.id, e.ids.signal);
  assert.deepEqual(out.map((c) => c.id), [sig.id]);
  assert.equal(e.fake('signal').count('startDirect'), 0);
  assert.equal(e.store.getChat(sig.id)!.link, null);
}));

const TG: Spec[] = [{ network: 'telegram', label: 'tg1' }, { network: 'telegram', label: 'tg2' }];

test('sendFrom: zu Telegram nimmt den @Benutzernamen aus dem Telegram-Chat, wenn keine Nummer bekannt ist', () => withHub(TG, async (e) => {
  const tg1 = e.chat('tg1', '777', { info: { username: 'max_m' } });
  const out = await e.hub.sendFrom(tg1.id, e.ids.tg2);
  assert.deepEqual(e.fake('tg2').calls.startDirect[0][0], { kind: 'username', value: 'max_m' });
  const created = out.find((c) => c.accountId === e.ids.tg2)!;
  assert.equal(created.link, e.store.getChat(tg1.id)!.link);
  assert.equal(created.sendVia, created.id);
}));

// ---------- senderOptions: Auswahl der Adresse ----------

test('senderOptions: to wird als @Name geschrieben, wenn nur ein Benutzername bekannt ist', () => withHub(TG, async (e) => {
  const tg1 = e.chat('tg1', '777', { info: { username: 'max_m' } });
  const opt = e.hub.senderOptions(tg1.id).options.find((o) => o.accountId === e.ids.tg2);
  assert.equal(opt?.to, '@max_m');
  assert.equal(opt?.needsSubject, false);
}));

test('senderOptions: die Nummer hat Vorrang vor dem Benutzernamen', () => withHub(TG, async (e) => {
  const tg1 = e.chat('tg1', '777', { info: { phone: PHONE, username: 'max_m' } });
  assert.equal(e.hub.senderOptions(tg1.id).options.find((o) => o.accountId === e.ids.tg2)?.to, PHONE);
}));

test('senderOptions: bei zwei Chats auf demselben Konto wird der neueste gewählt', () => withHub([{ network: 'whatsapp' }, { network: 'signal' }], async (e) => {
  const wa = e.chat('whatsapp', WA_JID);
  const older = e.chat('signal', 'u-alt', { lastTs: 1 });
  const newer = e.chat('signal', 'u-neu', { lastTs: 9 });
  e.hub.linkChats(wa.id, older.id);
  e.hub.linkChats(wa.id, newer.id);
  assert.equal(e.hub.senderOptions(wa.id).options.find((o) => o.accountId === e.ids.signal)?.chatId, newer.id);
}));

// ---------- Hub.discard ----------

/** Nicht gesendete eigene Nachricht (wie nach einem fehlgeschlagenen Senden), optional mit Anhang */
function pendingMsg(e: Env, chatId: string, over: { fromMe?: boolean; remoteId?: string; fileId?: string } = {}) {
  const fromMe = over.fromMe ?? true;
  return e.store.upsertMessage({
    chatId, remoteId: over.remoteId ?? `local-${++counter}`, senderId: fromMe ? 'me' : 'other', senderName: fromMe ? 'Ich' : 'Anna', fromMe, ts: Date.now(), text: 'x',
    replyToRemoteId: null, edited: false, deleted: false, status: fromMe ? 'failed' : 'received',
    attachments: over.fileId ? [{ fileId: over.fileId, name: 'a.txt', mime: 'text/plain', size: 4, kind: 'file' as const }] : [],
  }).msg;
}

test('discard: eigene nicht gesendete Nachricht wird entfernt und als message_removed gemeldet', () => withHub([{ network: 'signal' }], async (e) => {
  const c = e.chat('signal', UUID);
  const m = pendingMsg(e, c.id);
  e.events.length = 0;
  e.hub.discard(m.id);
  assert.equal(e.store.getMessage(m.id), null);
  assert.deepEqual(e.events.filter((ev) => ev.type === 'message_removed'), [{ type: 'message_removed', id: m.id, chatId: c.id }]);
}));

test('discard: der hochgeladene Anhang wird mit gelöscht', () => withHub([{ network: 'signal' }], async (e) => {
  const c = e.chat('signal', UUID);
  const fileId = e.store.storeFile(Buffer.from('daten'));
  const m = pendingMsg(e, c.id, { fileId });
  assert.ok(e.store.readFile(fileId));
  e.hub.discard(m.id);
  assert.equal(e.store.readFile(fileId), null);
}));

// Tatsächlich (hub.ts, discard): jede der drei Abweisungen ergibt 400, auch die unbekannte ID
test('discard: fremde Nachricht wird mit 400 abgewiesen und bleibt erhalten', () => withHub([{ network: 'signal' }], async (e) => {
  const c = e.chat('signal', UUID);
  const m = pendingMsg(e, c.id, { fromMe: false });
  assert.throws(() => e.hub.discard(m.id), code(400));
  assert.ok(e.store.getMessage(m.id));
}));

test('discard: gesendete Nachricht ohne local-Präfix wird mit 400 abgewiesen und bleibt erhalten', () => withHub([{ network: 'signal' }], async (e) => {
  const c = e.chat('signal', UUID);
  const m = pendingMsg(e, c.id, { remoteId: 'echte-id' });
  e.events.length = 0;
  assert.throws(() => e.hub.discard(m.id), code(400));
  assert.ok(e.store.getMessage(m.id));
  assert.ok(!e.events.some((ev) => ev.type === 'message_removed'));
}));

test('discard: unbekannte ID wird mit 400 abgewiesen', () => withHub([{ network: 'signal' }], async (e) => {
  assert.throws(() => e.hub.discard('x:gibtsnicht'), code(400));
}));

test('discard: innerhalb von hold geht ohne 409, der Zähler bleibt und sperrt renameSubject weiter', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  const m = pendingMsg(e, old.id);
  await e.hub.hold(old.id, async () => {
    e.hub.discard(m.id);
    assert.equal(e.store.oldestMessage(old.id), null);
    await assert.rejects(e.hub.renameSubject(old.id, 'Neu'), code(409));
  });
  assert.equal((await e.hub.renameSubject(old.id, 'Neu')).title, 'Neu');
}));

test('discard: während einer laufenden Sendung geht ohne 409, der Zähler sperrt renameSubject weiter', () => withHub(MAIL, async (e) => {
  const old = await mailChat(e);
  const failed = pendingMsg(e, old.id);
  const log = captureConsole();
  let release!: () => void;
  e.fake('email').gate = new Promise<void>((res) => { release = res; });
  const sending = e.hub.sendText(old.id, 'Hallo');
  try {
    e.hub.discard(failed.id);
    // Die Blase der laufenden Sendung ebenfalls verwerfen: nur der Zähler kann jetzt noch sperren
    const running = e.events.find((ev) => ev.type === 'message' && ev.message.status === 'pending');
    assert.ok(running && running.type === 'message');
    e.hub.discard(running.message.id);
    assert.equal(e.store.oldestMessage(old.id), null);
    await assert.rejects(e.hub.renameSubject(old.id, 'Neu'), code(409));
  } finally { release(); await sending.catch(() => {}); log.restore(); }
  assert.equal((await e.hub.renameSubject(old.id, 'Neu')).title, 'Neu');
}));

// ---------- Log: rein numerische Kennungen ----------

test('Log: rein numerische name-, code- und errorMessage-Werte erscheinen nur als „-“', () => withHub([{ network: 'signal' }], async (e) => {
  const log = captureConsole();
  try {
    e.fake('signal').startImpl = async () => { throw Object.assign(new Error('x'), { name: '491701234567', code: 1701234567, errorMessage: '491701234567' }); };
    await assert.rejects(e.hub.startDirect(e.ids.signal, PHONE), code(502));
    assert.ok(!log.has('491701234567'), log.text());
    assert.ok(!log.has('1701234567'), log.text());
    assert.match(log.text(), /\(-, code -, -\)/);
  } finally { log.restore(); }
}));

test('Log: numerischer Code als Zahl und als String wird ebenfalls verborgen', () => withHub([{ network: 'signal' }], async (e) => {
  const log = captureConsole();
  try {
    e.fake('signal').startImpl = async () => { throw Object.assign(new Error('x'), { name: 'Error', code: '491701234567' }); };
    await assert.rejects(e.hub.startDirect(e.ids.signal, PHONE), code(502));
    assert.ok(!log.has('1701234567'), log.text());
    assert.match(log.text(), /code -/);
  } finally { log.restore(); }
}));

// Bewusste Entscheidung: Ein Wert aus Buchstaben, Ziffern und Unterstrich mit mindestens einem Buchstaben (z. B. „max_m“) darf geloggt
// werden. Ein Adapter-Fehlercode in Form eines Benutzernamens ohne „@“ ist praktisch ausgeschlossen; Nummern und Adressen sind es nicht.
test('Log: ein buchstabenhaltiger Wert wie max_m darf bewusst im Log stehen', () => withHub([{ network: 'telegram' }], async (e) => {
  const log = captureConsole();
  try {
    e.fake('telegram').startImpl = async () => { throw Object.assign(new Error('x'), { name: 'Error', code: 'max_m' }); };
    await assert.rejects(e.hub.startDirect(e.ids.telegram, '@max_m'), code(502));
    assert.match(log.text(), /code max_m/);
    assert.ok(!log.has('@max_m'), log.text());
  } finally { log.restore(); }
}));

// ---------- weitere Erfolgsfälle ----------

test('startDirect: Telegram mit @Name legt den Chat an und fragt den Adapter mit dem Namen ohne @', () => withHub([{ network: 'telegram' }], async (e) => {
  const chat = await e.hub.startDirect(e.ids.telegram, '@Max_M');
  assert.deepEqual(e.fake('telegram').calls.startDirect[0][0], { kind: 'username', value: 'Max_M' });
  assert.equal(chat.id, `${e.ids.telegram}:u-Max_M`);
  assert.ok(e.events.some((ev) => ev.type === 'chat' && ev.chat.id === chat.id));
}));

test('startDirect: ein Betreff über 200 Zeichen wird am Hub gekürzt', () => withHub([{ network: 'email' }], async (e) => {
  await e.hub.startDirect(e.ids.email, 'anna@example.de', { subject: 'a'.repeat(250) });
  assert.equal((e.fake('email').calls.startDirect[0][1] as { subject: string }).subject, 'a'.repeat(200));
}));

test('renameSubject: verknüpfte Chats bleiben unverändert verknüpft und werden nicht neu gemeldet', () => withHub(OTHER, async (e) => {
  const old = await mailChat(e);
  const sig = e.chat('signal', UUID);
  e.hub.linkChats(old.id, sig.id);
  const before = e.store.getChat(sig.id)!;
  e.events.length = 0;
  await e.hub.renameSubject(old.id, 'Neu');
  assert.deepEqual(e.store.getChat(sig.id), before);
  assert.deepEqual(e.events.filter((ev) => ev.type === 'chat').map((ev) => (ev as any).chat.id), [old.id]);
}));

test('sendFrom: das eigene Konto mit Verknüpfung setzt sendVia auf den Chat selbst', () => withHub([{ network: 'whatsapp' }, { network: 'signal' }], async (e) => {
  const wa = e.chat('whatsapp', WA_JID);
  const sig = e.chat('signal', UUID);
  e.hub.linkChats(wa.id, sig.id);
  await e.hub.sendFrom(sig.id, e.ids.signal);
  assert.equal(e.fake('signal').count('startDirect'), 0);
  assert.equal(e.store.getChat(sig.id)!.sendVia, sig.id);
  assert.equal(e.store.getChat(wa.id)!.sendVia, sig.id);
}));

// ---------- Demo-Adapter: retitle und startDirect ----------


const demoEvents = () => ({ status() {}, log() {}, chat() {}, message() {} } as unknown as AdapterEvents);
const mailTo = (value: string) => ({ kind: 'email' as const, value });

test('Demo: retitle behält die remoteId und liefert den neuen Titel', async () => {
  const d = new DemoAdapter(demoEvents());
  const t = await d.startDirect(mailTo('anna@example.de'), { subject: 'Alt' });
  const r = await d.retitle(t.remoteId, 'Neu');
  assert.equal(r.remoteId, t.remoteId);
  assert.equal(r.title, 'Neu');
  assert.deepEqual(r.peer, t.peer);
});

test('Demo: retitle auf den Betreff eines anderen neuen Chats desselben Gegenübers ergibt 409', async () => {
  const d = new DemoAdapter(demoEvents());
  await d.startDirect(mailTo('anna@example.de'), { subject: 'A' });
  const b = await d.startDirect(mailTo('anna@example.de'), { subject: 'B' });
  await assert.rejects(d.retitle(b.remoteId, 'a'), code(409));
});

test('Demo: retitle ohne vorhandenen neuen Chat ergibt 404, ohne Betreff 400', async () => {
  const d = new DemoAdapter(demoEvents());
  await assert.rejects(d.retitle('gibtsnicht', 'Neu'), code(404));
  const t = await d.startDirect(mailTo('anna@example.de'), { subject: 'Alt' });
  await assert.rejects(d.retitle(t.remoteId, '  '), code(400));
});

test('Demo: startDirect mit gleichem Betreff liefert den vorhandenen Chat', async () => {
  const d = new DemoAdapter(demoEvents());
  const a = await d.startDirect(mailTo('anna@example.de'), { subject: 'Alt' });
  const b = await d.startDirect(mailTo('anna@example.de'), { subject: 'Re: ALT' });
  assert.equal(b.remoteId, a.remoteId);
});

test('Demo: startDirect mit dem Betreff nach einer Umbenennung liefert den umbenannten Chat', async () => {
  const d = new DemoAdapter(demoEvents());
  const a = await d.startDirect(mailTo('anna@example.de'), { subject: 'Alt' });
  await d.retitle(a.remoteId, 'Neu');
  assert.equal((await d.startDirect(mailTo('anna@example.de'), { subject: 'Neu' })).remoteId, a.remoteId);
});

test('Demo: startDirect mit dem alten Betreff nach einer Umbenennung vergibt die ID mit Suffix -2, dann -3', async () => {
  const d = new DemoAdapter(demoEvents());
  const a = await d.startDirect(mailTo('anna@example.de'), { subject: 'Alt' });
  await d.retitle(a.remoteId, 'Neu');
  const b = await d.startDirect(mailTo('anna@example.de'), { subject: 'Alt' });
  assert.equal(b.remoteId, `${a.remoteId}-2`);
  await d.retitle(b.remoteId, 'Noch neuer');
  const c = await d.startDirect(mailTo('anna@example.de'), { subject: 'Alt' });
  assert.equal(c.remoteId, `${a.remoteId}-3`);
  assert.equal(new Set([a.remoteId, b.remoteId, c.remoteId]).size, 3);
});

test('Demo: retitle nach dem Senden ergibt 409', async () => {
  const d = new DemoAdapter(demoEvents());
  const t = await d.startDirect(mailTo('anna@example.de'), { subject: 'Alt' });
  await d.sendText(t.remoteId, 'Hallo');
  await assert.rejects(d.retitle(t.remoteId, 'Neu'), code(409));
});

test('Demo: startDirect mit gleichem Betreff nach dem Senden liefert denselben Chat', async () => {
  const d = new DemoAdapter(demoEvents());
  const t = await d.startDirect(mailTo('anna@example.de'), { subject: 'Alt' });
  await d.sendText(t.remoteId, 'Hallo');
  assert.equal((await d.startDirect(mailTo('anna@example.de'), { subject: 'ALT' })).remoteId, t.remoteId);
});

test('Demo: retitle auf den Betreff eines schon gesendeten Chats desselben Gegenübers ergibt 409', async () => {
  const d = new DemoAdapter(demoEvents());
  const a = await d.startDirect(mailTo('anna@example.de'), { subject: 'A' });
  await d.sendText(a.remoteId, 'Hallo');
  const b = await d.startDirect(mailTo('anna@example.de'), { subject: 'B' });
  await assert.rejects(d.retitle(b.remoteId, 'A'), code(409));
});
