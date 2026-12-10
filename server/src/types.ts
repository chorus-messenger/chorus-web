/** notes = „Notizen an mich“: eingebauter Chat nur auf dem Server, ohne Messenger */
export type Network = 'telegram' | 'signal' | 'whatsapp' | 'email' | 'demo' | 'notes';

export type AccountState =
  | 'disconnected'
  | 'connecting'
  | 'need_input' // z.B. Telefonnummer/Code/Passwort
  | 'qr' // QR-Code scannen
  | 'connected'
  | 'error';

export interface AccountStatus {
  state: AccountState;
  /** bei need_input: welches Feld */
  field?: 'phone' | 'code' | 'password' | 'api';
  /** bei qr: Inhalt des QR-Codes */
  qr?: string;
  /** Kopplungscode zum Eintippen am Handy (Alternative zum QR-Code) */
  code?: string;
  message?: string;
  /** eigene Nummer bzw. Benutzername bei diesem Messenger (wenn verbunden) */
  self?: string;
  /** Signal: Senden gesperrt, bis eine Spam-Bestätigung (Captcha) eingereicht ist (input-Feld „captcha“) */
  challenge?: boolean;
}

export interface Account {
  id: string;
  network: Network;
  label: string;
  status: AccountStatus;
  createdAt: number;
}

export interface Chat {
  id: string; // intern: `${accountId}:${remoteId}`
  accountId: string;
  network: Network;
  remoteId: string;
  title: string;
  kind: 'direct' | 'group' | 'channel';
  lastTs: number;
  lastText: string;
  /** Status der letzten Nachricht, wenn sie von mir ist (für die Haken in der Chatliste) */
  lastMine?: 'pending' | 'sent' | 'delivered' | 'read' | 'failed' | null;
  unread: number;
  pinned: boolean;
  muted: boolean;
  avatarFileId?: string | null;
  /** E-Mail: Gegenüber (Adresse und Name). Die Oberfläche fasst alle Betreffe eines Absenders zu einem Kontakt zusammen */
  peer?: { id: string; name: string } | null;
  /** Halb getippte Nachricht (geräteübergreifend), draftTs = Zeitpunkt der Änderung */
  draft?: string | null;
  draftTs?: number | null;
  /** Bild-URL (eigenes Bild hat Vorrang vor dem vom Messenger) */
  avatar?: string | null;
  /** Name beim Messenger (title ist der angezeigte, ggf. eigener Name) */
  netTitle?: string;
  customAvatar?: boolean;
  alias?: string | null;
  archived?: boolean;
  info?: ContactInfo | null;
  note?: string | null;
  aiEnabled?: boolean;
  autopilot?: Autopilot | null;
  /** Live-Übersetzung: lang = Sprache des Chatpartners (ISO-Code), langName auf Deutsch */
  /** Verknüpfter Kontakt: Chats mit derselben link-ID gehören zu einer Person (über mehrere Messenger) */
  link?: string | null;
  /** Bei zusammengeführten Kontakten: Chat, über den gesendet wird (null = automatisch) */
  sendVia?: string | null;
  /** out = eigene Nachrichten übersetzen (Standard: ja). fixed = Sprache von Hand gewählt, nicht automatisch erkennen */
  translate?: { on: boolean; lang?: string | null; langName?: string | null; out?: boolean; fixed?: boolean } | null;
}

/** Was der Messenger über einen Kontakt oder eine Gruppe verrät */
export interface ContactInfo {
  phone?: string;
  username?: string;
  about?: string;
  description?: string;
  members?: number;
  fetchedAt?: number;
  noAvatar?: boolean;
}

/** Claude antwortet selbstständig, höchstens `max` Mal */
export interface Autopilot {
  on: boolean; max: number; used: number; note: string; mark: boolean;
  /** Gruppen: worauf reagieren. me = Frage in die Runde, Erwähnung oder Antwort auf mich; direct = nur Erwähnung oder Antwort auf mich; all = jede Nachricht (KI entscheidet) */
  trigger?: 'me' | 'direct' | 'all';
  /** Gruppen: nur auf diese Teilnehmer (senderId) reagieren; leer = alle */
  only?: string[];
  /** Eigene Bedingung, z. B. „nur wenn es um das Training geht“ */
  rule?: string;
  /** Stil: me = wie ich, short = kurz und sachlich, creative = kreativ und witzig */
  style?: 'me' | 'short' | 'creative';
}

