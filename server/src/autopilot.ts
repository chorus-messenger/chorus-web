import type { Hub } from './hub.js';
import type { Ai } from './ai.js';
import type { Autopilot, Chat, Message } from './types.js';

const DEBOUNCE_MS = Number(process.env.AUTOPILOT_DELAY_MS ?? 20_000);

/**
 * Autopilot: Claude antwortet in freigegebenen Chats selbst, höchstens `max` Mal.
 * In Gruppen je nach Einstellung (trigger, only): Frage in die Runde, Erwähnung, Antwort auf den Nutzer oder jede Nachricht.
 * Kurz warten, damit mehrere Nachrichten am Stück nur eine Antwort auslösen.
 */
export class AutopilotRunner {
  private timers = new Map<string, NodeJS.Timeout>();
  private busy = new Set<string>();

  constructor(private hub: Hub, private ai: Ai) {
    hub.incoming.add((chat, msg) => this.onIncoming(chat, msg));
  }

  /** Gruppe: je nach Einstellung Frage, Erwähnung (Nummer/@Name) oder Antwort auf eine eigene Nachricht */
  private concernsMe(chat: Chat, msg: Message, trigger: Autopilot['trigger'] = 'me'): boolean {
    const t = msg.text ?? '';
    if (trigger === 'all' || msg.mentionsMe) return true;
    if (trigger === 'me' && t.includes('?')) return true;
    if (msg.replyToRemoteId && this.hub.store.getMessage(`${chat.id}:${msg.replyToRemoteId}`)?.fromMe) return true;
    const self = this.hub.selfOf(chat.accountId)?.replace(/[^\d]/g, '');
    if (self && self.length > 6 && t.replace(/[\s+]/g, '').includes(self.slice(-9))) return true;
    return false;
  }

  private onIncoming(chat: Chat, msg: Message) {
    const a = chat.autopilot;
    if (!a?.on || !chat.aiEnabled || chat.kind === 'channel' || a.used >= a.max) return;
    if (chat.kind === 'group') {
      if (a.only?.length && !a.only.includes(msg.senderId)) { console.log(`[autopilot] ${chat.id}: Absender nicht freigegeben`); return; }
      if (!this.concernsMe(chat, msg, a.trigger)) { console.log(`[autopilot] ${chat.id}: Nachricht betrifft mich nicht (${a.trigger ?? 'me'})`); return; }
    }
    clearTimeout(this.timers.get(chat.id));
    this.timers.set(chat.id, setTimeout(() => this.reply(chat.id), DEBOUNCE_MS));
  }

  private async reply(chatId: string) {
    this.timers.delete(chatId);
    if (this.busy.has(chatId)) return;
    this.busy.add(chatId);
    try {
      const chat = this.hub.store.getChat(chatId);
      const a = chat?.autopilot;
      if (!chat || !a?.on || !chat.aiEnabled || a.used >= a.max) return;
      // Chat reservieren, solange die KI antwortet und gesendet wird
      const r = await this.hub.hold(chatId, async () => {
        const text = await this.ai.autoReply(chatId, a.note, a.max - a.used, { rule: a.rule, style: a.style, group: chat.kind === 'group', trigger: a.trigger });
        if (!text) return null;
        // Kennzeichnung: 🤖 als Reaktion auf die eigene Nachricht; Telegram erlaubt 🤖 nicht als Reaktion, dort „– 🤖“ anhängen
        const suffix = a.mark && chat.network === 'telegram';
        return { suffix, sent: await this.hub.sendText(chatId, suffix ? `${text} – 🤖` : text) };
      });
      if (!r) { console.log(`[autopilot] ${chatId}: KI sieht keinen Antwortbedarf`); return; }
      const { suffix, sent } = r;
      if (a.mark && !suffix) await this.hub.markBot(sent);
      const used = a.used + 1;
      this.set(chatId, { ...a, used, on: used < a.max });
    } catch (e: any) {
      console.error('[autopilot]', chatId, e?.message ?? e);
    } finally {
      this.busy.delete(chatId);
    }
  }

  set(chatId: string, a: Autopilot | null) {
    if (!a?.on) { clearTimeout(this.timers.get(chatId)); this.timers.delete(chatId); }
    this.hub.store.setAutopilot(chatId, a);
    return this.hub.emitChat(chatId);
  }

  stop() { for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); }
}
