import { createHash, randomUUID } from 'node:crypto';
import { ImapFlow, type FetchMessageObject } from 'imapflow';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';
import type { Adapter, AdapterEvents, Attachment, DirectTarget, OutgoingFile, Recipient } from '../types.js';
import type { AdapterFactory } from '../hub.js';
import { forwardSubject, withSignature } from '../forward.js';
import { cleanMailText, htmlToText, normSubject, replyHeaders, sanitizeMailHtml, dropAliases, retitleThread, threadIdFor, threadKey, threadSubject, tidyPlainText } from '../mailtext.js';
import { cleanSubject, parseRecipient } from '../recipient.js';

/**
 * E-Mail über IMAP (Empfang, IDLE) und SMTP (Senden).
 * Ein „Chat“ ist ein Betreff mit einem Gegenüber: remoteId = `${adresse}|${hash(betreff)}`.
 * Die Oberfläche fasst alle Betreffe eines Absenders zu einem Kontakt zusammen (Chat.peer).
 * Nachrichten-ID = Hash der Message-ID, damit gesendete Mails im Ordner „Gesendet“ wiedererkannt werden.
 */
export interface EmailConfig {
  address: string; name?: string; user?: string; password: string;
  imapHost: string; imapPort?: number; smtpHost: string; smtpPort?: number;
  /** Eigene Signatur: wird beim Senden angehängt und in den Blasen ausgeblendet */
  signature?: string;
  /** Signaturen anderer (oder alte eigene), die in den Blasen ausgeblendet werden */
  hideSignatures?: string[];
  /** Newsletter und automatische Mails nicht als Chat zeigen (Standard: an) */
  hideBulk?: boolean;
  /** Wie weit zurück beim ersten Abruf (Tage) */
  days?: number;
}

interface Thread { subj: string; peer: string; name: string; replyTo?: string; lastMid?: string; refs: string[]; unseen: number[]; lastTs: number }
interface ThreadSnap { peer: string; key: string }
interface Session { boxes: Record<string, { v: string; last: number }>; threads: Record<string, Thread>; alias?: Record<string, string> }

const h = (s: string, n: number) => createHash('sha1').update(s).digest('hex').slice(0, n);
const lc = (s?: string | null) => (s ?? '').trim().toLowerCase();
const first = (a?: AddressObject | AddressObject[]) => (Array.isArray(a) ? a.flatMap((x) => x.value) : a?.value ?? []);
const MAX_SOURCE = 30 * 1024 * 1024;

export class EmailAdapter implements Adapter {
  readonly network = 'email' as const;
  private imap: ImapFlow | null = null;
  private s: Session;
  private stopped = false;
  private chain: Promise<unknown> = Promise.resolve();
  private poll: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private saveT: NodeJS.Timeout | null = null;
  private backoff = 5_000;
  private sentPath: string | null = null;
  /** Threads, die gerade verschoben oder gelöscht werden (Zähler, da beides gleichzeitig angefragt werden kann): retitle wartet nicht, sondern lehnt ab */
  private readonly busy = new Map<string, number>();
  /** Zuletzt geparste Mails (für Anhänge, damit sie nicht gleich nochmal geladen werden) */
  private cache = new Map<string, { at: number; mail: ParsedMail }>();

  constructor(private cfg: EmailConfig, session: string | null, private ev: AdapterEvents) {
    let s: Session | null = null;
    try { s = session ? JSON.parse(session) : null; } catch { /* neu anfangen */ }
    this.s = s && s.boxes && s.threads ? s : { boxes: {}, threads: {}, alias: {} };
    // alias muss ein reines Objekt sein (sonst z. B. aus einer beschädigten Sitzung): ersetzen
    const al = this.s.alias;
    if (!al || typeof al !== 'object' || Array.isArray(al)) this.s.alias = {};
  }

