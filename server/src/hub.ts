import { createHash, randomUUID } from 'node:crypto';
import { chatKeys, type Store } from './db.js';
import { toOggOpusTimed } from './audio.js';
import type { Account, AccountStatus, Adapter, AdapterEvents, Attachment, Network, OutgoingFile, Message, Chat, Poll, PollVote, NewPoll } from './types.js';

export type AdapterFactory = (opts: {
  accountId: string;
  config: Record<string, unknown>;
  session: string | null;
  events: AdapterEvents;
  dataDir: string;
}) => Adapter;

export type HubEvent =
  | { type: 'account'; account: Account }
  | { type: 'account_removed'; id: string }
  | { type: 'chat'; chat: Chat }
  | { type: 'chat_removed'; id: string }
  | { type: 'message'; message: Message; replacedId?: string }
  | { type: 'message_removed'; id: string; chatId: string }
  | { type: 'typing'; chatId: string; on: boolean }
  | { type: 'notify'; chat: Chat; message: Message }
  | { type: 'planned'; items: import('./planner.js').Planned[] }
  | { type: 'reminder'; item: import('./planner.js').Planned; chat: Chat | null }
  | { type: 'broadcast'; job: BroadcastJob }
  | { type: 'prefs'; ts: number };

/** Massen-Nachricht: Fortschritt (geht live an alle Geräte) */
export interface BroadcastJob { id: string; total: number; done: number; failed: number; running: boolean; current?: string | null }

/** Zentrale: hält alle Adapter, speichert Ereignisse, verteilt sie an verbundene Browser */
export { fixKind } from './kinds.js';
import { fixKind, sniffKind } from './kinds.js';
import { imageSize } from './imagesize.js';
import { averageColor, thumbnail } from './thumbs.js';
import { findMentions } from './mentions.js';

/** Bildgröße nachtragen, wenn der Messenger keine geliefert hat: so kann die Oberfläche den Platz freihalten */
function withSize<T extends { kind: string; width?: number; height?: number }>(a: T, data: Buffer): T {
  if ((a.kind !== 'image' && a.kind !== 'sticker') || (a.width && a.height)) return a;
  const s = imageSize(data);
  return s ? { ...a, ...s } : a;
}

const rank: Record<string, number> = { pending: 0, failed: 0, sent: 1, delivered: 2, read: 3 };
const MAX_AUTO_MEDIA = Number(process.env.MAX_AUTO_MEDIA_MB ?? 200) * 1024 * 1024;

/** Bis zu diesem Alter bekommt eine neu eingetroffene Nachricht noch eine Push-Benachrichtigung */
const NOTIFY_MAX_AGE = 30 * 60_000;

export class Hub {
  private adapters = new Map<string, Adapter>();
  private sessionHash = new Map<string, string>();
  private statuses = new Map<string, AccountStatus>();
  private subscribers = new Set<(e: HubEvent) => void>();
  /** Neue eingehende Nachrichten (für den Autopiloten) */
  readonly incoming = new Set<(chat: Chat, msg: Message) => void>();
  /** Neue eigene Nachrichten, aus Chorus oder vom Handy (für die Live-Übersetzung) */
  readonly own = new Set<(chat: Chat, msg: Message) => void>();
  private fire(set: Set<(chat: Chat, msg: Message) => void>, chat: Chat, msg: Message) { for (const f of set) { try { f(chat, msg); } catch { /* ignore */ } } }
  /** Eigene Nummern/Namen je Konto (für Erwähnungen) */
  selfOf(accountId: string): string | undefined { return this.statuses.get(accountId)?.self; }

  constructor(
    public store: Store,
    private factories: Partial<Record<Network, AdapterFactory>>,
    private dataDir: string,
  ) {}

  subscribe(fn: (e: HubEvent) => void) { this.subscribers.add(fn); return () => this.subscribers.delete(fn); }
  emit(e: HubEvent) { for (const s of this.subscribers) { try { s(e); } catch { /* ignore */ } } }

  get availableNetworks(): Network[] { return Object.keys(this.factories) as Network[]; }

  accounts(): Account[] {
    return this.store.listAccountRows().map((r) => ({
      id: r.id, network: r.network, label: r.label, createdAt: r.created_at,
      status: this.statuses.get(r.id) ?? { state: 'disconnected' },
    }));
  }
  private account(id: string): Account | undefined { return this.accounts().find((a) => a.id === id); }

  async startAll() {
    const ghosts = this.store.clearGhostDrafts();
    if (ghosts) console.log(`[hub] ${ghosts} alte Entwürfe gelöscht (schon gesendet)`);
    for (const r of this.store.listAccountRows()) await this.startAccount(r.id).catch((e) => console.error('[hub] start', r.id, e));
  }

  async stopAll() {
    clearInterval(this.staleTimer);
    clearInterval(this.expiryTimer);
    for (const a of this.adapters.values()) await a.stop().catch(() => {});
    this.adapters.clear();
  }