export interface Attachment {
  /** intern, verschlüsselt gespeichert; null = noch nicht heruntergeladen (wird bei Bedarf geholt) */
  fileId: string | null;
  name: string;
  mime: string;
  size: number;
  kind: 'image' | 'video' | 'audio' | 'voice' | 'file' | 'sticker';
  durationSec?: number;
  width?: number;
  height?: number;
  /** Animation (GIF): ohne Ton in Schleife abspielen */
  gif?: boolean;
  /** Kennung beim Messenger, um den Anhang später abzuholen */
  remoteRef?: string;
}

export interface Reaction {
  emoji: string;
  senderId: string;
  senderName?: string;
  fromMe: boolean;
}

export interface Message {
  id: string; // intern: `${chatId}:${remoteId}`
  chatId: string;
  remoteId: string;
  senderId: string;
  senderName: string;
  fromMe: boolean;
  ts: number;
  text: string;
  replyToRemoteId?: string | null;
  edited: boolean;
  deleted: boolean;
  attachments: Attachment[];
  reactions: Reaction[];
  status: 'pending' | 'sent' | 'delivered' | 'read' | 'failed' | 'received';
  transcript?: string | null;
  /** Sprachnachricht: Kernaussage in einem Satz (auf Knopfdruck, aus dem Transkript) */
  summary?: string | null;
  /** Eingehend: deutsche Übersetzung. Eigene: der deutsche Originaltext vor dem Übersetzen */
  translation?: string | null;
  /** Sprache des Nachrichtentexts (deutscher Name), wenn translation eine Übersetzung ins Deutsche ist.
   *  Bei eigenen, übersetzt gesendeten Nachrichten leer: dann ist translation das deutsche Original. */
  translationFrom?: string | null;
  /** Nur live für den Autopiloten: Nachricht erwähnt mich (wird nicht gespeichert) */
  mentionsMe?: boolean;
  /** Nur live bei fehlgeschlagenem Senden: Grund (wird nicht gespeichert) */
  error?: string;
  /** E-Mail: bereinigtes Original-HTML (verschlüsselt gespeichert, fileId); abrufbar über /api/messages/:id/html */
  html?: string | null;
  /** Nur in Chorus: angepinnt seit (ms) bzw. als Lesezeichen gemerkt */
  pinnedAt?: number;
  starred?: boolean;
  /** Selbstzerstörende Notiz: wird zu diesem Zeitpunkt (ms) endgültig gelöscht */
  expiresAt?: number | null;
  /** Frühere Fassungen einer bearbeiteten Nachricht (älteste zuerst; ts = wann ersetzt) */
  history?: { text: string; ts: number }[];
  /** Foto/Video/Sprachnachricht zur Einmalansicht (WhatsApp, Signal, Telegram). Chorus behält es wie ein normales Medium,
   *  zeigt aber an, dass es so gesendet wurde. Ohne Anhänge: der Messenger hat den Inhalt nicht mitgeschickt (WhatsApp an verknüpfte Geräte). */
  viewOnce?: boolean;
  /** Umfrage (Telegram, WhatsApp, Signal). text enthält dann „📊 Frage“ für Vorschau, Suche und Push */
  poll?: Poll | null;
}

/** Stimme einer Person: gewählte Optionen (Index). n = Zähler bei Signal (höhere Zahl = neuere Stimme) */
export interface PollVote { id: string; name?: string; fromMe: boolean; options: number[]; n?: number }
export interface Poll {
  question: string;
  options: string[];
  /** mehrere Antworten erlaubt */
  multi: boolean;
  /** Stimmen je Person (WhatsApp, Signal; bei Telegram nur meine eigene) */
  votes: PollVote[];
  /** Telegram: Stimmen je Option und Anzahl Teilnehmer (Telegram verrät nicht, wer wie gestimmt hat) */
  counts?: number[];
  total?: number;
  closed?: boolean;
  quiz?: boolean;
  /** Messenger-intern: WhatsApp messageSecret (Base64) bzw. Telegram-Umfrage-ID */
  ref?: string;
}
export interface NewPoll { question: string; options: string[]; multi: boolean }

