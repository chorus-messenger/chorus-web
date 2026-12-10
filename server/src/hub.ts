import { createHash, randomUUID } from 'node:crypto';
import type { Store } from './db.js';
import { toOggOpusTimed } from './audio.js';
import type { Account, AccountStatus, Adapter, AdapterEvents, Attachment, Network, OutgoingFile, Message, Chat, Poll, PollVote, NewPoll, Recipient, RecipientKind, DirectTarget } from './types.js';
import { cleanSubject, compatible, emailOfChat, parseRecipient, phoneOfChat, recipientErrorText, recipientText, usernameOfChat } from './recipient.js';
import { normSubject } from './mailtext.js';
import { FORWARD_MARKER, MAX_MAIL_ATTACHMENT_BYTES, captionFor, conservativeMailSize, errCode, safeFileName, forwardHeader, forwardHtml, forwardText, limiter } from './forward.js';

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
  | { type: 'broadcast'; job: BroadcastJob };

/** Fehler mit HTTP-Status, den die Route unverändert an die Oberfläche weitergibt */
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
/** Serverfehler, den der Fehler-Handler nur mit Status und Code loggt (Meldung und Ursache können Adressen oder Dateinamen enthalten) */
const quietFail = (statusCode: number, message: string, cause?: unknown) => Object.assign(new Error(message, { cause }), { statusCode, quiet: true });

/** Absender-Möglichkeit für einen Kontakt: ein vorhandener Chat (chatId) oder eine neue Unterhaltung an `to` (so wie parseRecipient sie einliest) */
export interface SenderOption {
  accountId: string;
  network: Network;
  chatId?: string;
  to?: string;
  title?: string;
  needsSubject?: boolean;
  connected: boolean;
}

/** Warum eine Empfängerart zu einem Konto nicht passt */
function mismatchText(network: Network, kind: RecipientKind): string {
  if (network === 'notes') return 'Über dieses Konto lassen sich keine Nachrichten an andere schreiben.';
  if (kind === 'email') return 'An eine E-Mail-Adresse lässt sich nur über ein E-Mail-Konto schreiben.';
  if (kind === 'username') return 'Einen @Benutzernamen gibt es nur bei Telegram.';
  return 'An eine Telefonnummer lässt sich nur über WhatsApp, Signal oder Telegram schreiben.';
}
const isMailChat = (c: Chat) => c.network === 'email' || (c.network === 'demo' && !!c.peer);
const isLinkable = (c: Chat) => c.kind === 'direct' || c.kind === 'group';

/** Massen-Nachricht: Fortschritt (geht live an alle Geräte) */
export interface BroadcastJob { id: string; total: number; done: number; failed: number; running: boolean; current?: string | null }

/** Zentrale: hält alle Adapter, speichert Ereignisse, verteilt sie an verbundene Browser */
export { fixKind } from './kinds.js';
import { fixKind, sniffKind } from './kinds.js';
import { imageSize } from './imagesize.js';
import { thumbnail } from './thumbs.js';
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

interface ForwardPrep { msg: Message; targets: Chat[]; mailIds: Set<string>; signatureBytes: number }
interface ForwardReady { files: OutgoingFile[]; bodies: ForwardBodies; bubbles: Map<string, Message> }
interface ForwardBodies { text: string; mailText: string; html?: string }
const tooBig = () => fail(413, 'Die Anhänge sind zusammen zu groß für eine E-Mail.');
const sizesOf = (files: OutgoingFile[]) => files.map((f) => ({ size: f.data.length, nameBytes: Buffer.byteLength(f.name) }));
/** Fehlercode fürs Log als Anhängsel „ (CODE)“, sonst leer (nie Freitext). Bei verpackten Fehlern (quietFail) zählt die Ursache. */
const codeTag = (e: unknown) => { const c = errCode((e as { cause?: unknown } | null | undefined)?.cause ?? e); return c ? ` (${c})` : ''; };

/** Anhang einer vorhandenen Nachricht als zu sendende Datei */
function outgoingOf(a: Attachment, data: Buffer): OutgoingFile {
  return { data, name: safeFileName(a.name), mime: a.mime || 'application/octet-stream', voice: a.kind === 'voice', durationSec: a.durationSec, ...(a.gif ? { gif: true } : {}),
    ...(a.width && a.height ? { width: a.width, height: a.height } : {}) };
}

