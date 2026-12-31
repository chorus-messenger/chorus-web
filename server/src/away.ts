import type { Hub } from './hub.js';
import type { Ai } from './ai.js';
import type { Chat, Message } from './types.js';

/** Abwesenheit: KI antwortet in allen Chats automatisch, z. B. auf Neujahrsgrüße oder im Urlaub */
export interface AwaySettings {
  on: boolean;
  /** Zeitraum (ms), null = sofort bzw. bis zum Ausschalten */
  from: number | null; until: number | null;
  /** Nur Nachrichten der letzten Stunden lesen */
  windowH: number;
  /** Auf welche Nachrichten antworten, wie antworten (Freitext) */
  which: string; how: string;
  /** Gruppen: höchstens eine Antwort pro Gruppe */
  groups: boolean;
  /** Verzögerung in Minuten: zufällig zwischen min und max (gleich = fest) */
  delayMin: number; delayMax: number;
}
export interface AwayLog { chatId: string; title: string; text: string; ts: number }

export const AWAY_DEFAULTS: AwaySettings = { on: false, from: null, until: null, windowH: 6, which: '', how: '', groups: true, delayMin: 2, delayMax: 2 };
const MAX_MSGS = 10;
/** Nur für Tests: Minuten auf diese Millisekunden umrechnen */
const MINUTE = Number(process.env.AWAY_MINUTE_MS ?? 60_000);

export class AwayRunner {
  private timers = new Map<string, NodeJS.Timeout>();
  private busy = new Set<string>();

  constructor(private hub: Hub, private ai: Ai) {
    hub.incoming.add((chat, msg) => this.onIncoming(chat, msg));
  }

  get settings(): AwaySettings { return { ...AWAY_DEFAULTS, ...this.hub.store.getSetting<Partial<AwaySettings>>('away', {}) }; }
  private get replied(): Record<string, number> { return this.hub.store.getSetting<Record<string, number>>('awayReplied', {}); }
  get log(): AwayLog[] { return this.hub.store.getSetting<AwayLog[]>('awayLog', []); }

  /** Zusammengeführte Kontakte zählen als ein Chat */
  private key(chat: Chat) { return chat.link ? `link:${chat.link}` : chat.id; }

  private active(s = this.settings, now = Date.now()) {
    return s.on && (!s.from || now >= s.from) && (!s.until || now < s.until);
  }

  update(patch: Partial<AwaySettings> & { reset?: boolean }) {
    const cur = this.settings;
    const num = (v: unknown) => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
    const next: AwaySettings = {
      on: patch.on ?? cur.on,
      from: 'from' in patch ? num(patch.from) : cur.from,
      until: 'until' in patch ? num(patch.until) : cur.until,
      windowH: Math.max(1, Math.min(72, Math.round(Number(patch.windowH ?? cur.windowH) || 6))),
      which: String(patch.which ?? cur.which).slice(0, 1000),
      how: String(patch.how ?? cur.how).slice(0, 1000),
      groups: patch.groups ?? cur.groups,
      delayMin: 0, delayMax: 0,
    };
    const mins = (v: unknown, d: number) => Math.max(0, Math.min(720, Math.round(Number(v ?? d)) || 0));
    const a = mins(patch.delayMin, cur.delayMin), b = mins(patch.delayMax, cur.delayMax);
    next.delayMin = Math.min(a, b); next.delayMax = Math.max(a, b);
    // Neu eingeschaltet = neuer Zeitraum: jeder Chat darf wieder eine Antwort bekommen
    if (patch.reset || (next.on && !cur.on)) { this.hub.store.setSetting('awayReplied', {}); this.hub.store.setSetting('awayLog', []); }
    if (!next.on) { for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); }
    this.hub.store.setSetting('away', next);
    return this.state();
  }

  state() { return { ...this.settings, active: this.active(), log: this.log }; }

  private skip(chat: Chat, why: string) { console.log(`[abwesenheit] ${chat.id}: ${why}`); }

  private onIncoming(chat: Chat, msg: Message) {
    const s = this.settings;
    if (!this.active(s)) return;
    if (chat.kind === 'channel' || chat.network === 'notes' || chat.network === 'email') return;
    if (chat.muted || chat.archived) return this.skip(chat, 'stumm oder archiviert');
    if (chat.kind === 'group' && !s.groups) return this.skip(chat, 'Gruppe, Gruppen sind aus');
    if (chat.autopilot?.on) return this.skip(chat, 'eigener Autobot ist an');
    if (this.replied[this.key(chat)]) return this.skip(chat, 'schon beantwortet');
    if (msg.fromMe) return;
    // In Gruppen läuft die Zeit ab der ersten Nachricht, im Einzelchat ab der letzten (mehrere Nachrichten = eine Antwort)
    if (chat.kind === 'group') { if (this.timers.has(chat.id)) return; }
    else clearTimeout(this.timers.get(chat.id));
    const min = s.delayMin + Math.random() * (s.delayMax - s.delayMin);
    this.timers.set(chat.id, setTimeout(() => void this.reply(chat.id), Math.round(min * MINUTE)));
  }

  private async reply(chatId: string) {
    this.timers.delete(chatId);
    if (this.busy.has(chatId)) return;
    this.busy.add(chatId);
    try {
      const s = this.settings;
      const chat = this.hub.store.getChat(chatId);
      if (!chat || !this.active(s) || this.replied[this.key(chat)] || chat.autopilot?.on) return;
      const since = Date.now() - s.windowH * 3600_000;
      const msgs = this.hub.store.listMessages(chatId, undefined, 60).filter((m) => !m.deleted && m.ts >= since).slice(-MAX_MSGS);
      const firstIn = msgs.find((m) => !m.fromMe);
      if (!firstIn) return;
      if (msgs.some((m) => m.fromMe && m.ts > firstIn.ts)) return this.skip(chat, 'du hast schon selbst geschrieben');
      const r = await this.ai.awayReply(chat, msgs, s);
      if (!r?.send || !r.text.trim()) return this.skip(chat, `keine Antwort (${r?.why || 'passt nicht'})`);
      // Erst merken, dann senden: lieber eine Antwort zu wenig als zwei
      this.hub.store.setSetting('awayReplied', { ...this.replied, [this.key(chat)]: Date.now() });
      await this.hub.sendText(chatId, r.text.trim());
      const log = [{ chatId, title: chat.title, text: r.text.trim(), ts: Date.now() }, ...this.log].slice(0, 100);
      this.hub.store.setSetting('awayLog', log);
      console.log(`[abwesenheit] ${chatId}: geantwortet`);
    } catch (e: any) {
      console.error('[abwesenheit]', chatId, e?.message ?? e);
    } finally {
      this.busy.delete(chatId);
    }
  }

  stop() { for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); }
}
