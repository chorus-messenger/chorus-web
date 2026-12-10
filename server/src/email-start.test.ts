import { test, mock } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';
import { simpleParser } from 'mailparser';
import { EmailAdapter } from './adapters/email.js';
import { threadKey } from './mailtext.js';
import type { AdapterEvents } from './types.js';

const cfg = { address: 'Me@Example.org', password: 'x', imapHost: 'imap.invalid', smtpHost: 'smtp.invalid' };
type Thread = { subj: string; peer: string; name: string; lastMid?: string; refs: string[]; unseen: number[]; lastTs: number };
const thread = (over: Partial<Thread> = {}): Thread => ({ subj: 'Angebot', peer: 'anna@example.de', name: 'Anna', refs: [], unseen: [], lastTs: 0, ...over });

/** Adapter ohne Netz: start() wird nie aufgerufen, saveSession wird mitgeschrieben */
function make(threads: Record<string, Thread> = {}, alias?: Record<string, string>) {
  const saved: string[] = [];
  const ev = { saveSession: (d: string) => saved.push(d), status() {}, log() {} } as unknown as AdapterEvents;
  const session = Object.keys(threads).length ? JSON.stringify({ boxes: {}, threads, ...(alias ? { alias } : {}) }) : null;
  const a = new EmailAdapter(cfg, session, ev);
  const lastSession = () => JSON.parse(saved[saved.length - 1]) as { threads: Record<string, Thread>; alias: Record<string, string> };
  const last = () => lastSession().threads;
  return { a, saved, last, lastSession };
}
/**
 * Zugriff auf Privates (`(a as any)`): handle(), imap, sentPath und s sind absichtlich nicht öffentlich.
 * Ohne echtes IMAP lässt sich das Verhalten (Zuordnung zu Threads, Verschieben) nur so prüfen; die Tests fassen nur die Stellen an,
 * die in den jeweiligen Kommentaren genannt sind, und bilden sonst nichts nach.
 */
const internals = (a: EmailAdapter) => (a as any).s as { threads: Record<string, Thread>; alias: Record<string, string> };
const email = (value: string) => ({ kind: 'email' as const, value });
const code = (n: number) => (e: any) => e?.statusCode === n;

// ---------- startDirect ----------

test('startDirect: legt den Thread an und liefert Chat-ID, Titel und Gegenüber', async () => {
  const { a, last } = make();
  const t = await a.startDirect(email('anna@example.de'), { subject: 'Angebot' });
  const key = threadKey('anna@example.de', 'Angebot');
  assert.deepEqual(t, { remoteId: key, title: 'Angebot', peer: { id: 'anna@example.de', name: 'anna' } });
  assert.deepEqual(last()[key], thread({ name: 'anna' }));
});

test('startDirect: speichert die Sitzung sofort, ohne auf den Timer zu warten', async () => {
  const { a, saved } = make();
  await a.startDirect(email('anna@example.de'), { subject: 'Angebot' });
  assert.equal(saved.length, 1);
});

test('startDirect: „Re:“ im Betreff wird entfernt und die Adresse kleingeschrieben', async () => {
  const { a } = make();
  const t = await a.startDirect(email('anna@example.de'), { subject: 'Re:  Angebot ' });
  assert.equal(t.title, 'Angebot');
  assert.equal(t.remoteId, threadKey('anna@example.de', 'Angebot'));
});

test('startDirect: die eigene Adresse wird abgelehnt (auch in anderer Schreibweise), nichts wird gespeichert', async () => {
  const { a, saved } = make();
  await assert.rejects(a.startDirect(email('ME@Example.ORG'), { subject: 'x' }), code(400));
  assert.equal(saved.length, 0);
});

test('startDirect: eine andere Empfängerart wird abgelehnt', async () => {
  const { a, saved } = make();
  await assert.rejects(a.startDirect({ kind: 'phone', value: '+491701234567' }, { subject: 'x' }), code(400));
  assert.equal(saved.length, 0);
});

test('startDirect: ohne Betreff wird abgelehnt', async () => {
  const { a, saved } = make();
  await assert.rejects(a.startDirect(email('anna@example.de'), {}), code(400));
  await assert.rejects(a.startDirect(email('anna@example.de'), { subject: '  Re:  ' }), code(400));
  assert.equal(saved.length, 0);
});

test('startDirect: bestehender Thread wird weitergeführt und nicht überschrieben', async () => {
  const key = threadKey('anna@example.de', 'Angebot');
  const { a, last } = make({ [key]: thread({ name: 'Anna Berger', lastMid: '<1@x>', refs: ['<1@x>'], lastTs: 5 }) });
  const t = await a.startDirect(email('anna@example.de'), { subject: 'Angebot' });
  assert.equal(t.remoteId, key);
  assert.deepEqual(t.peer, { id: 'anna@example.de', name: 'Anna Berger' });
  assert.equal(last()[key].lastMid, '<1@x>');
  assert.deepEqual(last()[key].refs, ['<1@x>']);
});

test('startDirect: neuer Betreff beim bekannten Gegenüber übernimmt dessen Namen', async () => {
  const key = threadKey('anna@example.de', 'Angebot');
  const { a } = make({ [key]: thread({ name: 'Anna Berger' }) });
  const t = await a.startDirect(email('anna@example.de'), { subject: 'Rechnung' });
  assert.equal(t.peer?.name, 'Anna Berger');
});

// ---------- retitle: die Chat-ID bleibt stabil ----------

const OLD = () => threadKey('anna@example.de', 'Angebot');

test('retitle: vor dem Senden bleibt die Chat-ID gleich, subj ändert sich, es entsteht kein zweiter Thread', async () => {
  const oldKey = OLD();
  const { a, last } = make({ [oldKey]: thread({ name: 'Anna Berger' }) });
  const t = await a.retitle(oldKey, 'Rechnung');
  assert.deepEqual(t, { remoteId: oldKey, title: 'Rechnung', peer: { id: 'anna@example.de', name: 'Anna Berger' } });
  assert.deepEqual(Object.keys(last()), [oldKey]);
  assert.equal(last()[oldKey].subj, 'Rechnung');
});

test('retitle: speichert die Sitzung sofort und legt den Alias neuer Schlüssel -> Chat-ID an', async () => {
  const oldKey = OLD();
  const { a, saved, lastSession } = make({ [oldKey]: thread() });
  await a.retitle(oldKey, 'Rechnung');
  assert.equal(saved.length, 1);
  assert.deepEqual(lastSession().alias, { [threadKey('anna@example.de', 'Rechnung')]: oldKey });
});

test('retitle: Rückbenennung auf den ursprünglichen Betreff entfernt den Alias', async () => {
  const oldKey = OLD();
  const { a, lastSession } = make({ [oldKey]: thread() });
  await a.retitle(oldKey, 'Rechnung');
  const t = await a.retitle(oldKey, 'Angebot');
  assert.equal(t.remoteId, oldKey);
  assert.equal(lastSession().threads[oldKey].subj, 'Angebot');
  assert.deepEqual(lastSession().alias, {});
});

test('retitle: mehrfaches Umbenennen lässt nur einen Alias zurück', async () => {
  const oldKey = OLD();
  const { a, lastSession } = make({ [oldKey]: thread() });
  await a.retitle(oldKey, 'Eins');
  await a.retitle(oldKey, 'Zwei');
  assert.deepEqual(lastSession().alias, { [threadKey('anna@example.de', 'Zwei')]: oldKey });
});

test('retitle: nach gesetztem lastMid kommt 409 und nichts ändert sich', async () => {
  const oldKey = OLD();
  const { a, saved } = make({ [oldKey]: thread({ lastMid: '<1@x>' }) });
  await assert.rejects(a.retitle(oldKey, 'Rechnung'), code(409));
  assert.equal(saved.length, 0);
  // internes s: nur um zu sehen, dass subj und alias unangetastet sind (nichts wurde gespeichert, also gibt es keine andere Stelle)
  assert.equal(internals(a).threads[oldKey].subj, 'Angebot');
  assert.deepEqual(internals(a).alias, {});
});

test('retitle: gleicher Schlüssel (nur Schreibweise) ändert nur den Titel, ohne Alias', async () => {
  const oldKey = OLD();
  const { a, last, lastSession } = make({ [oldKey]: thread() });
  const t = await a.retitle(oldKey, 'Re: ANGEBOT');
  assert.equal(t.remoteId, oldKey);
  assert.equal(t.title, 'ANGEBOT');
  assert.deepEqual(Object.keys(last()), [oldKey]);
  assert.equal(last()[oldKey].subj, 'ANGEBOT');
  assert.deepEqual(lastSession().alias, {});
});