export class Hub {
  private adapters = new Map<string, Adapter>();
  /** Laufende Sendungen je Chat, auch deren Vorarbeit (Umbenennen des Betreffs wartet darauf) */
  private sending = new Map<string, number>();
  private acquire(chatId: string) { this.sending.set(chatId, (this.sending.get(chatId) ?? 0) + 1); }
  private release(chatId: string) { const n = (this.sending.get(chatId) ?? 1) - 1; if (n > 0) this.sending.set(chatId, n); else this.sending.delete(chatId); }
  /** Den Chat für die Dauer von fn reservieren. Verschachteltes Halten ist erlaubt. Wer vor dem Senden etwas awaited
   *  (Übersetzen, Konvertieren, Herunterladen), umschließt den ganzen Ablauf damit. */
  async hold<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
    this.acquire(chatId);
    try { return await fn(); } finally { this.release(chatId); }
  }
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
          store.touchChat(cid, msg.ts, preview, !msg.fromMe && msg.ts >= prevLastTs);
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
            if (historic || msg.ts < prevLastTs) console.log(`[push] keine Benachrichtigung: nachgeladene Nachricht (${chat.id})`);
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
    if (!c) throw fail(404, 'Chat nicht gefunden');
    return c;
  }

  /** Optimistisch: Nachricht sofort anzeigen, dann senden */
  private pending(chat: Chat, text: string, replyTo: string | null | undefined, attachments: Message['attachments'], poll?: Poll, html?: string | null): Message {
    const tmp = 'local-' + randomUUID();
    const { msg } = this.store.upsertMessage({
      chatId: chat.id, remoteId: tmp, senderId: 'me', senderName: 'Ich', fromMe: true, ts: Date.now(), text,
      replyToRemoteId: replyTo ?? null, edited: false, deleted: false, attachments, status: 'pending', ...(poll ? { poll } : {}), ...(html ? { html } : {}),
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
      // Zwischendurch verworfen, vom Adapter aber doch gesendet
      console.warn(`[${chat.network}] verworfene Nachricht wurde trotzdem gesendet`);
      return null;
    } catch (e: any) {
      const error = String(e?.message ?? e).slice(0, 300);
      // Ins Log nur ein Fehlercode, kein Freitext: SMTP- und Messenger-Antworten enthalten oft Adressen oder Nummern
      console.error(`[${chat.network}] Senden fehlgeschlagen${codeTag(e)}`);
      const msg = this.store.patchMessage(tmp.id, { status: 'failed' });
      // Grund nur live mitschicken (nicht gespeichert): das Menü der Nachricht zeigt ihn an
      if (msg) this.emit({ type: 'message', message: { ...msg, error } });
      // Die App weiß so (shown), dass die Blase mit „fehlgeschlagen“ schon im Chat steht und der Text nicht verloren ist
      // Fehler mit eigenem 4xx-Status (Pause, falsche Eingabe) sind für den Nutzer gedacht und enthalten laut Adapter-Vertrag keine Empfängerdaten.
      // Alle anderen (SMTP-Antworten, Netzwerkfehler) gehen nur mit fester Meldung weiter; der Fehler-Handler loggt dann nur Status und Code.
      const status = e?.statusCode;
      const out = Number.isInteger(status) && status >= 400 && status < 500 ? e : quietFail(502, 'Die Nachricht konnte nicht gesendet werden.', e);
      out.shown = true;
      throw out;
    }
  }

  /** Fehlgeschlagene eigene Nachricht erneut senden (gleiche Blase, wieder „wird gesendet“) */
  async retry(messageId: string): Promise<Message | null> {
    const msg = this.store.getMessage(messageId);
    if (!msg || !msg.fromMe || msg.status !== 'failed' || !msg.remoteId.startsWith('local-')) throw Object.assign(new Error('Nachricht kann nicht erneut gesendet werden'), { statusCode: 400 });
    return this.hold(msg.chatId, () => this.retryNow(msg));
  }
  private async retryNow(msg: Message): Promise<Message | null> {
    const chat = this.chatOrThrow(msg.chatId);
    const a = this.adapterFor(chat);
    let send: () => Promise<string>;
    const mentions = this.mentionsIn(chat, msg.text);
    // Weiterleitung: gespeichertes HTML (neue Nachrichten) oder der Kopfblock am Textanfang (Altbestand und Weiterleitungen ohne HTML).
    // Ein selbst getippter Marker hat nur zur Folge, dass die erste Mail im Thread beim erneuten Senden „WG:“ im Betreff bekommt.
    const asForward = isMailChat(chat) && !!a.sendForward && (!!msg.html || msg.attachments.length > 1 || msg.text.startsWith(FORWARD_MARKER));
    if (asForward) {
      const files = msg.attachments.map((att) => {
        const data = att.fileId ? this.store.readFile(att.fileId) : null;
        if (!data) throw Object.assign(new Error('Anhang ist nicht mehr vorhanden'), { statusCode: 410 });
        return outgoingOf(att, data);
      });
      let html: string | undefined;
      if (msg.html) {
        const stored = this.store.readFile(msg.html);
        if (!stored) throw Object.assign(new Error('Der Mailtext ist nicht mehr vorhanden'), { statusCode: 410 });
        html = stored.toString('utf8');
      }
      send = () => a.sendForward!(chat.remoteId, { text: msg.text, html, files, subjectPrefix: 'WG' });
    } else if (!msg.attachments.length) send = () => a.sendText(chat.remoteId, msg.text, msg.replyToRemoteId, mentions);
    else {
      const att = msg.attachments[0];
      const data = att.fileId ? this.store.readFile(att.fileId) : null;
      if (!data) throw Object.assign(new Error('Anhang ist nicht mehr vorhanden'), { statusCode: 410 });
      const file = outgoingOf(att, data);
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

  sendText(chatId: string, text: string, replyTo?: string | null) {
    return this.hold(chatId, async () => {
      const chat = this.chatOrThrow(chatId);
      const a = this.adapterFor(chat);
      const tmp = this.pending(chat, text, replyTo, []);
      const mentions = this.mentionsIn(chat, text);
      return this.finish(chat, tmp, () => a.sendText(chat.remoteId, text, replyTo, mentions));
    });
  }

  sendFile(chatId: string, file: OutgoingFile, caption?: string, replyTo?: string | null) {
    // Die Reservierung gilt bis done erledigt ist (done fängt Fehler selbst ab, es entsteht keine unbehandelte Ablehnung)
    this.acquire(chatId);
    return this.sendFileNow(chatId, file, caption, replyTo).then(
      (r) => { void r.done.finally(() => this.release(chatId)); return r; },
      (e) => { this.release(chatId); throw e; },
    );
  }
  /** Ausstehende Nachricht mit Dateien (und optional HTML) anlegen; scheitert etwas, werden die schon gespeicherten Dateien wieder gelöscht */
  private pendingWith(chat: Chat, text: string, replyTo: string | null | undefined, files: OutgoingFile[], html?: string | null): Message {
    const atts: Attachment[] = [];
    let htmlId: string | null = null;
    try {
      for (const f of files) { atts.push(this.storeOutgoing(f)); }
      if (html) htmlId = this.store.storeFile(Buffer.from(html, 'utf8'));
      return this.pending(chat, text, replyTo, atts, undefined, htmlId);
    } catch (e) {
      for (const x of atts) { if (x.fileId) this.store.deleteFile(x.fileId); }
      if (htmlId) this.store.deleteFile(htmlId);
      throw e;
    }
  }
  /** Ausgehende Datei verschlüsselt ablegen und als Anhang beschreiben */
  private storeOutgoing(file: OutgoingFile): Attachment {
    const fileId = this.store.storeFile(file.data);
    const kind = file.voice ? 'voice' : (['image', 'video', 'audio'] as const).find((k) => file.mime.startsWith(`${k}/`)) ?? 'file';
    let dims: { width: number; height: number } | null = null;
    if (kind === 'image') dims = imageSize(file.data);
    else if (file.width && file.height) dims = { width: file.width, height: file.height };
    return { fileId, name: file.name, mime: file.mime, size: file.data.length, kind, durationSec: file.durationSec, ...(file.gif ? { gif: true } : {}), ...dims };
  }
  private async sendFileNow(chatId: string, file: OutgoingFile, caption?: string, replyTo?: string | null) {
    const chat = this.chatOrThrow(chatId);
    const a = this.adapterFor(chat);
    if (file.voice) {
      // Immer neu kodieren: Browser-Aufnahmen (auch „audio/ogg“) haben oft fehlende Längenangaben oder andere Abtastraten, die WhatsApp nicht laden kann
      const { data, durationSec } = await toOggOpusTimed(file.data);
      file = { ...file, source: file.source ?? file.data, data, mime: 'audio/ogg', name: file.name.replace(/\.[^.]+$/, '') + '.ogg', durationSec: Math.max(1, Math.round(file.durationSec || durationSec)) };
    }
    const tmp = this.pendingWith(chat, caption ?? '', replyTo, [file]);
    // Nicht auf den Messenger warten: Die Nachricht steht ab jetzt im Chat und zeigt selbst „wird gesendet“, „gesendet“ oder „fehlgeschlagen“.
    const mentions = caption ? this.mentionsIn(chat, caption) : undefined;
    const done = this.finish(chat, tmp, () => a.sendFile(chat.remoteId, file, caption, replyTo, mentions))
      .catch((e) => { console.error(`[${chat.network}] Datei senden fehlgeschlagen${codeTag(e)}`); return null; });
    return { pending: tmp, done };
  }

  /**
   * Nachricht samt Anhängen an andere Chats weiterleiten (auch über Messenger hinweg, immer als neue Nachricht).
   * Fehler vor dem Senden (404, 400, 413, 502) werden hier geworfen; gesendet wird danach im Hintergrund, `done` endet, wenn alle Ziele durch sind.
   */
  async forwardMessage(msgId: string, chatIds: string[]): Promise<{ count: number; done: Promise<void> }> {
    const prep = this.prepareForward(msgId, chatIds);
    // Alle Zielchats reservieren, bevor das erste await kommt (Anhang laden); freigegeben wird nach der jeweiligen Sendung
    const gates = prep.targets.map((c) => { let release!: () => void; const wait = new Promise<void>((r) => { release = r; }); void this.hold(c.id, () => wait); return release; });
    let ready: ForwardReady;
    try { ready = await this.prepareBodies(prep); }
    catch (e) {
      for (const r of gates) { r(); }
      throw e;
    }
    return { count: prep.targets.length, done: this.dispatchForward(prep.targets, ready, gates) };
  }

  /** Anhänge laden, Texte bauen, Größe prüfen und die Blasen der Mail-Ziele anlegen. Scheitert etwas, werden die Blasen wieder entfernt (jede für sich abgesichert) und der Originalfehler geworfen. */
  private async prepareBodies(prep: ForwardPrep): Promise<ForwardReady> {
    const { msg, targets, mailIds, signatureBytes } = prep;
    const mailTarget = mailIds.size > 0;
    const bubbles = new Map<string, Message>();
    try {
      const files = await this.loadForwardFiles(msg, mailTarget, signatureBytes);
      const text = (msg.text || '').trim();
      if (!text && !files.length) throw fail(400, 'Nichts zum Weiterleiten');
      const bodies = this.forwardBodies(msg, this.store.getChat(msg.chatId), mailTarget, text);
      // Größe vor dem Senden prüfen, damit die Route noch mit 413 antworten kann.
      // Alles oder nichts: Ist ein Mail-Ziel zu groß, geht auch an die Messenger-Ziele nichts. Der Client zeigt nur eine Fehlermeldung,
      // eine Teilzustellung wäre für den Nutzer nicht erkennbar.
      if (mailTarget && conservativeMailSize(sizesOf(files), Buffer.byteLength(bodies.mailText), bodies.html ? Buffer.byteLength(bodies.html) : 0, signatureBytes) > MAX_MAIL_ATTACHMENT_BYTES) throw tooBig();
      // Die Blasen der Mail-Ziele jetzt anlegen: scheitert der Speicher, kommt der Fehler noch vor der Erfolgsantwort
      try { for (const c of targets.filter((t) => mailIds.has(t.id))) bubbles.set(c.id, this.pendingWith(c, bodies.mailText, null, files, bodies.html)); }
      catch (e) { throw quietFail(500, 'Die Weiterleitung konnte nicht zwischengespeichert werden.', e); }
      return { files, bodies, bubbles };
    } catch (e) {
      this.dropBubbles(bubbles);
      throw e;
    }
  }

  /** Blasen entfernen, ohne dass ein Fehler beim Aufräumen den Ablauf stört */
  private dropBubbles(bubbles: Map<string, Message>) {
    for (const m of bubbles.values()) {
      try { this.store.purgeMessage(m.id); this.emit({ type: 'message_removed', id: m.id, chatId: m.chatId }); }
      catch { console.warn('[forward] Aufräumen fehlgeschlagen'); }
    }
  }

  /**
   * Pro Ziel der Reihe nach (Reihenfolge der Anhänge bleibt), Ziele parallel. Fehler zeigt die Nachricht selbst als „fehlgeschlagen“.
   * Mail-Ziele höchstens zwei zugleich (für alle Anfragen zusammen): jede Mail hält ihren fertigen Puffer (bis 25 MB), bis sie gesendet ist.
   */
  private dispatchForward(targets: Chat[], r: ForwardReady, gates: (() => void)[]): Promise<void> {
    return Promise.all(targets.map(async (c, k) => {
      try {
        const tmp = r.bubbles.get(c.id);
        await (tmp ? this.mailSlot(() => this.sendForwardMail(c, this.adapterFor(c), r.files, r.bodies, tmp)) : this.sendForwardMessenger(c, r.files, r.bodies));
      } catch { console.warn(`[forward] Weiterleiten fehlgeschlagen (${c.network})`); } // Keine Chat-ID (enthält Adresse/Nummer); der Grund steht schon in finish()
      finally { gates[k](); }
    })).then(() => undefined);
  }

  /** Höchstens zwei Mail-Sendungen gleichzeitig, über alle Anfragen hinweg */
  private readonly mailSlot = limiter(2);

  /** Vorab-Prüfung ohne Netz und Speicher: Nachricht (404), Ziele (400), Verbindung jedes Ziels (409), grobe Größe nach den angegebenen Anhangsgrößen (413). Gates gibt es hier noch nicht. */
  private prepareForward(msgId: string, chatIds: string[]): ForwardPrep {
    const msg = this.store.getMessage(msgId);
    if (!msg || msg.deleted) throw fail(404, 'Nachricht nicht gefunden');
    // Dieselbe Begrenzung wie parseForwardTargets: der Hub kann auch von anderswo als der Route aufgerufen werden
    const targets = [...new Set(chatIds)].slice(0, 20).map((id) => this.store.getChat(id)).filter((c): c is Chat => !!c);
    if (!targets.length) throw fail(400, 'Kein Zielchat gewählt');
    // Alle Ziele prüfen (map, nicht some): ist irgendein Konto nicht verbunden, wird nichts gesendet. Die Mail-Ziele werden hier einmal festgelegt.
    const asMail = targets.map((c) => this.forwardsAsMail(c));
    const mailTargets = targets.filter((_, i) => asMail[i]);
    const mailIds = new Set(mailTargets.map((c) => c.id));
    const signatureBytes = Math.max(0, ...mailTargets.map((c) => Buffer.byteLength(this.adapterFor(c).mailSignature?.() ?? '')));
    if (mailIds.size && conservativeMailSize(msg.attachments.map((a) => ({ size: a.size || 0, nameBytes: Buffer.byteLength(safeFileName(a.name)) })), 0, 0, signatureBytes) > MAX_MAIL_ATTACHMENT_BYTES) throw tooBig();
    return { msg, targets, mailIds, signatureBytes };
  }

  /** Geht eine Weiterleitung an diesen Chat als eine einzige Mail raus (Mail-Chat, Adapter kann sendForward)? Wirft 409, wenn das Konto nicht verbunden ist (gilt für jeden Chat). */
  private forwardsAsMail(c: Chat): boolean {
    // Gleiche Quelle wie bei „Neue Nachricht“: Status des Kontos, nicht nur ob der Adapter existiert
    if (!this.adapters.has(c.accountId) || this.statuses.get(c.accountId)?.state !== 'connected') throw fail(409, 'Dieses Konto ist gerade nicht verbunden.');
    return isMailChat(c) && !!this.adapterFor(c).sendForward;
  }

  /** Alle Anhänge der Nachricht laden (nötigenfalls vom Messenger oder Mailserver). Bei Mail-Zielen bricht das Laden mit 413 ab, sobald die Mail zu groß würde. */
  private async loadForwardFiles(msg: Message, forMail: boolean, signatureBytes: number): Promise<OutgoingFile[]> {
    const files: OutgoingFile[] = [];
    for (let i = 0; i < msg.attachments.length; i++) {
      const a = msg.attachments[i];
      try { files.push(outgoingOf(a, await this.attachmentData(msg, i))); }
      catch (e: any) { throw quietFail(502, `Anhang „${a.name}“ konnte nicht geladen werden: ${e?.message ?? e}`, e); }
      if (forMail && conservativeMailSize(sizesOf(files), 0, 0, signatureBytes) > MAX_MAIL_ATTACHMENT_BYTES) throw tooBig();
    }
    return files;
  }

  /** Texte der Weiterleitung: text für Messenger-Ziele, mailText (immer mit Kopfblock, der Marker lässt den Retry die Weiterleitung erkennen) und html für Mail-Ziele */
  private forwardBodies(msg: Message, source: Chat | null | undefined, hasMailTarget: boolean, text: string): ForwardBodies {
    if (source && isMailChat(source)) {
      // Mail-Quelle: Kopfblock mit Betreff für alle Ziele; eigener Name nur hier (bei Messengern wäre es die eigene Nummer)
      const header = forwardHeader({ message: msg, chat: source, ownName: this.selfOf(source.accountId) });
      const withHeader = forwardText(header, text);
      const stored = msg.html ? this.store.readFile(msg.html) : null;
      return { text: withHeader, mailText: withHeader, html: stored ? forwardHtml(header, stored.toString('utf8')) : undefined };
    }
    // Messenger-Quelle: nur Mail-Ziele bekommen einen Kopfblock (ohne Betreff), die Messenger-Ziele den Text wie er ist
    return { text, mailText: hasMailTarget ? forwardText(forwardHeader({ message: msg }), text) : text };
  }

  /** Ein Messenger-Ziel: Text (als Bildunterschrift oder vorab), dann jede Datei einzeln. Was vor der Blase scheitert, endet als fehlgeschlagene Nachricht. */
  private async sendForwardMessenger(c: Chat, files: OutgoingFile[], b: ForwardBodies): Promise<void> {
    const cap = captionFor(b.text, files[0]);
    // Ohne Bildunterschrift (Sprache, Audio, zu lang, keine Datei) geht der Text zuerst raus: bei langem Text ist er so besser lesbar.
    // Ein Fehler beim Text darf die Dateien nicht abbrechen; er steht schon als fehlgeschlagene Blase im Chat (oder wird hier angelegt).
    if (b.text && !cap) {
      try { await this.sendText(c.id, b.text); }
      catch (e) { this.failedBubble(c, b.text, undefined, e); }
    }
    // Jede Datei einzeln absichern, damit auch ein Fehler vor der Blase (Konvertierung, Speichern) die übrigen nicht verhindert
    for (let i = 0; i < files.length; i++) { await this.sendOneForwardFile(c, files[i], i === 0 ? cap : undefined); }
  }

  private async sendOneForwardFile(c: Chat, file: OutgoingFile, caption: string | undefined): Promise<void> {
    try { await (await this.sendFile(c.id, file, caption)).done; }
    catch (e) {
      console.warn(`[forward] Datei weiterleiten fehlgeschlagen (${c.network})`);
      this.failedBubble(c, caption ?? '', file, e);
    }
  }

  /**
   * Scheitert etwas vor der eigentlichen Sendung (Konvertierung, Speichern), steht sonst nichts im Chat und nur eine Log-Zeile bleibt.
   * Hier entsteht dann eine fehlgeschlagene Blase, die man erneut senden kann. Hat finish() schon eine angelegt (shown), passiert nichts.
   * Eine nicht umgewandelte Sprachnachricht wird als normale Audiodatei abgelegt, damit der Neuversuch sie nicht unkodiert als Sprachnachricht schickt.
   */
  private failedBubble(chat: Chat, text: string, file: OutgoingFile | undefined, e: unknown) {
    if ((e as { shown?: boolean } | null)?.shown) return;
    try {
      const tmp = this.pendingWith(chat, text, null, file ? [{ ...file, voice: false }] : []);
      const msg = this.store.patchMessage(tmp.id, { status: 'failed' });
      if (msg) this.emit({ type: 'message', message: { ...msg, error: 'Die Nachricht konnte nicht gesendet werden.' } });
    } catch { console.warn(`[forward] ${chat.network}: fehlgeschlagene Nachricht konnte nicht angelegt werden`); }
  }

  /** Eine Mail mit Text, HTML und allen Anhängen; die Blase (mit gespeichertem HTML für den Neuversuch) gibt es schon */
  private sendForwardMail(c: Chat, a: Adapter, files: OutgoingFile[], b: ForwardBodies, tmp: Message): Promise<Message | null> {
    return this.finish(c, tmp, () => a.sendForward!(c.remoteId, { text: b.mailText, html: b.html, files, subjectPrefix: 'WG' }));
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
  sendPoll(chatId: string, p: NewPoll) {
    return this.hold(chatId, () => this.sendPollNow(chatId, p));
  }
  private async sendPollNow(chatId: string, p: NewPoll) {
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
    // Selbst gelöscht: auch die gespeicherten Fotos/Dateien und das Mail-HTML entfernen (vorher blieben sie für immer im Speicher)
    this.store.dropFilesOf(msg);
    const m = this.store.patchMessage(messageId, { deleted: true, text: '', attachments: [] });
    if (m) this.emit({ type: 'message', message: m });
  }

  /** Bis zu welcher Zeit je Chat schon Lesebestätigungen rausgingen (nur im Speicher; nach Neustart zählt „ungelesen“) */
  private readUpTo = new Map<string, number>();

  async markRead(chatId: string) {
    const chat = this.chatOrThrow(chatId);
    const unread = chat.unread ?? 0;
    this.store.updateChat(chatId, { unread: 0 });
    this.emit({ type: 'chat', chat: this.store.getChat(chatId)! });
    const adapter = this.adapters.get(chat.accountId);
    if (!adapter) return;
    if (!adapter.markReadMany) {
      const last = this.store.listMessages(chatId, undefined, 1)[0];
      if (last && !last.fromMe) await adapter.markRead(chat.remoteId, last.remoteId).catch(() => {});
      return;
    }
    // Signal färbt beim Gegenüber nur die Nachricht blau, deren Zeitstempel bestätigt wird. Vorher ging nur die
    // letzte raus, alle davor blieben grau. Jetzt: alle eingehenden seit der letzten Bestätigung.
    const incoming = this.store.listMessages(chatId, undefined, 50).filter((m) => !m.fromMe && !m.deleted && !m.remoteId.startsWith('local-'));
    const since = this.readUpTo.get(chatId);
    const todo = since === undefined ? incoming.slice(-Math.max(1, unread)) : incoming.filter((m) => m.ts > since);
    if (!todo.length) return;
    this.readUpTo.set(chatId, todo[todo.length - 1].ts);
    await adapter.markReadMany(chat.remoteId, todo.map((m) => m.remoteId)).catch((e) => {
      console.log(`[read] Lesebestätigung fehlgeschlagen (${chatId}): ${e?.message ?? e}`);
      if (since === undefined) this.readUpTo.delete(chatId); else this.readUpTo.set(chatId, since);
    });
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
        catch (e: any) { job.failed++; console.warn(`[massen-nachricht] ${chat.network}${codeTag(e)}`); }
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

  /** Neuen Einzelchat beginnen: Telefonnummer (Signal, WhatsApp, Telegram), @Benutzername (Telegram) oder E-Mail-Adresse (mit Betreff) */
  async startDirect(accountId: string, toRaw: unknown, opts: { subject?: unknown } = {}): Promise<Chat> {
    const row = this.store.getAccountRow(accountId);
    if (!row) throw fail(404, 'Konto nicht gefunden');
    const p = parseRecipient(toRaw);
    if (!p.ok) throw fail(400, recipientErrorText(p.code));
    return this.openDirect(row, { kind: p.kind, value: p.value }, opts.subject);
  }

  private async openDirect(row: { id: string; network: Network }, r: Recipient, subjectRaw?: unknown): Promise<Chat> {
    const accountId = row.id;
    if (!compatible(row.network, r.kind)) throw fail(400, mismatchText(row.network, r.kind));
    let subject: string | undefined;
    if (r.kind === 'email') {
      subject = normSubject(cleanSubject(subjectRaw));
      if (!subject) throw fail(400, 'Bitte einen Betreff eingeben.');
      if (this.selfOf(accountId)?.trim().toLowerCase() === r.value) throw fail(400, 'Das ist die eigene Adresse dieses Kontos.');
    }
    const a = this.adapters.get(accountId);
    if (!a || this.statuses.get(accountId)?.state !== 'connected') throw fail(409, 'Dieses Konto ist gerade nicht verbunden.');
    if (!a.startDirect) throw fail(400, 'Bei diesem Konto lässt sich kein neuer Chat beginnen.');
    let target: DirectTarget;
    try { target = await a.startDirect(r, { subject }); }
    catch (e: any) { throw this.adapterError(row.network, e, 'Der Chat konnte nicht geöffnet werden. Bitte später noch einmal versuchen.'); }
    const existing = this.store.getChat(`${accountId}:${target.remoteId}`)
      ?? (r.kind === 'phone' ? this.findDirectByPhone(accountId, r.value) : null);
    const chat = existing ?? this.store.upsertChat({
      accountId, network: row.network, remoteId: target.remoteId, title: target.title, kind: 'direct', lastTs: 0, lastText: '',
      ...(target.peer ? { peer: target.peer } : {}),
    });
    this.emit({ type: 'chat', chat });
    return chat;
  }

  /** Adapterfehler mit eigenem Status unverändert weitergeben, alle anderen als 502 (ohne Empfänger im Text und im Log) */
  private adapterError(network: Network, e: any, fallback: string): Error {
    const code = e?.statusCode;
    if (Number.isInteger(code) && code >= 400 && code < 600) return e;
    // Nur Kennungen mit mindestens einem Buchstaben loggen (reine Zahlen könnten eine Nummer sein), nie e.message
    const tag = (v: unknown) => (typeof v === 'string' || typeof v === 'number') && /^(?=[^A-Za-z]*[A-Za-z])[A-Za-z0-9_]{1,60}$/.test(String(v)) ? String(v) : '-';
    const tg = /^(?=[^A-Z]*[A-Z])[A-Z0-9_]{2,60}$/.test(String(e?.errorMessage)) ? String(e.errorMessage) : '-';
    console.error(`[${network}] ${fallback} (${tag(e?.name)}, code ${tag(e?.code)}, ${tg})`);
    return quietFail(502, fallback); // schon geloggt (ohne Freitext), der Handler muss es nicht noch einmal mit Stack tun
  }

  /** Vorhandener Einzelchat des Kontos mit dieser Nummer (z. B. Signal-UUID oder WhatsApp-LID mit bekannter Nummer) */
  private findDirectByPhone(accountId: string, phone: string): Chat | null {
    const hit = this.store.directChatsOf(accountId).find((c) => phoneOfChat(c) === phone);
    return hit ? this.store.getChat(hit.id) : null;
  }

  /** Betreff einer E-Mail ändern, solange noch nichts gesendet wurde. Die Chat-ID bleibt dabei gleich */
  async renameSubject(chatId: string, subjectRaw: unknown): Promise<Chat> {
    const chat = this.chatOrThrow(chatId);
    if (!isMailChat(chat)) throw fail(400, 'Nur bei E-Mails lässt sich der Betreff ändern.');
    const subject = normSubject(cleanSubject(subjectRaw));
    if (!subject) throw fail(400, 'Bitte einen Betreff eingeben.');
    this.assertRenamable(chat.id);
    const a = this.adapters.get(chat.accountId);
    if (!a || this.statuses.get(chat.accountId)?.state !== 'connected') throw fail(409, 'Dieses Konto ist gerade nicht verbunden.');
    if (!a.retitle) throw fail(400, 'Bei diesem Konto lässt sich der Betreff nicht ändern.');
    let target: DirectTarget;
    try { target = await a.retitle(chat.remoteId, subject); }
    catch (e: any) { throw this.adapterError(chat.network, e, 'Der Betreff konnte nicht geändert werden. Bitte später noch einmal versuchen.'); }
    // Die remoteId muss gleich bleiben; alles andere ist ein Fehler im Adapter und ändert nichts
    if (target.remoteId !== chat.remoteId) { console.error(`[${chat.network}] retitle lieferte eine andere Chat-ID`); throw fail(500, 'Der Betreff konnte nicht geändert werden.'); }
    // Der Adapter führt den neuen Betreff jetzt schon: den Titel immer nachziehen (aktuellen Stand lesen, falls der Chat inzwischen weiterlief),
    // damit der Store nie einen anderen Betreff zeigt. Erst danach entscheidet die Prüfung, was der Aufrufer als Antwort bekommt
    const cur = this.store.getChat(chat.id);
    if (cur) {
      const peer = target.peer ?? cur.peer ?? undefined;
      const out = this.store.upsertChat({ accountId: cur.accountId, network: cur.network, remoteId: cur.remoteId, title: target.title, kind: cur.kind, lastTs: cur.lastTs, lastText: cur.lastText, ...(peer ? { peer } : {}) });
      this.emit({ type: 'chat', chat: out });
    }
    this.assertRenamable(chat.id);
    return this.store.getChat(chat.id)!;
  }

  private subjectLocked() { return fail(409, 'Der Betreff lässt sich nach dem ersten Senden nicht mehr ändern.'); }
  /** Der Betreff ist nur änderbar, solange der Chat existiert, leer ist und nichts gesendet wird */
  private assertRenamable(chatId: string) {
    if (!this.store.getChat(chatId)) throw fail(404, 'Chat nicht gefunden');
    if (this.store.oldestMessage(chatId) || this.sending.get(chatId)) throw this.subjectLocked();
  }

  /** Chats desselben Kontakts (zusammengeführt) samt diesem */
  private groupOf(chat: Chat): Chat[] {
    if (!chat.link) return [chat];
    return this.store.linkedIds(chat.link).map((id) => this.store.getChat(id)).filter((c): c is Chat => !!c);
  }

  /** Passende Adresse des Kontakts für ein Konto: Nummer, @Benutzername oder E-Mail, soweit bekannt und für das Netz geeignet */
  private addressFor(group: Chat[], network: Network): Recipient | null {
    const known: Recipient[] = [];
    for (const c of group) {
      const phone = phoneOfChat(c); if (phone) known.push({ kind: 'phone', value: phone });
      const user = usernameOfChat(c); if (user) known.push({ kind: 'username', value: user });
      const mail = isMailChat(c) ? emailOfChat(c) : null; if (mail) known.push({ kind: 'email', value: mail });
    }
    for (const kind of ['phone', 'username', 'email'] as const) {
      const hit = known.find((k) => k.kind === kind);
      if (hit && compatible(network, kind)) return hit;
    }
    return null;
  }

  private directOrThrow(chatId: string): Chat {
    const chat = this.chatOrThrow(chatId);
    if (chat.kind !== 'direct') throw fail(400, 'Den Absender kann man nur in Einzelchats wählen.');
    return chat;
  }

  /** Mögliche Absender (Konten) für einen Kontakt, dazu ein Betreff-Vorschlag für neue E-Mails */
  senderOptions(chatId: string): { options: SenderOption[]; subject: string } {
    const chat = this.directOrThrow(chatId);
    const group = this.groupOf(chat);
    const options: SenderOption[] = [];
    for (const acc of this.accounts()) {
      if (acc.network === 'notes') continue;
      const connected = acc.status.state === 'connected';
      const mine = group.filter((c) => c.accountId === acc.id).sort((x, y) => y.lastTs - x.lastTs)[0];
      if (mine) { options.push({ accountId: acc.id, network: acc.network, chatId: mine.id, title: mine.netTitle ?? mine.title, connected }); continue; }
      const to = this.addressFor(group, acc.network);
      if (to) options.push({ accountId: acc.id, network: acc.network, to: recipientText(to), needsSubject: to.kind === 'email', connected });
    }
    const newestMail = group.filter(isMailChat).sort((x, y) => y.lastTs - x.lastTs)[0];
    return { options, subject: newestMail ? newestMail.netTitle ?? newestMail.title : '' };
  }

  /** Über ein anderes Konto schreiben: vorhandenen Chat des Kontakts wählen oder dort einen neuen beginnen und verknüpfen */
  async sendFrom(chatId: string, accountId: string, subject?: unknown): Promise<Chat[]> {
    const chat = this.directOrThrow(chatId);
    const row = this.store.getAccountRow(accountId);
    if (!row || row.network === 'notes') throw fail(404, 'Konto nicht gefunden');
    const group = this.groupOf(chat);
    let target = group.filter((c) => c.accountId === accountId).sort((x, y) => y.lastTs - x.lastTs)[0];
    if (!target) {
      const to = this.addressFor(group, row.network);
      if (!to) throw fail(422, 'Für diesen Kontakt ist bei diesem Konto keine passende Nummer oder Adresse bekannt.');
      target = await this.openDirect(row, to, subject);
    }
    // Ohne Verknüpfung gibt es nichts zu wählen: der Chat selbst ist schon das Ziel
    if (target.id === chat.id && !chat.link) return [chat];
    const out = target.id === chat.id ? group : this.linkChats(chat.id, target.id);
    const link = out[0]?.link;
    if (link) this.store.setSendVia(link, target.id);
    const fresh = (link ? this.store.linkedIds(link) : out.map((c) => c.id)).map((id) => this.store.getChat(id)).filter((c): c is Chat => !!c);
    for (const c of fresh) this.emit({ type: 'chat', chat: c });
    return fresh;
  }

  /** Zwei Chats zu einem Kontakt zusammenführen (Einzelchat mit Einzelchat, Gruppe mit Gruppe) */
  linkChats(aId: string, bId: string): Chat[] {
    const a = this.store.getChat(aId), b = this.store.getChat(bId);
    if (!a || !b || a.id === b.id) throw fail(404, 'Chat nicht gefunden');
    if (!isLinkable(a) || a.kind !== b.kind) throw fail(400, 'Nur Einzelchats mit Einzelchats und Gruppen mit Gruppen lassen sich zusammenführen.');
    const link = a.link || b.link || randomUUID().slice(0, 12);
    // Hatte b schon eine eigene Gruppe, die ganze Gruppe mitnehmen
    for (const id of [a.id, b.id, ...(b.link && b.link !== link ? this.store.linkedIds(b.link) : [])]) this.store.setLink(id, link);
    const out = this.store.linkedIds(link).map((id) => this.store.getChat(id)!);
    for (const c of out) this.emit({ type: 'chat', chat: c });
    return out;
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
