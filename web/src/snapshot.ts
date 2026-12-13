import type { Account, Chat, Message, ServerState } from './api';

/**
 * Letzter Stand der Oberfläche auf diesem Gerät (Chatliste, Konten, zuletzt geöffnete Chats).
 * iOS beendet die Web-App im Hintergrund oft. Beim nächsten Öffnen zeigen wir sofort diesen Stand
 * und gleichen im Hintergrund mit dem Server ab, statt erst das Logo und dann eine leere Liste zu zeigen.
 * Nur gespeichert, wenn „Auf diesem Gerät angemeldet bleiben“ aktiv ist (Schlüssel liegt ohnehin auf dem Gerät).
 *
 * Seit v2 in IndexedDB statt localStorage: kein Limit von ca. 5 MB, kein JSON-Umwandeln im Hauptthread,
 * dadurch mehr Chats und Nachrichten sofort da. main.tsx lädt den Stand vor dem ersten Zeichnen (preloadSnapshot).
 */
export interface Snapshot {
  v: 1;
  pid: string;
  server: ServerState;
  accounts: Account[];
  chats: Chat[];
  messages: [string, Message[]][];
}

const OLD_KEY = 'inbox:snap';
const DB = 'chorus-snap', STORE = 'snap', ID = 'v2';
const MAX_CHATS = 1000;
const MAX_OPEN = 25;
const MAX_MSGS = 80;

let cached: Snapshot | null = null;
let dbp: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  return dbp ??= new Promise((ok, bad) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => { dbp = null; bad(r.error); };
  });
}
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return new Promise((ok, bad) => {
    const r = fn(d.transaction(STORE, mode).objectStore(STORE));
    r.onsuccess = () => ok(r.result);
    r.onerror = () => bad(r.error);
  });
}

const valid = (s: Snapshot | null | undefined): s is Snapshot => !!s && s.v === 1 && !!s.server?.profile && Array.isArray(s.chats);

/** Vor dem ersten Zeichnen aufrufen. Höchstens kurz warten: hängt IndexedDB (kommt auf iOS vor), startet die App ohne Stand. */
export async function preloadSnapshot(): Promise<void> {
  // Alter Stand aus localStorage (bis v1): einmalig übernehmen und dort Platz schaffen
  try {
    const old = localStorage.getItem(OLD_KEY);
    if (old) { const s = JSON.parse(old) as Snapshot; if (valid(s)) cached = s; localStorage.removeItem(OLD_KEY); }
  } catch { /* ignore */ }
  if (typeof indexedDB === 'undefined') return;
  const read = tx<Snapshot | undefined>('readonly', (s) => s.get(ID)).then((s) => { if (valid(s)) cached = s; }).catch(() => {});
  await Promise.race([read, new Promise((r) => setTimeout(r, 400))]);
}

export function readSnapshot(pid: string | null): Snapshot | null {
  return pid && cached?.pid === pid ? cached : null;
}

export function clearSnapshot() {
  cached = null;
  try { localStorage.removeItem(OLD_KEY); } catch { /* ignore */ }
  if (typeof indexedDB !== 'undefined') void tx('readwrite', (s) => s.delete(ID)).catch(() => {});
}

/** recent = zuletzt geöffnete Chats, neueste zuerst */
export function writeSnapshot(pid: string, server: ServerState, accounts: Account[], chats: Chat[], messages: Map<string, Message[]>, recent: string[]) {
  const top = [...chats].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastTs - a.lastTs).slice(0, MAX_CHATS);
  const ids = [...new Set([...recent, ...top.slice(0, MAX_OPEN).map((c) => c.id)])].filter((id) => messages.get(id)?.length).slice(0, MAX_OPEN);
  const snap: Snapshot = { v: 1, pid, server, accounts, chats: top, messages: ids.map((id) => [id, messages.get(id)!.slice(-MAX_MSGS)]) };
  cached = snap;
  if (typeof indexedDB !== 'undefined') void tx('readwrite', (s) => s.put(snap, ID)).catch(() => {});
}

/** Neueste Nachricht im gespeicherten Stand je Chat (für das Vorladen: nur geänderte Chats neu holen) */
export function snapshotLastTs(snap: Snapshot | null): Map<string, number> {
  return new Map((snap?.messages ?? []).map(([id, ms]) => [id, ms.at(-1)?.ts ?? 0]));
}