test('retitle: Betreff eines anderen Threads desselben Gegenübers ergibt 409, nichts wird geändert oder gespeichert', async () => {
  const oldKey = OLD();
  const otherKey = threadKey('anna@example.de', 'Rechnung');
  const { a, saved } = make({ [oldKey]: thread(), [otherKey]: thread({ subj: 'Rechnung', lastMid: '<9@x>' }) });
  await assert.rejects(a.retitle(oldKey, 'Rechnung'), code(409));
  assert.equal(saved.length, 0);
  const t = await a.retitle(oldKey, 'Angebot');
  assert.equal(t.title, 'Angebot');
});

test('retitle: Betreff eines Threads mit Alias (umbenannter Thread) ergibt 409', async () => {
  const k1 = threadKey('anna@example.de', 'A');
  const k2 = threadKey('anna@example.de', 'B');
  const { a } = make({ [k1]: thread({ subj: 'A' }), [k2]: thread({ subj: 'B' }) });
  await a.retitle(k1, 'Neu');
  await assert.rejects(a.retitle(k2, 'Neu'), code(409));
});

test('retitle: unbekannter Chat ergibt 404', async () => {
  const { a } = make();
  await assert.rejects(a.retitle('anna@example.de|0000000000', 'Rechnung'), code(404));
});

test('retitle: leerer Betreff ergibt 400 und lässt den Thread unverändert', async () => {
  const oldKey = OLD();
  const { a, saved } = make({ [oldKey]: thread() });
  await assert.rejects(a.retitle(oldKey, ' '), code(400));
  assert.equal(saved.length, 0);
});

// ---------- Alias, startDirect und handle nach dem Umbenennen ----------

test('startDirect: der alte Betreff nach der Umbenennung legt einen neuen Thread mit ~2-ID an und speichert den Alias', async () => {
  const oldKey = OLD();
  const { a, lastSession } = make({ [oldKey]: thread() });
  await a.retitle(oldKey, 'Rechnung');
  const t = await a.startDirect(email('anna@example.de'), { subject: 'Angebot' });
  assert.equal(t.remoteId, `${oldKey}~2`);
  assert.equal(t.title, 'Angebot');
  const s = lastSession();
  assert.equal(s.threads[oldKey].subj, 'Rechnung');
  assert.equal(s.threads[`${oldKey}~2`].subj, 'Angebot');
  assert.equal(s.alias[oldKey], `${oldKey}~2`);
  assert.equal(s.alias[threadKey('anna@example.de', 'Rechnung')], oldKey);
});

test('startDirect: der neue Betreff nach der Umbenennung liefert den umbenannten Thread, keinen zweiten', async () => {
  const oldKey = OLD();
  const { a, last } = make({ [oldKey]: thread({ name: 'Anna Berger' }) });
  await a.retitle(oldKey, 'Rechnung');
  const t = await a.startDirect(email('anna@example.de'), { subject: 'Re: Rechnung' });
  assert.equal(t.remoteId, oldKey);
  assert.equal(t.title, 'Rechnung');
  assert.deepEqual(Object.keys(last()), [oldKey]);
});

test('Sitzung ohne alias (altes Format) wird geladen, Umbenennen und startDirect funktionieren', async () => {
  const oldKey = OLD();
  const saved: string[] = [];
  const ev = { saveSession: (d: string) => saved.push(d), status() {}, log() {} } as unknown as AdapterEvents;
  const a = new EmailAdapter(cfg, JSON.stringify({ boxes: {}, threads: { [oldKey]: thread() } }), ev);
  await a.retitle(oldKey, 'Rechnung');
  const s = JSON.parse(saved[saved.length - 1]);
  assert.deepEqual(s.alias, { [threadKey('anna@example.de', 'Rechnung')]: oldKey });
  const t = await a.startDirect(email('anna@example.de'), { subject: 'Rechnung' });
  assert.equal(t.remoteId, oldKey);
});

for (const [name, bad] of [['String', '"kaputt"'], ['Array', '["x"]'], ['null', 'null'], ['Zahl', '5']] as const) {
  test(`Sitzung mit alias als ${name} wird zu einem leeren Objekt, Umbenennen funktioniert danach`, async () => {
    const oldKey = OLD();
    const saved: string[] = [];
    const ev = { saveSession: (d: string) => saved.push(d), status() {}, log() {} } as unknown as AdapterEvents;
    const a = new EmailAdapter(cfg, `{"boxes":{},"threads":${JSON.stringify({ [oldKey]: thread() })},"alias":${bad}}`, ev);
    await a.retitle(oldKey, 'Rechnung');
    const s = JSON.parse(saved[saved.length - 1]);
    assert.ok(!Array.isArray(s.alias) && typeof s.alias === 'object');
    assert.deepEqual(s.alias, { [threadKey('anna@example.de', 'Rechnung')]: oldKey });
  });
}

test('Sitzung mit Alias wird geladen und bestimmt den Thread zum neuen Betreff', async () => {
  const oldKey = OLD();
  const alias = { [threadKey('anna@example.de', 'Rechnung')]: oldKey };
  const saved: string[] = [];
  const ev = { saveSession: (d: string) => saved.push(d), status() {}, log() {} } as unknown as AdapterEvents;
  const a = new EmailAdapter(cfg, JSON.stringify({ boxes: {}, threads: { [oldKey]: thread({ subj: 'Rechnung' }) }, alias }), ev);
  const t = await a.startDirect(email('anna@example.de'), { subject: 'Rechnung' });
  assert.equal(t.remoteId, oldKey);
});

/**
 * handle() ohne IMAP: geparste Mail von Hand gebaut, Ereignisse werden mitgeschrieben.
 * (a as any).handle ist privat; es ist der einzige Weg, die Zuordnung einer Mail zum Thread ohne IMAP-Server zu prüfen.
 * sentPath wird wie nach dem Verbinden gesetzt, damit eine Kopie in „Gesendet“ als eigene Mail gilt.
 */
function makeWithEvents(threads: Record<string, Thread>) {
  const chats: { remoteId: string; title: string; unread?: number }[] = [];
  const messages: { chatRemoteId: string; remoteId: string; fromMe: boolean }[] = [];
  const saved: string[] = [];
  const ev = {
    saveSession: (d: string) => saved.push(d), status() {}, log() {},
    chat: (c: any) => chats.push(c), message: (m: any) => messages.push(m), getMessage: () => null, storeFile: () => 'f',
  } as unknown as AdapterEvents;
  const a = new EmailAdapter(cfg, JSON.stringify({ boxes: {}, threads }), ev);
  (a as any).sentPath = 'Sent';
  let counter = 0;
  const handle = (path: string, mail: { from: string; to: string; subject: string; mid?: string; uid?: number; unseen?: boolean }) => {
    const uid = mail.uid ?? ++counter;
    return (a as any).handle(path, { uid, flags: new Set(mail.unseen ? [] : ['\\Seen']) }, {
      from: { value: [{ address: mail.from, name: '' }] }, to: { value: [{ address: mail.to, name: '' }] },
      subject: mail.subject, messageId: mail.mid ?? `<m${uid}@x>`, date: new Date(1000 * uid), text: 'Hallo', attachments: [],
    });
  };
  return { a, chats, messages, handle, sessionNow: () => JSON.parse(JSON.stringify(internals(a))) as { threads: Record<string, Thread>; alias: Record<string, string> } };
}

test('handle: eine gesendete Mail mit dem neuen Betreff landet im umbenannten Thread (gleiche Chat-ID)', async () => {
  const oldKey = OLD();
  const { a, messages, handle, sessionNow } = makeWithEvents({ [oldKey]: thread() });
  await a.retitle(oldKey, 'Rechnung');
  await handle('Sent', { from: 'me@example.org', to: 'anna@example.de', subject: 'Rechnung' });
  assert.deepEqual(messages.map((m) => m.chatRemoteId), [oldKey]);
  assert.deepEqual(Object.keys(sessionNow().threads), [oldKey]);
  assert.equal(sessionNow().threads[oldKey].subj, 'Rechnung');
});

test('handle: eine Antwort „Re: Rechnung“ der Gegenseite landet im umbenannten Thread, der Titel ist der neue Betreff', async () => {
  const oldKey = OLD();
  const { a, chats, messages, handle } = makeWithEvents({ [oldKey]: thread() });
  await a.retitle(oldKey, 'Rechnung');
  await handle('INBOX', { from: 'anna@example.de', to: 'me@example.org', subject: 'Re: Rechnung' });
  assert.deepEqual(messages.map((m) => m.chatRemoteId), [oldKey]);
  assert.ok(chats.length > 0 && chats.every((c) => c.remoteId === oldKey && c.title === 'Rechnung'));
});

