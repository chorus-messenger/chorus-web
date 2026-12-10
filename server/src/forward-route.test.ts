import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { FORWARD_MARKER } from './forward.js';

/**
 * Route `POST /api/messages/:id/forward` mit dem echten Server (src/index.ts als Kindprozess, DEMO=1, temporäres DATA_DIR, nur 127.0.0.1).
 * index.ts startet beim Import und exportiert die App nicht, deshalb gibt es kein `app.inject`; geprüft wird über echtes HTTP.
 * Ein Vorlauf-Modul (--import) lässt im Kindprozess gezielt Fehler auftreten (SMTP-Ablehnung, Speicherfehler), gesteuert über eine Flag-Datei,
 * und beendet den Kindprozess, wenn der Elternprozess (und damit die stdin-Pipe) wegfällt. Nichts geht ins Netz, es gibt nur Demo-Konten.
 */
const srcDir = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'chorus-route-'));
const dataDir = join(root, 'data');
const flagFile = join(root, 'fault');
const preload = join(root, 'preload.mjs');
let child: ChildProcess | null = null;
let childExited: Promise<void> = Promise.resolve();

after(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await Promise.race([childExited, new Promise((r) => setTimeout(r, 3000))]);
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const T = { timeout: 60_000 };
const ADDR = 'bert@example.de';
const SMTP_TEXT = '550 <bert@example.de> unbekannt';
writeFileSync(preload, `
import { existsSync, readFileSync } from 'node:fs';
// Stirbt der Elternprozess, schließt sich die stdin-Pipe: dann endet auch dieser Prozess
process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));
process.stdin.resume();
const { DemoAdapter } = await import(${JSON.stringify(pathToFileURL(join(srcDir, 'adapters/demo.ts')).href)});
const { Store } = await import(${JSON.stringify(pathToFileURL(join(srcDir, 'db.ts')).href)});
const flag = () => (existsSync(${JSON.stringify(flagFile)}) ? readFileSync(${JSON.stringify(flagFile)}, 'utf8') : '');
const smtp = () => Object.assign(new Error(${JSON.stringify(SMTP_TEXT)}), { responseCode: 550 });
const sendForward = DemoAdapter.prototype.sendForward;
DemoAdapter.prototype.sendForward = async function (...a) {
  if (flag() === 'smtp') throw smtp();
  return sendForward.apply(this, a);
};
const sendText = DemoAdapter.prototype.sendText;
DemoAdapter.prototype.sendText = async function (...a) {
  if (flag() === 'text') throw smtp();
  return sendText.apply(this, a);
};
// Speicherfehler: nur beim Anlegen einer ausstehenden eigenen Nachricht (so legt der Hub die Blasen an), nicht bei eingehenden Nachrichten der Demo
const upsertMessage = Store.prototype.upsertMessage;
Store.prototype.upsertMessage = function (m, ...rest) {
  if (flag() === 'store' && m && m.status === 'pending' && m.fromMe) throw new Error('Platte voll bei ${ADDR}');
  return upsertMessage.call(this, m, ...rest);
};
`);

const freePort = () => new Promise<number>((res, rej) => {
  const s = createServer(); s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); });
});

const logLines: string[] = [];
let base = '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function startServer() {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  // Nur das Nötige an das Kind weitergeben, nicht die ganze Umgebung des Testlaufs
  const pass = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG'].filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]!]));
  const c = spawn(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(preload).href, join(srcDir, 'index.ts')], {
    cwd: join(srcDir, '..'),
    env: { ...pass, DATA_DIR: dataDir, PORT: String(port), HOST: '127.0.0.1', DEMO: '1', LOG_LEVEL: 'info', WEB_DIR: join(root, 'web') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child = c;
  let exited = false;
  childExited = new Promise<void>((r) => c.once('exit', () => { exited = true; r(); }));
  let buf = '';
  let listening = false;
  const take = (line: string) => { logLines.push(line); if (line.includes('Server listening at') && line.includes(`127.0.0.1:${port}`)) listening = true; };
  c.stdout!.on('data', (d) => { buf += d; const parts = buf.split('\n'); buf = parts.pop()!; parts.forEach(take); });
  c.stderr!.on('data', (d) => logLines.push(String(d)));
  // Bereit ist der eigene Server erst, wenn das Kind selbst meldet, dass es auf diesem Port lauscht (ein fremder Prozess auf dem Port zählt nicht)
  for (let i = 0; i < 300 && !listening; i++) {
    if (exited) throw new Error('Server vorzeitig beendet:\n' + logLines.slice(-20).join('\n'));
    await sleep(100);
  }
  if (!listening) throw new Error('Server startet nicht:\n' + logLines.slice(-20).join('\n'));
}

interface Session { cookie: string }
const api = async (s: Session | null, method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, {
    method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(s ? { cookie: s.cookie } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5_000),
  });
  const text = await r.text();
  let json: any = null; try { json = JSON.parse(text); } catch { /* kein JSON */ }
  return { status: r.status, json, text, setCookie: r.headers.get('set-cookie') };
};
const cookieOf = (r: { setCookie: string | null }): Session => ({ cookie: /sid=[^;]+/.exec(r.setCookie ?? '')![0] });
const key = () => randomBytes(32).toString('base64');

