import { api } from './api';
import { applyAccent, applyBubbles, applyChatBg, applyShape } from './bubbles';

/**
 * Aussehen & Co. auf allen Geräten gleich: Bestimmte localStorage-Schlüssel werden im Profil auf dem Server
 * gespeichert und von dort auf jedes Gerät übernommen. Die vielen bestehenden Stellen schreiben weiter einfach
 * in localStorage; hier wird das Schreiben bemerkt und (gebündelt) zum Server geschickt.
 * „Nur auf diesem Gerät“ (inbox:prefsLocal = '1') schaltet das Abgleichen ab.
 */
const SYNCED = [
  'inbox:accent', 'inbox:bubbles', 'inbox:bubbleShape', 'inbox:chatbg', 'inbox:chatbgImg', 'inbox:chatThemes',
  'inbox:haptics', 'inbox:linkPreviews', 'inbox:sendAnim', 'inbox:emoji-tone', 'inbox:recent-emoji', 'inbox:lang',
  'inbox:labs', 'inbox:font', 'inbox:filter', 'inbox:showFilters', 'inbox:tips', 'inbox:nav',
];
const synced = (k: string) => SYNCED.includes(k) || k.startsWith('inbox:fx:');
const LOCAL = 'inbox:prefsLocal';
const TS = 'inbox:prefsTs';

export const prefsLocalOnly = () => localStorage.getItem(LOCAL) === '1';

let timer = 0;
let applying = false;
let started = false;

const rawSet = Storage.prototype.setItem;
const rawRemove = Storage.prototype.removeItem;
function changed(store: Storage, k: string) {
  if (applying || store !== localStorage || !synced(k) || prefsLocalOnly() || !started) return;
  rawSet.call(localStorage, TS, String(Date.now()));
  clearTimeout(timer);
  timer = window.setTimeout(push, 800);
}
Storage.prototype.setItem = function (k: string, v: string) { rawSet.call(this, k, v); changed(this, k); };
Storage.prototype.removeItem = function (k: string) { rawRemove.call(this, k); changed(this, k); };

function collect(): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)!;
    if (synced(k)) out[k] = localStorage.getItem(k) ?? '';
  }
  return out;
}

async function push() {
  if (prefsLocalOnly()) return;
  const ts = Number(localStorage.getItem(TS)) || Date.now();
  try { await api.setPrefs(collect(), ts); } catch { /* später erneut: beim nächsten Ändern oder Start */ }
}

/** Werte vom Server übernehmen und Oberfläche neu einfärben */
function apply(prefs: Record<string, string>, ts: number) {
  applying = true;
  try {
    const langBefore = localStorage.getItem('inbox:lang');
    for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i)!; if (synced(k) && !(k in prefs)) rawRemove.call(localStorage, k); }
    for (const [k, v] of Object.entries(prefs)) { try { rawSet.call(localStorage, k, v); } catch { /* Speicher voll (z. B. großes Hintergrundbild) */ } }
    rawSet.call(localStorage, TS, String(ts));
    applyAccent(); applyBubbles(); applyChatBg(); applyShape(); applyFont();
    for (const ev of ['chorus:theme', 'chorus:fx', 'chorus:prefs']) window.dispatchEvent(new Event(ev));
    // Sprache greift erst nach Neuladen (wie beim Umstellen in den Einstellungen)
    if ((localStorage.getItem('inbox:lang') ?? null) !== langBefore) location.reload();
  } finally { applying = false; }
}

/** Beim Start (angemeldet) und wenn ein anderes Gerät etwas geändert hat */
export async function syncPrefs() {
  started = true;
  if (prefsLocalOnly()) return;
  try {
    const r = await api.prefs();
    const mine = Number(localStorage.getItem(TS)) || 0;
    if (r.ts > mine) apply(r.prefs, r.ts);
    else if (mine > r.ts || !r.ts) await push(); // erstes Gerät oder hier neuer: hochladen
  } catch { /* offline: später */ }
}

export function setPrefsLocalOnly(on: boolean) {
  if (on) rawSet.call(localStorage, LOCAL, '1');
  else { rawRemove.call(localStorage, LOCAL); rawSet.call(localStorage, TS, String(Date.now())); void push(); }
}

// ---------- Schriftgröße ----------
/** Schriftgröße in Prozent (85–140). 100 = Standard. Skaliert die ganze App über die Wurzel-Schriftgröße. */
export const FONT_STEPS = [85, 92, 100, 110, 120, 130, 140];
export const loadFont = () => { const n = Number(localStorage.getItem('inbox:font')); return FONT_STEPS.includes(n) ? n : 100; };
export function applyFont(n = loadFont()) {
  const root = document.documentElement;
  if (n === 100) root.style.removeProperty('--font-scale'); else root.style.setProperty('--font-scale', String(n / 100));
  root.classList.toggle('font-scaled', n !== 100);
}
export function saveFont(n: number) { localStorage.setItem('inbox:font', String(n)); applyFont(n); }