test('handle: eine Mail mit dem alten Betreff legt nach der Umbenennung einen neuen Thread mit ~2-ID samt Alias an', async () => {
  const oldKey = OLD();
  const { a, messages, handle, sessionNow } = makeWithEvents({ [oldKey]: thread() });
  await a.retitle(oldKey, 'Rechnung');
  await handle('INBOX', { from: 'anna@example.de', to: 'me@example.org', subject: 'Angebot' });
  assert.deepEqual(messages.map((m) => m.chatRemoteId), [`${oldKey}~2`]);
  const s = sessionNow();
  assert.equal(s.alias[oldKey], `${oldKey}~2`);
  assert.equal(s.threads[oldKey].subj, 'Rechnung');
  assert.equal(s.threads[oldKey].lastMid, undefined);
  assert.equal(s.threads[`${oldKey}~2`].subj, 'Angebot');
});

test('handle: eine Mail „RE: PLAN“ an einen Thread mit subj „Plan“ lässt den Titel im chat-Ereignis bei „Plan“', async () => {
  const key = threadKey('anna@example.de', 'Plan');
  const { chats, handle } = makeWithEvents({ [key]: thread({ subj: 'Plan' }) });
  await handle('INBOX', { from: 'anna@example.de', to: 'me@example.org', subject: 'RE: PLAN' });
  assert.ok(chats.length > 0);
  assert.ok(chats.every((c) => c.remoteId === key && c.title === 'Plan'), JSON.stringify(chats));
});

test('handle: nach der ersten gesendeten Mail ist der Betreff gesperrt (lastMid gesetzt)', async () => {
  const oldKey = OLD();
  const { a, handle } = makeWithEvents({ [oldKey]: thread() });
  await a.retitle(oldKey, 'Rechnung');
  await handle('Sent', { from: 'me@example.org', to: 'anna@example.de', subject: 'Rechnung' });
  await assert.rejects(a.retitle(oldKey, 'Anders'), code(409));
});

test('send nach retitle: Subject ist der neue Betreff ohne „Re:“, die Kopie in „Gesendet“ und die Antwort bleiben im selben Chat', async () => {
  const smtp = mockSmtp();
  try {
    const oldKey = OLD();
    const { a, messages, handle, sessionNow } = makeWithEvents({ [oldKey]: thread() });
    await a.retitle(oldKey, 'Rechnung');
    await a.sendText(oldKey, 'Hallo');
    assert.equal(header(smtp.sent[0].raw, 'Subject'), 'Rechnung');
    assert.equal(header(smtp.sent[0].raw, 'In-Reply-To'), undefined);
    const mid = sessionNow().threads[oldKey].lastMid!;
    assert.equal(header(smtp.sent[0].raw, 'Message-ID'), mid);

    // Die Kopie im Ordner „Gesendet“ kommt mit der Message-ID der gesendeten Mail zurück
    await handle('Sent', { from: 'me@example.org', to: 'anna@example.de', subject: 'Rechnung', mid });
    assert.deepEqual(messages.map((m) => [m.chatRemoteId, m.fromMe]), [[oldKey, true]]);
    // Danach antwortet die Gegenseite
    await handle('INBOX', { from: 'anna@example.de', to: 'me@example.org', subject: 'Re: Rechnung' });
    assert.deepEqual(messages.map((m) => m.chatRemoteId), [oldKey, oldKey]);
    const s = sessionNow();
    assert.deepEqual(Object.keys(s.threads), [oldKey]);
    assert.equal(s.threads[oldKey].subj, 'Rechnung');
  } finally { smtp.restore(); }
});

test('handle: Kopie in „Gesendet“ von einer anderen eigenen Adresse (from ungleich Konto) gilt dank sentPath als eigene Mail', async () => {
  const key = OLD();
  const { messages, handle } = makeWithEvents({ [key]: thread() });
  await handle('Sent', { from: 'alias@example.org', to: 'anna@example.de', subject: 'Angebot' });
  assert.deepEqual(messages.map((m) => [m.chatRemoteId, m.fromMe]), [[key, true]]);
});

test('handle: nach einer Mail mit altem Betreff (~2) landet „Re: alt“ im ~2-Thread, ein erneuter Abruf derselben Mail ändert nichts', async () => {
  const oldKey = OLD();
  const { a, messages, handle, sessionNow } = makeWithEvents({ [oldKey]: thread() });
  await a.retitle(oldKey, 'Rechnung');
  await handle('INBOX', { from: 'anna@example.de', to: 'me@example.org', subject: 'Angebot', uid: 5, mid: '<a@x>', unseen: true });
  await handle('INBOX', { from: 'anna@example.de', to: 'me@example.org', subject: 'Re: Angebot', uid: 6, mid: '<b@x>', unseen: true });
  assert.deepEqual(messages.map((m) => m.chatRemoteId), [`${oldKey}~2`, `${oldKey}~2`]);
  const before = sessionNow();

  // Dieselbe Mail (gleiche UID und Message-ID) noch einmal: gleicher Thread, gleiche Nachrichten-ID, kein weiterer Thread, kein doppelt gezählter Ungelesen-Eintrag
  await handle('INBOX', { from: 'anna@example.de', to: 'me@example.org', subject: 'Re: Angebot', uid: 6, mid: '<b@x>', unseen: true });
  const after = sessionNow();
  assert.deepEqual(Object.keys(after.threads).sort(), Object.keys(before.threads).sort());
  assert.deepEqual(after.alias, before.alias);
  assert.deepEqual(after.threads[`${oldKey}~2`].unseen, [5, 6]);
  assert.equal(messages[2].chatRemoteId, `${oldKey}~2`);
  assert.equal(messages[2].remoteId, messages[1].remoteId);
});

// ---------- IMAP-nahe Funktionen mit gefälschtem IMAP ----------

/** Gefälschtes IMAP: wird in (a as any).imap gesetzt (privat; einziger Weg, deleteChat/archiveChat ohne Server zu prüfen) */
function fakeImap(opts: { found?: number[]; subjects?: Record<number, string>; hold?: () => Promise<void>; moveError?: Error } = {}) {
  const calls = { search: [] as unknown[], moved: [] as string[] };
  const imap = {
    list: async () => [{ specialUse: '\\Trash', path: 'Trash', name: 'Trash' }, { specialUse: '\\Archive', path: 'Archive', name: 'Archive' }],
    mailboxCreate: async () => {},
    getMailboxLock: async () => ({ release() {} }),
    search: async (q: unknown) => { calls.search.push(q); await opts.hold?.(); return opts.found ?? []; },
    fetch: async function* (range: string) { for (const u of range.split(',').map(Number)) yield { uid: u, envelope: { subject: opts.subjects?.[u] } }; },
    messageMove: async (r: string, to: string) => { if (opts.moveError) throw opts.moveError; calls.moved.push(`${r}>${to}`); },
    messageDelete: async () => {},
  };
  return { imap, calls };
}

/** Hält jeden search-Aufruf an, bis er freigegeben wird; waitForSearch() wartet (begrenzt), bis einer angekommen ist */
const openGates: ReturnType<typeof gatedSearch>[] = [];
function gatedSearch() {
  const waiting: (() => void)[] = [];
  const tracked: Promise<unknown>[] = [];
  let open = false;
  const hold = () => (open ? Promise.resolve() : new Promise<void>((res) => { waiting.push(res); }));
  const g = {
    hold,
    async waitForSearch() {
      for (let i = 0; i < 200 && !waiting.length; i++) await new Promise((r) => setImmediate(r));
      if (!waiting.length) assert.fail('search nie erreicht');
    },
    releaseOne() { waiting.shift()!(); },
    releaseAll() { open = true; for (const r of waiting.splice(0)) r(); },
    /** Läuft die Operation weiter, wird sie in cleanup() freigegeben und abgewartet (Fehler egal) */
    track<T>(p: Promise<T>) { tracked.push(p.catch(() => {})); return p; },
    async drain() { g.releaseAll(); await Promise.all(tracked); },
  };
  openGates.push(g);
  return g;
}
/** Aufräumen im finally jedes Sperr-Tests: alle Gates freigeben (sonst bliebe die Queue hängen), Zeitgeber zurücksetzen */
async function cleanup() {
  const gates = openGates.splice(0);
  for (const g of gates) await g.drain();
  mock.timers.reset();
}

const MOVED = 'Der Chat wird gerade verschoben oder gelöscht';
const blocked = (e: any) => e?.statusCode === 409 && e.message.includes(MOVED);

test('deleteChat: nach der Umbenennung werden nur Mails zum neuen Betreff verschoben, gesucht wird beim Gegenüber aus dem Thread', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const oldKey = OLD();
    const { a } = make({ [oldKey]: thread() });
    await a.retitle(oldKey, 'Rechnung');
    const { imap, calls } = fakeImap({ found: [1, 2, 3], subjects: { 1: 'Rechnung', 2: 'Re: Rechnung', 3: 'Angebot' } });
    (a as any).imap = imap; // privat: ohne IMAP-Server der einzige Weg
    await a.deleteChat(oldKey);
    assert.ok(calls.moved.length > 0 && calls.moved.every((m) => m === '1,2>Trash'), calls.moved.join(' '));
    assert.ok(calls.search.every((q) => JSON.stringify(q) === '{"from":"anna@example.de"}'));
  } finally { await cleanup(); }
});

