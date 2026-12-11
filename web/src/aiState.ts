import { useSyncExternalStore } from 'react';
import { api, type AiProvider, type AiSettings } from './api';
import { T } from './i18n';

/** KI-Einstellungen einmal laden und überall teilen */
let current: AiSettings | null = null;
const subs = new Set<() => void>();
const notify = () => subs.forEach((f) => f());
let queue: Promise<unknown> = Promise.resolve();
/** Sitzungskennung: ändert sich bei Abmelden, Entsperren und Profilwechsel. Wartende Speichervorgänge und späte Antworten der alten Sitzung werden verworfen. */
let epoch = 0;
let loading: { ep: number; p: Promise<void> } | null = null;
/** Je Dienst hochgezählt, wenn Schlüssel oder Adresse sich geändert haben: Modelllisten laden dann neu (auch nach einem Seitenwechsel) */
let revs: Partial<Record<AiProvider, number>> = {};

export const aiState = {
  get: () => current,
  set(s: AiSettings) { current = s; notify(); },
  rev: (p: AiProvider) => revs[p] ?? 0,
  bump(p: AiProvider) { revs = { ...revs, [p]: (revs[p] ?? 0) + 1 }; notify(); },
  /**
   * Sitzung beendet oder gewechselt: Stand, Kette, laufendes Laden und Zähler verwerfen. Neu geladen wird erst beim nächsten
   * Abonnieren (`useAi`; nach Entsperren baut `Main key={gen}` neu auf). Kein Laden hier, sonst Schleife über 401.
   */
  reset() {
    epoch++; queue = Promise.resolve(); loading = null;
    const changed = current !== null || Object.keys(revs).length > 0;
    current = null; revs = {};
    if (changed) { notify(); }
  },
  /** Speichern: eine Kette für die ganze App, damit keine ältere Antwort eine neuere überschreibt. `bump`: Dienst, dessen Modellliste danach neu geladen wird. */
  save(patch: Record<string, string | null>, bump?: AiProvider): Promise<AiSettings> {
    const ep = epoch;
    const p = queue.then(async () => {
      const changed = () => new Error(T('Die Sitzung hat sich geändert. Bitte noch einmal versuchen.'));
      if (ep !== epoch) { throw changed(); }
      let r: AiSettings;
      try {
        r = await api.ai.save(patch);
      } catch (e) {
        // der Patch kann trotz Fehler oder Zeitlimit angekommen sein
        if (ep === epoch) { void aiState.refresh(); }
        throw e;
      }
      if (ep !== epoch) { throw changed(); }
      current = r;
      if (bump) { revs = { ...revs, [bump]: (revs[bump] ?? 0) + 1 }; }
      notify();
      return r;
    });
    queue = p.catch(() => {});
    return p;
  },
  /** Lädt die Einstellungen; gleichzeitige Aufrufe teilen eine Anfrage, eine Anfrage der alten Sitzung gilt nicht für die neue */
  refresh(): Promise<void> {
    if (loading && loading.ep === epoch) { return loading.p; }
    const ep = epoch;
    const entry = { ep, p: Promise.resolve() };
    entry.p = (async () => {
      try { const r = await api.ai.settings(); if (ep === epoch) { aiState.set(r); } } catch { /* später erneut */ }
      finally { if (loading === entry) { loading = null; } }
    })();
    loading = entry;
    return entry.p;
  },
};
if (typeof window !== 'undefined') {
  window.addEventListener('inbox:session', () => aiState.reset());
  window.addEventListener('inbox:unauthorized', () => aiState.reset());
}
// Stabile Subscribe-Funktionen: eine neue Funktion je Render würde React zum Ab- und Anmelden bringen (und `refresh` erneut auslösen)
function subscribeLoading(f: () => void) { subs.add(f); if (!current) { void aiState.refresh(); } return () => { subs.delete(f); }; }
function subscribe(f: () => void) { subs.add(f); return () => { subs.delete(f); }; }
const getCurrent = () => current;
export function useAi(): AiSettings | null {
  return useSyncExternalStore(subscribeLoading, getCurrent);
}
/** Änderungszähler je Dienst (Schlüssel/Adresse), siehe `aiState.rev` */
export function useAiRev(p: AiProvider): number {
  return useSyncExternalStore(subscribe, () => aiState.rev(p));
}