async function waitFor<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, what = 'Bedingung'): Promise<T> {
  for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await sleep(100); }
  throw new Error('Zeitüberschreitung: ' + what);
}

interface World { admin: Session; other: Session; ids: Record<string, string>; msgWithPdf: string; otherChats: any[] }
let worldPromise: Promise<World> | null = null;
/** Einmal einrichten; schlägt es fehl, schlagen alle weiteren Tests sofort mit demselben Fehler fehl */
const setup = () => (worldPromise ??= doSetup());
async function doSetup(): Promise<World> {
  await startServer();
  const adminKey = key();
  const admin = cookieOf(await api(null, 'POST', '/api/vault/setup', { name: 'Admin', salt: 'c2FsdA==', key: adminKey }));
  const chats = await waitFor(async () => { const r = await api(admin, 'GET', '/api/chats'); return r.status === 200 && r.json.some((c: any) => c.remoteId === 'mail-angebot') ? (r.json as any[]) : null; }, 'Demo-Chats');
  const ids: Record<string, string> = {};
  for (const c of chats) ids[c.remoteId] = c.id;
  const msgs = (await api(admin, 'GET', `/api/chats/${encodeURIComponent(ids['mail-angebot'])}/messages`)).json as any[];
  const msgWithPdf = msgs.find((m) => m.attachments?.length)!.id as string;
  const inv = await api(admin, 'POST', '/api/profiles', { name: 'Zweite' });
  const other = cookieOf(await api(null, 'POST', '/api/vault/setup', { profileId: inv.json.profile.id, invite: inv.json.invite, salt: 'c2FsdA==', key: key() }));
  const otherChats = await waitFor(async () => { const r = await api(other, 'GET', '/api/chats'); return r.status === 200 && r.json.some((c: any) => c.remoteId === 'anna') ? (r.json as any[]) : null; }, 'Chats des zweiten Profils');
  return { admin, other, ids, msgWithPdf, otherChats };
}
const fwd = (s: Session | null, id: string, body: unknown) => api(s, 'POST', `/api/messages/${encodeURIComponent(id)}/forward`, body);
const msgsOf = async (s: Session, chatId: string) => (await api(s, 'GET', `/api/chats/${encodeURIComponent(chatId)}/messages`)).json as any[];
const setFault = (v: string) => { if (v) writeFileSync(flagFile, v); else if (existsSync(flagFile)) rmSync(flagFile); };

/** Alle Anfragen bis hierher sind im Log abgeschlossen: eine Sentinel-Anfrage senden und auf die Zeilen aller Anfragen warten (Negativprüfungen sehen so das ganze Log) */
async function settle(start: number, requests: number) {
  await api(null, 'GET', '/api/state');
  const done = () => logLines.slice(start).filter((l) => l.includes('request completed')).length;
  await waitFor(() => done() >= requests + 1, `Logzeilen von ${requests + 1} Anfragen`);
}
const fresh = (start: number) => logLines.slice(start);

test('Route forward: ohne Sitzung 401', T, async () => {
  const w = await setup();
  const r = await fwd(null, w.msgWithPdf, { chatIds: [w.ids.anna] });
  assert.equal(r.status, 401);
  assert.deepEqual(r.json, { error: 'Nicht angemeldet' });
});

test('Route forward: mit ungültigem Cookie 401', T, async () => {
  const w = await setup();
  assert.equal((await fwd({ cookie: 'sid=gibtsnicht' }, w.msgWithPdf, { chatIds: [w.ids.anna] })).status, 401);
});