test('archiveChat: nach der Umbenennung werden nur Mails zum neuen Betreff ins Archiv verschoben', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const oldKey = OLD();
    const { a } = make({ [oldKey]: thread() });
    await a.retitle(oldKey, 'Rechnung');
    const { imap, calls } = fakeImap({ found: [1, 2, 3], subjects: { 1: 'Rechnung', 2: 'Re: Rechnung', 3: 'Angebot' } });
    (a as any).imap = imap;
    await a.archiveChat(oldKey, true);
    assert.deepEqual(calls.moved, ['1,2>Archive']);
  } finally { await cleanup(); }
});

test('deleteChat und archiveChat: unbekannter Thread sucht und verschiebt nichts', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { a } = make();
    const { imap, calls } = fakeImap({ found: [1], subjects: { 1: 'Angebot' } });
    (a as any).imap = imap;
    await a.deleteChat('anna@example.de|0000000000');
    await a.archiveChat('anna@example.de|0000000000', true);
    assert.deepEqual(calls.search, []);
    assert.deepEqual(calls.moved, []);
  } finally { await cleanup(); }
});

test('Snapshot: wechselt der Betreff während deleteChat, werden in den späteren Ordnern nur Mails zum ALTEN Schlüssel verschoben', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    const g = gatedSearch();
    const { imap, calls } = fakeImap({ found: [1, 2], subjects: { 1: 'Angebot', 2: 'Rechnung' }, hold: g.hold });
    (a as any).imap = imap;
    (a as any).sentPath = 'Sent'; // dritter Ordner: INBOX, Archive, Sent
    const p = g.track(a.deleteChat(key));
    await g.waitForSearch();
    // Whitebox: Betreff direkt im internen Stand ändern (retitle ist gesperrt); simuliert einen Wechsel mitten im Lauf
    internals(a).threads[key].subj = 'Rechnung';
    g.releaseAll();
    await p;
    assert.deepEqual(calls.search, [{ from: 'anna@example.de' }, { from: 'anna@example.de' }, { to: 'anna@example.de' }]);
    assert.deepEqual(calls.moved, ['1>Trash', '1>Trash', '1>Trash']);
  } finally { await cleanup(); }
});

test('retitle während eines laufenden deleteChat ergibt 409, subj und alias bleiben unverändert', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    const g = gatedSearch();
    (a as any).imap = fakeImap({ hold: g.hold }).imap;
    const p = g.track(a.deleteChat(key));
    await g.waitForSearch();
    await assert.rejects(a.retitle(key, 'Rechnung'), blocked);
    assert.equal(internals(a).threads[key].subj, 'Angebot');
    assert.deepEqual(internals(a).alias, {});
    g.releaseAll();
    await p;
  } finally { await cleanup(); }
});

test('retitle während eines laufenden archiveChat ergibt 409, subj und alias bleiben unverändert', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    const g = gatedSearch();
    (a as any).imap = fakeImap({ hold: g.hold }).imap;
    const p = g.track(a.archiveChat(key, true));
    await g.waitForSearch();
    await assert.rejects(a.retitle(key, 'Rechnung'), blocked);
    assert.equal(internals(a).threads[key].subj, 'Angebot');
    assert.deepEqual(internals(a).alias, {});
    g.releaseAll();
    await p;
  } finally { await cleanup(); }
});

test('retitle: die Sperre durch archiveChat wird nach Erfolg aufgehoben', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    (a as any).imap = fakeImap({ found: [1], subjects: { 1: 'Angebot' } }).imap;
    await a.archiveChat(key, true);
    assert.equal((await a.retitle(key, 'Rechnung')).title, 'Rechnung');
  } finally { await cleanup(); }
});

test('retitle: die Sperre wird auch aufgehoben, wenn archiveChat scheitert (messageMove wirft)', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    (a as any).imap = fakeImap({ found: [1], subjects: { 1: 'Angebot' }, moveError: new Error('Server weg') }).imap;
    await assert.rejects(a.archiveChat(key, true), /Server weg/);
    assert.equal((await a.retitle(key, 'Rechnung')).title, 'Rechnung');
  } finally { await cleanup(); }
});

test('deleteChat: die Sperre wird nach Fehler aufgehoben (Thread bleibt, retitle geht), nach Erfolg ist der Thread weg (404 statt 409)', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    (a as any).imap = fakeImap({ found: [1], subjects: { 1: 'Angebot' }, moveError: new Error('Server weg') }).imap;
    await assert.rejects(a.deleteChat(key), /Server weg/);
    assert.equal((await a.retitle(key, 'Rechnung')).title, 'Rechnung');
    (a as any).imap = fakeImap({ found: [1], subjects: { 1: 'Rechnung' } }).imap;
    await a.deleteChat(key);
    await assert.rejects(a.retitle(key, 'Anders'), code(404));
  } finally { await cleanup(); }
});

test('startDirect: gleicher Peer und Betreff während eines laufenden deleteChat ergibt 409, danach (Chat gelöscht) entsteht ein neuer Thread', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a, lastSession } = make({ [key]: thread() });
    const g = gatedSearch();
    (a as any).imap = fakeImap({ hold: g.hold }).imap;
    const p = g.track(a.deleteChat(key));
    await g.waitForSearch();
    await assert.rejects(a.startDirect(email('anna@example.de'), { subject: 'Re: ANGEBOT' }), blocked);
    g.releaseAll();
    await p;
    const t = await a.startDirect(email('anna@example.de'), { subject: 'Angebot' });
    assert.equal(t.remoteId, key);
    assert.equal(internals(a).threads[key].lastMid, undefined);
    assert.equal(lastSession().threads[key].subj, 'Angebot');
  } finally { await cleanup(); }
});

test('startDirect: gleicher Peer und Betreff während eines laufenden archiveChat ergibt 409, danach wieder derselbe Thread', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread({ name: 'Anna Berger' }) });
    const g = gatedSearch();
    (a as any).imap = fakeImap({ hold: g.hold }).imap;
    const p = g.track(a.archiveChat(key, true));
    await g.waitForSearch();
    await assert.rejects(a.startDirect(email('anna@example.de'), { subject: 'Angebot' }), blocked);
    g.releaseAll();
    await p;
    const t = await a.startDirect(email('anna@example.de'), { subject: 'Angebot' });
    assert.equal(t.remoteId, key);
    assert.equal(t.peer?.name, 'Anna Berger');
    assert.deepEqual(Object.keys(internals(a).threads), [key]);
  } finally { await cleanup(); }
});

test('startDirect: ein anderer Betreff beim selben Peer ist während des Löschens nicht gesperrt', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    const g = gatedSearch();
    (a as any).imap = fakeImap({ hold: g.hold }).imap;
    const p = g.track(a.deleteChat(key));
    await g.waitForSearch();
    const t = await a.startDirect(email('anna@example.de'), { subject: 'Rechnung' });
    assert.equal(t.remoteId, threadKey('anna@example.de', 'Rechnung'));
    g.releaseAll();
    await p;
    assert.deepEqual(Object.keys(internals(a).threads), [t.remoteId]);
  } finally { await cleanup(); }
});

test('retitle: bei gleichzeitigem archiveChat und deleteChat ist der Thread erst nach beiden wieder frei (Zähler)', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    const g = gatedSearch();
    (a as any).imap = fakeImap({ hold: g.hold }).imap;
    const pa = g.track(a.archiveChat(key, true));
    const pd = g.track(a.deleteChat(key));
    await g.waitForSearch();
    g.releaseOne();
    await pa;
    // Archivieren ist fertig, Löschen läuft noch: weiter gesperrt
    await g.waitForSearch();
    await assert.rejects(a.retitle(key, 'Rechnung'), blocked);
    g.releaseAll();
    await pd;
    // Beide fertig: nicht mehr „gesperrt“, sondern der Thread ist gelöscht
    await assert.rejects(a.retitle(key, 'Rechnung'), code(404));
  } finally { await cleanup(); }
});

// ---------- Zeitpunkt der Sperre und weitere Lücken ----------

test('Sperre sofort: retitle direkt nach dem Aufruf von deleteChat (ohne vorheriges await) ergibt 409', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    const g = gatedSearch();
    (a as any).imap = fakeImap({ hold: g.hold }).imap;
    const p = g.track(a.deleteChat(key));
    await assert.rejects(a.retitle(key, 'X'), /verschoben oder gelöscht/);
    void p;
  } finally { await cleanup(); }
});