  private makeEvents(accountId: string, network: Network): AdapterEvents {
    const store = this.store;
    const chatId = (remote: string) => `${accountId}:${remote}`;
    return {
      status: (s) => {
        const was = this.statuses.get(accountId)?.state;
        this.statuses.set(accountId, s);
        if (s.state === 'connected' && was !== 'connected') setTimeout(() => this.queueStaleContacts(accountId), 20_000);
        const a = this.account(accountId);
        if (a) this.emit({ type: 'account', account: a });
      },
      chat: (c) => {
        // Beim (Wieder-)Verbinden liefert z. B. Telegram den Ungelesen-Zähler des Servers. Hat Chorus den Chat schon
        // gelesen und ist seitdem nichts Neues gekommen, ist der Zähler veraltet (Lesebestätigung kam beim Messenger
        // nicht an): nicht wieder ungelesen machen, sondern die Bestätigung erneut schicken.
        const old = store.getChat(chatId(c.remoteId));
        if (old && !old.unread && (c.unread ?? 0) > 0 && c.lastTs <= old.lastTs) {
          console.log(`[read] veralteter Ungelesen-Zähler (${old.id}: ${c.unread}), bestätige erneut`);
          c = { ...c, unread: undefined };
          setTimeout(() => void this.markRead(old.id).catch(() => {}), 2000);
        }
        const chat = store.upsertChat({ ...c, accountId, network });
        this.emit({ type: 'chat', chat });
      },
      message: (m) => {
        const cid = chatId(m.chatRemoteId);
        if (!store.getChat(cid)) {
          store.upsertChat({ accountId, network, remoteId: m.chatRemoteId, title: m.senderName || m.chatRemoteId, kind: 'direct', lastTs: 0, lastText: '' });
        }
        const { chatRemoteId: _c, historic, mentionsMe, ...rest } = m;
        rest.attachments = rest.attachments.map(fixKind);
        const prevLastTs = store.getChat(cid)!.lastTs;
        const { msg, isNew } = store.upsertMessage({ ...rest, chatId: cid });
        if (isNew) {
          const preview = previewText(msg);
          // Ungelesen nur zählen, wenn die Nachricht nicht älter ist als alles Bekannte (nicht beim Nachladen).
          // Gleich alt zählt: Telegram meldet einen neuen Chat samt Zeit vor seiner ersten Nachricht.
          // Live eingetroffen zählt immer: Signal nimmt die Uhrzeit des Absender-Handys. Geht dessen Uhr ein paar Sekunden nach,
          // lag die Antwort „vor“ meiner letzten Nachricht und wurde weder als ungelesen gezählt noch gemeldet.
          const live = !historic && Math.abs(Date.now() - msg.ts) < 5 * 60_000;
          const older = msg.ts < prevLastTs && !live;
          store.touchChat(cid, msg.ts, preview, !msg.fromMe && !older);
          // Archivierte Chats bleiben im Archiv und melden sich nicht
          const chat = store.getChat(cid)!;
          // Nur wenn der Messenger Profile liefern kann und verbunden ist (sonst nur Warnungen im Log; queueStaleContacts holt es nach dem Verbinden nach)
          if (!chat.info?.fetchedAt && this.adapters.get(accountId)?.contactInfo && this.statuses.get(accountId)?.state === 'connected') this.queueContact(cid);
          this.emit({ type: 'chat', chat });
          // Push für jede neue eingehende Nachricht bis 30 Min. Alter (verspätete Zustellung nach Neustart/Neuverbindung).
          // Keine Push für Nachgeladenes: WhatsApp-Verlauf (history/append), und Nachrichten, die älter sind als das,
          // was der Chat schon kannte. Die hat man meist längst am Handy gelesen, sie tauchten sonst als „alte“ Push auf.
          // Doppelte gibt es nicht, weil nur neu gespeicherte Nachrichten hier ankommen.
          const age = Date.now() - msg.ts;
          if (!msg.fromMe && !chat.muted && !chat.archived) {
            if (historic || older) console.log(`[push] keine Benachrichtigung: nachgeladene Nachricht (${chat.id})`);
            else if (age < NOTIFY_MAX_AGE) this.emit({ type: 'notify', chat, message: msg });
            else if (age < 6 * 3600_000) console.log(`[push] keine Benachrichtigung: Nachricht kam ${Math.round(age / 60_000)} Min. zu spät (${chat.id})`);
          }
          if (Date.now() - msg.ts < 5 * 60_000) this.fire(msg.fromMe ? this.own : this.incoming, chat, mentionsMe ? { ...msg, mentionsMe } : msg);
          if (msg.attachments.some((a) => !a.fileId)) this.queueMedia(msg.id, !!msg.viewOnce);
          this.draftSent(cid, msg);
        }
        this.emit({ type: 'message', message: msg });
      },
      messageUpdate: (chatRemote, remoteId, patch, by) => {
        // Sonderformen: '<=123' = alle eigenen bis ID 123 (Lesebestätigung), Chat '*' = Chat unbekannt
        const ids = remoteId.startsWith('<=')
          ? store.outgoingUpTo(chatId(chatRemote), Number(remoteId.slice(2)))
          : chatRemote === '*' || !store.getMessage(`${chatId(chatRemote)}:${remoteId}`) ? store.findByRemote(accountId, remoteId) : [`${chatId(chatRemote)}:${remoteId}`];
        if (patch.status && !remoteId.startsWith('<=')) console.log(`[status] ${remoteId} → ${patch.status} (${ids.length ? 'gefunden' : 'nicht gefunden'})`);
        for (const id of ids) {
          // Wer wann gelesen hat (Wischen nach links auf eigener Nachricht), unabhängig vom Gesamtstatus
          if (patch.status === 'delivered' || patch.status === 'read') {
            try {
              if (store.getMessage(id)?.fromMe) store.addReceipt(id, by?.id ?? '', by?.name, by?.played ? 'played' : patch.status, by?.ts && by.ts > 1e12 ? by.ts : Date.now());
            } catch (e) { console.error('[receipt]', e); }
          }
          // Status nie zurückstufen (z. B. „gelesen“ → „zugestellt“, wenn Bestätigungen in falscher Reihenfolge kommen)
          if (patch.status && rank[patch.status] > 0) {
            const cur = store.getMessage(id)?.status;
            if (cur && (rank[cur] ?? -1) >= rank[patch.status]) continue;
          }
          // Vom Gegenüber zurückgezogen: Inhalt behalten und nur als gelöscht markieren (abschaltbar)
          let p = patch;
          if (patch.deleted && this.keepDeleted && !store.getMessage(id)?.fromMe) { const { text: _t, ...rest } = patch; p = rest; }
          const msg = store.patchMessage(id, p);
          if (msg) this.emit({ type: 'message', message: msg });
        }
      },
      reactions: (chatRemote, remoteId, reactions) => {
        const msg = store.patchMessage(`${chatId(chatRemote)}:${remoteId}`, { reactions });
        if (msg) this.emit({ type: 'message', message: msg });
      },
      pollVote: (chatRemote, remoteId, vote) => {
        for (const id of this.pollIds(accountId, chatId, chatRemote, remoteId)) {
          const cur = store.getMessage(id);
          if (!cur?.poll) continue;
          const poll = applyVote(cur.poll, vote);
          if (poll === cur.poll) continue;
          const msg = store.setPoll(id, poll);
          if (msg) this.emit({ type: 'message', message: msg });
        }
      },
      pollUpdate: (chatRemote, remoteId, patch) => {
        for (const id of this.pollIds(accountId, chatId, chatRemote, remoteId)) {
          const cur = store.getMessage(id);
          if (!cur?.poll) continue;
          const msg = store.setPoll(id, { ...cur.poll, ...patch });
          if (msg) this.emit({ type: 'message', message: msg });
        }
      },
      reactionChange: (chatRemote, remoteId, r, remove) => {
        const id = `${chatId(chatRemote)}:${remoteId}`;
        const cur = store.getMessage(id);
        if (!cur) return;
        const others = cur.reactions.filter((x) => x.senderId !== r.senderId && !(r.fromMe && x.fromMe));
        const msg = store.patchMessage(id, { reactions: remove ? others : [...others, r] });
        if (msg) this.emit({ type: 'message', message: msg });
      },
      readElsewhere: (chatRemote, upTo) => {
        let cid = chatRemote === '*' ? '' : chatId(chatRemote);
        const ref = upTo ? (cid && store.getMessage(`${cid}:${upTo}`)) || store.getMessage(store.findByRemote(accountId, upTo)[0] ?? '') : null;
        if (!cid && ref) cid = ref.chatId;
        const chat = cid ? store.getChat(cid) : undefined;
        if (!chat || !chat.unread || (upTo && !ref)) return;
        // Nur bis zu einer Nachricht gelesen, danach kam aber noch etwas: bleibt ungelesen
        const last = store.listMessages(cid, undefined, 1)[0];
        if (ref && last && !last.fromMe && last.ts > ref.ts) return;
        store.updateChat(cid, { unread: 0 });
        console.log(`[push] woanders gelesen (${cid})`);
        this.emit({ type: 'chat', chat: store.getChat(cid)! });
      },
      typing: (chatRemote, on) => { const cid = chatId(chatRemote); if (store.getChat(cid)) this.emit({ type: 'typing', chatId: cid, on }); },
      storeFile: (data) => store.storeFile(data),
      getMessage: (chatRemote, remoteId) => store.getMessage(`${chatId(chatRemote)}:${remoteId}`),
      // Unveränderte Sitzung nicht neu schreiben: Signal sichert z. B. alle 5 Minuten ~18 MB (tar.gz), meist ohne Änderung
      saveSession: (data) => {
        const h = data == null ? '' : createHash('sha256').update(data).digest('base64');
        if (data != null && this.sessionHash.get(accountId) === h) return;
        this.sessionHash.set(accountId, h);
        store.saveSession(accountId, data);
      },
      log: (msg) => console.log(`[${network}:${accountId}] ${msg}`),
    };
  }

  async startAccount(id: string) {
    const row = this.store.getAccountRow(id);
    if (!row) throw new Error('Konto nicht gefunden');
    const f = this.factories[row.network];
    if (!f) throw new Error(`Messenger ${row.network} ist in dieser Version nicht verfügbar`);
    const old = this.adapters.get(id);
    if (old) await old.stop().catch(() => {});
    this.sessionHash.set(id, row.session == null ? '' : createHash('sha256').update(row.session).digest('base64'));
    const adapter = f({ accountId: id, config: JSON.parse(row.config), session: row.session, events: this.makeEvents(id, row.network), dataDir: this.dataDir });
    this.adapters.set(id, adapter);
    this.statuses.set(id, { state: 'connecting' });
    adapter.start().catch((e) => {
      this.statuses.set(id, { state: 'error', message: String(e?.message ?? e) });
      const a = this.account(id); if (a) this.emit({ type: 'account', account: a });
    });
  }

  async addAccount(network: Network, label: string, config: Record<string, unknown>) {
    if (!this.factories[network]) throw new Error('Messenger nicht verfügbar');
    const id = this.store.createAccount(network, label, config);
    await this.startAccount(id);
    return this.account(id)!;
  }

