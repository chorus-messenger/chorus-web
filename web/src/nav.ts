/**
 * Verlauf so führen, dass „Zurück“ (Wischen vom linken Rand auf iOS, Zurück-Taste) immer Sinn ergibt:
 * - Die Chatliste ist immer der erste Eintrag dieses Dokuments. Auf ihr gibt es nichts zum Zurückgehen,
 *   iOS bietet dort also kein Zurück-Wischen an (vorher führte es teils ins schwarze Nichts).
 * - Ein Chat liegt immer direkt über der Liste. Startet die App direkt in einem Chat (Benachrichtigung
 *   angetippt, #chat=… in der Adresse), wird die Liste darunter gelegt – vorher ging dann weder Wischen
 *   noch der Zurück-Knopf.
 *
 * Jeder Eintrag bekommt dafür seine Nummer im Dokument (history.state.ci). Browser können keine Einträge löschen,
 * aber zurückgehen: goRoot() springt zum ersten Eintrag und schreibt ihn (bevor die App das Popstate sieht) auf die
 * Liste um. Übersprungene Einträge werden zu „Vorwärts“-Einträgen, die Chorus nirgends anbietet.
 */

type St = Record<string, unknown> & { ci?: number };

const cur = () => Number((history.state as St | null)?.ci) || 0;
const asObj = (s: unknown): St => (s && typeof s === 'object' ? (s as St) : {});

const push0 = history.pushState.bind(history);
const replace0 = history.replaceState.bind(history);
// Alle Stellen der App (Einstellungen, Bildansicht, Dateiansicht …) tragen damit automatisch ihre Nummer
history.pushState = (s: unknown, t: string, url?: string | URL | null) => push0({ ...asObj(s), ci: cur() + 1 }, t, url);
history.replaceState = (s: unknown, t: string, url?: string | URL | null) => replace0({ ...asObj(s), ci: asObj(s).ci ?? cur() }, t, url);

/** Nummer des ersten Eintrags dieses Dokuments (history.state übersteht Neuladen, ist also nicht immer 0) */
const base = cur();
const listUrl = () => location.pathname + location.search;

let pending: (() => void)[] | null = null;
// Muss vor dem Popstate-Listener der App laufen: nav.ts wird deshalb vor App importiert
window.addEventListener('popstate', () => {
  if (!pending) return;
  const run = pending;
  pending = null;
  replace0({ ci: base }, '', listUrl());
  // Erst nach den übrigen Popstate-Listenern weitermachen (die App liest dann schon die Liste)
  setTimeout(() => run.forEach((f) => f()), 0);
});

/** Gibt es hinter dem aktuellen Eintrag noch einen von Chorus? */
export const canGoBack = () => cur() > base;

/** Zur Chatliste als erstem Eintrag, ohne dass dahinter etwas übrig bleibt. `then` läuft, wenn sie erreicht ist. */
export function goRoot(then?: () => void) {
  const steps = cur() - base;
  if (pending) { if (then) pending.push(then); return; }
  if (steps <= 0) {
    const was = location.hash;
    replace0({ ci: base }, '', listUrl());
    if (was) window.dispatchEvent(new HashChangeEvent('hashchange'));
    then?.();
    return;
  }
  pending = then ? [then] : [];
  history.go(-steps);
}

/** Neuen Eintrag mit Adresse (#…) anlegen und wie ein Hash-Wechsel melden (setzt u. a. die iOS-Streifenfarbe neu) */
export function pushHash(hash: string, state?: Record<string, unknown>) {
  history.pushState(state ?? null, '', hash);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

/** Chat öffnen: immer direkt über der Liste. Ein anderer offener Chat wird ersetzt, statt sich zu stapeln. */
export function goChat(id: string) {
  const hash = '#chat=' + encodeURIComponent(id);
  if (location.hash === hash) return;
  const steps = cur() - base;
  // Genau ein Chat über der Liste (ohne Einstellungen, Bildansicht …): ersetzen
  if (steps === 1 && /^#chat=[^&]+$/.test(location.hash) && !asObj(history.state).lightbox && !asObj(history.state).fileViewer) {
    history.replaceState(null, '', hash);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    return;
  }
  if (steps > 0) { goRoot(() => pushHash(hash)); return; }
  pushHash(hash);
}

// Start direkt mit Adresse (Benachrichtigung angetippt, Einstellungen nach Neuladen ohne Verlauf):
// die Liste darunterlegen, damit Zurück dorthin führt.
if (!canGoBack() && location.hash && !new URLSearchParams(location.search).has('solo')) {
  const hash = location.hash;
  const chat = hash.match(/chat=[^&]+/)?.[0];
  const settings = /(?:^#|&)settings/.test(hash);
  replace0({ ci: base }, '', listUrl());
  if (chat) push0({ ci: base + 1 }, '', '#' + chat);
  if (settings) push0({ ci: cur() + 1, sd: 1 }, '', hash);
  else if (!chat) push0({ ci: base + 1 }, '', hash);
}

// Mit Zurück-Wischen in ein früheres Dokument geraten (iOS hat die alte Seite eingefroren aufbewahrt):
// die Seite frisch laden, statt einen eingefrorenen, schwarzen oder nicht mehr verbundenen Stand zu zeigen.
window.addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