test('Sperre sofort: retitle direkt nach dem Aufruf von archiveChat (ohne vorheriges await) ergibt 409', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    const g = gatedSearch();
    (a as any).imap = fakeImap({ hold: g.hold }).imap;
    g.track(a.archiveChat(key, true));
    await assert.rejects(a.retitle(key, 'X'), /verschoben oder gelöscht/);
  } finally { await cleanup(); }
});

test('Sperre sofort: startDirect direkt nach dem Aufruf von deleteChat (ohne vorheriges await) ergibt 409', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    const g = gatedSearch();
    (a as any).imap = fakeImap({ hold: g.hold }).imap;
    g.track(a.deleteChat(key));
    await assert.rejects(a.startDirect(email('anna@example.de'), { subject: 'Angebot' }), /verschoben oder gelöscht/);
  } finally { await cleanup(); }
});

test('Sperre sofort: startDirect direkt nach dem Aufruf von archiveChat (ohne vorheriges await) ergibt 409', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    const g = gatedSearch();
    (a as any).imap = fakeImap({ hold: g.hold }).imap;
    g.track(a.archiveChat(key, true));
    await assert.rejects(a.startDirect(email('anna@example.de'), { subject: 'Angebot' }), /verschoben oder gelöscht/);
  } finally { await cleanup(); }
});

test('Sperre in der Warteschlange: wartet deleteChat noch hinter einer hängenden Operation, ergibt retitle sofort 409', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    const g = gatedSearch();
    const { imap, calls } = fakeImap({ hold: g.hold });
    (a as any).imap = imap;
    const pa = g.track(a.archiveChat(key, true));
    await g.waitForSearch();
    const searchesBefore = calls.search.length;
    const pd = g.track(a.deleteChat(key));
    // deleteChat steht nur in der Queue und hat noch nichts gesucht; die Sperre gilt trotzdem
    assert.equal(calls.search.length, searchesBefore);
    await assert.rejects(a.retitle(key, 'X'), blocked);
    // Auch nach dem Ende des Archivierens bleibt es gesperrt, solange das Löschen wartet
    g.releaseOne();
    await pa;
    // Archivieren ist fertig (Sperre dafür gelöst), das Löschen hat begonnen und hält die Sperre weiter
    await g.waitForSearch();
    await assert.rejects(a.retitle(key, 'X'), blocked);
    await g.drain();
    await pd;
  } finally { await cleanup(); }
});

test('Snapshot beim Aufruf: wechselt der Betreff, solange deleteChat noch in der Queue wartet, werden nur Mails zum Schlüssel vom Aufruf verschoben', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    const g = gatedSearch();
    const { imap, calls } = fakeImap({ found: [1, 2], subjects: { 1: 'Angebot', 2: 'Rechnung' }, hold: g.hold });
    (a as any).imap = imap;
    g.track(a.archiveChat(key, true));
    await g.waitForSearch();
    const pd = g.track(a.deleteChat(key)); // Snapshot hier: „Angebot“
    // Whitebox: Betreff im internen Stand ändern, während deleteChat wartet (retitle selbst ist gesperrt)
    internals(a).threads[key].subj = 'Rechnung';
    await g.drain();
    await pd;
    const trash = calls.moved.filter((m) => m.endsWith('>Trash'));
    assert.ok(trash.length > 0 && trash.every((m) => m === '1>Trash'), calls.moved.join(' '));
  } finally { await cleanup(); }
});

test('Snapshot: wechselt das Gegenüber während deleteChat, wird in den späteren Ordnern weiter beim alten Gegenüber gesucht', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    const g = gatedSearch();
    const { imap, calls } = fakeImap({ found: [1], subjects: { 1: 'Angebot' }, hold: g.hold });
    (a as any).imap = imap;
    (a as any).sentPath = 'Sent';
    const p = g.track(a.deleteChat(key));
    await g.waitForSearch();
    // Whitebox: Gegenüber im internen Stand ändern
    internals(a).threads[key].peer = 'tom@example.de';
    await g.drain();
    await p;
    assert.deepEqual(calls.search, [{ from: 'anna@example.de' }, { from: 'anna@example.de' }, { to: 'anna@example.de' }]);
  } finally { await cleanup(); }
});

test('archiveChat(false): holt die Mails zum Betreff aus dem Archiv zurück nach INBOX, mit Snapshot und Sperre', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    const g = gatedSearch();
    const { imap, calls } = fakeImap({ found: [1, 2], subjects: { 1: 'Angebot', 2: 'Rechnung' }, hold: g.hold });
    (a as any).imap = imap;
    const p = g.track(a.archiveChat(key, false));
    await assert.rejects(a.retitle(key, 'X'), blocked);
    await g.waitForSearch();
    internals(a).threads[key].subj = 'Rechnung'; // Whitebox: Wechsel mitten im Lauf
    await g.drain();
    await p;
    assert.deepEqual(calls.moved, ['1>INBOX']);
    assert.deepEqual(calls.search, [{ from: 'anna@example.de' }]);
  } finally { await cleanup(); }
});

test('retitle: nach zwei gleichzeitigen archiveChat ist der Thread erst nach beiden frei und retitle gelingt dann', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a } = make({ [key]: thread() });
    const g = gatedSearch();
    (a as any).imap = fakeImap({ hold: g.hold }).imap;
    const p1 = g.track(a.archiveChat(key, true));
    const p2 = g.track(a.archiveChat(key, false));
    await g.waitForSearch();
    g.releaseOne();
    await p1;
    await g.waitForSearch();
    await assert.rejects(a.retitle(key, 'Rechnung'), blocked);
    g.releaseAll();
    await p2;
    assert.equal((await a.retitle(key, 'Rechnung')).title, 'Rechnung');
  } finally { await cleanup(); }
});

test('startDirect: eine abgelehnte Anfrage ändert weder Speicherstand noch Aliase noch Threads', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a, saved } = make({ [key]: thread() });
    const g = gatedSearch();
    (a as any).imap = fakeImap({ hold: g.hold }).imap;
    g.track(a.deleteChat(key));
    await g.waitForSearch();
    const before = { saved: saved.length, alias: structuredClone(internals(a).alias), threads: Object.keys(internals(a).threads) };
    await assert.rejects(a.startDirect(email('anna@example.de'), { subject: 'Angebot' }), blocked);
    assert.equal(saved.length, before.saved);
    assert.deepEqual(internals(a).alias, before.alias);
    assert.deepEqual(Object.keys(internals(a).threads), before.threads);
  } finally { await cleanup(); }
});

test('startDirect: nach retitle auf „Rechnung“ ergibt startDirect(„Rechnung“) während deleteChat des Threads 409, ohne Änderung', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const key = OLD();
    const { a, saved } = make({ [key]: thread() });
    await a.retitle(key, 'Rechnung');
    const g = gatedSearch();
    (a as any).imap = fakeImap({ hold: g.hold }).imap;
    g.track(a.deleteChat(key));
    await g.waitForSearch();
    const n = saved.length;
    const alias = structuredClone(internals(a).alias);
    await assert.rejects(a.startDirect(email('anna@example.de'), { subject: 'Rechnung' }), blocked);
    assert.equal(saved.length, n);
    assert.deepEqual(internals(a).alias, alias);
    assert.deepEqual(Object.keys(internals(a).threads), [key]);
  } finally { await cleanup(); }
});

test('deleteChat ohne IMAP-Verbindung wirft, danach ist retitle wieder möglich (Sperre aufgehoben)', async () => {
  const key = OLD();
  const { a } = make({ [key]: thread() });
  await assert.rejects(a.deleteChat(key), /nicht verbunden/);
  assert.equal((await a.retitle(key, 'Rechnung')).title, 'Rechnung');
});

/** Original-Thread „Neu“ (alte ID) und ~2-Thread „Angebot“, wie sie nach Umbenennen und einer Mail mit altem Betreff entstehen */
const WITH_SECOND = () => {
  const k = OLD();
  return { k, k2: `${k}~2`, threads: { [k]: thread({ subj: 'Neu' }), [`${k}~2`]: thread({ subj: 'Angebot' }) }, alias: { [threadKey('anna@example.de', 'Neu')]: k, [k]: `${k}~2` } };
};

test('deleteChat: der ~2-Thread wird gelöscht, nur seine Mails werden verschoben, das Original samt Alias bleibt', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { k, k2, threads, alias } = WITH_SECOND();
    const { a, lastSession } = make(threads, alias);
    const { imap, calls } = fakeImap({ found: [1, 2], subjects: { 1: 'Angebot', 2: 'Neu' } });
    (a as any).imap = imap;
    await a.deleteChat(k2);
    mock.timers.tick(2000);
    assert.ok(calls.moved.length > 0 && calls.moved.every((m) => m.startsWith('1>')), calls.moved.join(' '));
    assert.deepEqual(Object.keys(lastSession().threads), [k]);
    assert.deepEqual(lastSession().alias, { [threadKey('anna@example.de', 'Neu')]: k });
  } finally { await cleanup(); }
});

