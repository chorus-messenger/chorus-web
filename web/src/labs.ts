import { useEffect, useState } from 'react';
import { T } from './i18n';

/**
 * Labor: Funktionen, die nicht jeder braucht, lassen sich hier ausblenden. Nichts wird gelöscht,
 * die Funktion verschwindet nur aus Menüs und Knöpfen. Standard: an, außer bei off: true. Gespeichert in inbox:labs
 * (wird über prefs.ts auf alle Geräte übertragen).
 */
export const LABS = [
  { id: 'broadcast', title: T('Massen-Nachricht'), hint: T('Megafon-Knopf bei „Neue Nachricht“: eine Nachricht einzeln an viele') },
  { id: 'autobot', title: T('Autobot'), hint: T('KI antwortet selbstständig in einzelnen Chats') },
  { id: 'voiceClone', title: T('Sprachnachricht in deiner Stimme'), hint: T('KI liest Text mit deiner Stimme vor (ElevenLabs)') },
  { id: 'polls', title: T('Umfragen erstellen'), hint: T('„Umfrage“ im Plus-Menü (Anzeigen und Abstimmen bleibt)') },
  { id: 'gifs', title: T('GIFs senden'), hint: T('„GIF senden“ im Plus-Menü') },
  { id: 'stats', title: T('Statistik'), hint: T('Mit wem du schreibst, Jahresrückblick (unter „Meins“)') },
  { id: 'email', title: T('E-Mail'), hint: T('E-Mail-Postfächer (IMAP/SMTP) als Messenger hinzufügen'), off: true },
  { id: 'kbdebug', title: T('Tastatur-Diagnose'), hint: T('Zeigt oben Messwerte zur Bildschirmtastatur (für die Fehlersuche am iPad)'), off: true },
] as const;
export type Lab = (typeof LABS)[number]['id'];

const KEY = 'inbox:labs';
function read(): Partial<Record<Lab, boolean>> { try { return JSON.parse(localStorage.getItem(KEY) ?? '{}') ?? {}; } catch { return {}; } }
const DEFAULT_OFF = new Set<string>(LABS.filter((l) => 'off' in l && l.off).map((l) => l.id));
export const labOn = (id: Lab) => read()[id] ?? !DEFAULT_OFF.has(id);
export function setLab(id: Lab, on: boolean) {
  localStorage.setItem(KEY, JSON.stringify({ ...read(), [id]: on }));
  window.dispatchEvent(new Event('chorus:labs'));
}
/** Für Komponenten: neu zeichnen, wenn sich ein Schalter ändert (auch von einem anderen Gerät) */
export function useLab(id: Lab): boolean {
  const [on, setOn] = useState(() => labOn(id));
  useEffect(() => {
    const h = () => setOn(labOn(id));
    window.addEventListener('chorus:labs', h); window.addEventListener('chorus:prefs', h);
    return () => { window.removeEventListener('chorus:labs', h); window.removeEventListener('chorus:prefs', h); };
  }, [id]);
  return on;
}