test('Route forward: Antwort { ok: true, count } bei gültigem Ziel, count zählt verschiedene Ziele', T, async () => {
  const w = await setup();
  const r = await fwd(w.admin, w.msgWithPdf, { chatIds: [w.ids.anna, w.ids.anna, w.ids['mail-termin']] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, count: 2 });
  // Das Senden läuft im Hintergrund: abwarten, damit es keinen späteren Test (Fehlerflags) stört
  for (const k of ['anna', 'mail-termin']) {
    await waitFor(async () => (await msgsOf(w.admin, w.ids[k])).some((m) => m.fromMe && m.status !== 'pending' && m.attachments?.length), `Weiterleitung nach ${k} abgeschlossen`);
  }
});

test('Route forward: Formfehler ergeben 400, und zwar vor 404 (auch bei unbekannter Nachricht)', T, async () => {
  const w = await setup();
  for (const body of [{}, { chatIds: [] }, { chatIds: 'x' }, { chatIds: [1] }, { chatIds: [''] }, null]) {
    const known = await fwd(w.admin, w.msgWithPdf, body);
    assert.equal(known.status, 400, JSON.stringify(body));
    assert.equal(known.json.error, 'Kein Zielchat gewählt');
    const unknown = await fwd(w.admin, 'gibt-es-nicht', body);
    assert.equal(unknown.status, 400, 'Formfehler müssen vor „Nachricht unbekannt“ kommen: ' + JSON.stringify(body));
  }
});

test('Route forward: unbekannte Nachricht ergibt 404, unbekannter Zielchat ergibt 400', T, async () => {
  const w = await setup();
  assert.equal((await fwd(w.admin, 'gibt-es-nicht', { chatIds: [w.ids.anna] })).status, 404);
  assert.equal((await fwd(w.admin, w.msgWithPdf, { chatIds: ['gibt-es-nicht'] })).status, 400);
});

test('Route forward: fremdes Profil sieht weder die Nachricht (404) noch darf es an fremde Chats senden (400); es entsteht keine neue ausgehende Nachricht und keine Weiterleitung', T, async () => {
  const w = await setup();
  // „emma“ wird von keinem anderen Test beschrieben, und Auto-Antworten der Demo sind nie fromMe: Änderungen hier stammen nur aus diesem Test
  const target = w.ids.emma;
  const outgoing = async () => new Set((await msgsOf(w.admin, target)).filter((m) => m.fromMe).map((m) => m.id as string));
  const before = await outgoing();
  const otherAnna = w.otherChats.find((c) => c.remoteId === 'anna');
  const otherMsgs = await msgsOf(w.other, otherAnna.id);
  const own = otherMsgs.find((m) => !m.deleted && (m.text || m.attachments?.length));
  assert.ok(own, 'das zweite Profil hat keine eigene Nachricht');
  // Nachricht des Admins, Ziel im eigenen Profil
  assert.equal((await fwd(w.other, w.msgWithPdf, { chatIds: [otherAnna.id] })).status, 404);
  // Eigene Nachricht, aber Zielchat des Admins: für das fremde Profil gibt es den Chat nicht
  assert.equal((await fwd(w.other, own.id, { chatIds: [target] })).status, 400);
  // Beide Anfragen zusammen: nichts ist im Zielchat des Admins gelandet
  await sleep(500);
  const afterMsgs = await msgsOf(w.admin, target);
  const added = afterMsgs.filter((m) => m.fromMe && !before.has(m.id));
  assert.deepEqual(added, []);
  assert.ok(!afterMsgs.some((m) => String(m.text ?? '').includes(FORWARD_MARKER) && m.fromMe && !before.has(m.id)));
  // Und im Chat des zweiten Profils: ebenfalls keine Weiterleitung entstanden
  assert.ok(!(await msgsOf(w.other, otherAnna.id)).some((m) => m.fromMe && String(m.text ?? '').includes(FORWARD_MARKER)));
});

test('Route forward: 4xx-Antworten werden nicht mit Inhalten geloggt (keine IDs, keine Chat-Namen)', T, async () => {
  const w = await setup();
  const start = logLines.length;
  await fwd(w.admin, 'gibt-es-nicht-geheim', { chatIds: [w.ids.anna] });
  await fwd(w.admin, w.msgWithPdf, { chatIds: ['zielchat-geheim'] });
  await fwd(w.admin, 'gibt-es-nicht-geheim', {});
  await settle(start, 3);
  const text = fresh(start).join('\n');
  assert.ok(text.includes('request completed'), 'das Log enthält die Anfragen noch gar nicht');
  assert.ok(!text.includes('geheim'), text);
  assert.ok(!text.includes(w.msgWithPdf), text);
  assert.ok(!fresh(start).some((l) => l.includes('Anfrage fehlgeschlagen')));
});