/** Ereignisse, die Adapter an die Zentrale melden */
export interface ReceiptBy { id?: string; name?: string; ts?: number; played?: boolean }

export interface AdapterEvents {
  status(s: AccountStatus): void;
  chat(c: Omit<Chat, 'id' | 'accountId' | 'network' | 'unread' | 'pinned' | 'muted'> & { unread?: number }): void;
  /** historic: aus dem Verlauf nachgeladen (keine neue Nachricht, keine Push-Benachrichtigung) */
  message(m: Omit<Message, 'id' | 'chatId' | 'reactions'> & { chatRemoteId: string; reactions?: Reaction[]; historic?: boolean; mentionsMe?: boolean }): void;
  /** by: wer bestätigt hat (Gruppen), wann und ob abgespielt (Sprachnachricht/Video); ohne by zählt die Bestätigung für den Chat */
  messageUpdate(chatRemoteId: string, remoteId: string, patch: Partial<Pick<Message, 'text' | 'edited' | 'deleted' | 'status'>>, by?: ReceiptBy): void;
  reactions(chatRemoteId: string, remoteId: string, reactions: Reaction[]): void;
  /** Umfrage: Stimme einer Person setzen (leere options = zurückgezogen). chatRemoteId '*' = Chat unbekannt */
  pollVote(chatRemoteId: string, remoteId: string, vote: PollVote): void;
  /** Umfrage: Ergebnis/Status ändern (Telegram-Zählung, beendet) */
  pollUpdate(chatRemoteId: string, remoteId: string, patch: Partial<Poll>): void;
  /** Einzelne Reaktion setzen/entfernen (ersetzt vorherige Reaktion desselben Absenders) */
  reactionChange(chatRemoteId: string, remoteId: string, r: Reaction, remove: boolean): void;
  /** Jemand tippt gerade (on) oder hat aufgehört; wird nicht gespeichert, nur live weitergegeben */
  typing(chatRemoteId: string, on: boolean): void;
  /** Im Messenger selbst (Handy, anderes Gerät) gelesen. upToRemoteId: bis zu dieser Nachricht; chatRemoteId '*' = Chat über die Nachricht suchen */
  readElsewhere(chatRemoteId: string, upToRemoteId?: string): void;
  /** Speichert Bytes verschlüsselt und gibt eine fileId zurück */
  storeFile(data: Buffer): string;
  /** Bereits gespeicherte Nachricht nachschlagen */
  getMessage(chatRemoteId: string, remoteId: string): Message | null;
  /** Persistente, verschlüsselte Sitzungsdaten des Adapters */
  saveSession(data: string): void;
  log(msg: string): void;
}

export interface OutgoingFile {
  data: Buffer;
  name: string;
  mime: string;
  voice?: boolean;
  /** Als GIF/Animation senden (WhatsApp gifPlayback, Telegram Animation) */
  gif?: boolean;
  durationSec?: number;
  /** Sprachnachricht: unveränderte Browser-Aufnahme, damit Signal (AAC) nicht aus dem schon verlustbehafteten Opus neu kodiert */
  source?: Buffer;
  /** Bildmaße eines Videos (vom Browser gemessen), damit der Platz im Chat freigehalten wird */
  width?: number;
  height?: number;
}

/** @-Erwähnung in ausgehendem Text: Bereich „@Name“ (JS-Zeichenindizes = UTF-16) und Teilnehmer-ID (wie senderId) */
export interface Mention { start: number; length: number; id: string }