  private get alias(): Record<string, string> { return this.s.alias as Record<string, string>; }
  private get me() { return lc(this.cfg.address); }
  private sigs() { return [this.cfg.signature ?? '', ...(this.cfg.hideSignatures ?? [])].filter((x) => x.trim()); }
  private save() {
    if (this.saveT) return;
    this.saveT = setTimeout(() => { this.saveT = null; this.ev.saveSession(JSON.stringify(this.s)); }, 2000);
  }
  /** Nacheinander abarbeiten: IMAP kann immer nur einen Ordner gleichzeitig offen haben */
  private queue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => {});
    return p;
  }

  async input() { throw new Error('Zugangsdaten bitte in den Einstellungen ändern'); }

  async start() {
    this.stopped = false;
    this.ev.status({ state: 'connecting' });
    const c = new ImapFlow({
      host: this.cfg.imapHost, port: this.cfg.imapPort ?? 993, secure: (this.cfg.imapPort ?? 993) !== 143,
      auth: { user: this.cfg.user || this.cfg.address, pass: this.cfg.password }, logger: false,
      maxIdleTime: 5 * 60_000, autoIdleDelay: 2000,
    });
    c.on('error', (e: Error) => this.ev.log(`IMAP-Fehler: ${e.message}`));
    c.on('close', () => { if (this.imap === c) { this.imap = null; this.reconnect(); } });
    c.on('exists', (d: { path: string }) => { if (d.path === 'INBOX') void this.queue(() => this.syncBox('INBOX')).catch((e) => this.ev.log(`Abruf: ${e.message}`)); });
    c.on('flags', (d: { path: string; uid?: number; flags: Set<string> }) => { if (d.path === 'INBOX' && d.uid && d.flags.has('\\Seen')) this.seen([d.uid]); });
    try { await c.connect(); }
    catch (e: any) {
      const msg = e?.authenticationFailed || /auth/i.test(e?.responseText ?? '') ? 'Anmeldung abgelehnt. Stimmen Benutzername und App-Passwort?' : `IMAP-Server nicht erreichbar: ${e?.responseText || e?.message || e}`;
      this.ev.status({ state: 'error', message: msg });
      if (!e?.authenticationFailed) this.reconnect();
      return;
    }
    this.imap = c;
    this.backoff = 5_000;
    try {
      const boxes = await c.list();
      this.sentPath = boxes.find((b) => b.specialUse === '\\Sent')?.path ?? boxes.find((b) => /^(sent|gesendet|gesendete)/i.test(b.name))?.path ?? null;
    } catch { this.sentPath = null; }
    this.ev.status({ state: 'connected', self: this.cfg.address });
    await this.syncAll().catch((e) => this.ev.log(`Erster Abruf: ${e.message}`));
    if (!this.poll) this.poll = setInterval(() => void this.syncAll().catch(() => {}), 3 * 60_000);
  }

  private reconnect() {
    if (this.stopped || this.retry) return;
    this.ev.status({ state: 'connecting', message: 'Verbindung unterbrochen, neuer Versuch …' });
    this.retry = setTimeout(() => { this.retry = null; void this.start(); }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, 5 * 60_000);
  }

  /** Gesendet, dann Posteingang: so bleibt am Ende der Posteingang geöffnet und IDLE meldet neue Mails */
  private syncAll() {
    return this.queue(async () => {
      if (this.sentPath) await this.syncBox(this.sentPath).catch((e) => this.ev.log(`Gesendet: ${e.message}`));
      await this.syncBox('INBOX');
    });
  }

  private async syncBox(path: string) {
    const c = this.imap; if (!c) return;
    const lock = await c.getMailboxLock(path);
    try {
      const mb = c.mailbox; if (!mb) return;
      const v = String(mb.uidValidity);
      let st = this.s.boxes[path];
      if (!st || st.v !== v) {
        // Erster Abruf: nur die letzten Tage, höchstens 300 Mails
        const since = new Date(Date.now() - (this.cfg.days ?? 30) * 864e5);
        const uids = ((await c.search({ since }, { uid: true })) || []).sort((a, b) => a - b).slice(-300);
        st = { v, last: uids.length ? uids[0] - 1 : (mb.uidNext ?? 1) - 1 };
        this.s.boxes[path] = st;
      }
      if (mb.exists === 0) return;
      const list: FetchMessageObject[] = [];
      for await (const m of c.fetch(`${st.last + 1}:*`, { uid: true, flags: true, size: true, envelope: true, headers: ['list-unsubscribe', 'precedence', 'auto-submitted', 'list-id'] }, { uid: true })) {
        if (m.uid > st.last) list.push(m);
      }
      for (const m of list.sort((a, b) => a.uid - b.uid)) {
        try {
          if (!this.isBulk(m) || path !== 'INBOX') {
            const src = await c.fetchOne(String(m.uid), { source: (m.size ?? 0) > MAX_SOURCE ? { maxLength: 2 * 1024 * 1024 } : true }, { uid: true });
            if (src && src.source) await this.handle(path, m, await simpleParser(src.source, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true }));
          }
        } catch (e: any) { this.ev.log(`Mail ${path}/${m.uid}: ${e.message}`); }
        st.last = m.uid;
        this.save();
      }
    } finally { lock.release(); }
  }

  private isBulk(m: FetchMessageObject): boolean {
    if (this.cfg.hideBulk === false) return false;
    const hd = m.headers?.toString('utf8').toLowerCase() ?? '';
    return /^(list-unsubscribe|list-id):/m.test(hd) || /^precedence:\s*(bulk|list|junk)/m.test(hd) || /^auto-submitted:\s*auto-/m.test(hd);
  }

  private async handle(path: string, m: FetchMessageObject, mail: ParsedMail) {
    const from = first(mail.from)[0];
    const fromAddr = lc(from?.address);
    const fromMe = fromAddr === this.me || path === this.sentPath;
    const other = fromMe ? first(mail.to).find((a) => lc(a.address) !== this.me) ?? first(mail.to)[0] : from;
    const peer = lc(other?.address);
    if (!peer) return;
    const name = (other?.name || peer.split('@')[0]).trim();
    const subjRaw = mail.subject ?? '';
    const subj = threadSubject(subjRaw);
    const own = threadIdFor(this.s.threads, this.alias, peer, subj);
    const chatRemote = own.id;
    const mid = mail.messageId || `<${m.uid}.${path}@chorus.local>`;
    const remoteId = h(mid, 16);
    const ts = new Date(mail.date ?? m.envelope?.date ?? Date.now()).getTime() || Date.now();

    const t: Thread = this.s.threads[chatRemote] ?? { subj, peer, name, refs: [], unseen: [], lastTs: 0 };
    if (!fromMe) { t.name = name; const rt = first(mail.replyTo)[0]?.address; t.replyTo = rt ? lc(rt) : undefined; }
    if (ts >= t.lastTs) {
      t.lastTs = ts; t.lastMid = mid;
      const refs = typeof mail.references === 'string' ? [mail.references] : mail.references ?? [];
      t.refs = [...refs, mid].slice(-10);
    }
    const isSeen = fromMe || m.flags?.has('\\Seen');
    if (!isSeen && path === 'INBOX' && !t.unseen.includes(m.uid)) t.unseen.push(m.uid);
    this.s.threads[chatRemote] = t;
    if (own.alias) this.alias[own.alias] = chatRemote;

    // HTML zuerst: der Klartext-Teil von Belegen/Newslettern ist oft ein Gerüst aus [Bild-URLs] und (langen Links)
    const fromHtml = mail.html ? htmlToText(mail.html) : '';
    const body = fromHtml || (mail.text?.trim() ? tidyPlainText(mail.text) : '');
    let text = cleanMailText(body, this.sigs());
    // Original-HTML für „Original ansehen“ einmalig verschlüsselt ablegen (nicht bei jedem erneuten Abruf)
    let html: string | null = null;
    if (mail.html && !fromMe && !this.ev.getMessage(chatRemote, remoteId)?.html) {
      const inline: Record<string, string> = {};
      for (const a of mail.attachments) if (a.cid && a.content && a.content.length < 300_000 && /^image\//i.test(a.contentType)) inline[a.cid] = `data:${a.contentType};base64,${a.content.toString('base64')}`;
      html = this.ev.storeFile(Buffer.from(sanitizeMailHtml(mail.html, inline), 'utf8'));
    }
    const atts = this.attachmentsOf(mail).map((a, i): Attachment => ({
      fileId: null, name: a.filename || `anhang-${i + 1}`, mime: a.contentType || 'application/octet-stream', size: a.size ?? a.content?.length ?? 0, kind: 'file', remoteRef: `${path}|${m.uid}|${i}`,
    }));
    if (atts.length) this.cache.set(`${path}|${m.uid}`, { at: Date.now(), mail });
    if (!text && !atts.length) text = subjRaw || '(leere E-Mail)';

    this.ev.chat({ remoteId: chatRemote, title: t.subj, kind: 'direct', lastTs: 0, lastText: '', peer: { id: peer, name: t.name } });
    this.ev.message({
      chatRemoteId: chatRemote, remoteId, senderId: fromMe ? 'me' : peer, senderName: fromMe ? 'Ich' : t.name, fromMe, ts, text,
      edited: false, deleted: false, attachments: atts, status: fromMe ? 'sent' : 'received', html,
    });
    // Ungelesen genau wie im Postfach (die Zentrale zählt sonst jede neu geladene Mail)
    this.ev.chat({ remoteId: chatRemote, title: t.subj, kind: 'direct', lastTs: 0, lastText: '', unread: t.unseen.length, peer: { id: peer, name: t.name } });
    this.prune();
  }

  /** Echte Anhänge: eingebettete kleine Bilder (Logos, Signaturbilder) weglassen */
  private attachmentsOf(mail: ParsedMail) {
    return mail.attachments.filter((a) => !(a.related && (a.size ?? 0) < 40_000) && a.contentType !== 'application/pgp-signature' && a.contentType !== 'application/pkcs7-signature');
  }
  private prune() { const now = Date.now(); for (const [k, v] of this.cache) if (now - v.at > 120_000) this.cache.delete(k); }

  /** In einem anderen Programm gelesen: Ungelesen-Zähler nachziehen */
  private seen(uids: number[]) {
    for (const [remote, t] of Object.entries(this.s.threads)) {
      const before = t.unseen.length;
      t.unseen = t.unseen.filter((u) => !uids.includes(u));
      if (before && !t.unseen.length) this.ev.chat({ remoteId: remote, title: t.subj, kind: 'direct', lastTs: 0, lastText: '', unread: 0, peer: { id: t.peer, name: t.name } });
      if (before !== t.unseen.length) this.save();
    }
  }

  async markRead(chatRemote: string) {
    const t = this.s.threads[chatRemote];
    if (!t?.unseen.length || !this.imap) return;
    const uids = [...t.unseen];
    await this.queue(async () => {
      const lock = await this.imap!.getMailboxLock('INBOX');
      try { await this.imap!.messageFlagsAdd(uids.join(','), ['\\Seen'], { uid: true }); } finally { lock.release(); }
    });
    t.unseen = t.unseen.filter((u) => !uids.includes(u));
    this.save();
  }

  // ---------- Senden ----------
  private async send(chatRemote: string, text: string, files: OutgoingFile[], extra: { html?: string; subjectPrefix?: string } = {}): Promise<string> {
    const t = this.s.threads[chatRemote];
    if (!t) throw new Error('Zu diesem Chat fehlt die Ursprungs-Mail');
    const domain = this.me.split('@')[1] || 'chorus.local';
    const mid = `<${randomUUID()}@${domain}>`;
    // Antwort an die Reply-To-Adresse nur im laufenden Gespräch (wie jeder Mailclient); die erste Mail geht an die eingetippte Adresse
    const to = t.lastMid ? t.replyTo || t.peer : t.peer;
    const sig = this.cfg.signature?.trim();
    const opts = {
      from: this.cfg.name ? { name: this.cfg.name, address: this.cfg.address } : this.cfg.address,
      to, ...replyHeaders(t), messageId: mid, date: new Date(),
      // Weiterleitung als erste Mail eines Chats: „WG: Betreff“ statt des nackten Betreffs
      ...(extra.subjectPrefix && !t.lastMid ? { subject: forwardSubject(t.subj) } : {}),
      text: sig ? `${text}\n\n-- \n${sig}` : text,
      ...(extra.html ? { html: sig ? withSignature(extra.html, sig) : extra.html } : {}),
      attachments: files.map((f) => ({ filename: f.name, content: f.data, contentType: f.mime })),
    };
    const raw = await new MailComposer(opts).compile().build();
    const port = this.cfg.smtpPort ?? 465;
    const tr = nodemailer.createTransport({ host: this.cfg.smtpHost, port, secure: port === 465, auth: { user: this.cfg.user || this.cfg.address, pass: this.cfg.password },
      // Ohne Fristen würde eine hängende SMTP-Verbindung auch die wartenden Weiterleitungen (Hub-weit höchstens zwei zugleich) blockieren
      connectionTimeout: 30_000, greetingTimeout: 30_000, socketTimeout: 300_000 }); // großzügig: manche Server prüfen große Mails nach dem Datenende lange; ein Abbruch ließe den Neuversuch doppelt senden
    try { await tr.sendMail({ envelope: { from: this.cfg.address, to: [to] }, raw }); }
    catch (e: any) { throw new Error(`E-Mail nicht gesendet: ${e?.response || e?.message || e}`); }
    finally { tr.close(); }
    t.lastMid = mid; t.refs = [...t.refs, mid].slice(-10); t.lastTs = Date.now();
    this.save();
    // In „Gesendet“ ablegen, falls der Server das nicht selbst tut (Gmail tut es, die meisten anderen nicht)
    this.keepForSent(mid, raw); // wartet nie auf IMAP: die Mail ist schon raus
    return h(mid, 16);
  }

  /** Bytes der Mails, die auf das Ablegen in „Gesendet“ warten (der Puffer bleibt bis dahin im Speicher) */
  private sentPending = 0;
  static readonly SENT_PENDING_MAX = 64 * 1024 * 1024;
  mailSignature() { return this.cfg.signature?.trim() || undefined; }
  /** Mail nach kurzer Pause in „Gesendet“ ablegen. Kehrt sofort zurück. Wartet schon zu viel, wird das Ablegen dieser Mail ausgelassen (der Server legt sie meist selbst ab). */
  private keepForSent(mid: string, raw: Buffer): void {
    if (this.sentPending + raw.length > EmailAdapter.SENT_PENDING_MAX) { this.ev.log('[email] Gesendet-Ablage übersprungen (Speichergrenze)'); return; }
    this.sentPending += raw.length;
    setTimeout(() => void this.storeSent(mid, raw).catch((e) => this.ev.log(`Gesendet ablegen: ${e?.message}`)).finally(() => { this.sentPending -= raw.length; }), 5000);
  }

  private storeSent(mid: string, raw: Buffer) {
    const path = this.sentPath; const c = this.imap;
    if (!path || !c) return Promise.resolve();
    return this.queue(async () => {
      const lock = await c.getMailboxLock(path);
      try {
        const found = await c.search({ header: { 'message-id': mid } }, { uid: true });
        if (!found || !found.length) await c.append(path, raw, ['\\Seen']);
      } finally { lock.release(); }
      // Posteingang wieder öffnen, damit IDLE weiterläuft
      const l2 = await c.getMailboxLock('INBOX'); l2.release();
    });
  }

  // ---------- Neue Mail an eine Adresse ----------
  /** Neuen Chat (Betreff mit Gegenüber) anlegen; die erste Mail schreibt man danach im Composer */
  async startDirect(r: Recipient, opts?: { subject?: string }): Promise<DirectTarget> {
    if (r.kind !== 'email') throw Object.assign(new Error('Dieses Konto kann nur an E-Mail-Adressen schreiben.'), { statusCode: 400 });
    // Der Empfänger wird hier noch einmal geprüft (Schutz vor Kopfzeilen-Einschleusung bei direktem Aufruf)
    const p = parseRecipient(r.value);
    if (!p.ok || p.kind !== 'email') throw Object.assign(new Error('Dieses Konto kann nur an E-Mail-Adressen schreiben.'), { statusCode: 400 });
    const peer = p.value;
    if (peer === this.me) throw Object.assign(new Error('Das ist die eigene Adresse dieses Kontos.'), { statusCode: 400 });
    const subj = this.cleanSubj(opts?.subject);
    // Gibt es den Thread schon, ist es dasselbe Gespräch: hat er Mails, gilt beim Senden die Antwort-Logik (replyTo), siehe send()
    const own = threadIdFor(this.s.threads, this.alias, peer, subj);
    const key = own.id;
    // Der Owner wird gerade gelöscht oder verschoben: nicht zurückgeben, sonst verschwindet der Chat unter dem Nutzer
    if (this.busy.has(key)) throw Object.assign(new Error('Der Chat wird gerade verschoben oder gelöscht.'), { statusCode: 409 });
    const t = this.s.threads[key] ?? { subj, peer, name: this.nameOf(peer), refs: [], unseen: [], lastTs: 0 };
    this.s.threads[key] = t;
    if (own.alias) this.alias[own.alias] = key;
    this.saveNow();
    return { remoteId: key, title: t.subj, peer: { id: peer, name: t.name } };
  }

  /** Betreff ändern, solange noch keine Mail gesendet wurde. Die Chat-ID bleibt gleich; Mails zum neuen Betreff laufen über einen Alias in diesen Chat */
  async retitle(chatRemote: string, subject: string): Promise<DirectTarget> {
    const t = this.s.threads[chatRemote];
    if (!t) throw Object.assign(new Error('Chat nicht gefunden'), { statusCode: 404 });
    if (this.busy.has(chatRemote)) throw Object.assign(new Error('Der Chat wird gerade verschoben oder gelöscht.'), { statusCode: 409 });
    if (t.lastMid) throw Object.assign(new Error('Der Betreff lässt sich nach dem ersten Senden nicht mehr ändern.'), { statusCode: 409 });
    const subj = this.cleanSubj(subject);
    if (!retitleThread(this.s.threads, this.alias, chatRemote, subj)) throw Object.assign(new Error('Zu diesem Betreff gibt es mit diesem Kontakt schon einen Chat.'), { statusCode: 409 });
    this.saveNow();
    return { remoteId: chatRemote, title: t.subj, peer: { id: t.peer, name: t.name } };
  }

  private cleanSubj(raw?: string): string {
    const s = normSubject(cleanSubject(raw));
    if (!s) throw Object.assign(new Error('Bitte einen Betreff eingeben.'), { statusCode: 400 });
    return s;
  }
  /** Name des Gegenübers, falls schon von früheren Mails bekannt */
  private nameOf(peer: string): string {
    return Object.values(this.s.threads).find((t) => t.peer === peer)?.name || peer.split('@')[0];
  }
  /** Sitzung sofort sichern (ein neuer, noch leerer Chat steht sonst nur im Speicher) */
  private saveNow() {
    if (this.saveT) { clearTimeout(this.saveT); this.saveT = null; }
    this.ev.saveSession(JSON.stringify(this.s));
  }

  sendText(chatRemote: string, text: string) { return this.send(chatRemote, text, []); }
  sendForward(chatRemote: string, f: { text: string; html?: string; files: OutgoingFile[]; subjectPrefix?: string }) { return this.send(chatRemote, f.text, f.files, { html: f.html, subjectPrefix: f.subjectPrefix }); }
  sendFile(chatRemote: string, file: OutgoingFile, caption?: string) { return this.send(chatRemote, caption ?? '', [file]); }

  async fetchAttachment(_chat: string, _remoteId: string, index: number, att?: Attachment): Promise<Buffer> {
    const [path, uidS, idxS] = (att?.remoteRef ?? '').split('|');
    const uid = Number(uidS); const i = idxS !== undefined ? Number(idxS) : index;
    if (!path || !uid) throw new Error('Anhang nicht gefunden');
    let mail = this.cache.get(`${path}|${uid}`)?.mail;
    if (!mail) {
      const c = this.imap; if (!c) throw new Error('E-Mail ist nicht verbunden');
      const src = await this.queue(async () => {
        const lock = await c.getMailboxLock(path);
        try { return await c.fetchOne(String(uid), { source: true }, { uid: true }); } finally { lock.release(); }
      });
      if (!src || !src.source) throw new Error('Mail nicht mehr im Postfach');
      mail = await simpleParser(src.source, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
      this.cache.set(`${path}|${uid}`, { at: Date.now(), mail });
    }
    const a = this.attachmentsOf(mail)[i];
    if (!a) throw new Error('Anhang nicht gefunden');
    return a.content;
  }

  // ---------- Archivieren / Löschen ----------
  /** Ordner mit Sonderfunktion finden (\\Archive, \\Trash), sonst übliche Namen; Archiv wird bei Bedarf angelegt */
  private async folder(kind: 'archive' | 'trash'): Promise<string | null> {
    const c = this.imap!;
    const boxes = await c.list();
    const use = kind === 'archive' ? ['\\Archive', '\\All'] : ['\\Trash'];
    const re = kind === 'archive' ? /^(archive|archiv|all mail|alle nachrichten)$/i : /^(trash|papierkorb|gelöschte.*|deleted.*|bin)$/i;
    const f = (boxes.find((b) => b.specialUse === use[0]) ?? boxes.find((b) => use.includes(b.specialUse ?? '')))?.path ?? boxes.find((b) => re.test(b.name))?.path;
    if (f || kind === 'trash') return f ?? null;
    await c.mailboxCreate('Archive');
    return 'Archive';
  }

  /** UIDs der Mails dieses Chats in einem Ordner (Absender bzw. Empfänger + Betreff) */
  private async uidsIn(path: string, snap: ThreadSnap | null): Promise<number[]> {
    const c = this.imap!;
    if (!snap) return [];
    const { peer, key } = snap;
    const sent = path === this.sentPath;
    const found = (await c.search(sent ? { to: peer } : { from: peer }, { uid: true })) || [];
    if (!found.length) return [];
    const out: number[] = [];
    for await (const m of c.fetch(found.join(','), { uid: true, envelope: true }, { uid: true })) {
      if (threadKey(peer, m.envelope?.subject) === key) out.push(m.uid);
    }
    return out;
  }

  private async moveThread(snap: ThreadSnap | null, from: string[], to: string | null) {
    const c = this.imap; if (!c) throw new Error('E-Mail ist nicht verbunden');
    for (const path of from) {
      if (!path || path === to) continue;
      const lock = await c.getMailboxLock(path).catch(() => null);
      if (!lock) continue;
      try {
        const uids = await this.uidsIn(path, snap);
        if (!uids.length) continue;
        if (to) await c.messageMove(uids.join(','), to, { uid: true });
        else await c.messageDelete(uids.join(','), { uid: true });
      } finally { lock.release(); }
    }
    const l2 = await c.getMailboxLock('INBOX'); l2.release();
  }

  /** Stand des Threads zu Beginn: gesucht wird nur, was dazu passt, auch wenn der Thread zwischendurch umbenannt wird */
  private snapshot(chatRemote: string): ThreadSnap | null {
    const t = Object.hasOwn(this.s.threads, chatRemote) ? this.s.threads[chatRemote] : undefined;
    return t ? { peer: t.peer, key: threadKey(t.peer, t.subj) } : null;
  }
  /** Thread für die Dauer von fn als belegt markieren (vor dem ersten await, damit retitle nicht dazwischenkommt) */
  private async exclusive<T>(chatRemote: string, fn: (snap: ThreadSnap | null) => Promise<T>): Promise<T> {
    const snap = this.snapshot(chatRemote);
    this.busy.set(chatRemote, (this.busy.get(chatRemote) ?? 0) + 1);
    try { return await fn(snap); }
    finally {
      const n = (this.busy.get(chatRemote) ?? 1) - 1;
      if (n > 0) this.busy.set(chatRemote, n); else this.busy.delete(chatRemote);
    }
  }

  archiveChat(chatRemote: string, archived: boolean) {
    return this.exclusive(chatRemote, (snap) => this.queue(async () => {
      if (!this.imap) throw new Error('E-Mail ist nicht verbunden');
      const arch = await this.folder('archive');
      if (archived) await this.moveThread(snap, ['INBOX'], arch);
      else if (arch) {
        await this.moveThread(snap, [arch], 'INBOX');
      }
      const t = this.s.threads[chatRemote]; if (t) { t.unseen = []; this.save(); }
    }));
  }

  deleteChat(chatRemote: string) {
    return this.exclusive(chatRemote, (snap) => this.queue(async () => {
      if (!this.imap) throw new Error('E-Mail ist nicht verbunden');
      const trash = await this.folder('trash');
      const arch = await this.folder('archive').catch(() => null);
      await this.moveThread(snap, ['INBOX', arch ?? '', this.sentPath ?? ''], trash);
      delete this.s.threads[chatRemote];
      dropAliases(this.alias, chatRemote);
      this.save();
    }));
  }

  async react() { throw new Error('Reaktionen gibt es bei E-Mails nicht'); }
  async edit() { throw new Error('Gesendete E-Mails lassen sich nicht bearbeiten'); }
  async delete(_c: string, _r: string, forEveryone: boolean) { if (forEveryone) throw new Error('Gesendete E-Mails lassen sich nicht zurückholen'); }
  async loadHistory() {}
  async contactInfo(chatRemote: string) {
    const t = Object.hasOwn(this.s.threads, chatRemote) ? this.s.threads[chatRemote] : undefined;
    return { username: t?.peer ?? chatRemote.split('|')[0], noAvatar: true };
  }
  async resync() { await this.syncAll(); }
  async stop() {
    this.stopped = true;
    if (this.poll) clearInterval(this.poll); this.poll = null;
    if (this.retry) clearTimeout(this.retry); this.retry = null;
    if (this.saveT) { clearTimeout(this.saveT); this.saveT = null; this.ev.saveSession(JSON.stringify(this.s)); }
    const c = this.imap; this.imap = null;
    await c?.logout().catch(() => c.close());
  }
  async logout() {}
}

export const emailFactory: AdapterFactory = ({ config, session, events }) => new EmailAdapter(config as unknown as EmailConfig, session, events);