test('deleteChat: wird das Original gelöscht, während ~2 existiert, bleibt ~2 Besitzer des alten Betreffs', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { k, k2, threads, alias } = WITH_SECOND();
    const { a, lastSession } = make(threads, alias);
    const { imap, calls } = fakeImap({ found: [1, 2], subjects: { 1: 'Angebot', 2: 'Neu' } });
    (a as any).imap = imap;
    await a.deleteChat(k);
    mock.timers.tick(2000);
    assert.ok(calls.moved.length > 0 && calls.moved.every((m) => m.startsWith('2>')), calls.moved.join(' '));
    assert.deepEqual(Object.keys(lastSession().threads), [k2]);
    assert.deepEqual(lastSession().alias, { [k]: k2 });
    const t = await a.startDirect(email('anna@example.de'), { subject: 'Angebot' });
    assert.equal(t.remoteId, k2);
  } finally { await cleanup(); }
});

test('contactInfo: das Gegenüber kommt aus dem Thread, bei unbekannter ID aus dem Teil vor „|“', async () => {
  const key = OLD();
  const { a } = make({ [key]: thread({ peer: 'anna@example.de' }) });
  assert.deepEqual(await a.contactInfo(key), { username: 'anna@example.de', noAvatar: true });
  assert.equal((await a.contactInfo('tom@example.de|0000000000')).username, 'tom@example.de');
  // Ein Thread, dessen ID nicht dem Gegenüber entspricht (~2): das Gegenüber kommt aus dem Thread
  const { a: b } = make({ 'x|1~2': thread({ peer: 'anna@example.de' }) });
  assert.equal((await b.contactInfo('x|1~2')).username, 'anna@example.de');
});

test('contactInfo: __proto__ und constructor als ID werfen nicht', async () => {
  const { a } = make({ [OLD()]: thread() });
  for (const id of ['__proto__', 'constructor', 'toString']) assert.equal((await a.contactInfo(id)).username, id, id);
});

test('Legacy: ein Thread, dessen subj nicht zur ID passt, wird von handle() nicht gefunden; die Mail legt einen neuen Thread an', async () => {
  // Dokumentiert das aktuelle Verhalten (threadOwner gibt ohne Alias null zurück, kein Selbstheilen alter Sitzungen)
  const key = threadKey('anna@example.de', 'Alt');
  const { messages, handle } = makeWithEvents({ [key]: thread({ subj: 'Anderer' }) });
  await handle('INBOX', { from: 'anna@example.de', to: 'me@example.org', subject: 'Anderer' });
  assert.deepEqual(messages.map((m) => m.chatRemoteId), [threadKey('anna@example.de', 'Anderer')]);
});

test('deleteChat: ohne IMAP-Verbindung wirft einen Fehler und lässt Thread und Aliase stehen', async () => {
  const oldKey = OLD();
  const { a, lastSession } = make({ [oldKey]: thread() });
  await a.retitle(oldKey, 'Rechnung');
  await assert.rejects(a.deleteChat(oldKey), /nicht verbunden/);
  assert.ok(lastSession().threads[oldKey]);
  assert.equal(Object.keys(lastSession().alias).length, 1);
});

// ---------- startDirect prüft den Empfänger selbst ----------

test('startDirect: ungültige Adresse wird mit 400 abgelehnt', async () => {
  const { a, saved } = make();
  for (const bad of ['keine-adresse', 'a@b', 'a|b@example.de', '']) await assert.rejects(a.startDirect(email(bad), { subject: 'x' }), code(400), bad);
  assert.equal(saved.length, 0);
});

test('startDirect: Adresse mit eingeschleuster Kopfzeile wird mit 400 abgelehnt', async () => {
  const { a, saved } = make();
  await assert.rejects(a.startDirect(email('a@b.de\r\nBcc: x'), { subject: 'x' }), code(400));
  await assert.rejects(a.startDirect(email('a@b.de\nBcc: x@y.de'), { subject: 'x' }), code(400));
  assert.equal(saved.length, 0);
});

test('startDirect: Adresse in Großschreibung wird als Kleinschreibung angelegt', async () => {
  const { a, last } = make();
  const t = await a.startDirect(email('Anna@Example.DE'), { subject: 'Angebot' });
  assert.equal(t.peer?.id, 'anna@example.de');
  assert.equal(last()[t.remoteId].peer, 'anna@example.de');
});

// ---------- Betreff ohne Steuerzeichen ----------

test('startDirect: CR/LF im Betreff landen nicht im Thread', async () => {
  const { a, last } = make();
  const t = await a.startDirect(email('anna@example.de'), { subject: 'Hi\r\nBcc: x@y.de' });
  assert.equal(t.title, 'Hi Bcc: x@y.de');
  assert.equal(last()[t.remoteId].subj, 'Hi Bcc: x@y.de');
  assert.doesNotMatch(last()[t.remoteId].subj, /[\x00-\x1f\x7f-\x9f]/);
});

test('retitle: CR/LF im Betreff landen nicht im Thread', async () => {
  const oldKey = threadKey('anna@example.de', 'Angebot');
  const { a, last } = make({ [oldKey]: thread() });
  const t = await a.retitle(oldKey, 'Hi\r\nBcc: x@y.de');
  assert.equal(last()[t.remoteId].subj, 'Hi Bcc: x@y.de');
  assert.doesNotMatch(last()[t.remoteId].subj, /[\x00-\x1f\x7f-\x9f]/);
});

// ---------- send(): Kopfzeilen und Empfänger ----------

/** nodemailer abfangen (nichts geht ins Netz). Die Timer sind angehalten: tick() löst das Speichern aus, der 5-s-Timer fürs Ablegen unter „Gesendet“ läuft nie */
function mockSmtp(failWith?: unknown) {
  mock.timers.enable({ apis: ['setTimeout'] });
  const sent: { envelope: { from: string; to: string[] }; raw: Buffer }[] = [];
  const closed = { n: 0 };
  const spy = mock.method(nodemailer, 'createTransport', () => ({
    sendMail: async (m: any) => { if (failWith) throw failWith; sent.push(m); return {}; },
    close() { closed.n++; },
  }));
  return { sent, closed, tick: (ms: number) => mock.timers.tick(ms), restore: () => { spy.mock.restore(); mock.timers.reset(); } };
}
const header = (raw: Buffer, name: string) => new RegExp(`^${name}: (.*)$`, 'mi').exec(raw.toString('utf8'))?.[1];

test('send: die erste Mail hat kein „Re:“, keinen Bezug und geht an den Empfänger, auch wenn replyTo gesetzt ist', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a } = make({ [key]: { ...thread(), replyTo: 'antwort@example.de' } as Thread });
    await a.sendText(key, 'Hallo');
    assert.equal(smtp.sent.length, 1);
    assert.deepEqual(smtp.sent[0].envelope.to, ['anna@example.de']);
    assert.equal(header(smtp.sent[0].raw, 'Subject'), 'Angebot');
    assert.equal(header(smtp.sent[0].raw, 'In-Reply-To'), undefined);
    assert.equal(header(smtp.sent[0].raw, 'References'), undefined);
    assert.equal(header(smtp.sent[0].raw, 'To'), 'anna@example.de');
  } finally { smtp.restore(); }
});

test('send: mit lastMid kommen „Re:“, In-Reply-To und References, und die Mail geht an replyTo', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a } = make({ [key]: { ...thread(), replyTo: 'antwort@example.de', lastMid: '<1@x>', refs: ['<1@x>'] } as Thread });
    await a.sendText(key, 'Hallo');
    assert.deepEqual(smtp.sent[0].envelope.to, ['antwort@example.de']);
    assert.equal(header(smtp.sent[0].raw, 'Subject'), 'Re: Angebot');
    assert.equal(header(smtp.sent[0].raw, 'In-Reply-To'), '<1@x>');
    assert.match(header(smtp.sent[0].raw, 'References') ?? '', /<1@x>/);
  } finally { smtp.restore(); }
});

test('send: ohne replyTo geht die Antwort an das Gegenüber', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a } = make({ [key]: thread({ lastMid: '<1@x>', refs: ['<1@x>'] }) });
    await a.sendText(key, 'Hallo');
    assert.deepEqual(smtp.sent[0].envelope.to, ['anna@example.de']);
  } finally { smtp.restore(); }
});