export interface Adapter {
  readonly network: Network;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Eingabe aus dem Einrichtungsassistenten (Telefonnummer, Code …) */
  input(field: string, value: string): Promise<void>;
  sendText(chatRemoteId: string, text: string, replyTo?: string | null, mentions?: Mention[]): Promise<string>;
  sendFile(chatRemoteId: string, file: OutgoingFile, caption?: string, replyTo?: string | null, mentions?: Mention[]): Promise<string>;
  react(chatRemoteId: string, remoteId: string, emoji: string | null): Promise<void>;
  /** Umfrage senden, gibt die Nachrichten-ID zurück */
  sendPoll?(chatRemoteId: string, poll: NewPoll): Promise<string>;
  /** In einer Umfrage abstimmen (options leer = Stimme zurückziehen) */
  vote?(chatRemoteId: string, remoteId: string, options: number[], poll: Poll): Promise<void>;
  /** Erlaubte Reaktionen im Chat (null = beliebige Emojis) */
  allowedReactions?(chatRemoteId: string): Promise<string[] | null>;
  edit(chatRemoteId: string, remoteId: string, text: string): Promise<void>;
  delete(chatRemoteId: string, remoteId: string, forEveryone: boolean): Promise<void>;
  markRead(chatRemoteId: string, remoteId: string): Promise<void>;
  /** Mehrere Nachrichten auf einmal als gelesen melden (Signal: jede Nachricht braucht ihre eigene Bestätigung) */
  markReadMany?(chatRemoteId: string, remoteIds: string[]): Promise<void>;
  loadHistory(chatRemoteId: string, beforeRemoteId?: string | null, limit?: number): Promise<void>;
  /** Lädt einen Anhang nachträglich herunter */
  fetchAttachment(chatRemoteId: string, remoteId: string, index: number, attachment?: Attachment): Promise<Buffer>;
  logout(): Promise<void>;
  /** Profil eines Chats: Nummer, Status, Bild … (so weit der Messenger es hergibt) */
  contactInfo?(chatRemoteId: string, kind: Chat['kind']): Promise<ContactInfo & { avatar?: Buffer | null }>;
  /** E-Mail: Nachricht mit allen Anhängen als eine einzige Mail weiterleiten (statt einer Mail je Datei). Der Text enthält schon den Kopfblock. */
  sendForward?(chatRemoteId: string, f: { text: string; html?: string; files: OutgoingFile[]; subjectPrefix?: string }): Promise<string>;
  /** E-Mail: Signatur des Kontos, die jede Mail anhängt (für die Größenprüfung vor dem Senden) */
  mailSignature?(): string | undefined;
  /** E-Mail: Mails eines Chats auf dem Server archivieren bzw. zurück in den Posteingang */
  archiveChat?(chatRemoteId: string, archived: boolean): Promise<void>;
  /** E-Mail: Mails eines Chats in den Papierkorb */
  deleteChat?(chatRemoteId: string): Promise<void>;
  /** Gruppen: aktuelle Mitglieder (ohne mich), für @-Erwähnungen */
  members?(chatRemoteId: string): Promise<{ id: string; name: string }[]>;
  /** Chatliste neu vom Messenger holen */
  resync?(): Promise<void>;
  /** Neuen Einzelchat beginnen (Telefonnummer, @Benutzername oder E-Mail-Adresse). Fehler mit statusCode: 400 falsche Art, 422 nicht registriert/gefunden, 429 Pause */
  /** Achtung: Ein Fehler mit statusCode 4xx/5xx wird samt message an den Client gereicht. Adapter dürfen deshalb keine Empfängerdaten (Nummer, Adresse) in solche Meldungen schreiben. */
  startDirect?(r: Recipient, opts?: { subject?: string }): Promise<DirectTarget>;
  /** E-Mail: Betreff eines Chats ändern, solange noch keine Mail gesendet wurde (sonst statusCode 409; 409 auch, wenn der Betreff schon einem anderen Chat desselben Gegenübers gehört).
   *  Die remoteId bleibt gleich; Mails zum neuen Betreff ordnet der Adapter weiter diesem Chat zu. */
  retitle?(chatRemoteId: string, subject: string): Promise<DirectTarget>;
}

export type RecipientKind = 'phone' | 'email' | 'username';
/** phone: +Ziffern, email: kleingeschrieben, username: ohne „@“ */
export interface Recipient { kind: RecipientKind; value: string }
/** Ergebnis von startDirect/retitle: der Chat beim Messenger (peer nur bei E-Mail) */
export interface DirectTarget { remoteId: string; title: string; peer?: { id: string; name: string } }
