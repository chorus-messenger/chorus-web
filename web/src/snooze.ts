import { api, type Chat } from './api';
import { usePlanned } from './plannedState';
import { T } from './i18n';

/**
 * Chat zurückstellen (Idee 11): verschwindet aus der Liste und taucht zur gewählten Zeit oben wieder auf.
 * Der Server weckt ihn (snoozeUntil → wokeAt); dazu eine Erinnerung, damit auch eine Mitteilung kommt.
 */
const NOTE = T('Zurückgestellt');
export const isSnoozed = (c: Chat, now = Date.now()) => !!c.snoozeUntil && c.snoozeUntil > now;

export async function snoozeChats(chats: Chat[], at: number): Promise<Chat[]> {
  const out: Chat[] = [];
  for (const c of chats) {
    out.push(await api.patchChat(c.id, { snoozeUntil: at, wokeAt: null }));
    await api.plan({ kind: 'remind', chatId: c.id, at, text: T('Der Chat ist wieder oben in der Liste.'), note: NOTE }).catch(() => {});
  }
  return out;
}

export async function unsnoozeChats(chats: Chat[], planned: ReturnType<typeof usePlanned>): Promise<Chat[]> {
  const out: Chat[] = [];
  for (const c of chats) {
    out.push(await api.patchChat(c.id, { snoozeUntil: null, wokeAt: Date.now() }));
    for (const p of planned) if (p.chatId === c.id && p.kind === 'remind' && p.note === NOTE) await api.unplan(p.id).catch(() => {});
  }
  return out;
}
