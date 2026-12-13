import { api, ApiError } from './api';
import { outbox } from './outbox';
import { T } from './i18n';

/**
 * Offline schreiben (Idee 8): Kommt eine Nachricht nicht beim Server an, weil das Netz fehlt (Zug, Keller),
 * landet sie in einer Warteschlange auf dem Gerät (IndexedDB, übersteht auch das Schließen der App).
 * Im Chat steht sie als Blase mit Uhr. Sobald wieder Verbindung da ist, geht alles der Reihe nach raus.
 */
export interface Queued {
  qid: string; chatId: string; created: number;
  text?: string; replyTo?: string | null; translate?: boolean;
  file?: Blob; name?: string; fileKind?: 'image' | 'video' | 'file'; width?: number; height?: number; caption?: string;
}

const DB = 'chorus-out', STORE = 'q';
let dbp: Promise<IDBDatabase> | null = null;
const shown = new Map<string, number>(); // qid → Blase im outbox
let flushing = false;

function db(): Promise<IDBDatabase> {
  return dbp ??= new Promise((ok, bad) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'qid' });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => { dbp = null; bad(r.error); };
  });
}
async function op<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return new Promise((ok, bad) => { const r = fn(d.transaction(STORE, mode).objectStore(STORE)); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
}

/** Netz weg (fetch scheitert ohne Antwort) – im Gegensatz zu einem Fehler, den der Server gemeldet hat */
export const isNetworkError = (e: unknown) => !(e instanceof ApiError) && (e instanceof TypeError || !navigator.onLine);

function show(q: Queued) {
  if (shown.has(q.qid)) return;
  const kind = q.file ? (q.fileKind ?? 'file') : 'text';
  const id = outbox.add({ chatId: q.chatId, name: q.name ?? '', kind, text: q.text, caption: q.caption,
    url: q.file && (kind === 'image' || kind === 'video') ? URL.createObjectURL(q.file) : null });
  outbox.update(id, { phase: 'offline' });
  shown.set(q.qid, id);
}

/** In die Warteschlange legen und gleich als wartende Blase zeigen */
export async function enqueue(q: Omit<Queued, 'qid' | 'created'>) {
  const item: Queued = { ...q, qid: crypto.randomUUID(), created: Date.now() };
  show(item);
  try { await op('readwrite', (s) => s.put(item)); } catch { /* ohne IndexedDB: nur bis zum Schließen der App */ mem.push(item); }
  scheduleRetry();
}
const mem: Queued[] = [];

async function all(): Promise<Queued[]> {
  try { return [...(await op<Queued[]>('readonly', (s) => s.getAll())), ...mem].sort((a, b) => a.created - b.created); }
  catch { return [...mem]; }
}
async function drop(q: Queued) {
  const i = mem.indexOf(q); if (i >= 0) mem.splice(i, 1);
  try { await op('readwrite', (s) => s.delete(q.qid)); } catch { /* ignore */ }
}

/** Alles Wartende senden (der Reihe nach). Bricht beim ersten Netzfehler ab und versucht es später wieder. */
export async function flushQueue() {
  if (flushing) return;
  flushing = true;
  try {
    for (const q of await all()) {
      show(q);
      const oid = shown.get(q.qid)!;
      outbox.update(oid, { phase: q.file ? 'upload' : 'work', error: undefined });
      try {
        if (q.file) {
          await api.upload(q.chatId, q.file, q.name ?? 'datei', { caption: q.caption, width: q.width, height: q.height, translate: q.translate, replyTo: q.replyTo ?? undefined,
            onProgress: (p) => outbox.update(oid, p >= 1 ? { progress: 1, phase: 'work' } : { progress: p }) });
        } else await api.send(q.chatId, q.text ?? '', q.replyTo, q.translate);
        await drop(q);
        outbox.remove(oid); shown.delete(q.qid);
      } catch (e) {
        if (isNetworkError(e)) { outbox.update(oid, { phase: 'offline' }); scheduleRetry(); return; }
        // Der Server hat abgelehnt (z. B. Messenger getrennt): nicht endlos wiederholen, Blase zeigt den Fehler
        await drop(q);
        outbox.update(oid, { phase: 'error', error: (e as Error).message || T('Fehler') });
        shown.delete(q.qid);
      }
    }
  } finally { flushing = false; }
}

let retry = 0;
function scheduleRetry() {
  clearTimeout(retry);
  retry = window.setTimeout(() => { if (navigator.onLine) void flushQueue(); else scheduleRetry(); }, 20_000);
}

/** Beim Start: Wartendes wieder anzeigen und senden */
export async function restoreQueue() {
  const items = await all();
  items.forEach(show);
  if (items.length) void flushQueue();
}

if (typeof window !== 'undefined') window.addEventListener('online', () => void flushQueue());