test('Route forward: SMTP-Ablehnung beim Senden zeigt in der Antwort nichts (Senden läuft im Hintergrund), das Log hat keine Adresse und keinen SMTP-Text', T, async () => {
  const w = await setup();
  setFault('smtp');
  try {
    const start = logLines.length;
    const r = await fwd(w.admin, w.msgWithPdf, { chatIds: [w.ids['mail-termin']] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, count: 1 });
    await waitFor(() => fresh(start).some((l) => l.includes('Senden fehlgeschlagen (550)')), 'Fehlerzeile des Hubs');
    await settle(start, 1);
    const text = fresh(start).join('\n');
    assert.ok(!text.includes(ADDR), text);
    assert.ok(!text.includes('unbekannt'), text);
  } finally { setFault(''); }
});

test('Route forward: Speicherfehler vor der Antwort ergibt quiet 500 mit fester Meldung; Antwort und Log ohne Adresse und Freitext, das Log nur { status, name }', T, async () => {
  const w = await setup();
  setFault('store');
  try {
    const start = logLines.length;
    const r = await fwd(w.admin, w.msgWithPdf, { chatIds: [w.ids['mail-termin']] });
    assert.equal(r.status, 500);
    assert.deepEqual(r.json, { error: 'Die Weiterleitung konnte nicht zwischengespeichert werden.' });
    assert.ok(!r.text.includes(ADDR) && !r.text.includes('Platte'));
    await settle(start, 1);
    const mine = await waitFor(() => { const l = fresh(start).filter((x) => x.includes('Anfrage fehlgeschlagen')); return l.length ? l : null; }, 'Fehlerzeile des Handlers');
    assert.equal(mine.length, 1);
    const j = JSON.parse(mine[0]);
    assert.equal(j.status, 500);
    assert.equal(j.name, 'Error');
    assert.equal(j.code, undefined);
    assert.equal(j.err, undefined);
    const text = fresh(start).join('\n');
    assert.ok(!text.includes(ADDR), text);
    assert.ok(!text.includes('Platte'), text);
    assert.ok(!text.includes('stack'), text);
  } finally { setFault(''); }
});

test('Route forward: nach dem Speicherfehler geht die nächste Weiterleitung wieder durch (nichts bleibt reserviert)', T, async () => {
  const w = await setup();
  const r = await fwd(w.admin, w.msgWithPdf, { chatIds: [w.ids['mail-termin']] });
  assert.equal(r.status, 200);
});

test('Route send: SMTP-Ablehnung ergibt quiet 502 mit fester Meldung und shown; Antwort ohne Adresse, das Log nur { status, code, name }', T, async () => {
  const w = await setup();
  setFault('text');
  try {
    const start = logLines.length;
    const r = await api(w.admin, 'POST', `/api/chats/${encodeURIComponent(w.ids['mail-termin'])}/send`, { text: 'Geheimer Text' });
    assert.equal(r.status, 502);
    assert.deepEqual(r.json, { error: 'Die Nachricht konnte nicht gesendet werden.', shown: true });
    assert.ok(!r.text.includes(ADDR) && !r.text.includes('unbekannt'));
    await settle(start, 1);
    const mine = await waitFor(() => { const l = fresh(start).filter((x) => x.includes('Anfrage fehlgeschlagen')); return l.length ? l : null; }, 'Fehlerzeile des Handlers');
    assert.equal(mine.length, 1);
    const j = JSON.parse(mine[0]);
    assert.deepEqual({ status: j.status, code: j.code, name: j.name }, { status: 502, code: '550', name: 'Error' });
    assert.equal(j.err, undefined);
    const text = fresh(start).join('\n');
    assert.ok(!text.includes(ADDR), text);
    assert.ok(!text.includes('unbekannt'), text);
    assert.ok(!text.includes('Geheimer Text'), text);
  } finally { setFault(''); }
});

test('Route send: ein 4xx-Fehler (leerer Text) ergibt 400 mit eigener Meldung und steht nicht als Serverfehler im Log', T, async () => {
  const w = await setup();
  const start = logLines.length;
  const r = await api(w.admin, 'POST', `/api/chats/${encodeURIComponent(w.ids['mail-termin'])}/send`, { text: '   ' });
  assert.equal(r.status, 400);
  assert.deepEqual(r.json, { error: 'Leere Nachricht' });
  await settle(start, 1);
  assert.ok(fresh(start).some((l) => l.includes('request completed')));
  assert.ok(!fresh(start).some((l) => l.includes('Anfrage fehlgeschlagen')));
});
