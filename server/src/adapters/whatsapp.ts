import makeWASocket, {
  Browsers, BufferJSON, DisconnectReason, initAuthCreds, makeCacheableSignalKeyStore, downloadMediaMessage, normalizeMessageContent,
  jidNormalizedUser, isJidGroup, proto, generateMessageIDV2, fetchLatestWaWebVersion, type WAVersion, type AuthenticationState, type SignalDataTypeMap, type WAMessage, type WAMessageKey, type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import type { Adapter, AdapterEvents, Attachment, Mention, NewPoll, OutgoingFile, Message, Poll, PollVote } from '../types.js';
import { encryptPollVote, optionIndexes, tryDecryptPollVote } from '../wapoll.js';
import { randomBytes } from 'node:crypto';
import { replaceMentions } from '../mentions.js';
import type { AdapterFactory } from '../hub.js';
import { waveform, toWhatsAppVideo } from '../audio.js';

const logger = pino({ level: process.env.WA_LOG_LEVEL ?? 'silent' });

/**
 * Aktuelle WhatsApp-Web-Version. Die in Baileys eingebaute veraltet; lehnt WhatsApp sie ab,
 * kommt die Verbindung nie zustande. Darum beim Start von web.whatsapp.com holen (6 h zwischengespeichert).
 */
let waVersion: { v: WAVersion; at: number } | null = null;
async function currentWaVersion(log: (m: string) => void): Promise<WAVersion | undefined> {
  if (waVersion && Date.now() - waVersion.at < 6 * 3600_000) return waVersion.v;
  try {
    const r = await Promise.race([
      fetchLatestWaWebVersion({}),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Zeitüberschreitung')), 8000)),
    ]);
    if (r?.isLatest && r.version) {
      if (!waVersion || waVersion.v.join('.') !== r.version.join('.')) log('WhatsApp-Web-Version ' + r.version.join('.'));
      waVersion = { v: r.version, at: Date.now() };
      return r.version;
    }
    log('WhatsApp-Web-Version nicht ermittelt' + ((r as any)?.error ? ': ' + ((r as any).error?.message ?? (r as any).error) : ''));
  } catch (e: any) {
    log('WhatsApp-Web-Version nicht ermittelt: ' + (e?.message ?? e));
  }
  return waVersion?.v;
}

/**
 * WhatsApp über Baileys (inoffiziell, wie WhatsApp Web als „verknüpftes Gerät“).
 * Achtung: verstößt gegen die WhatsApp-Nutzungsbedingungen; Sperren sind möglich.
 *
 * Chat-ID: JID (z. B. 4917012345@s.whatsapp.net oder …@g.us). Nachrichten-ID: WhatsApp-Key-ID.
 */
export class WhatsAppAdapter implements Adapter {
  readonly network = 'whatsapp' as const;
  private sock: WASocket | null = null;
  /** msgKeys: echte Adressen (remoteJid/participant, oft LID) der letzten eingehenden Nachrichten. Überlebt Neustarts,
   *  damit Lesebestätigungen nach einem Update nicht an eine geratene Adresse (Telefonnummer statt LID) gehen. */
  private auth: { creds: AuthenticationState['creds']; keys: Record<string, Record<string, unknown>>; msgKeys?: Record<string, [string, string?]> };
  private saveTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private names = new Map<string, string>();
  private keys = new Map<string, WAMessageKey>(); // id → key (für Reaktionen/Antworten)
  // Für @-Erwähnungen: Telefonnummer-JID ↔ LID und welche Gruppen per LID adressiert werden
  private lidOf = new Map<string, string>();
  private pnOf = new Map<string, string>();
  private lidGroups = new Set<string>();
  private waiting: ((v: string) => void) | null = null;
  private retry = 0;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private phone: string | null = null; // für die Kopplung per Code

  constructor(private config: { loginMethod?: 'qr' | 'phone' }, session: string | null, private ev: AdapterEvents) {
    this.auth = session ? JSON.parse(session, BufferJSON.reviver) : { creds: initAuthCreds(), keys: {} };
  }

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.ev.saveSession(JSON.stringify(this.auth, BufferJSON.replacer));
    }, 1500);
  }

  private authState(): AuthenticationState {
    const store = this.auth.keys;
    return {
      creds: this.auth.creds,
      keys: makeCacheableSignalKeyStore({
        get: async (type, ids) => {
          const out: Record<string, any> = {};
          for (const id of ids) {
            let v = store[type]?.[id];
            if (type === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v as any);
            out[id] = v;
          }
          return out as any;
        },
        set: async (data) => {
          for (const type in data) {
            store[type] ??= {};
            for (const id in (data as any)[type]) {
              const v = (data as any)[type][id];
              if (v) store[type][id] = v; else delete store[type][id];
            }
          }
          this.scheduleSave();
        },
      }, logger),
    };
  }

  async input(field: string, value: string) {
    if (field !== 'phone' || !this.waiting) throw new Error('Gerade wird keine Eingabe erwartet');
    const w = this.waiting; this.waiting = null;
    w(value);
  }

  async start() {
    this.stopped = false;
    this.ev.status({ state: 'connecting' });
    if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = null; }
    const version = await currentWaVersion((m) => this.ev.log(m));
    if (this.stopped) return;
    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: this.authState(),
      logger,
      // Für die Kopplung per Code verlangt WhatsApp einen echten Plattformnamen, sonst „Gerät konnte nicht verknüpft werden“
      browser: Browsers.macOS('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      getMessage: async (key) => {
        const m = key.remoteJid && key.id ? this.ev.getMessage(this.chatId(key), key.id) : null;
        return m ? { conversation: m.text } : undefined;
      },
    });
    this.sock = sock;
    // Wächter: Kommt nach 60 s weder „verbunden“ noch ein QR-Code, hängt die Verbindung (Dialog bleibt bei
    // „Verbinde mit WhatsApp …“). Dann Socket schließen, der normale Neuversuch übernimmt.
    let progressed = false;
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      if (progressed || this.sock !== sock || this.stopped) return;
      this.ev.log('Verbindung hängt seit 60 s, neuer Versuch');
      sock.end(new Error('Zeitüberschreitung beim Verbinden'));
    }, 60_000);

    sock.ev.on('creds.update', () => this.scheduleSave());
    sock.ev.on('connection.update', async (u) => {
      if (u.qr || u.connection === 'open') progressed = true;
      if (u.qr && !this.auth.creds.registered) {
        if (this.config.loginMethod === 'phone') {
          // Die Nummer nur einmal abfragen. Den Code aber immer über die aktuelle Verbindung anfordern:
          // WhatsApp baut sie nach etwa einer Minute neu auf, ein alter Code gilt dann nicht mehr.
          if (!this.phone) {
            if (this.waiting) return;
            this.ev.status({ state: 'need_input', field: 'phone', message: 'Deine WhatsApp-Telefonnummer mit Ländervorwahl' });
            this.phone = (await new Promise<string>((r) => (this.waiting = r))).replace(/[^0-9]/g, '').replace(/^00/, '').replace(/^0(?=[1-9])/, '49') || null;
            if (!this.phone) return;
          }
          if (this.sock !== sock || (sock as any).__pairing) return;
          (sock as any).__pairing = true;
          try {
            const code = await sock.requestPairingCode(this.phone!);
            if (this.sock !== sock) return;
            this.ev.status({ state: 'qr', code: code.match(/.{1,4}/g)?.join('-') ?? code, message: 'In WhatsApp: Einstellungen → Verknüpfte Geräte → Gerät hinzufügen → „Stattdessen mit Telefonnummer verknüpfen“. Der Code gilt etwa eine Minute, danach erscheint hier ein neuer.' });
          } catch (e: any) {
            if (this.sock === sock) this.ev.status({ state: 'error', message: 'Kopplungscode fehlgeschlagen: ' + e.message });
          }
        } else {
          this.ev.status({ state: 'qr', qr: u.qr, message: 'In WhatsApp: Einstellungen → Verknüpfte Geräte → Gerät hinzufügen' });
        }
      }
      if (u.connection === 'open') {
        this.retry = 0;
        const own = sock.user?.id?.split(':')[0]?.split('@')[0];
        this.ev.status({ state: 'connected', self: own ? `+${own}` : undefined });
        this.scheduleSave();
        this.loadGroups().catch(() => {});
      }
      if (u.connection === 'close') {
        const code = (u.lastDisconnect?.error as any)?.output?.statusCode;
        if (this.sock !== sock) return;
        this.sock = null;
        if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = null; }
        if (this.stopped) return;
        this.ev.log(`Verbindung getrennt (${code ?? '?'}: ${u.lastDisconnect?.error?.message ?? ''}), Versuch ${this.retry + 1}`);
        if (code === DisconnectReason.loggedOut) {
          this.auth = { creds: initAuthCreds(), keys: {} };
          this.ev.saveSession(JSON.stringify(this.auth, BufferJSON.replacer));
          this.ev.status({ state: 'error', message: 'Chorus wurde in WhatsApp abgemeldet. Bitte neu koppeln.' });
          return;
        }
        if (code === DisconnectReason.forbidden) {
          this.ev.status({ state: 'error', message: 'WhatsApp hat die Verbindung verweigert (Konto eventuell gesperrt).' });
          return;
        }
        const delay = code === DisconnectReason.restartRequired ? 0 : Math.min(60_000, 2000 * 2 ** this.retry++);
        this.ev.status({ state: 'connecting', message: 'Verbindung wird wiederhergestellt …' });
        setTimeout(() => { if (!this.stopped) this.start().catch((e) => this.ev.log('restart ' + e)); }, delay);
      }
    });

    sock.ev.on('contacts.upsert', (cs) => { for (const c of cs) this.setName(c.id, c.name || c.notify || c.verifiedName); });
    sock.ev.on('contacts.update', (cs) => { for (const c of cs) if (c.id) this.setName(c.id, c.name || c.notify || c.verifiedName); });
    // Chat auf dem Handy als gelesen markiert/geöffnet (App-State-Sync): Chorus zählt ihn nicht mehr als ungelesen
    sock.ev.on('chats.update', (ups) => { for (const c of ups) if (c.id && c.unreadCount === 0) this.ev.readElsewhere(jidNormalizedUser(c.id)); });
    sock.ev.on('chats.upsert', (chats) => { for (const c of chats) this.upsertChat(c.id ?? "", c.name ?? undefined, Number(c.conversationTimestamp ?? 0) * 1000, c.unreadCount ?? undefined); });
    sock.ev.on('messaging-history.set', ({ chats, contacts, messages }) => {
      for (const c of contacts) this.setName(c.id, c.name || c.notify || c.verifiedName);
      for (const c of chats) this.upsertChat(c.id ?? "", c.name ?? undefined, Number(c.conversationTimestamp ?? 0) * 1000, c.unreadCount ?? undefined);
      for (const m of messages) this.onMessage(m, true);
    });
    sock.ev.on('messages.upsert', ({ messages, type }) => { for (const m of messages) this.onMessage(m, type !== 'notify'); });
    // Tippt gerade: WhatsApp meldet das nur für abonnierte Chats (siehe watchPresence)
    sock.ev.on('presence.update', ({ id, presences }) => {
      const chat = this.presenceChat.get(jidNormalizedUser(id)) ?? jidNormalizedUser(id);
      const any = Object.values(presences ?? {}).some((p) => p?.lastKnownPresence === 'composing' || p?.lastKnownPresence === 'recording');
      this.ev.typing(chat, any);
    });
    sock.ev.on('messages.update', (ups) => {
      for (const { key, update } of ups) {
        if (!key.id || !key.remoteJid) continue;
        const chat = this.chatId(key);
        if (update.status != null && key.fromMe) {
          const st = update.status >= 4 ? 'read' : update.status === 3 ? 'delivered' : 'sent';
          // Bestätigungen kommen oft mit der LID statt der Telefonnummer als Chat: dann über die Nachrichten-ID suchen
          this.ev.messageUpdate(chat.endsWith('@lid') ? '*' : chat, key.id, { status: st }, update.status >= 5 ? { played: true } : undefined);
        }
        // Eingehende Nachricht auf dem Handy/einem anderen Gerät gelesen („read-self“)
        if (update.status != null && update.status >= 4 && !key.fromMe) this.ev.readElsewhere(chat.endsWith('@lid') ? '*' : chat, key.id);
        if (update.message) this.onMessage({ key, ...update } as WAMessage, true);
      }
    });
    // Gruppen: Zustell- und Lesebestätigungen kommen je Teilnehmer
    sock.ev.on('message-receipt.update', (rs) => {
      for (const { key, receipt } of rs) {
        if (!key.id || !key.fromMe) continue;
        // Je Person: zugestellt, gelesen, abgespielt (Sprachnachricht/Video) mit eigenem Zeitpunkt (Sekunden)
        const who = receipt.userJid ? jidNormalizedUser(receipt.userJid) : undefined;
        const name = who ? this.names.get(who) : undefined;
        const sec = (t: unknown) => (t ? Number(t) * 1000 : 0);
        if (receipt.receiptTimestamp) this.ev.messageUpdate('*', key.id, { status: 'delivered' }, { id: who, name, ts: sec(receipt.receiptTimestamp) });
        if (receipt.readTimestamp) this.ev.messageUpdate('*', key.id, { status: 'read' }, { id: who, name, ts: sec(receipt.readTimestamp) });
        if (receipt.playedTimestamp) this.ev.messageUpdate('*', key.id, { status: 'read' }, { id: who, name, ts: sec(receipt.playedTimestamp), played: true });
      }
    });
    sock.ev.on('messages.reaction', (rs) => {
      for (const { key, reaction } of rs) {
        if (!key.id || !key.remoteJid) continue;
        const sender = reaction.key?.fromMe ? 'me' : jidNormalizedUser(reaction.key?.participant || reaction.key?.remoteJid || '');
        this.ev.reactionChange(this.chatId(key), key.id, { emoji: reaction.text || '', senderId: sender, senderName: this.names.get(sender), fromMe: !!reaction.key?.fromMe }, !reaction.text);
      }
    });
  }

  private setName(jid: string | undefined, name: string | null | undefined) {
    if (!jid || !name) return;
    const id = jidNormalizedUser(jid);
    if (this.names.get(id) === name) return;
    this.names.set(id, name);
    if (!isJidGroup(id)) this.ev.chat({ remoteId: id, title: name, kind: 'direct', lastTs: 0, lastText: '' });
  }

  private upsertChat(jid: string, name: string | undefined, lastTs: number, unread?: number) {
    if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter')) return;
    const id = jidNormalizedUser(jid);
    this.ev.chat({
      remoteId: id, title: name || this.names.get(id) || '+' + id.split('@')[0],
      kind: isJidGroup(id) ? 'group' : 'direct', lastTs, lastText: '', unread,
    });
  }

  private async loadGroups() {
    const groups = await this.sock!.groupFetchAllParticipating();
    for (const g of Object.values(groups)) this.upsertChat(g.id, g.subject, 0);
  }

  /** Tipp-Anzeige: nach einer eingehenden Nachricht den Chat abonnieren (höchstens alle 10 Minuten je Chat) */
  private presenceChat = new Map<string, string>();
  private presenceAt = new Map<string, number>();
  private watchPresence(jid: string, chat: string) {
    const j = jidNormalizedUser(jid);
    this.presenceChat.set(j, chat);
    if ((this.presenceAt.get(j) ?? 0) > Date.now() - 10 * 60_000) return;
    this.presenceAt.set(j, Date.now());
    this.sock?.presenceSubscribe(j).catch(() => {});
  }

  /** Bevorzugt die Telefonnummer-JID, damit ein Kontakt nicht doppelt auftaucht */
  private chatId(key: WAMessageKey): string {
    const j = key.remoteJid!;
    if (j.endsWith('@lid') && key.remoteJidAlt?.endsWith('@s.whatsapp.net')) return jidNormalizedUser(key.remoteJidAlt);
    return jidNormalizedUser(j);
  }

  private onMessage(m: WAMessage, historic: boolean) {
    const key = m.key;
    if (!key?.id || !key.remoteJid || key.remoteJid === 'status@broadcast' || key.remoteJid.endsWith('@newsletter')) return;
    const chat = this.chatId(key);
    // Einmalansicht: WhatsApp schickt solche Fotos/Videos nur ans Handy. Verknüpfte Geräte wie Chorus bekommen
    // nur einen leeren Platzhalter (<unavailable type="view_once"/>, Baileys setzt key.isViewOnce). Statt ihn zu
    // verwerfen, als Hinweis im Chat zeigen. Kommt der Inhalt doch mit (z. B. im Verlauf), wird er normal gespeichert.
    if (!m.message && (key as any).isViewOnce && !m.messageStubType) {
      const senderJid = key.fromMe ? 'me' : jidNormalizedUser(key.participantAlt?.endsWith('@s.whatsapp.net') ? key.participantAlt : (key.participant || key.remoteJid));
      this.ev.message({
        chatRemoteId: chat, remoteId: key.id, senderId: senderJid, fromMe: !!key.fromMe,
        senderName: key.fromMe ? 'Ich' : this.names.get(senderJid) ?? m.pushName ?? '+' + senderJid.split('@')[0],
        ts: Number(m.messageTimestamp ?? Date.now() / 1000) * 1000, text: '', replyToRemoteId: null, edited: false, deleted: false,
        attachments: [], viewOnce: true, status: key.fromMe ? 'sent' : 'received', historic,
      });
      return;
    }
    const content = normalizeMessageContent(m.message);
    if (!content) return;
    this.keys.set(key.id, key);
    if (!key.fromMe && !historic) this.rememberKey(key);

    // Löschen / Bearbeiten
    const proto_ = content.protocolMessage;
    if (proto_) {
      const target = proto_.key?.id;
      if (target && proto_.type === proto.Message.ProtocolMessage.Type.REVOKE) this.ev.messageUpdate(chat, target, { deleted: true, text: '' });
      if (target && proto_.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT) {
        const e = normalizeMessageContent(proto_.editedMessage);
        this.ev.messageUpdate(chat, target, { text: e?.conversation ?? e?.extendedTextMessage?.text ?? '', edited: true });
      }
      return;
    }
    if (content.reactionMessage) {
      const r = content.reactionMessage;
      const sender = key.fromMe ? 'me' : jidNormalizedUser(key.participant || key.remoteJid);
      if (r.key?.id) this.ev.reactionChange(chat, r.key.id, { emoji: r.text || '', senderId: sender, senderName: this.names.get(sender), fromMe: !!key.fromMe }, !r.text);
      return;
    }

    if (content.pollUpdateMessage) { this.onPollVote(m, chat, content.pollUpdateMessage); return; }

    if (!historic && !key.fromMe) this.watchPresence(key.remoteJid, chat);
    const senderJid = key.fromMe ? 'me' : jidNormalizedUser(key.participantAlt?.endsWith('@s.whatsapp.net') ? key.participantAlt : (key.participant || key.remoteJid));
    if (!key.fromMe && m.pushName) this.setName(senderJid, this.names.get(senderJid) ?? m.pushName);
    const senderName = key.fromMe ? 'Ich' : this.names.get(senderJid) ?? m.pushName ?? '+' + senderJid.split('@')[0];

    let text = content.conversation ?? content.extendedTextMessage?.text ?? '';
    const poll = this.pollOf(m, content);
    if (poll) text = '📊 ' + poll.question;
    const atts: Attachment[] = [];
    const ref = () => JSON.stringify({ key, message: m.message }, BufferJSON.replacer);
    if (content.imageMessage) { const i = content.imageMessage; text = i.caption ?? ''; atts.push({ fileId: null, remoteRef: ref(), name: `foto-${key.id}.jpg`, mime: i.mimetype ?? 'image/jpeg', size: Number(i.fileLength ?? 0), kind: 'image', width: i.width ?? undefined, height: i.height ?? undefined }); }
    if (content.videoMessage) { const v = content.videoMessage; text = v.caption ?? ''; atts.push({ fileId: null, remoteRef: ref(), name: `video-${key.id}.mp4`, mime: v.mimetype ?? 'video/mp4', size: Number(v.fileLength ?? 0), kind: 'video', ...(v.gifPlayback ? { gif: true } : {}), durationSec: v.seconds ?? undefined, width: v.width ?? undefined, height: v.height ?? undefined }); }
    if (content.audioMessage) { const a = content.audioMessage; atts.push({ fileId: null, remoteRef: ref(), name: a.ptt ? 'sprachnachricht.ogg' : `audio-${key.id}`, mime: a.mimetype ?? 'audio/ogg', size: Number(a.fileLength ?? 0), kind: a.ptt ? 'voice' : 'audio', durationSec: a.seconds ?? undefined }); }
    if (content.documentMessage) { const d = content.documentMessage; text = d.caption ?? ''; atts.push({ fileId: null, remoteRef: ref(), name: d.fileName ?? 'datei', mime: d.mimetype ?? 'application/octet-stream', size: Number(d.fileLength ?? 0), kind: 'file' }); }
    if (content.stickerMessage) { const s = content.stickerMessage; atts.push({ fileId: null, remoteRef: ref(), name: 'sticker.webp', mime: s.mimetype ?? 'image/webp', size: Number(s.fileLength ?? 0), kind: 'sticker' }); }
    if (!text && !atts.length) {
      if (content.locationMessage) text = `📍 Standort: https://maps.google.com/?q=${content.locationMessage.degreesLatitude},${content.locationMessage.degreesLongitude}`;
      else if (content.contactMessage) text = `👤 Kontakt: ${content.contactMessage.displayName ?? ''}`;
      else return;
    }
    const ctx = content.extendedTextMessage?.contextInfo ?? content.imageMessage?.contextInfo ?? content.videoMessage?.contextInfo
      ?? content.audioMessage?.contextInfo ?? content.documentMessage?.contextInfo ?? content.stickerMessage?.contextInfo;
    if (ctx?.mentionedJid?.length) text = this.namedMentions(text, ctx.mentionedJid);
    const ts = Number(m.messageTimestamp ?? Date.now() / 1000) * 1000;
    if (!isJidGroup(chat) && !this.names.has(chat) && !key.fromMe && m.pushName) this.setName(chat, m.pushName);
    this.ev.message({
      chatRemoteId: chat, remoteId: key.id, senderId: senderJid, senderName, fromMe: !!key.fromMe, ts, text,
      replyToRemoteId: ctx?.stanzaId ?? null, edited: false, deleted: false, attachments: atts,
      status: key.fromMe ? (m.status != null && m.status >= 4 ? 'read' : m.status === 3 ? 'delivered' : 'sent') : 'received',
      historic, ...(ctx?.mentionedJid?.some((j) => this.isMe(jidNormalizedUser(j))) ? { mentionsMe: true } : {}),
      ...(isViewOnce(m.message, content) ? { viewOnce: true } : {}), ...(poll ? { poll } : {}),
    });
  }

  // ---------- Umfragen ----------
  private meIds() {
    const u = this.sock?.user;
    return [u?.id, u?.lid].filter((x): x is string => !!x).map(jidNormalizedUser);
  }
  /** Telefonnummer-JID bevorzugen (wie senderId), LID nur wenn keine Nummer bekannt */
  private personId(jid: string) {
    const j = jidNormalizedUser(jid);
    return j.endsWith('@lid') ? this.pnOf.get(j) ?? j : j;
  }
  private bothForms(jids: (string | null | undefined)[]) {
    const out: string[] = [];
    for (const x of jids) {
      if (!x || isJidGroup(x)) continue;
      const j = jidNormalizedUser(x);
      out.push(j);
      const o = j.endsWith('@lid') ? this.pnOf.get(j) : this.lidOf.get(j);
      if (o) out.push(o);
    }
    return out;
  }

  /** Umfrage aus einer Nachricht. ref = messageSecret|Ersteller (wie im Schlüssel, „me“ = ich)|lid/pn (für das Abstimmen) */
  private pollOf(m: WAMessage, content: proto.IMessage): Poll | undefined {
    const pc = content.pollCreationMessage ?? content.pollCreationMessageV2 ?? content.pollCreationMessageV3 ?? content.pollCreationMessageV5;
    if (!pc) return undefined;
    const options = (pc.options ?? []).map((o) => o.optionName ?? '');
    const secret = content.messageContextInfo?.messageSecret ?? m.message?.messageContextInfo?.messageSecret;
    const k = m.key;
    const addr = k.participant || k.remoteJid || '';
    const mode = addr.endsWith('@lid') ? 'lid' : isJidGroup(addr) ? '' : 'pn';
    const creator = k.fromMe ? 'me' : jidNormalizedUser(addr);
    const votes: PollVote[] = [];
    // Verlauf vom Handy: Stimmen kommen schon entschlüsselt mit
    for (const u of m.pollUpdates ?? []) {
      const vk = u.pollUpdateMessageKey;
      if (!vk) continue;
      const fromMe = !!vk.fromMe;
      const id = fromMe ? 'me' : this.personId(vk.participant || vk.remoteJid || '');
      const opts = optionIndexes(options, (u.vote?.selectedOptions ?? []) as Uint8Array[]);
      const v: PollVote = { id, fromMe, options: opts, n: Number(u.senderTimestampMs ?? 0), ...(fromMe ? {} : { name: this.names.get(id) }) };
      const i = votes.findIndex((x) => x.id === id);
      if (i < 0) votes.push(v); else if ((votes[i].n ?? 0) <= (v.n ?? 0)) votes[i] = v;
    }
    return {
      question: pc.name ?? '', options, multi: (pc.selectableOptionsCount ?? 0) !== 1, votes: votes.filter((v) => v.options.length),
      // 4. Teil: Chat, wie WhatsApp ihn adressiert (LID oder Nummer). Die Stimme muss genau dorthin, sonst kann sie keiner entschlüsseln
      ...(secret?.length ? { ref: `${Buffer.from(secret).toString('base64')}|${creator}|${mode}|${k.remoteJid ? jidNormalizedUser(k.remoteJid) : ''}` } : {}),
    };
  }

  private onPollVote(m: WAMessage, chat: string, pu: proto.Message.IPollUpdateMessage) {
    const ck = pu.pollCreationMessageKey;
    if (!ck?.id || !pu.vote) return;
    const poll = this.ev.getMessage(chat, ck.id)?.poll;
    const [sec, creatorForm] = poll?.ref?.split('|') ?? [];
    if (!poll || !sec) { this.ev.log(`Umfrage-Stimme für unbekannte Umfrage ${ck.id}`); return; }
    const key = m.key;
    const me = this.meIds();
    const stored = this.ev.getMessage(chat, ck.id);
    const creators = ck.fromMe || creatorForm === 'me' ? me
      : this.bothForms([creatorForm, ck.participant, (ck as any).participantAlt, ck.remoteJid, stored?.senderId]);
    const voters = key.fromMe ? me : this.bothForms([key.participant, key.participantAlt, key.remoteJid, key.remoteJidAlt]);
    const sel = tryDecryptPollVote(pu.vote, Buffer.from(sec, 'base64'), ck.id, creators, voters);
    if (!sel) { this.ev.log(`Umfrage-Stimme ließ sich nicht entschlüsseln (${ck.id}, Ersteller ${creators.length}, Abstimmende ${voters.length} Formen)`); return; }
    this.ev.log(`Umfrage-Stimme empfangen (${ck.id}, ${key.fromMe ? 'von mir' : 'fremd'}, ${sel.length} Antwort(en))`);
    const fromMe = !!key.fromMe;
    const id = fromMe ? 'me' : this.personId(key.participantAlt?.endsWith('@s.whatsapp.net') ? key.participantAlt : (key.participant || key.remoteJid || ''));
    this.ev.pollVote(chat, ck.id, {
      id, fromMe, options: optionIndexes(poll.options, sel), n: Number(pu.senderTimestampMs ?? Date.now()),
      ...(fromMe ? {} : { name: this.names.get(id) ?? m.pushName ?? undefined }),
    });
  }

  async sendPoll(chat: string, p: NewPoll) {
    const r = await this.s.sendMessage(chat, { poll: { name: p.question, values: p.options, selectableCount: p.multi ? 0 : 1, messageSecret: randomBytes(32) } });
    if (r?.key) this.keys.set(r.key.id!, r.key);
    return r!.key.id!;
  }

  async vote(chat: string, id: string, options: number[], poll: Poll) {
    const [sec, creatorForm, mode, refChat] = poll.ref?.split('|') ?? [];
    if (!sec) throw new Error('Für diese Umfrage fehlt Chorus der Schlüssel. Bitte am Handy abstimmen.');
    const u = this.s.user!;
    const meLid = u.lid ? jidNormalizedUser(u.lid) : null;
    const mePn = jidNormalizedUser(u.id);
    const key = this.keyFor(chat, id);
    const group = isJidGroup(chat);
    // Ziel = der Chat, in dem die Umfrage kam (Chorus führt Einzelchats unter der Nummer, WhatsApp schreibt dort oft per LID)
    const dest = group ? chat
      : refChat || (key.remoteJid && key.remoteJid !== chat ? jidNormalizedUser(key.remoteJid) : '')
        || (creatorForm?.endsWith('@lid') ? creatorForm : '') || (mode === 'lid' && this.lidOf.get(chat)) || chat;
    // Absender-Kennung so wählen, wie Baileys die Nachricht verschickt (LID-Gruppe/LID-Chat → meine LID), sonst passt der Schlüssel beim Empfänger nicht
    let lid: boolean;
    // Gruppen: Baileys sendet als LID, außer die Gruppe ist ausdrücklich nummernbasiert
    if (group) lid = await this.members(chat).then(() => this.lidGroups.has(chat), () => mode !== 'pn');
    else lid = dest.endsWith('@lid');
    const voter = lid && meLid ? meLid : mePn;
    const own = creatorForm === 'me' || !!key.fromMe;
    const creator = own ? (mode === 'lid' && meLid ? meLid : mode === 'pn' ? mePn : voter)
      : creatorForm || jidNormalizedUser(key.participant || key.remoteJid!);
    const vote = encryptPollVote(options.map((i) => poll.options[i]), { secret: Buffer.from(sec, 'base64'), pollMsgId: id, creator, voter });
    await this.s.relayMessage(dest, {
      pollUpdateMessage: {
        pollCreationMessageKey: { remoteJid: dest, id, fromMe: own, ...(group && !own ? { participant: creator } : {}) },
        vote, senderTimestampMs: Date.now(),
      },
    }, { messageId: generateMessageIDV2(u.id), additionalNodes: [{ tag: 'meta', attrs: { polltype: 'vote' } }] });
    this.ev.log(`Umfrage-Stimme gesendet (${id}, an ${dest.split('@')[1]}, als ${voter.split('@')[1]}, Ersteller ${own ? 'ich' : creator.split('@')[1]}${group ? ', Gruppe' : ''})`);
  }

  /** WhatsApp schreibt Erwähnungen als „@4917…“ in den Text: durch „@Name“ ersetzen, soweit bekannt */
  private namedMentions(text: string, jids: string[]) {
    for (const j of jids) {
      const jid = jidNormalizedUser(j);
      const name = this.names.get(jid) ?? this.names.get(this.pnOf.get(jid) ?? '') ?? (this.isMe(jid) ? 'Ich' : undefined);
      if (name) text = text.split('@' + jid.split('@')[0]).join('@' + name);
    }
    return text;
  }
  private isMe(jid: string) {
    const u = this.sock?.user;
    return !!u && (jid === jidNormalizedUser(u.id) || (!!u.lid && jid === jidNormalizedUser(u.lid)));
  }
  /** „@Name“ → „@Nummer“ plus mentions-Liste, wie WhatsApp es erwartet */
  private withMentions(chat: string, text: string, mentions?: Mention[]): { text: string; mentions?: string[] } {
    if (!mentions?.length) return { text };
    const jidOf = (id: string) => (this.lidGroups.has(chat) && this.lidOf.get(id)) || id;
    return { text: replaceMentions(text, mentions, (m) => '@' + jidOf(m.id).split('@')[0]), mentions: [...new Set(mentions.map((m) => jidOf(m.id)))] };
  }

  async members(chat: string) {
    if (!isJidGroup(chat)) return [];
    const md = await this.s.groupMetadata(chat);
    if (md.addressingMode === 'lid') this.lidGroups.add(chat); else this.lidGroups.delete(chat);
    const out: { id: string; name: string }[] = [];
    for (const p of md.participants ?? []) {
      const pn = [p.phoneNumber, p.id].find((x) => x?.endsWith('@s.whatsapp.net'));
      const lid = [p.lid, p.id].find((x) => x?.endsWith('@lid'));
      const id = jidNormalizedUser(pn ?? p.id);
      if (pn && lid) { this.lidOf.set(jidNormalizedUser(pn), jidNormalizedUser(lid)); this.pnOf.set(jidNormalizedUser(lid), jidNormalizedUser(pn)); }
      if (this.isMe(id) || (lid && this.isMe(jidNormalizedUser(lid)))) continue;
      out.push({ id, name: this.names.get(id) ?? (lid ? this.names.get(jidNormalizedUser(lid)) : undefined) ?? (pn ? '+' + pn.split('@')[0] : '') });
    }
    return out.filter((m) => m.name);
  }

  // ---------- Senden ----------
  async resolvePhone(phone: string) {
    const res = await this.s.onWhatsApp(phone.replace(/\D/g, ''));
    const hit = res?.[0];
    if (!hit?.exists) throw new Error('Diese Nummer ist nicht bei WhatsApp registriert.');
    return { remoteId: hit.jid, title: phone };
  }

  private get s() { if (!this.sock) throw new Error('WhatsApp ist nicht verbunden'); return this.sock; }

  /** Rekonstruiert den WhatsApp-Key einer Nachricht (für Antworten, Reaktionen, Löschen) */
  private rememberKey(key: WAMessageKey) {
    const mk = (this.auth.msgKeys ??= {});
    mk[key.id!] = key.participant ? [key.remoteJid!, key.participant] : [key.remoteJid!];
    const ids = Object.keys(mk);
    if (ids.length > 600) for (const x of ids.slice(0, ids.length - 500)) delete mk[x];
    this.scheduleSave();
  }
  private keyFor(chat: string, id: string): WAMessageKey {
    const k = this.keys.get(id);
    if (k) return k;
    const saved = this.auth.msgKeys?.[id];
    if (saved) return { remoteJid: saved[0], id, fromMe: false, ...(saved[1] ? { participant: saved[1] } : {}) };
    const m: Message | null = this.ev.getMessage(chat, id);
    return { remoteJid: chat, id, fromMe: m?.fromMe ?? false, participant: isJidGroup(chat) && m && !m.fromMe ? m.senderId : undefined };
  }
  private quoted(chat: string, replyTo?: string | null): WAMessage | undefined {
    if (!replyTo) return undefined;
    const m = this.ev.getMessage(chat, replyTo);
    return { key: this.keyFor(chat, replyTo), message: { conversation: m?.text ?? '' } } as WAMessage;
  }

  async sendText(chat: string, text: string, replyTo?: string | null, mentions?: Mention[]) {
    const r = await this.s.sendMessage(chat, this.withMentions(chat, text, mentions), { quoted: this.quoted(chat, replyTo) });
    if (r?.key) this.keys.set(r.key.id!, r.key);
    return r!.key.id!;
  }

  async sendFile(chat: string, f: OutgoingFile, caption?: string, replyTo?: string | null, mentions?: Mention[]) {
    const quoted = this.quoted(chat, replyTo);
    const cap = caption ? this.withMentions(chat, caption, mentions) : null;
    const ments = cap?.mentions ? { mentions: cap.mentions } : {};
    if (cap) caption = cap.text;
    const wave = f.voice ? await waveform(f.data).catch(() => undefined) : undefined;
    let videoInfo = '';
    if (!f.voice && !f.gif && f.mime.startsWith('video/')) {
      const t0 = Date.now();
      try {
        const v = await toWhatsAppVideo(f.data);
        videoInfo = `${f.mime} ${v.info}, ${f.data.length} → ${v.data.length} Bytes in ${Math.round((Date.now() - t0) / 1000)} s`;
        f = { ...f, data: v.data, mime: 'video/mp4', name: f.name.replace(/\.[^.]+$/, '') + '.mp4' };
      } catch (e: any) { videoInfo = `${f.mime} unverändert (Umwandlung fehlgeschlagen: ${e?.message ?? e})`; }
    }
    const content = f.voice
      ? { audio: f.data, ptt: true, mimetype: 'audio/ogg; codecs=opus', seconds: Math.max(1, Math.round(f.durationSec ?? 1)), waveform: wave }
      : f.mime.startsWith('image/') && !f.mime.includes('svg') ? { image: f.data, caption, mimetype: f.mime, ...ments }
      : f.mime.startsWith('video/') ? { video: f.data, caption, mimetype: f.mime, ...(f.gif ? { gifPlayback: true } : {}), ...ments }
      : f.mime.startsWith('audio/') ? { audio: f.data, mimetype: f.mime }
      : { document: f.data, fileName: f.name, mimetype: f.mime, caption, ...ments };
    const r = await this.s.sendMessage(chat, content as any, { quoted });
    if (f.voice) {
      const a = r?.message?.audioMessage;
      console.log(`[whatsapp] Sprachnachricht: ${f.data.length} Bytes, ${Math.round(f.durationSec ?? 0)} s, Upload ${a?.directPath ? 'ok' : 'ohne directPath'}, ${a?.fileLength ?? '?'} Bytes verschlüsselt`);
    }
    if (videoInfo) {
      const v = r?.message?.videoMessage;
      console.log(`[whatsapp] Video: ${videoInfo}, Upload ${v?.directPath ? 'ok' : 'ohne directPath'}, Vorschaubild ${v?.jpegThumbnail?.length ? 'ja' : 'nein'}`);
    }
    if (r?.key) this.keys.set(r.key.id!, r.key);
    return r!.key.id!;
  }

  async react(chat: string, id: string, emoji: string | null) {
    await this.s.sendMessage(chat, { react: { text: emoji ?? '', key: this.keyFor(chat, id) } });
  }

  async edit(chat: string, id: string, text: string) {
    await this.s.sendMessage(chat, { text, edit: this.keyFor(chat, id) });
  }

  async delete(chat: string, id: string, forEveryone: boolean) {
    if (forEveryone) await this.s.sendMessage(chat, { delete: this.keyFor(chat, id) });
  }

  async markRead(chat: string, id: string) {
    await this.s.readMessages([this.keyFor(chat, id)]);
  }

  /** Alle ungelesenen auf einmal bestätigen (wie die WhatsApp-App), nicht nur die letzte */
  async markReadMany(chat: string, ids: string[]) {
    const keys = ids.map((id) => this.keyFor(chat, id)).filter((k) => !k.fromMe);
    if (!keys.length) return;
    await this.s.readMessages(keys);
    this.ev.log(`[read] ${keys.length} bestätigt (${[...new Set(keys.map((k) => k.remoteJid))].join(', ')})`);
  }

  async loadHistory() { /* WhatsApp liefert den Verlauf beim Koppeln automatisch */ }

  async fetchAttachment(_chat: string, _id: string, _i: number, att?: Attachment) {
    if (!att?.remoteRef) throw new Error('Anhang nicht verfügbar');
    const msg = JSON.parse(att.remoteRef, BufferJSON.reviver) as WAMessage;
    const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: this.s.updateMediaMessage });
    return buf as Buffer;
  }

  async contactInfo(jid: string) {
    const s = this.s;
    const out: { phone?: string; about?: string; description?: string; members?: number; avatar?: Buffer | null } = {};
    if (isJidGroup(jid)) {
      const md = await s.groupMetadata(jid).catch(() => null);
      if (md) { if (md.desc) out.description = md.desc; out.members = md.participants?.length; }
    } else {
      if (jid.endsWith('@s.whatsapp.net')) out.phone = '+' + jid.split('@')[0];
      const st: any = await s.fetchStatus(jid).catch(() => null);
      const v = Array.isArray(st) ? st[0]?.status : st;
      const txt = typeof v === 'string' ? v : v?.status;
      if (typeof txt === 'string' && txt.trim()) out.about = txt.trim();
    }
    try {
      const url = await s.profilePictureUrl(jid, 'image', 15_000);
      if (url) { const r = await fetch(url); if (r.ok) out.avatar = Buffer.from(await r.arrayBuffer()); }
      else out.avatar = null;
    } catch (e: any) {
      if (/not-found|404|item-not-found|401|not-authorized/i.test(String(e?.message ?? e) + String(e?.data ?? ''))) out.avatar = null; // kein (sichtbares) Bild
      else this.ev.log('Profilbild: ' + (e?.message ?? e));
    }
    return out;
  }

  async resync() { await this.loadGroups().catch(() => {}); }

  async logout() { await this.sock?.logout().catch(() => {}); }

  async stop() {
    this.stopped = true;
    if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = null; }
    if (this.waiting) { this.waiting(''); this.waiting = null; }
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; this.ev.saveSession(JSON.stringify(this.auth, BufferJSON.replacer)); }
    this.sock?.end(undefined);
    this.sock = null;
  }
}

export const whatsappFactory: AdapterFactory = ({ config, session, events }) => new WhatsAppAdapter(config as any, session, events);

/** Einmalansicht erkennen: Hülle viewOnceMessage(V2/V2Extension), auch in verschwindenden Nachrichten, oder Flag am Medium */
function isViewOnce(raw: proto.IMessage | null | undefined, content: proto.IMessage): boolean {
  const outer = raw?.ephemeralMessage?.message ?? raw;
  if (outer?.viewOnceMessage || outer?.viewOnceMessageV2 || outer?.viewOnceMessageV2Extension) return true;
  return !!(content.imageMessage?.viewOnce || content.videoMessage?.viewOnce || content.audioMessage?.viewOnce);
}
