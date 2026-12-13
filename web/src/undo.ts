import { useSyncExternalStore } from 'react';

/**
 * Löschen, Archivieren & Co. überall gleich: sofort ausführen (bzw. sofort ausblenden), unten erscheint
 * ein Hinweis mit „Rückgängig“. Erst nach Ablauf der Frist geht die Aktion wirklich an den Server.
 * Wird die App vorher in den Hintergrund geschickt, läuft alles Offene sofort (sonst ginge es verloren).
 */
export type UndoItem = {
  id: number;
  label: string;
  /** Message- oder Chat-IDs, die bis zum Ausführen ausgeblendet werden */
  hide: string[];
  run: () => Promise<unknown> | unknown;
  onUndo?: () => void;
  onError?: (msg: string) => void;
  timer: number;
  notice?: boolean;
};

const DELAY = 5000;
let items: UndoItem[] = [];
let hidden = new Set<string>();
const subs = new Set<() => void>();
let nextId = 1;

function emit() {
  items = [...items];
  hidden = new Set(items.flatMap((x) => x.hide));
  subs.forEach((f) => f());
}

async function fire(id: number) {
  const it = items.find((x) => x.id === id);
  if (!it) return;
  clearTimeout(it.timer);
  try { await it.run(); }
  catch (e: any) { it.onError?.(e?.message ?? String(e)); }
  // erst danach einblenden-sperre lösen: der Server meldet das Entfernen meist schon vorher
  items = items.filter((x) => x.id !== id);
  emit();
}

/** Aktion mit Rückgängig-Frist. Gibt eine Funktion zurück, die sie sofort ausführt. */
export function undoable(label: string, run: UndoItem['run'], opt: { hide?: string[]; onUndo?: () => void; onError?: (msg: string) => void } = {}) {
  const id = nextId++;
  // höchstens ein Hinweis sichtbar: ältere sofort ausführen
  for (const old of [...items]) if (!old.notice) void fire(old.id);
  const timer = window.setTimeout(() => void fire(id), DELAY);
  items.push({ id, label, hide: opt.hide ?? [], run, onUndo: opt.onUndo, onError: opt.onError, timer });
  emit();
  return () => fire(id);
}

export function undo(id: number) {
  const it = items.find((x) => x.id === id);
  if (!it) return;
  clearTimeout(it.timer);
  items = items.filter((x) => x.id !== id);
  emit();
  it.onUndo?.();
}

/** Kurzer Hinweis ohne Rückgängig (z. B. ein Fehler nach Ablauf der Frist) */
export function notice(label: string) {
  const id = nextId++;
  items.push({ id, label, hide: [], run: () => {}, timer: 0, notice: true } as UndoItem);
  emit();
  window.setTimeout(() => { items = items.filter((x) => x.id !== id); emit(); }, 3500);
}

export function flushUndo() { for (const it of [...items]) if (!it.notice) void fire(it.id); }

const subscribe = (f: () => void) => { subs.add(f); return () => subs.delete(f); };
export const useUndo = () => useSyncExternalStore(subscribe, () => items);
/** IDs (Nachrichten oder Chats), die gerade auf Ausführung warten und deshalb nicht angezeigt werden */
export const useUndoHidden = () => useSyncExternalStore(subscribe, () => hidden);

if (typeof document !== 'undefined') {
  // App wird geschlossen oder in den Hintergrund gelegt: nichts verlieren
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushUndo(); });
  window.addEventListener('pagehide', flushUndo);
}
