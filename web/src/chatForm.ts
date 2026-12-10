import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Account, Chat, Message } from './api';
import { NETWORKS, accountName } from './util';
import { useOutbox } from './outbox';

/** E-Mail-Chat (bei Demo: Chat mit Gegenüber) */
export const isMailChat = (c: Chat) => c.network === 'email' || (c.network === 'demo' && !!c.peer);

// Chats, deren Betreff gerade gespeichert wird. Modulweit, damit die Sperre auch bleibt, wenn das Betreff-Feld
// inzwischen ausgehängt wurde (Wechsel des Sendeziels, Navigation) und die Speicherung noch läuft.
const savingSubjects = new Set<string>();
const listeners = new Set<() => void>();
export const isSubjectBusy = (chatId: string) => savingSubjects.has(chatId);
export function markSubjectSaving(chatId: string, on: boolean) {
  if (on) savingSubjects.add(chatId); else savingSubjects.delete(chatId);
  listeners.forEach((l) => l());
}
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const useSubjectBusy = (chatId: string) => useSyncExternalStore(subscribe, () => savingSubjects.has(chatId));

/** Betreff einer noch leeren E-Mail: bearbeitbar am tatsächlichen Sendeziel, solange nichts gesendet wird oder wartet.
 *  locked = Betreff ungespeichert oder wird gespeichert: dann darf auf keinem Weg an sendChat gesendet werden.
 *  blocks(id) gilt zentral für jedes Ziel (z. B. Weiterleiten). */
export function useSubjectEdit(sendChat: Chat, messages: Message[] | undefined, group: boolean) {
  const [pending, setPending] = useState(false);
  const saving = useSubjectBusy(sendChat.id);
  // Während einer Sprachaufnahme bleibt der Betreff in Ruhe: sie lädt später in den Chat hoch, dessen ID sie beim Start kannte
  const [recording, setRecording] = useState(false);
  const outbox = useOutbox(sendChat.id);
  const empty = !!messages && !messages.some((m) => m.chatId === sendChat.id) && outbox.length === 0;
  const editable = !recording && !group && isMailChat(sendChat) && empty;
  const blocks = (id: string) => isSubjectBusy(id) || (id === sendChat.id && pending);
  return { editable, locked: pending || saving, blocks, setPending, setRecording };
}

/** Chip „Über …“: bei Direktchats, wenn der Kontakt zusammengeführt ist oder es ein anderes verbundenes Konto gibt */
export function viaChip(o: { chat: Chat; sendChat: Chat; sendAccount?: Account; accounts: Account[]; multi: boolean; allowed: boolean; open: () => void }) {
  const others = o.accounts.some((a) => a.network !== 'notes' && a.id !== o.chat.accountId && a.status.state === 'connected');
  if (!o.allowed || !(o.multi || others)) return undefined;
  return {
    label: o.sendAccount ? accountName(o.sendAccount, o.accounts) : NETWORKS[o.sendChat.network].name,
    color: NETWORKS[o.sendChat.network].color,
    onOpen: o.open,
  };
}

/** Meldung zu einem Feld nach fehlgeschlagenem Absenden. Liegt der Fokus schon im Feld, wird die Meldung neu (key) als
 *  Alert eingehängt und so bei jedem Versuch angesagt. Liegt er woanders, geht der Fokus ins Feld und dessen
 *  aria-describedby liest die Meldung vor: dann ohne Alert, damit sie nicht doppelt kommt. */
export function useSubmitAlert() {
  const [n, setN] = useState(0);
  const [alertNow, setAlertNow] = useState(false);
  const target = useRef<HTMLElement | null>(null);
  // Fokus erst nach dem Commit setzen, damit aria-invalid und aria-describedby schon aktuell sind
  useLayoutEffect(() => { if (n && !alertNow) target.current?.focus(); }, [n]); // eslint-disable-line react-hooks/exhaustive-deps
  const report = (el: HTMLElement | null) => {
    target.current = el;
    setAlertNow(!!el && document.activeElement === el); setN((c) => c + 1);
  };
  // Beim nächsten Tippen endet der Alert-Modus, sonst würde jeder wechselnde Hinweistext unterbrechend vorgelesen
  return { n, role: alertNow ? ('alert' as const) : undefined, report, clear: () => setAlertNow(false) };
}