test('send: nach der ersten Mail lässt sich der Betreff nicht mehr ändern', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a } = make({ [key]: thread() });
    await a.sendText(key, 'Hallo');
    await assert.rejects(a.retitle(key, 'Rechnung'), code(409));
  } finally { smtp.restore(); }
});

// ---------- send(): Ergebnis, Sitzung, Fehler ----------

const sha = (x: string) => createHash('sha1').update(x).digest('hex').slice(0, 16);

test('send: Erfolg setzt lastMid und refs, speichert die Sitzung und liefert den Hash der Message-ID', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a, last } = make({ [key]: thread() });
    const id = await a.sendText(key, 'Hallo');
    smtp.tick(2000);
    const t = last()[key];
    assert.match(t.lastMid ?? '', /^<[0-9a-f-]+@example\.org>$/);
    assert.deepEqual(t.refs, [t.lastMid]);
    assert.ok(t.lastTs > 0);
    assert.equal(id, sha(t.lastMid!));
    assert.equal(header(smtp.sent[0].raw, 'Message-ID'), t.lastMid);
    assert.equal(smtp.closed.n, 1);
  } finally { smtp.restore(); }
});

test('send: die zweite Mail ist eine Antwort auf die erste und geht an replyTo', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a, last } = make({ [key]: { ...thread(), replyTo: 'antwort@example.de' } as Thread });
    await a.sendText(key, 'Eins');
    smtp.tick(2000);
    const first = last()[key].lastMid!;
    await a.sendText(key, 'Zwei');
    assert.deepEqual(smtp.sent[0].envelope.to, ['anna@example.de']);
    assert.deepEqual(smtp.sent[1].envelope.to, ['antwort@example.de']);
    assert.equal(header(smtp.sent[1].raw, 'Subject'), 'Re: Angebot');
    assert.equal(header(smtp.sent[1].raw, 'In-Reply-To'), first);
    smtp.tick(2000);
    assert.equal(last()[key].refs.length, 2);
    assert.equal(last()[key].refs[0], first);
  } finally { smtp.restore(); }
});

test('send: scheitert sendMail, kommt „E-Mail nicht gesendet“, die Verbindung wird geschlossen und der Thread bleibt unverändert', async () => {
  const smtp = mockSmtp({ response: '550 abgelehnt' });
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a, saved } = make({ [key]: thread({ lastMid: '<0@x>', refs: ['<0@x>'] }) });
    await assert.rejects(a.sendText(key, 'Hallo'), /E-Mail nicht gesendet: 550 abgelehnt/);
    assert.equal(smtp.closed.n, 1);
    smtp.tick(2000);
    // Nichts wurde gespeichert: lastMid und refs sind unverändert
    assert.equal(saved.length, 0);
  } finally { smtp.restore(); }
});

test('send: scheitert die erste Mail, lässt sich der Betreff weiter ändern', async () => {
  const smtp = mockSmtp(new Error('Netz weg'));
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a } = make({ [key]: thread() });
    await assert.rejects(a.sendText(key, 'Hallo'), /E-Mail nicht gesendet: Netz weg/);
    assert.equal((await a.retitle(key, 'Rechnung')).title, 'Rechnung');
  } finally { smtp.restore(); }
});

test('send: unbekannte Chat-ID ergibt „Zu diesem Chat fehlt die Ursprungs-Mail“', async () => {
  const smtp = mockSmtp();
  try {
    const { a } = make();
    await assert.rejects(a.sendText('anna@example.de|0000000000', 'Hallo'), /Zu diesem Chat fehlt die Ursprungs-Mail/);
    assert.equal(smtp.sent.length, 0);
  } finally { smtp.restore(); }
});

// ---------- sendForward ----------

const pdf = (name: string, body = name) => ({ data: Buffer.from(`%PDF-${body}`), name, mime: 'application/pdf' });
const three = () => [pdf('a.pdf'), pdf('b.pdf'), pdf('c.pdf')];

test('sendForward: 3 Anhänge ergeben genau eine Mail mit 3 Anhängen und dem Betreff „WG: <Betreff>“', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a } = make({ [key]: thread() });
    await a.sendForward!(key, { text: 'Kopf\n\nText', files: three(), subjectPrefix: 'WG' });
    assert.equal(smtp.sent.length, 1);
    assert.equal(header(smtp.sent[0].raw, 'Subject'), 'WG: Angebot');
    assert.deepEqual(smtp.sent[0].envelope.to, ['anna@example.de']);
    const parsed = await simpleParser(smtp.sent[0].raw);
    assert.deepEqual(parsed.attachments.map((x) => x.filename), ['a.pdf', 'b.pdf', 'c.pdf']);
    assert.deepEqual(parsed.attachments.map((x) => x.content.toString()), ['%PDF-a.pdf', '%PDF-b.pdf', '%PDF-c.pdf']);
    assert.match(parsed.text ?? '', /Kopf\s+Text/);
  } finally { smtp.restore(); }
});

test('sendForward: ein vorhandenes Präfix im Betreff wird nicht verdoppelt (Re: WG: x wird zu WG: x)', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Re: WG: Angebot');
    const { a } = make({ [key]: thread({ subj: 'Re: WG: Angebot' }) });
    await a.sendForward!(key, { text: 'x', files: [], subjectPrefix: 'WG' });
    assert.equal(header(smtp.sent[0].raw, 'Subject'), 'WG: Angebot');
  } finally { smtp.restore(); }
});

test('sendForward: die zweite Sendung im selben Thread heißt „Re:“ und verweist mit In-Reply-To auf die erste', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a, last } = make({ [key]: thread() });
    await a.sendForward!(key, { text: 'Eins', files: three(), subjectPrefix: 'WG' });
    smtp.tick(2000);
    const first = last()[key].lastMid!;
    await a.sendForward!(key, { text: 'Zwei', files: [pdf('d.pdf')], subjectPrefix: 'WG' });
    assert.equal(header(smtp.sent[0].raw, 'Subject'), 'WG: Angebot');
    assert.equal(header(smtp.sent[1].raw, 'Subject'), 'Re: Angebot');
    assert.equal(header(smtp.sent[1].raw, 'In-Reply-To'), first);
    assert.equal((await simpleParser(smtp.sent[1].raw)).attachments.length, 1);
  } finally { smtp.restore(); }
});

test('sendForward: ohne subjectPrefix bleibt der Betreff unverändert, auch bei der ersten Mail', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a } = make({ [key]: thread() });
    await a.sendForward!(key, { text: 'x', files: [pdf('a.pdf')] });
    assert.equal(header(smtp.sent[0].raw, 'Subject'), 'Angebot');
  } finally { smtp.restore(); }
});

test('sendForward: mit html enthält die Mail einen HTML-Teil neben dem Text', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a } = make({ [key]: thread() });
    await a.sendForward!(key, { text: 'Kopf', html: '<p>Original <b>fett</b></p>', files: [pdf('a.pdf')], subjectPrefix: 'WG' });
    const raw = smtp.sent[0].raw.toString('utf8');
    assert.match(raw, /^Content-Type: text\/html/mi);
    assert.match(raw, /^Content-Type: text\/plain/mi);
    const parsed = await simpleParser(smtp.sent[0].raw);
    assert.match(String(parsed.html), /<p>Original <b>fett<\/b><\/p>/);
    assert.equal(parsed.attachments.length, 1);
  } finally { smtp.restore(); }
});

test('sendForward: ohne html gibt es keinen text/html-Teil', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a } = make({ [key]: thread() });
    await a.sendForward!(key, { text: 'Nur Text', files: three(), subjectPrefix: 'WG' });
    assert.doesNotMatch(smtp.sent[0].raw.toString('utf8'), /^Content-Type: text\/html/mi);
  } finally { smtp.restore(); }
});

test('sendForward: die Signatur steht im Text und im HTML (vor </body>)', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const ev = { saveSession() {}, status() {}, log() {} } as unknown as AdapterEvents;
    const a = new EmailAdapter({ ...cfg, signature: 'Max Muster' }, JSON.stringify({ boxes: {}, threads: { [key]: thread() } }), ev);
    await a.sendForward!(key, { text: 'Kopf', html: '<html><body><p>x</p></body></html>', files: [], subjectPrefix: 'WG' });
    const parsed = await simpleParser(smtp.sent[0].raw);
    assert.match(parsed.text ?? '', /-- \s*\n?Max Muster/);
    assert.match(String(parsed.html), /<p>x<\/p><br>-- <br>Max Muster<\/body>/);
  } finally { smtp.restore(); }
});