  async removeAccount(id: string) {
    const a = this.adapters.get(id);
    if (a) { await a.logout().catch(() => {}); await a.stop().catch(() => {}); }
    this.adapters.delete(id);
    this.statuses.delete(id);
    this.store.deleteAccount(id);
    this.emit({ type: 'account_removed', id });
  }

  async input(id: string, field: string, value: string) {
    const a = this.adapters.get(id);
    if (!a) throw new Error('Konto läuft nicht');
    await a.input(field, value);
  }

  /** Gruppenmitglieder für @-Erwähnungen: vom Messenger (10 Min. zwischengespeichert), sonst wer im Chat geschrieben hat */
  private memberCache = new Map<string, { at: number; list: { id: string; name: string }[] }>();
  async members(chatId: string): Promise<{ id: string; name: string }[]> {
    const chat = this.chatOrThrow(chatId);
    if (chat.kind !== 'group') return [];
    const known = this.store.participants(chatId).filter((p) => p.id && p.id !== 'me' && p.name);
    const hit = this.memberCache.get(chatId);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.list;
    const a = this.adapters.get(chat.accountId);
    if (!a?.members || this.statuses.get(chat.accountId)?.state !== 'connected') return known;
    try {
      const ms = await Promise.race([a.members(chat.remoteId), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Zeitüberschreitung')), 8000))]);
      if (!ms.length) return known;
      const names = new Map(known.map((p) => [p.id, p.name]));
      const order = new Map(known.map((p, i) => [p.id, i]));
      // Wer zuletzt geschrieben hat, steht oben; die übrigen alphabetisch
      const list = ms.map((m) => ({ id: m.id, name: names.get(m.id) || m.name })).filter((m) => m.name)
        .sort((x, y) => (order.get(x.id) ?? 1e9) - (order.get(y.id) ?? 1e9) || x.name.localeCompare(y.name));
      this.memberCache.set(chatId, { at: Date.now(), list });
      return list;
    } catch (e: any) {
      console.error(`[${chat.network}] Mitglieder laden: ${e?.message ?? e}`);
      return known;
    }
  }
  /** Lesebestätigungen ohne Namen (ältere WhatsApp-Einträge mit LID) beim Messenger nachschlagen */
  /** Lesebestätigungen aufbereiten: ältere WhatsApp-Einträge kamen unter der LID statt der Nummer. Dann Namen
   *  nachschlagen, doppelte Einträge derselben Person (LID + Nummer) zusammenlegen und mich selbst weglassen */
  async namedReceipts<R extends { who: string; name: string | null; deliveredAt: number | null; readAt: number | null; playedAt: number | null }>(chatId: string, rows: R[]): Promise<R[]> {
    const chat = this.store.getChat(chatId);
    const a = chat && this.adapters.get(chat.accountId);
    if (!chat || !a?.person || !rows.some((r) => r.who.endsWith('@lid') || (!r.name && r.who))) return rows;
    const mapped = await Promise.all(rows.map(async (r) => {
      if (!r.who || (r.name && !r.who.endsWith('@lid'))) return r;
      const p = await a.person!(r.who, chat.remoteId).catch(() => null);
      return p ? { ...r, who: p.id, name: r.name ?? p.name ?? null } : r;
    }));
    const min = (x: number | null, y: number | null) => (x == null ? y : y == null ? x : Math.min(x, y));
    const by = new Map<string, R>();
    for (const r of mapped) {
      if (r.who === 'me') continue;
      const o = by.get(r.who);
      if (!o) { by.set(r.who, r); continue; }
      by.set(r.who, { ...o, name: o.name ?? r.name, deliveredAt: min(o.deliveredAt, r.deliveredAt), readAt: min(o.readAt, r.readAt), playedAt: min(o.playedAt, r.playedAt) });
    }
    return [...by.values()].sort((x, y) => (x.readAt ?? x.deliveredAt ?? 0) - (y.readAt ?? y.deliveredAt ?? 0));
  }
  private mentionsIn(chat: Chat, text: string) {
    if (chat.kind !== 'group' || !text.includes('@')) return undefined;
    const people = this.memberCache.get(chat.id)?.list ?? this.store.participants(chat.id);
    const m = findMentions(text, people);
    return m.length ? m : undefined;
  }

  private adapterFor(chat: Chat): Adapter {
    const a = this.adapters.get(chat.accountId);
    if (!a) throw new Error('Konto ist nicht verbunden');
    return a;
  }

  private chatOrThrow(chatId: string): Chat {
    const c = this.store.getChat(chatId);
    if (!c) throw new Error('Chat nicht gefunden');
    return c;
  }

  /** Optimistisch: Nachricht sofort anzeigen, dann senden */
  private pending(chat: Chat, text: string, replyTo: string | null | undefined, attachments: Message['attachments'], poll?: Poll): Message {
    const tmp = 'local-' + randomUUID();
    const { msg } = this.store.upsertMessage({
      chatId: chat.id, remoteId: tmp, senderId: 'me', senderName: 'Ich', fromMe: true, ts: Date.now(), text,
      replyToRemoteId: replyTo ?? null, edited: false, deleted: false, attachments, status: 'pending', ...(poll ? { poll } : {}),
    });
    this.emit({ type: 'message', message: msg });
    this.draftSent(chat.id, msg);
    return msg;
  }
  /** Gesendet (aus Chorus oder vom Handy): passenden Entwurf löschen und den Geräten melden */
  private draftSent(chatId: string, msg: Message) {
    if (!msg.fromMe) return;
    for (const id of this.store.clearSentDraft(chatId, [msg.text, msg.translation])) this.emitChat(id);
  }

  private async finish(chat: Chat, tmp: Message, send: () => Promise<string>): Promise<Message | null> {
    try {
      const remoteId = await send();
      const msg = this.store.renameMessage(tmp.id, remoteId, chat.id);
      if (msg) {
        let m2 = msg.status === 'pending' ? this.store.patchMessage(msg.id, { status: 'sent' })! : msg;
        // Notizen an mich: eingestellte Lebensdauer anhängen (selbstzerstörend)
        const ttl = chat.network === 'notes' ? this.notesTtl : 0;
        if (ttl > 0) m2 = this.store.setExpiry(m2.id, Date.now() + ttl * 1000) ?? m2;
        this.emit({ type: 'message', message: m2, replacedId: tmp.id });
        this.store.touchChat(chat.id, m2.ts, previewText(m2), false);
        this.emit({ type: 'chat', chat: this.store.getChat(chat.id)! });
        this.fire(this.own, chat, m2);
        return m2;
      }
      return null;
    } catch (e: any) {
      const error = String(e?.message ?? e).slice(0, 300);
      console.error(`[${chat.network}] Senden fehlgeschlagen: ${error}`);
      const msg = this.store.patchMessage(tmp.id, { status: 'failed' });
      // Grund nur live mitschicken (nicht gespeichert): das Menü der Nachricht zeigt ihn an
      if (msg) this.emit({ type: 'message', message: { ...msg, error } });
      // Die App weiß so, dass die Blase mit „fehlgeschlagen“ schon im Chat steht und der Text nicht verloren ist
      if (e && typeof e === 'object') e.shown = true;
      throw e;
    }
  }

  /** Fehlgeschlagene eigene Nachricht erneut senden (gleiche Blase, wieder „wird gesendet“) */
  async retry(messageId: string): Promise<Message | null> {
    const msg = this.store.getMessage(messageId);
    if (!msg || !msg.fromMe || msg.status !== 'failed' || !msg.remoteId.startsWith('local-')) throw Object.assign(new Error('Nachricht kann nicht erneut gesendet werden'), { statusCode: 400 });
    const chat = this.chatOrThrow(msg.chatId);
    const a = this.adapterFor(chat);
    let send: () => Promise<string>;
    const mentions = this.mentionsIn(chat, msg.text);
    if (!msg.attachments.length) send = () => a.sendText(chat.remoteId, msg.text, msg.replyToRemoteId, mentions);
    else {
      const att = msg.attachments[0];
      const data = att.fileId ? this.store.readFile(att.fileId) : null;
      if (!data) throw Object.assign(new Error('Anhang ist nicht mehr vorhanden'), { statusCode: 410 });
      const file: OutgoingFile = { data, name: att.name || 'datei', mime: att.mime || 'application/octet-stream', voice: att.kind === 'voice', gif: !!att.gif, durationSec: att.durationSec,
        ...(att.width && att.height ? { width: att.width, height: att.height } : {}) };
      send = () => a.sendFile(chat.remoteId, file, msg.text || undefined, msg.replyToRemoteId, mentions);
    }
    const tmp = this.store.patchMessage(msg.id, { status: 'pending' })!;
    this.emit({ type: 'message', message: tmp });
    return this.finish(chat, tmp, send);
  }

  /** Nie gesendete Nachricht ganz entfernen (nur lokal vorhanden) */
  discard(messageId: string) {
    const msg = this.store.getMessage(messageId);
    if (!msg || !msg.fromMe || !msg.remoteId.startsWith('local-')) throw Object.assign(new Error('Nur nicht gesendete Nachrichten können verworfen werden'), { statusCode: 400 });
    // Hochgeladene Datei gleich mit löschen, sonst bleibt sie verschlüsselt, aber ungenutzt im Speicher liegen
    this.store.purgeMessage(msg.id);
    this.emit({ type: 'message_removed', id: msg.id, chatId: msg.chatId });
  }

  async sendText(chatId: string, text: string, replyTo?: string | null) {
    const chat = this.chatOrThrow(chatId);
    const a = this.adapterFor(chat);
    const tmp = this.pending(chat, text, replyTo, []);
    const mentions = this.mentionsIn(chat, text);
    return this.finish(chat, tmp, () => a.sendText(chat.remoteId, text, replyTo, mentions));
  }

  async sendFile(chatId: string, file: OutgoingFile, caption?: string, replyTo?: string | null) {
    const chat = this.chatOrThrow(chatId);
    const a = this.adapterFor(chat);
    if (file.voice) {
      // Immer neu kodieren: Browser-Aufnahmen (auch „audio/ogg“) haben oft fehlende Längenangaben oder andere Abtastraten, die WhatsApp nicht laden kann
      const { data, durationSec } = await toOggOpusTimed(file.data);
      file = { ...file, source: file.source ?? file.data, data, mime: 'audio/ogg', name: file.name.replace(/\.[^.]+$/, '') + '.ogg', durationSec: Math.max(1, Math.round(file.durationSec || durationSec)) };
    }
    const fileId = this.store.storeFile(file.data);
    const kind = file.voice ? 'voice' : file.mime.startsWith('image/') ? 'image' : file.mime.startsWith('video/') ? 'video' : file.mime.startsWith('audio/') ? 'audio' : 'file';
    const dims = kind === 'image' ? imageSize(file.data) : file.width && file.height ? { width: file.width, height: file.height } : null;
    const tmp = this.pending(chat, caption ?? '', replyTo, [{ fileId, name: file.name, mime: file.mime, size: file.data.length, kind, durationSec: file.durationSec, ...(file.gif ? { gif: true } : {}), ...(dims ?? {}) }]);
    // Nicht auf den Messenger warten: Die Nachricht steht ab jetzt im Chat und zeigt selbst „wird gesendet“, „gesendet“ oder „fehlgeschlagen“.
    const mentions = caption ? this.mentionsIn(chat, caption) : undefined;
    const done = this.finish(chat, tmp, () => a.sendFile(chat.remoteId, file, caption, replyTo, mentions))
      .catch((e) => { console.error(`[${chat.network}] Datei senden fehlgeschlagen: ${e?.message || e}`); return null; });
    return { pending: tmp, done };
  }

  /** KI-Nachricht kennzeichnen: 🤖 als eigene Reaktion (Telegram erlaubt 🤖 nicht als Reaktion, dort steht es im Text) */
  async markBot(m: Message | null | undefined) {
    if (!m) return;
    const chat = this.store.getChat(m.chatId);
    if (!chat || chat.network === 'telegram') return;
    await new Promise((r) => setTimeout(r, 800));
    await this.react(m.id, '🤖').catch((e) => console.error('[bot-reaktion]', e?.message ?? e));
  }

  /** Erlaubte Reaktionen eines Chats (null = beliebige) */
  async allowedReactions(chatId: string): Promise<string[] | null> {
    const chat = this.chatOrThrow(chatId);
    const a = this.adapterFor(chat);
    if (!a.allowedReactions) return null;
    try { return await a.allowedReactions(chat.remoteId); } catch { return null; }
  }

  private pollIds(accountId: string, chatId: (r: string) => string, chatRemote: string, remoteId: string): string[] {
    if (remoteId.startsWith('ref:')) return this.store.findPollByRef(accountId, remoteId.slice(4));
    if (chatRemote !== '*' && this.store.getMessage(`${chatId(chatRemote)}:${remoteId}`)) return [`${chatId(chatRemote)}:${remoteId}`];
    return this.store.findByRemote(accountId, remoteId);
  }

  /** Umfrage senden (Telegram, WhatsApp, Signal) */
  async sendPoll(chatId: string, p: NewPoll) {
    const chat = this.chatOrThrow(chatId);
    const a = this.adapterFor(chat);
    if (!a.sendPoll) throw Object.assign(new Error('Umfragen gibt es bei diesem Messenger nicht'), { statusCode: 400 });
    const question = p.question.trim();
    const options = p.options.map((o) => o.trim()).filter(Boolean);
    if (!question || options.length < 2) throw Object.assign(new Error('Eine Umfrage braucht eine Frage und mindestens zwei Antworten'), { statusCode: 400 });
    const max = chat.network === 'whatsapp' ? 12 : 10;
    if (options.length > max) throw Object.assign(new Error(max === 12 ? 'Höchstens 12 Antworten' : 'Höchstens 10 Antworten'), { statusCode: 400 });
    if (new Set(options).size !== options.length) throw Object.assign(new Error('Jede Antwort darf nur einmal vorkommen'), { statusCode: 400 });
    const poll = { question, options, multi: !!p.multi };
    const tmp = this.pending(chat, '📊 ' + question, null, [], { ...poll, votes: [] });
    return this.finish(chat, tmp, () => a.sendPoll!(chat.remoteId, poll));
  }

  /** In einer Umfrage abstimmen; options leer = Stimme zurückziehen */
  async vote(messageId: string, options: number[]) {
    const msg = this.store.getMessage(messageId);
    if (!msg?.poll) throw new Error('Umfrage nicht gefunden');
    if (msg.poll.closed) throw Object.assign(new Error('Die Umfrage ist beendet'), { statusCode: 400 });
    const chat = this.chatOrThrow(msg.chatId);
    const a = this.adapterFor(chat);
    if (!a.vote) throw Object.assign(new Error('Abstimmen geht bei diesem Messenger nicht'), { statusCode: 400 });
    const opts = [...new Set(options.filter((i) => Number.isInteger(i) && i >= 0 && i < msg.poll!.options.length))];
    if (!msg.poll.multi && opts.length > 1) opts.length = 1;
    await a.vote(chat.remoteId, msg.remoteId, opts, msg.poll);
    // Lokal sofort zeigen (Signal meldet die eigene Stimme nicht zurück, Telegram schickt die Zählung hinterher)
    const cur = this.store.getMessage(messageId)!;
    const mine = cur.poll!.votes.find((v) => v.fromMe);
    const poll = applyVote(cur.poll!, { id: 'me', fromMe: true, options: opts, n: (mine?.n ?? 0) + 1 });
    if (poll === cur.poll) return;
    const m = this.store.setPoll(messageId, poll);
    if (m) this.emit({ type: 'message', message: m });
  }

  async react(messageId: string, emoji: string | null) {
    const msg = this.store.getMessage(messageId);
    if (!msg) throw new Error('Nachricht nicht gefunden');
    const chat = this.chatOrThrow(msg.chatId);
    await this.adapterFor(chat).react(chat.remoteId, msg.remoteId, emoji);
    // Lokal sofort aktualisieren (Adapter meldet ggf. später die echte Liste)
    const others = msg.reactions.filter((r) => !r.fromMe);
    const reactions = emoji ? [...others, { emoji, senderId: 'me', fromMe: true }] : others;
    const m = this.store.patchMessage(messageId, { reactions });
    if (m) this.emit({ type: 'message', message: m });
  }

  async edit(messageId: string, text: string) {
    const msg = this.store.getMessage(messageId);
    if (!msg || !msg.fromMe) throw new Error('Nur eigene Nachrichten können bearbeitet werden');
    if (msg.deleted || msg.remoteId.startsWith('local-')) throw Object.assign(new Error('Diese Nachricht kann nicht bearbeitet werden'), { statusCode: 400 });
    if (!text.trim()) throw Object.assign(new Error('Leere Nachricht'), { statusCode: 400 });
    const chat = this.chatOrThrow(msg.chatId);
    await this.adapterFor(chat).edit(chat.remoteId, msg.remoteId, text);
    const m = this.store.patchMessage(messageId, { text, edited: true });
    if (m) this.emit({ type: 'message', message: m });
  }

  async delete(messageId: string, forEveryone: boolean) {
    const msg = this.store.getMessage(messageId);
    if (!msg) throw new Error('Nachricht nicht gefunden');
    const chat = this.chatOrThrow(msg.chatId);
    if (chat.network === 'notes') return this.purge([msg.id]); // Notizen: ganz weg statt „Nachricht gelöscht“
    if (!msg.remoteId.startsWith('local-') && !msg.deleted) await this.adapterFor(chat).delete(chat.remoteId, msg.remoteId, forEveryone);
    const m = this.store.patchMessage(messageId, { deleted: true, text: '', attachments: [] });
    // Selbst gelöscht: auch die gespeicherten Fotos/Dateien entfernen (vorher blieben sie für immer im Speicher)
    this.store.dropFilesOf(msg);
    if (m) this.emit({ type: 'message', message: m });
  }

  /** Bis zu welcher Zeit (Nachrichtenzeit) je Chat schon Lesebestätigungen rausgingen. Dauerhaft gespeichert:
   *  Vorher nur im Speicher, nach jedem Update (Neustart) wusste Chorus es nicht mehr und bestätigte nur noch die letzte Nachricht. */
  private readUpToCache: Record<string, number> | null = null;
  private readUpTo(chatId: string): number | undefined {
    this.readUpToCache ??= this.store.getSetting<Record<string, number>>('readUpTo', {});
    return this.readUpToCache[chatId];
  }
  private setReadUpTo(chatId: string, ts: number) {
    const m = (this.readUpToCache ??= this.store.getSetting<Record<string, number>>('readUpTo', {}));
    if ((m[chatId] ?? 0) >= ts) return;
    m[chatId] = ts;
    this.store.setSetting('readUpTo', m);
  }
  /** Bestätigungen, die nicht rausgingen (dauerhaft gespeichert, damit sie auch einen Neustart überleben) */
  private readPending(chatId: string): string[] { return this.store.getSetting<Record<string, string[]>>('readPending', {})[chatId] ?? []; }
  private setReadPending(chatId: string, ids: string[]) {
    const m = this.store.getSetting<Record<string, string[]>>('readPending', {});
    if (!ids.length && !m[chatId]) return;
    if (ids.length) m[chatId] = ids.slice(-100); else delete m[chatId];
    this.store.setSetting('readPending', m);
  }
  /** Fehlgeschlagene Lesebestätigungen später erneut versuchen (Signal gerade nicht verbunden, Zeitüberschreitung …) */
  private readRetry = new Map<string, { timer: NodeJS.Timeout; tries: number }>();
  private retryRead(chatId: string) {
    const r = this.readRetry.get(chatId);
    const tries = (r?.tries ?? 0) + 1;
    if (r) clearTimeout(r.timer);
    if (tries > 6) { this.readRetry.delete(chatId); console.log(`[read] aufgegeben nach 6 Versuchen (${chatId})`); return; }
    const timer = setTimeout(() => void this.sendReceipts(chatId, true).catch(() => {}), Math.min(30_000 * 2 ** (tries - 1), 15 * 60_000));
    timer.unref?.();
    this.readRetry.set(chatId, { timer, tries });
  }

  /** Unsichtbar-Modus: für alle Chats keine Lesebestätigungen senden (einzelne Chats: chat.quiet) */
  get stealth(): boolean { return this.store.getSetting('stealth', false); }
  set stealth(on: boolean) { this.store.setSetting('stealth', on); }

  async markRead(chatId: string) {
    const chat = this.chatOrThrow(chatId);
    const unread = chat.unread ?? 0;
    this.store.updateChat(chatId, { unread: 0 });
    this.emit({ type: 'chat', chat: this.store.getChat(chatId)! });
    await this.sendReceipts(chatId, false, unread);
  }

  /** Lesebestätigungen für alles Eingehende, das noch nicht bestätigt ist */
  private async sendReceipts(chatId: string, retry: boolean, unread = 0) {
    const chat = this.store.getChat(chatId);
    if (!chat || this.stealth || chat.quiet) return; // nur in Chorus gelesen, der Absender sieht nichts
    const adapter = this.adapters.get(chat.accountId);
    if (!adapter) { this.retryRead(chatId); return; }
    if (!adapter.markReadMany) {
      // Letzte eingehende Nachricht bestätigen – auch wenn danach eine eigene kam (vorher ging dann gar nichts raus,
      // und Telegram meldete den Chat beim nächsten Verbinden wieder als ungelesen)
      const last = this.store.listMessages(chatId, undefined, 30).filter((m) => !m.fromMe && !m.remoteId.startsWith('local-')).at(-1);
      if (last) await adapter.markRead(chat.remoteId, last.remoteId).catch((e) => { console.log(`[read] Lesebestätigung fehlgeschlagen (${chatId}): ${e?.message ?? e}`); this.retryRead(chatId); });
      return;
    }
    // Signal färbt beim Gegenüber nur die Nachrichten blau, deren Zeitstempel bestätigt werden: alle eingehenden seit der letzten Bestätigung.
    const recent = this.store.listMessages(chatId, undefined, 60);
    const incoming = recent.filter((m) => !m.fromMe && !m.deleted && !m.remoteId.startsWith('local-'));
    const since = this.readUpTo(chatId);
    let todo: Message[];
    if (since !== undefined) todo = incoming.filter((m) => m.ts > since);
    else {
      // Noch nie bestätigt: alles nach meiner letzten eigenen Nachricht (davor habe ich offensichtlich gelesen), mindestens die Ungelesenen
      const lastOwn = recent.filter((m) => m.fromMe).at(-1)?.ts ?? 0;
      const after = incoming.filter((m) => m.ts > lastOwn).slice(-30);
      const byCount = incoming.slice(-Math.max(1, unread));
      todo = after.length >= byCount.length ? after : byCount;
    }
    const pending = this.readPending(chatId);
    const ids = [...new Set([...pending, ...todo.map((m) => m.remoteId)])];
    if (!ids.length) { if (retry) this.readRetry.delete(chatId); return; }
    const upTo = todo.at(-1)?.ts;
    try {
      await adapter.markReadMany(chat.remoteId, ids);
      if (upTo) this.setReadUpTo(chatId, upTo);
      this.setReadPending(chatId, []);
      const r = this.readRetry.get(chatId); if (r) { clearTimeout(r.timer); this.readRetry.delete(chatId); }
      console.log(`[read] ${ids.length} bestätigt (${chatId})${retry ? ' (erneuter Versuch)' : ''}`);
    } catch (e: any) {
      console.log(`[read] Lesebestätigung fehlgeschlagen (${chatId}): ${e?.message ?? e}`);
      // Merken, was raus muss, und den Stand trotzdem weiterschieben: Nachgeholt wird aus der Liste
      this.setReadPending(chatId, ids);
      if (upTo) this.setReadUpTo(chatId, upTo);
      this.retryRead(chatId);
    }
  }

  async fetchAttachment(chat: Chat, remoteId: string, index: number, att?: Attachment): Promise<Buffer> {
    return this.adapterFor(chat).fetchAttachment(chat.remoteId, remoteId, index, att);
  }

  /** Inhalt eines Anhangs: aus dem Tresor oder einmalig beim Messenger abholen und speichern */
  // ---------- Medien automatisch sichern ----------
  // Messenger halten Anhänge nur begrenzt bereit (Signal z. B. etwa 45 Tage). Damit Chorus als Archiv taugt,
  // werden neue Anhänge im Hintergrund heruntergeladen und verschlüsselt gespeichert.
  private mediaQueue: string[] = [];
  private mediaBusy = false;
  get autoSaveMedia(): boolean { return this.store.getSetting('media', { autoSave: true }).autoSave; }
  set autoSaveMedia(on: boolean) { this.store.setSetting('media', { autoSave: on }); }
  /** Vom Gegenüber gelöschte Nachrichten sichtbar behalten */
  get keepDeleted(): boolean { return this.store.getSetting('keepDeleted', true); }
  set keepDeleted(on: boolean) { this.store.setSetting('keepDeleted', on); }
  /** Oberflächen-Einstellungen (Aussehen, Labor …), damit sie auf allen Geräten gleich sind. Werte wie im localStorage des Browsers. */
  get uiPrefs(): { ts: number; prefs: Record<string, string> } { return this.store.getSetting('uiPrefs', { ts: 0, prefs: {} }); }
  setUiPrefs(prefs: Record<string, string>, ts: number) {
    this.store.setSetting('uiPrefs', { ts, prefs });
    this.emit({ type: 'prefs', ts });
  }
  /** force: Einmalansicht immer sofort sichern (auch ohne Autospeichern), solange der Messenger es noch herausgibt */
  private queueMedia(messageId: string, force = false) {
    if (!this.autoSaveMedia && !force) return;
    this.mediaQueue.push(messageId);
    if (!this.mediaBusy) this.drainMedia();
  }
  private async drainMedia() {
    this.mediaBusy = true;
    while (this.mediaQueue.length) {
      const id = this.mediaQueue.shift()!;
      const msg = this.store.getMessage(id);
      if (!msg) continue;
      for (let i = 0; i < msg.attachments.length; i++) {
        const a = msg.attachments[i];
        if (a.fileId || (a.size && a.size > MAX_AUTO_MEDIA && !msg.viewOnce)) continue;
        const data = await this.attachmentData(this.store.getMessage(id) ?? msg, i).catch(() => null);
        if (data) await this.prepareThumb(id, i, data).catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    this.mediaBusy = false;
  }

  /** Vorschaubild (Foto, Video-Standbild) gleich nach dem Herunterladen erzeugen und speichern,
   *  damit es schon beim ersten Öffnen des Chats sofort da ist */
  private async prepareThumb(id: string, i: number, data: Buffer) {
    const a = this.store.getMessage(id)?.attachments[i];
    if (!a?.fileId || a.gif || this.store.readThumb(a.fileId)) return;
    const isVideo = a.kind === 'video' || /^video\//i.test(a.mime);
    const isImage = !isVideo && a.kind !== 'sticker' && /^image\/(jpe?g|png|webp|heic|heif|avif|bmp)/i.test(a.mime);
    if (!isVideo && !isImage) return;
    const t = await thumbnail(`pre:${a.fileId}`, isVideo ? 'video' : 'image', async () => data);
    if (t) this.store.storeThumb(a.fileId, t);
    await this.notePlaceholder(id, i, t ?? (isImage ? data : null));
  }

  /** Platzhalterfarbe am Anhang merken und die Nachricht live aktualisieren */
  async notePlaceholder(id: string, i: number, img: Buffer | null) {
    if (!img) return;
    const cur = this.store.getMessage(id);
    if (!cur?.attachments[i] || cur.attachments[i].ph) return;
    const ph = await averageColor(img);
    if (!ph) return;
    const fresh = this.store.getMessage(id);
    if (!fresh?.attachments[i]) return;
    const attachments = fresh.attachments.map((x, k) => (k === i ? { ...x, ph } : x));
    const msg = this.store.patchMessage(id, { attachments });
    if (msg) this.emit({ type: 'message', message: msg });
  }

  async attachmentData(msg: Message, index: number): Promise<Buffer> {
    const att = msg.attachments[index];
    if (!att) throw new Error('Anhang nicht gefunden');
    const cached = att.fileId ? this.store.readFile(att.fileId) : null;
    if (cached) {
      // Ältere Bilder ohne gespeicherte Größe: einmal nachtragen
      const sized = withSize(att, cached);
      if (sized !== att) {
        const cur = this.store.getMessage(msg.id) ?? msg;
        const m2 = this.store.patchMessage(msg.id, { attachments: cur.attachments.map((a, j) => (j === index ? { ...a, width: sized.width, height: sized.height } : a)) });
        if (m2) this.emit({ type: 'message', message: m2 });
      }
      return cached;
    }
    const data = await this.fetchAttachment(this.chatOrThrow(msg.chatId), msg.remoteId, index, att);
    const fileId = this.store.storeFile(data);
    const cur = this.store.getMessage(msg.id) ?? msg;
    const fixed = withSize(sniffKind(cur.attachments[index] ?? att, data), data);
    const m2 = this.store.patchMessage(msg.id, { attachments: cur.attachments.map((a, j) => (j === index ? { ...fixed, fileId, size: data.length } : a)) });
    if (m2 && (fixed.kind !== att.kind || fixed.width !== att.width)) this.emit({ type: 'message', message: m2 });
    return data;
  }

  // ---------- Kontaktprofile (Bild, Nummer, Status) ----------
  // Langsam im Hintergrund, damit kein Messenger wegen zu vieler Anfragen bremst.
  private contactQueue: string[] = [];
  private contactBusy = false;
  queueContact(chatId: string, front = false) {
    if (this.contactQueue.includes(chatId)) return;
    if (front) this.contactQueue.unshift(chatId); else this.contactQueue.push(chatId);
    if (!this.contactBusy) this.drainContacts();
  }
  /** Profile ohne Bild öfter neu versuchen (6 h), sonst wöchentlich auffrischen */
  private staleTimer = setInterval(() => this.queueStaleContacts(), 10 * 60_000);
  queueStaleContacts(accountId?: string, all = false) {
    const now = Date.now();
    for (const c of this.store.listChats()) {
      if (accountId && c.accountId !== accountId) continue;
      if (this.statuses.get(c.accountId)?.state !== 'connected') continue;
      const age = now - (c.info?.fetchedAt ?? 0);
      // Bild fehlt, ohne dass der Messenger „kein Bild“ gemeldet hat (Fehler, Zeitlimit): nach 20 Min. erneut
      if (all || age > 7 * 864e5 || (!c.avatar && !c.info?.noAvatar && age > 20 * 60_000)) this.queueContact(c.id);
    }
  }
  private async drainContacts() {
    this.contactBusy = true;
    while (this.contactQueue.length) {
      const id = this.contactQueue.shift()!;
      const person = id.startsWith('p\u0000') ? id.split('\u0000') : null;
      await (person ? this.refreshPerson(person[1], person[2]) : this.refreshContact(id)).catch(async (e) => {
        if (person) { this.store.setPerson(person[1], person[2], e?.code === 'gone' ? null : undefined); console.warn(`[profil] Absender: ${e?.message ?? e}`); return; }
        const c = this.store.getChat(id);
        if (e?.code === 'gone' && c) { // Chat existiert beim Messenger nicht mehr: erst in 7 Tagen wieder fragen
          this.store.setChatInfo(id, { ...(c.info ?? {}), fetchedAt: Date.now(), noAvatar: true });
          return;
        }
        console.warn(`[profil] ${c?.network ?? '?'} ${c?.kind ?? ''}: ${e?.message ?? e}`);
        const wait = Number(e?.seconds) || (/FLOOD|rate-overlimit|429/i.test(String(e?.message)) ? 60 : 0);
        if (wait) await new Promise((r) => setTimeout(r, Math.min(wait, 600) * 1000)); // Messenger bremst: Pause
      });
      await new Promise((r) => setTimeout(r, 1500));
    }
    this.contactBusy = false;
  }
  async refreshContact(chatId: string) {
    const chat = this.chatOrThrow(chatId);
    const a = this.adapters.get(chat.accountId);
    if (!a?.contactInfo || this.statuses.get(chat.accountId)?.state !== 'connected') throw new Error('Der Messenger ist gerade nicht verbunden');
    const { avatar, ...info } = await a.contactInfo(chat.remoteId, chat.kind);
    const merged = { ...(chat.info ?? {}), ...info, fetchedAt: Date.now(), noAvatar: avatar === null };
    if (avatar === undefined) this.store.setChatInfo(chatId, merged);
    else if (avatar === null) this.store.setChatInfo(chatId, merged, null);
    else {
      const same = chat.avatarFileId && this.store.readFile(chat.avatarFileId)?.equals(avatar);
      this.store.setChatInfo(chatId, merged, same ? chat.avatarFileId! : this.store.storeFile(avatar));
    }
    return this.emitChat(chatId)!;
  }
  /** Profilbilder der Absender einer Gruppe; fehlende werden langsam im Hintergrund nachgeholt */
  senderAvatars(chatId: string) {
    const chat = this.chatOrThrow(chatId);
    const { avatars, fetch } = this.store.senderAvatars(chatId);
    const live = this.statuses.get(chat.accountId)?.state === 'connected' && !!this.adapters.get(chat.accountId)?.contactInfo;
    if (live) for (const sid of fetch.slice(0, 50)) this.queueContact(`p\u0000${chat.accountId}\u0000${sid}`);
    return { avatars, pending: live && fetch.length > 0 };
  }
  private async refreshPerson(accountId: string, remoteId: string) {
    const a = this.adapters.get(accountId);
    if (!a?.contactInfo || this.statuses.get(accountId)?.state !== 'connected') throw new Error('Der Messenger ist gerade nicht verbunden');
    const { avatar } = await a.contactInfo(remoteId, 'direct');
    if (!avatar) return this.store.setPerson(accountId, remoteId, avatar);
    const old = this.store.getPerson(accountId, remoteId)?.fileId;
    const same = old && this.store.readFile(old)?.equals(avatar);
    this.store.setPerson(accountId, remoteId, same ? old! : this.store.storeFile(avatar));
  }
  async resync() {
    for (const [id, a] of this.adapters) if (this.statuses.get(id)?.state === 'connected') await a.resync?.().catch(() => {});
    this.queueStaleContacts();
  }

  // ---------- Notizen an mich ----------
  /** Lebensdauer neuer Notizen in Sekunden (0 = bleiben) */
  get notesTtl(): number { return Number(this.store.getSetting('notes', { ttl: 0 }).ttl) || 0; }
  set notesTtl(ttl: number) { this.store.setSetting('notes', { ttl: Math.max(0, Math.min(ttl, 365 * 86400)) }); }
  /** Den Notizen-Chat anlegen, falls es ihn noch nicht gibt (einmal je Profil, angeheftet) */
  async ensureNotes(title: string) {
    if (!this.factories.notes || this.store.listAccountRows().some((a) => a.network === 'notes')) return;
    const a = await this.addAccount('notes', title, { title });
    // Der Adapter legt den Chat beim Start an; danach anheften, damit man ihn findet
    const id = `${a.id}:self`;
    for (let i = 0; i < 20 && !this.store.getChat(id); i++) await new Promise((r) => setTimeout(r, 50));
    if (this.store.getChat(id)) { this.store.setPinned(id, true); this.emitChat(id); }
  }
  /** Nachrichten endgültig löschen und die Chat-Vorschau nachziehen */
  purge(ids: string[]) {
    const chats = new Set<string>();
    for (const id of ids) {
      const m = this.store.getMessage(id);
      if (!m) continue;
      this.store.purgeMessage(id);
      chats.add(m.chatId);
      this.emit({ type: 'message_removed', id, chatId: m.chatId });
    }
    for (const cid of chats) {
      const c = this.store.getChat(cid);
      if (!c) continue;
      const last = this.store.listMessages(cid, undefined, 1)[0];
      this.store.resetPreview(cid, last ? previewText(last) : '', last?.ts ?? c.lastTs);
      this.emitChat(cid);
    }
  }
  private expiryTimer = setInterval(() => {
    try { const ids = this.store.expiredMessages(Date.now()).map((x) => x.id); if (ids.length) this.purge(ids); } catch { /* DB geschlossen */ }
    // Zurückgestellte Chats wieder auftauchen lassen (oben in der Liste)
    try {
      const now = Date.now();
      for (const id of this.store.dueSnoozes(now)) { this.store.updateChat(id, { snoozeUntil: null, wokeAt: now }); this.emitChat(id); }
    } catch { /* DB geschlossen */ }
  }, 20_000);

  // ---------- Massen-Nachricht ----------
  // Jede Nachricht geht einzeln über den Messenger des Kontakts. Damit WhatsApp & Co. das nicht für Spam halten:
  // höchstens 50 Empfänger, immer nur ein Durchlauf, zufällige Pausen zwischen den Sendungen.
  private job: BroadcastJob | null = null;
  get broadcastJob() { return this.job; }
  startBroadcast(chatIds: string[], text: string): BroadcastJob {
    if (this.job?.running) throw Object.assign(new Error('Es läuft schon eine Massen-Nachricht'), { statusCode: 409 });
    const ids = [...new Set(chatIds)].filter((id) => this.store.getChat(id)).slice(0, 50);
    if (!ids.length) throw Object.assign(new Error('Keine Empfänger'), { statusCode: 400 });
    if (!text.trim()) throw Object.assign(new Error('Leere Nachricht'), { statusCode: 400 });
    const job: BroadcastJob = { id: randomUUID().slice(0, 8), total: ids.length, done: 0, failed: 0, running: true, current: null };
    this.job = job;
    void (async () => {
      for (let i = 0; i < ids.length; i++) {
        const chat = this.store.getChat(ids[i]);
        if (!chat) { job.failed++; continue; }
        job.current = chat.title; this.emit({ type: 'broadcast', job: { ...job } });
        const first = (chat.peer?.name || chat.title).trim().split(/\s+/)[0] || '';
        try { await this.sendText(chat.id, text.replace(/\{name\}/gi, chat.kind === 'direct' ? first : '').replace(/[ \t]+([,.!?])/g, '$1').trim()); job.done++; }
        catch (e: any) { job.failed++; console.warn(`[massen-nachricht] ${chat.network}: ${e?.message ?? e}`); }
        this.emit({ type: 'broadcast', job: { ...job } });
        if (i < ids.length - 1) {
          const next = this.store.getChat(ids[i + 1])?.network;
          const [min, max] = next === 'whatsapp' ? [4000, 9000] : next === 'signal' ? [2000, 4500] : [1200, 2500];
          await new Promise((r) => setTimeout(r, min + Math.random() * (max - min)));
        }
      }
      job.running = false; job.current = null;
      this.emit({ type: 'broadcast', job: { ...job } });
    })();
    return { ...job };
  }

  setTranscript(messageId: string, transcript: string) {
    const m = this.store.patchMessage(messageId, { transcript });
    if (m) this.emit({ type: 'message', message: m });
    return m;
  }

  /** E-Mail: auf dem Server archivieren (bzw. zurückholen), dann in Chorus */
  async archiveChat(chatId: string, archived: boolean) {
    const chat = this.chatOrThrow(chatId);
    const a = this.adapters.get(chat.accountId);
    if (a?.archiveChat) await a.archiveChat(chat.remoteId, archived);
  }
  /** E-Mail: Mails in den Papierkorb; andere Messenger: Chat nur aus Chorus entfernen (kommt bei neuer Nachricht wieder) */
  async deleteChat(chatId: string) {
    const chat = this.chatOrThrow(chatId);
    const a = this.adapters.get(chat.accountId);
    if (a?.deleteChat) await a.deleteChat(chat.remoteId);
    else if (chat.network === 'email') throw new Error('E-Mail ist nicht verbunden');
    this.store.deleteChat(chatId);
    this.emit({ type: 'chat_removed', id: chatId });
  }
  emitChat(chatId: string) {
    const c = this.store.getChat(chatId);
    if (c) this.emit({ type: 'chat', chat: c });
    return c;
  }

  setChatAi(chatId: string, on: boolean) {
    this.store.updateChat(chatId, { aiEnabled: on });
    const before = this.store.getChat(chatId);
    if (!on && before?.autopilot?.on) this.store.setAutopilot(chatId, { ...before.autopilot, on: false });
    // Freigabe zurückgenommen: auch die Live-Übersetzung aus, sonst stünde sie weiter als „an“ da
    if (!on && before?.translate?.on) this.store.setTranslate(chatId, { ...before.translate, on: false });
    const c = this.store.getChat(chatId);
    if (c) this.emit({ type: 'chat', chat: c });
    return c;
  }

  /** Telefonnummer der Person hinter einem Einzelchat (oder einem damit zusammengeführten), „+49…“ oder null */
  phoneOfChat(chatId: string): string | null {
    const c = this.store.getChat(chatId);
    if (!c || c.kind !== 'direct') return null;
    for (const x of [c, ...(c.link ? this.store.linkedIds(c.link).map((id) => this.store.getChat(id)) : [])]) {
      const k = x ? chatKeys(x.remoteId, x.info?.phone).find((v) => /^\d+$/.test(v)) : undefined;
      if (k) return '+' + k;
    }
    return null;
  }

  /** Neuen Einzelchat anlegen: Telefonnummer (Signal, WhatsApp, Telegram) oder @Name (Telegram).
   *  Gibt es mit der Person auf diesem Konto schon einen Chat, wird der genommen.
   *  linkTo: mit diesem Chat zusammenführen und künftig über den neuen Chat senden („Über …“). */
  async startChat(accountId: string, toRaw: string, opts: { linkTo?: string } = {}): Promise<Chat> {
    const bad = (msg: string) => Object.assign(new Error(msg), { statusCode: 400 });
    const row = this.store.getAccountRow(accountId);
    const a = this.adapters.get(accountId);
    if (!row || !a) throw new Error('Konto ist nicht verbunden');
    const to = toRaw.trim();
    let res: { remoteId: string; title: string };
    if (/^@?[A-Za-z][A-Za-z0-9_]{3,31}$/.test(to)) {
      if (!a.resolveUsername) throw bad('Namen (@…) gehen nur bei Telegram. Bei Signal und WhatsApp bitte die Telefonnummer eingeben.');
      res = await a.resolveUsername(to);
    } else {
      let phone = to.replace(/[\s\-\/().]/g, '');
      if (phone.startsWith('00')) phone = '+' + phone.slice(2);
      else if (phone.startsWith('0')) phone = '+' + (process.env.CHORUS_COUNTRY || '49') + phone.slice(1);
      if (!/^\+\d{7,15}$/.test(phone)) throw bad('Bitte die Nummer mit Ländervorwahl eingeben, z. B. +49 170 1234567.');
      if (!a.resolvePhone) throw bad('Bei diesem Messenger geht das nicht über die Nummer. Suche den Kontakt in der Liste.');
      // Schon ein Chat mit dieser Nummer auf dem Konto (z. B. Signal-UUID, WhatsApp-LID)? Dann den nehmen
      const key = phone.slice(1);
      const known = this.store.listChats().find((c) => c.accountId === accountId && c.kind === 'direct' && chatKeys(c.remoteId, c.info?.phone).includes(key));
      res = known ? { remoteId: known.remoteId, title: known.netTitle ?? known.title } : await a.resolvePhone(phone);
    }
    const existing = this.store.getChat(`${accountId}:${res.remoteId}`);
    const chat = existing ?? this.store.upsertChat({ accountId, network: row.network, remoteId: res.remoteId, title: res.title, kind: 'direct', lastTs: 0, lastText: '' });
    const target = opts.linkTo ? this.store.getChat(opts.linkTo) : null;
    if (target && target.id !== chat.id && target.kind === 'direct') {
      const link = target.link || chat.link || randomUUID().slice(0, 12);
      for (const id of [target.id, chat.id, ...(chat.link && chat.link !== link ? this.store.linkedIds(chat.link) : [])]) this.store.setLink(id, link);
      this.store.setSendVia(link, chat.id);
      for (const id of this.store.linkedIds(link)) this.emit({ type: 'chat', chat: this.store.getChat(id)! });
    } else this.emit({ type: 'chat', chat });
    return this.store.getChat(chat.id)!;
  }

  async loadHistory(chatId: string) {
    const chat = this.chatOrThrow(chatId);
    const oldest = this.store.oldestMessage(chatId);
    await this.adapters.get(chat.accountId)?.loadHistory(chat.remoteId, oldest?.remoteId ?? null, 50);
  }
}

/** Sprache der Oberfläche des Profils (gemerkt aus den Anfragen der App) */
export function uiLang(store: { getSetting<T>(k: string, f: T): T }): 'en' | 'de' {
  return store.getSetting<{ lang?: string }>('ai', {}).lang === 'de' ? 'de' : 'en';
}
const PREVIEW_EN: Record<string, string> = {
  'Nachricht gelöscht': 'Message deleted', '📷 Foto': '📷 Photo', '⏱ Einmalansicht': '⏱ View once',
  '⏱ Foto (Einmalansicht)': '⏱ Photo (view once)', '⏱ Video (Einmalansicht)': '⏱ Video (view once)', '⏱ Sprachnachricht (Einmalansicht)': '⏱ Voice message (view once)', '🎤 Sprachnachricht': '🎤 Voice message', 'Neue Nachricht': 'New message', 'Erinnerung': 'Reminder',
};
/** Kurztexte des Servers für Benachrichtigungen in die Sprache des Profils bringen */
export function localize(text: string, lang: 'en' | 'de'): string { return lang === 'en' ? PREVIEW_EN[text] ?? text : text; }

const ATT_ICON = { image: '📷', video: '🎬', audio: '🎵', voice: '🎤', file: '📎', sticker: '' } as const;

export function previewText(m: Message): string {
  if (m.deleted) return 'Nachricht gelöscht';
  const a = m.attachments[0];
  if (m.viewOnce && !m.text) return a ? ({ image: '⏱ Foto (Einmalansicht)', video: '⏱ Video (Einmalansicht)', voice: '⏱ Sprachnachricht (Einmalansicht)' } as Record<string, string>)[a.kind] ?? '⏱ Einmalansicht' : '⏱ Einmalansicht';
  // Text mit Anhang (z. B. Video mit Bildunterschrift): Symbol davor, damit man den Anhang in Liste und Push sieht
  if (m.text) return (a && a.kind !== 'sticker' ? ATT_ICON[a.kind] + ' ' : '') + m.text.slice(0, 200);
  if (!a) return '';
  if (a.gif || /^image\/gif/i.test(a.mime)) return 'GIF';
  return { image: '📷 Foto', video: '🎬 Video', audio: '🎵 Audio', voice: '🎤 Sprachnachricht', file: '📎 ' + a.name, sticker: 'Sticker' }[a.kind];
}

/** Stimme einer Person in die Umfrage übernehmen (ersetzt ihre vorige; Signal: ältere Stimmen mit kleinerem Zähler ignorieren) */
export function applyVote(poll: Poll, v: PollVote): Poll {
  const same = (x: PollVote) => (v.fromMe && x.fromMe) || (!v.fromMe && !x.fromMe && x.id === v.id);
  const old = poll.votes.find(same);
  if (old && v.n != null && old.n != null && v.n < old.n) return poll;
  const votes = poll.votes.filter((x) => !same(x));
  // Leere Auswahl mit Zähler behalten (Signal: der nächste Zähler muss höher sein)
  if (v.options.length || v.n != null) votes.push({ ...v, name: v.name ?? old?.name });
  // Telegram zählt selbst: eigene Änderung in der Zählung vorwegnehmen, bis die echte Zählung kommt
  let counts = poll.counts, total = poll.total;
  if (counts && v.fromMe) {
    counts = counts.map((c, i) => c - (old?.options.includes(i) ? 1 : 0) + (v.options.includes(i) ? 1 : 0));
    total = (total ?? 0) - (old?.options.length ? 1 : 0) + (v.options.length ? 1 : 0);
  }
  return { ...poll, votes, ...(counts ? { counts, total } : {}) };
}
