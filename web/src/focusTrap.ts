import { useEffect, useRef, useState } from 'react';
import type React from 'react';

const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]';

/** Elemente, die Tab wirklich erreicht: sichtbar, nicht deaktiviert, von Radiogruppen nur der gewählte Eintrag (sonst der erste) */
function tabbables(root: HTMLElement): HTMLElement[] {
  const all = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)]
    .filter((el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length > 0);
  const radios = all.filter((el): el is HTMLInputElement => el instanceof HTMLInputElement && el.type === 'radio');
  return all.filter((el) => {
    if (!(el instanceof HTMLInputElement) || el.type !== 'radio') return true;
    const group = radios.filter((r) => r.name === el.name && r.form === el.form);
    const stop = group.find((r) => r.checked) ?? group[0];
    return el === stop;
  });
}

/** Tab im Dialog halten (aria-modal): am Ende zurück an den Anfang und umgekehrt */
export function trapTab(e: React.KeyboardEvent, root: HTMLElement | null) {
  if (e.key !== 'Tab' || !root) return;
  const f = tabbables(root);
  if (!f.length) { e.preventDefault(); root.focus(); return; }
  const first = f[0], last = f[f.length - 1], act = document.activeElement;
  if (e.shiftKey && (act === first || act === root || !root.contains(act))) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && (act === last || !root.contains(act))) { e.preventDefault(); first.focus(); }
}

/** Beim Schließen eines Dialogs den Fokus zum Auslöser zurückgeben, wenn er sonst verloren wäre
 *  (nicht, wenn inzwischen etwas anderes, z. B. das Eingabefeld eines geöffneten Chats, den Fokus hat).
 *  Safari/iOS fokussiert Buttons beim Klick nicht (activeElement ist dann body): dafür den Auslöser über fallback nennen. */
export function useReturnFocus(fallback?: () => HTMLElement | null, preferFallback = false) {
  // Auslöser schon beim ersten Render erfassen: zum Zeitpunkt eines Effekts hat autoFocus den Fokus oft schon verschoben,
  // und unter StrictMode liefe ein Effekt doppelt (der zweite Lauf sähe den Dialog selbst)
  const [back] = useState(() => document.activeElement as HTMLElement | null);
  const fb = useRef(fallback);
  fb.current = fallback;
  useEffect(() => () => {
    requestAnimationFrame(() => {
      const a = document.activeElement;
      if (a && a !== document.body) return;
      // preferFallback: der Auslöser ist bekannt (z. B. Knopf statt zuvor aktivem Textfeld, dessen Fokus die Handy-Tastatur öffnet)
      const t = (preferFallback ? fb.current?.() : null) ?? (back && back !== document.body && back.isConnected ? back : fb.current?.());
      t?.focus();
    });
  }, [back]); // eslint-disable-line react-hooks/exhaustive-deps
}