test('sendForward: CR/LF im Betreff des Threads erzeugt keinen zusätzlichen Header', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Hi');
    const { a } = make({ [key]: thread({ subj: 'Hi\r\nBcc: evil@example.com' }) });
    await a.sendForward!(key, { text: 'x', files: [], subjectPrefix: 'WG' });
    const raw = smtp.sent[0].raw.toString('utf8');
    const head = raw.slice(0, raw.indexOf('\r\n\r\n'));
    assert.equal(header(smtp.sent[0].raw, 'Bcc'), undefined);
    assert.doesNotMatch(head, /^Bcc:/mi);
    assert.equal(header(smtp.sent[0].raw, 'Subject'), 'WG: Hi Bcc: evil@example.com');
    assert.deepEqual(smtp.sent[0].envelope.to, ['anna@example.de']);
  } finally { smtp.restore(); }
});

test('sendForward: scheitert sendMail, bleibt der Thread unverändert und der Fehler kommt an', async () => {
  const smtp = mockSmtp(new Error('Netz weg'));
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a, saved } = make({ [key]: thread() });
    await assert.rejects(a.sendForward!(key, { text: 'x', files: three(), subjectPrefix: 'WG' }), /E-Mail nicht gesendet: Netz weg/);
    smtp.tick(2000);
    assert.equal(saved.length, 0);
    // Der Betreff blieb änderbar, weil nichts rausging
    assert.equal((await a.retitle(key, 'Rechnung')).title, 'Rechnung');
  } finally { smtp.restore(); }
});

test('sendForward: unbekannte Chat-ID ergibt „Zu diesem Chat fehlt die Ursprungs-Mail“', async () => {
  const smtp = mockSmtp();
  try {
    const { a } = make();
    await assert.rejects(a.sendForward!('anna@example.de|0000000000', { text: 'x', files: [] }), /Zu diesem Chat fehlt die Ursprungs-Mail/);
    assert.equal(smtp.sent.length, 0);
  } finally { smtp.restore(); }
});

test('sendForward: nach retitle heißt die erste Mail „WG: <neuer Betreff>“', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Alt');
    const { a } = make({ [key]: thread({ subj: 'Alt' }) });
    const t = await a.retitle(key, 'Neu');
    await a.sendForward!(t.remoteId, { text: 'Kopf', files: [pdf('a.pdf')], subjectPrefix: 'WG' });
    assert.equal(header(smtp.sent[0].raw, 'Subject'), 'WG: Neu');
  } finally { smtp.restore(); }
});

// ---------- Ablage in „Gesendet“: Speichergrenze, send() wartet nie ----------

test('keepForSent: kehrt sofort zurück, auch wenn das Ablegen hängt, und zählt die gehaltenen Bytes', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { a } = make();
    const ad = a as any;
    ad.storeSent = () => new Promise(() => {}); // hängt für immer (IMAP ohne Antwort)
    ad.keepForSent('<m1@x>', Buffer.alloc(10));
    assert.equal(ad.sentPending, 10);
    mock.timers.tick(5000);
    assert.equal(ad.sentPending, 10); // bleibt gezählt, solange das Ablegen läuft
  } finally { mock.timers.reset(); }
});

test('keepForSent: über der Speichergrenze wird das Ablegen übersprungen, ohne Inhalt geloggt, und nichts zusätzlich gehalten', () => {
  const logs: string[] = [];
  const ev = { saveSession() {}, status() {}, log: (m: string) => logs.push(m) } as unknown as AdapterEvents;
  const a = new EmailAdapter(cfg, null, ev);
  const ad = a as any;
  ad.sentPending = EmailAdapter.SENT_PENDING_MAX - 5;
  ad.keepForSent('<geheim@example.de>', Buffer.alloc(10));
  assert.equal(ad.sentPending, EmailAdapter.SENT_PENDING_MAX - 5);
  assert.deepEqual(logs, ['[email] Gesendet-Ablage übersprungen (Speichergrenze)']);
});

// ---------- send(): SMTP-Fristen, kein Warten auf IMAP ----------

test('send: der SMTP-Transport bekommt Fristen für Verbindung, Begrüßung und Socket', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  let opts: any;
  const spy = mock.method(nodemailer, 'createTransport', (o: unknown) => { opts = o; return { sendMail: async () => ({}), close() {} }; });
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a } = make({ [key]: thread() });
    await a.sendText(key, 'Hallo');
    assert.equal(opts.connectionTimeout, 30_000);
    assert.equal(opts.greetingTimeout, 30_000);
    assert.equal(opts.socketTimeout, 300_000);
  } finally { spy.mock.restore(); mock.timers.reset(); }
});

test('send: sendForward kehrt zurück, auch wenn das Ablegen in „Gesendet“ ewig hängt, und der Thread ist aktualisiert', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a, saved } = make({ [key]: thread() });
    (a as any).storeSent = () => new Promise(() => {});
    const id = await a.sendForward!(key, { text: 'Kopf', files: [pdf('a.pdf')], subjectPrefix: 'WG' });
    assert.ok(id);
    assert.equal(smtp.sent.length, 1);
    smtp.tick(2000); // Speichern der Sitzung ist verzögert, das Ablegen (5 s) läuft noch nicht
    assert.ok(saved.length >= 1);
    assert.equal((a as any).sentPending, smtp.sent[0].raw.length);
  } finally { smtp.restore(); }
});

test('keepForSent: nach erfolgreichem Ablegen wird der Zähler wieder freigegeben', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { a } = make();
    const ad = a as any;
    ad.storeSent = () => Promise.resolve();
    ad.keepForSent('<m1@x>', Buffer.alloc(10));
    assert.equal(ad.sentPending, 10);
    mock.timers.tick(5000);
    await new Promise((r) => setImmediate(r));
    assert.equal(ad.sentPending, 0);
  } finally { mock.timers.reset(); }
});

test('keepForSent: scheitert das Ablegen, wird der Zähler freigegeben, nur die Meldung (ohne Adresse im Text des Aufrufers) geloggt und nichts wirft', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const logs: string[] = [];
    const ev = { saveSession() {}, status() {}, log: (m: string) => logs.push(m) } as unknown as AdapterEvents;
    const a = new EmailAdapter(cfg, null, ev);
    const ad = a as any;
    ad.storeSent = () => Promise.reject(new Error('IMAP weg'));
    ad.keepForSent('<m1@x>', Buffer.alloc(10));
    mock.timers.tick(5000);
    await new Promise((r) => setImmediate(r));
    assert.equal(ad.sentPending, 0);
    assert.deepEqual(logs, ['Gesendet ablegen: IMAP weg']);
  } finally { mock.timers.reset(); }
});

test('keepForSent: genau an der Grenze (Summe = 64 MiB) wird noch abgelegt, ein Byte mehr wird übersprungen', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const logs: string[] = [];
    const ev = { saveSession() {}, status() {}, log: (m: string) => logs.push(m) } as unknown as AdapterEvents;
    const ad = new EmailAdapter(cfg, null, ev) as any;
    ad.storeSent = () => new Promise(() => {});
    ad.sentPending = EmailAdapter.SENT_PENDING_MAX - 10;
    ad.keepForSent('<a@x>', Buffer.alloc(10));
    assert.equal(ad.sentPending, EmailAdapter.SENT_PENDING_MAX);
    assert.equal(logs.length, 0);
    ad.keepForSent('<b@x>', Buffer.alloc(1));
    assert.equal(ad.sentPending, EmailAdapter.SENT_PENDING_MAX);
    assert.equal(logs.length, 1);
    assert.equal(EmailAdapter.SENT_PENDING_MAX, 64 * 1024 * 1024);
  } finally { mock.timers.reset(); }
});

test('mailSignature: liefert die getrimmte Signatur, ohne Signatur undefined', () => {
  const ev = { saveSession() {}, status() {}, log() {} } as unknown as AdapterEvents;
  assert.equal(new EmailAdapter({ ...cfg, signature: '  Max Muster \n' }, null, ev).mailSignature(), 'Max Muster');
  assert.equal(new EmailAdapter({ ...cfg, signature: '   ' }, null, ev).mailSignature(), undefined);
  assert.equal(new EmailAdapter(cfg, null, ev).mailSignature(), undefined);
});

test('sendForward: in einen Thread, der schon eine Mail hat, bleibt der Betreff ohne „WG:“ (Antwort im bestehenden Thread)', async () => {
  const smtp = mockSmtp();
  try {
    const key = threadKey('anna@example.de', 'Angebot');
    const { a } = make({ [key]: thread({ lastMid: '<1@x>', refs: ['<1@x>'], lastTs: 5 }) });
    await a.sendForward!(key, { text: 'Kopf', files: [pdf('a.pdf')], subjectPrefix: 'WG' });
    const subject = header(smtp.sent[0].raw, 'Subject')!;
    assert.doesNotMatch(subject, /WG/);
    assert.match(subject, /Angebot/);
    assert.equal(header(smtp.sent[0].raw, 'In-Reply-To'), '<1@x>');
  } finally { smtp.restore(); }
});
