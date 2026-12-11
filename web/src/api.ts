import { trustStore } from './keys';
import { AI_SERVICE_LABELS } from './aiProviders';
import { T, lang } from './i18n';
export type Network = 'telegram' | 'signal' | 'whatsapp' | 'email' | 'demo' | 'notes';

export interface AccountStatus {
  state: 'disconnected' | 'connecting' | 'need_input' | 'qr' | 'connected' | 'error';
  field?: 'phone' | 'code' | 'password' | 'api';
  qr?: string;
  code?: string;
  message?: string;
  self?: string;
  /** Signal: Spam-Bestätigung (Captcha) nötig, sonst kann Chorus nichts senden */
  challenge?: boolean;
}
export interface Account { id: string; network: Network; label: string; status: AccountStatus; createdAt: number }
export interface Chat {
  id: string; accountId: string; network: Network; remoteId: string; title: string;
  kind: 'direct' | 'group' | 'channel'; lastTs: number; lastText: string; unread: number;
  /** Status der letzten Nachricht, wenn sie von mir ist (Haken in der Chatliste) */
  lastMine?: 'pending' | 'sent' | 'delivered' | 'read' | 'failed' | null; pinned: boolean; muted: boolean;
  aiEnabled?: boolean;
  autopilot?: Autopilot | null;
  translate?: { on: boolean; lang?: string | null; langName?: string | null; out?: boolean; fixed?: boolean } | null;
  link?: string | null;
  /** E-Mail: Gegenüber. Alle Betreffe eines Absenders erscheinen als ein Kontakt */
  peer?: { id: string; name: string } | null;
  sendVia?: string | null;
  /** Halb getippte Nachricht, auf allen Geräten gleich */
  draft?: string | null; draftTs?: number | null;
  avatar?: string | null; customAvatar?: boolean; netTitle?: string; alias?: string | null; archived?: boolean; note?: string | null;
  info?: { phone?: string; username?: string; about?: string; description?: string; members?: number; fetchedAt?: number } | null;
}
/** Mögliches Absenderkonto für einen Kontakt: vorhandener Chat (chatId, title) oder neuer Chat an „to“ */
export interface SenderOption {
  accountId: string; network: Network; chatId?: string; to?: string; title?: string; needsSubject?: boolean; connected: boolean;
}
export interface EmailConfig {
  address: string; name?: string; user?: string; imapHost: string; imapPort?: number; smtpHost: string; smtpPort?: number;
  signature?: string; hideSignatures?: string[]; hideBulk?: boolean; days?: number;
}
export interface Autopilot {
  on: boolean; max: number; used: number; note: string; mark: boolean;
  trigger?: 'me' | 'direct' | 'all'; only?: string[]; rule?: string; style?: 'me' | 'short' | 'creative';
}
export interface Attachment {
  fileId: string | null; name: string; mime: string; size: number;
  kind: 'image' | 'video' | 'audio' | 'voice' | 'file' | 'sticker'; durationSec?: number; width?: number; height?: number;
  /** Animation (GIF): ohne Ton in Schleife abspielen */
  gif?: boolean;
}
export interface GifItem { id: string; title: string; preview: string; width: number; height: number }
export interface GifSettings { enabled: boolean; provider: 'giphy' | 'klipy'; own: boolean; server: boolean }
export interface Reaction { emoji: string; senderId: string; senderName?: string; fromMe: boolean }
export interface Message {
  id: string; chatId: string; remoteId: string; senderId: string; senderName: string; fromMe: boolean; ts: number;
  text: string; replyToRemoteId?: string | null; edited: boolean; deleted: boolean; attachments: Attachment[];
  reactions: Reaction[]; status: 'pending' | 'sent' | 'delivered' | 'read' | 'failed' | 'received'; transcript?: string | null; summary?: string | null;
  /** Nur live bei fehlgeschlagenem Senden: Grund */
  error?: string;
  /** Frühere Fassungen einer bearbeiteten Nachricht (älteste zuerst) */
  history?: { text: string; ts: number }[];
  /** E-Mail: Original-HTML vorhanden */
  html?: string | null;
  translation?: string | null;
  /** Sprache des Texts, wenn translation die deutsche Übersetzung ist (bei eigenen übersetzt gesendeten leer: dann ist translation das Original) */
  translationFrom?: string | null;
  /** Nur in Chorus: angepinnt seit (ms), gemerkt */
  pinnedAt?: number; starred?: boolean;
  /** Selbstzerstörende Notiz: verschwindet zu diesem Zeitpunkt */
  expiresAt?: number | null;
  /** Wurde als Foto/Video zur Einmalansicht gesendet (Chorus behält es). Ohne Anhänge: Inhalt nur auf dem Handy */
  viewOnce?: boolean;
  /** Umfrage (Telegram, WhatsApp, Signal) */
  poll?: Poll | null;
}
export interface PollVote { id: string; name?: string; fromMe: boolean; options: number[] }
export interface Poll {
  question: string; options: string[]; multi: boolean; votes: PollVote[];
  /** Telegram: Stimmen je Antwort und Teilnehmer (ohne Namen) */
  counts?: number[]; total?: number; closed?: boolean; quiz?: boolean;
}
export interface LinkPreview { url: string; title: string | null; description: string | null; image: string | null; site: string | null; author?: string | null; video?: boolean }
export interface PublicProfile {
  id: string; name: string; initialized: boolean; invite: boolean; totp: boolean; avatar: string | null;
  kdf: { alg: string; iterations: number; salt: string } | null;
}
export interface ProfileInfo extends PublicProfile { admin: boolean; createdAt: string; online: boolean }
export interface ServerState {
  version: string; networks: Network[]; profiles: PublicProfile[]; authed: boolean;
  profile: { id: string; name: string; admin: boolean; comfort: boolean; totp: boolean; avatar: string | null } | null;
}
export type HubEvent =
  | { type: 'account'; account: Account }
  | { type: 'account_removed'; id: string }
  | { type: 'chat_removed'; id: string }
  | { type: 'chat'; chat: Chat }
  | { type: 'message'; message: Message; replacedId?: string }
  | { type: 'message_removed'; id: string; chatId: string }
  | { type: 'typing'; chatId: string; on: boolean }
  | { type: 'notify'; chat: Chat; message: Message }
  | { type: 'planned'; items: Planned[] }
  | { type: 'reminder'; item: Planned; chat: Chat | null }
  | { type: 'broadcast'; job: BroadcastJob };

export interface StatsContact { key: string; title: string; avatar: string | null; networks: Network[]; kind: Chat['kind']; sent: number; received: number; chatId: string }
export interface Stats {
  year: number | null; years: number[]; sent: number; received: number; words: number; chats: number; voice: number; photos: number;
  replyMedian: number | null; replyCount: number; theirMedian: number | null;
  top: StatsContact[]; groups: StatsContact[]; networks: { network: Network; count: number }[];
  hours: number[]; weekdays: number[]; busiestDay: { day: string; count: number } | null; emojis: { emoji: string; count: number }[];
}
/** Massen-Nachricht: Fortschritt */
export interface BroadcastJob { id: string; total: number; done: number; failed: number; running: boolean; current?: string | null }

export interface Planned {
  id: string; kind: 'send' | 'remind'; chatId: string; at: number; created: number; text: string;
  replyTo?: string | null; translate?: boolean; messageId?: string | null; note?: string; error?: string;
}
export type MediaKind = 'media' | 'files' | 'voice' | 'links' | 'starred';

export type AiProvider = 'anthropic' | 'openai' | 'openrouter' | 'mistral';
export interface AiSettings {
  provider: AiProvider; hasOpenaiKey: boolean; openaiModel: string; openaiBase: string;
  hasOpenrouterKey: boolean; openrouterModel: string; hasMistralKey: boolean; mistralModel: string;
  model: string; models: { id: string; label: string }[]; hasAnthropicKey: boolean; hasElevenKey: boolean;
  voiceId: string; voiceName: string; quickReplies: boolean; catchUp?: boolean; detectHints?: boolean; features: { text: boolean; transcribe: boolean; voice: boolean };
}
export interface Voice { id: string; name: string; category: string; previewUrl: string | null }

/** Servermeldungen mit Dienstname {0} und Statuscode {1}: eine Übersetzung für alle Dienste */
const AI_TEMPLATES = [
  'Bitte zuerst in den Einstellungen einen {0}-API-Schlüssel eintragen.',
  'Der {0}-API-Schlüssel ist ungültig oder hat keine Berechtigung.',
  'Kein Guthaben bei {0}. Bitte das Konto aufladen.',
  'Zu viele KI-Anfragen oder kein Guthaben bei {0}.',
  'Die Modellliste von {0} wurde nicht gefunden. Bitte die Adresse prüfen.',
  '{0} hat die Anfrage abgelehnt ({1}).',
  '{0} meldet einen Fehler ({1}).',
  '{0} ist gerade nicht erreichbar.',
  '{0} ist nicht erreichbar.',
  '{0} hat eine unlesbare Antwort geliefert.',
  '{0} hat eine zu große Antwort geliefert.',
];
/** {0} = Dienstname aus aiProviders.ts; bei „ist nicht erreichbar.“ (eigene Adresse) = Adresse ohne Leerzeichen */
const AI_PATTERNS: [RegExp, string][] = AI_TEMPLATES.map((tpl) => {
  const who = tpl.startsWith('{0} ist nicht erreichbar') ? '(\\S+)' : `(${AI_SERVICE_LABELS.join('|')})`;
  return [new RegExp('^' + tpl.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace('{0}', who).replace('{1}', '(\\d+)') + '$'), tpl];
});

/** Fehlermeldungen des Servers sind Deutsch: übersetzen, bei „Text: Detail“ zumindest den Anfang */
export function serverText(m: string): string {
  const full = T(m);
  if (full !== m) return full;
  // Meldungen mit Dienstname und Statuscode: Muster mit {0} (Dienst) und {1} (Status), eine Übersetzung für alle Dienste
  for (const [re, tpl] of AI_PATTERNS) {
    const x = re.exec(m);
    if (x && T(tpl) !== tpl) return T(tpl, x[1], x[2]);
  }
  const i = m.indexOf(': ');
  return i > 0 ? `${T(m.slice(0, i))}: ${m.slice(i + 2)}` : m;
}
export interface WatchSettings { replies: string[]; mail: boolean; preview: boolean }
export interface WatchState { settings: WatchSettings; devices: { id: string; name: string; createdAt: number; lastUsed: number }[] }
export class ApiError extends Error { constructor(public status: number, msg: string, public data: any = null) { super(msg); } }

export interface Receipt { who: string; name: string | null; deliveredAt: number | null; readAt: number | null; playedAt: number | null }

/** Zeitlimit-Signal; `AbortSignal.timeout` fehlt vor Safari/iOS 16, dann Ersatz über AbortController (Name 'AbortError'). */
function timeoutSignal(ms: number): { signal: AbortSignal; clear: () => void } {
  if (typeof AbortSignal.timeout === 'function') return { signal: AbortSignal.timeout(ms), clear: () => {} };
  const c = new AbortController();
  const id = setTimeout(() => c.abort(), ms);
  return { signal: c.signal, clear: () => clearTimeout(id) };
}

async function req<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const r = await fetch(url, {
    method,
    headers: { 'x-chorus-lang': lang, ...(body !== undefined && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    credentials: 'same-origin',
    signal,
  });
  const data = r.headers.get('content-type')?.includes('json') ? await r.json() : null;
  if (!r.ok) {
    if (r.status === 401 && !url.startsWith('/api/vault')) window.dispatchEvent(new Event('inbox:unauthorized'));
    // Fastify-Rahmenfehler liefern error: "Bad Request" und den eigentlichen Grund in message
    // Fastify-Standardformat {statusCode, error: "Conflict", message: "<deutscher Text>"}: immer message nehmen
    // (deckt 409, 422, 429, 502 ab). Der eigene Fehlerhandler liefert nur {error} und bleibt unverändert.
    const fastify = typeof data?.statusCode === 'number' && !!data?.message;
    const generic = fastify || !data?.error || /^(Bad Request|Not Found|Internal Server Error|Payload Too Large)$/i.test(data.error);
    throw new ApiError(r.status, serverText((generic && data?.message) || data?.error || `${r.status} ${r.statusText}`.trim()), data);
  }
  return data as T;
}

/** Sitzung oder Profil wechselt: Zwischenspeicher (z. B. KI-Einstellungen) verwerfen */
const sessionChanged = () => { if (typeof window !== 'undefined') window.dispatchEvent(new Event('inbox:session')); };

export const api = {
  state: () => req<ServerState>('GET', '/api/state'),
  setup: (b: { profileId?: string; name?: string; invite?: string; salt: string; key: string }) => req<{ recoveryCode: string; profileId: string }>('POST', '/api/vault/setup', b).then((r) => { sessionChanged(); return r; }),
  unlock: (profileId: string, key: string, code?: string, remember?: boolean) => req<{ ok: true; trust?: string }>('POST', '/api/vault/unlock', { profileId, key, code, remember, trust: trustStore.get(profileId) }).then((r) => { sessionChanged(); return r; }),
  profiles: () => req<ProfileInfo[]>('GET', '/api/profiles'),
  createProfile: (name: string) => req<{ profile: PublicProfile; invite: string }>('POST', '/api/profiles', { name }),
  newInvite: (id: string) => req<{ invite: string }>('POST', `/api/profiles/${id}/invite`),
  renameProfile: (id: string, name: string) => req<PublicProfile>('PATCH', `/api/profiles/${id}`, { name }),
  deleteProfile: (id: string) => req('DELETE', `/api/profiles/${id}`),
  setAvatar: (id: string, jpeg: Blob) => { const f = new FormData(); f.append('file', jpeg, 'avatar.jpg'); return req<PublicProfile>('PUT', `/api/profiles/${id}/avatar`, f); },
  gifSettings: () => req<GifSettings>('GET', '/api/gifs/settings'),
  setGifSettings: (p: { provider: string; key: string | null }) => req<GifSettings>('PUT', '/api/gifs/settings', p),
  gifs: (q: string, page: number) => req<{ items: GifItem[]; next: number | null }>('GET', `/api/gifs?q=${enc(q)}&page=${page}`),
  sendGif: (chatId: string, gif: string, replyTo?: string | null) => req<{ ok: true }>('POST', `/api/chats/${enc(chatId)}/gif`, { gif, replyTo: replyTo ?? null }),
  storage: () => req<StorageSettings>('GET', '/api/storage'),
  setStorage: (patch: { immich?: Record<string, unknown>; nextcloud?: Record<string, unknown> }) => req<StorageSettings>('PUT', '/api/storage', patch),
  testStorage: (target: StorageTarget) => req<{ message: string }>('POST', '/api/storage/test', { target }),
  saveTo: (m: Message, i: number, target: StorageTarget, opt: { folder?: string; name?: string } = {}) => req<{ message: string }>('POST', '/api/storage/save', { message: m.id, index: i, target, ...opt }),
  immichAssets: (o: { page?: number; album?: string; q?: string }) => req<{ items: ImmichAsset[]; next: number | null }>('GET', `/api/storage/immich/assets?page=${o.page ?? 1}${o.album ? `&album=${enc(o.album)}` : ''}${o.q ? `&q=${enc(o.q)}` : ''}`),
  immichAlbums: () => req<ImmichAlbum[]>('GET', '/api/storage/immich/albums'),
  immichThumb: (id: string) => `/api/storage/immich/assets/${enc(id)}/thumb`,
  async immichFile(a: ImmichAsset): Promise<File> {
    const r = await fetch(`/api/storage/immich/assets/${enc(a.id)}/send`, { credentials: 'same-origin' });
    if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as any).error ?? T('Fehler {0}', r.status));
    const cd = r.headers.get('Content-Disposition') ?? '';
    const m = cd.match(/filename\*=UTF-8''([^;]+)/i);
    return new File([await r.blob()], m ? decodeURIComponent(m[1]) : a.name || 'Foto', { type: r.headers.get('X-File-Mime') || 'application/octet-stream' });
  },
  ncList: (path: string) => req<NcListing>('GET', `/api/storage/nextcloud/list?path=${enc(path)}`),
  ncMkdir: (path: string) => req<{ path: string }>('POST', '/api/storage/nextcloud/mkdir', { path }),
  async ncFile(path: string): Promise<File> {
    const r = await fetch(`/api/storage/nextcloud/file?path=${enc(path)}`, { credentials: 'same-origin' });
    if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as any).error ?? T('Fehler {0}', r.status));
    return new File([await r.blob()], path.split('/').pop() || 'Datei', { type: r.headers.get('X-File-Mime') || 'application/octet-stream' });
  },
  media: () => req<{ autoSave: boolean }>('GET', '/api/media'),
  setMedia: (autoSave: boolean) => req<{ autoSave: boolean }>('PUT', '/api/media', { autoSave }),
  keepDeleted: () => req<{ on: boolean }>('GET', '/api/keep-deleted'),
  setKeepDeleted: (on: boolean) => req<{ on: boolean }>('PUT', '/api/keep-deleted', { on }),
  removeAvatar: (id: string) => req<PublicProfile>('DELETE', `/api/profiles/${id}/avatar`),
  totpSetup: () => req<{ secret: string; uri: string }>('POST', '/api/2fa/setup'),
  totpEnable: (code: string) => req<{ ok: true; trust?: string }>('POST', '/api/2fa/enable', { code }),
  totpDisable: (code: string) => req<{ ok: true }>('POST', '/api/2fa/disable', { code }),
  recover: (profileId: string, code: string, salt: string, key: string) => req('POST', '/api/vault/recover', { profileId, code, salt, key }).then((r) => { sessionChanged(); return r; }),
  changePassword: (salt: string, key: string, oldKey: string) => req('POST', '/api/vault/password', { salt, key, oldKey }),
  setComfort: (on: boolean) => req<{ comfort: boolean }>('POST', '/api/vault/comfort', { on }),
  logout: () => req('POST', '/api/logout').finally(sessionChanged),

  accounts: () => req<Account[]>('GET', '/api/accounts'),
  addAccount: (network: Network, label: string, config: Record<string, unknown>) => req<Account>('POST', '/api/accounts', { network, label, config }),
  removeAccount: (id: string) => req('DELETE', `/api/accounts/${id}`),
  emailConfig: (id: string) => req<EmailConfig>('GET', `/api/accounts/${id}/config`),
  setEmailConfig: (id: string, cfg: Partial<EmailConfig> & { password?: string }) => req('PATCH', `/api/accounts/${id}/config`, cfg),
  restartAccount: (id: string) => req('POST', `/api/accounts/${id}/restart`),
  input: (id: string, field: string, value: string) => req('POST', `/api/accounts/${id}/input`, { field, value }),

  chats: () => req<Chat[]>('GET', '/api/chats'),
  allowedReactions: (chatId: string) => req<{ allowed: string[] | null }>('GET', `/api/chats/${enc(chatId)}/reactions`),
  deleteChat: (id: string) => req('DELETE', `/api/chats/${enc(id)}`),
  patchChat: (id: string, patch: Partial<Pick<Chat, 'pinned' | 'muted' | 'archived' | 'alias' | 'note'>>) => req<Chat>('PATCH', `/api/chats/${enc(id)}`, patch),
  markUnread: (id: string) => req<Chat>('POST', `/api/chats/${enc(id)}/unread`),
  /** Profilbilder der Absender in einer Gruppe (senderId → Bild-URL); pending: weitere werden gerade geholt */
  members: (id: string) => req<{ id: string; name: string }[]>('GET', `/api/chats/${enc(id)}/members`),
  senderAvatars: (id: string) => req<{ avatars: Record<string, string>; pending: boolean }>('GET', `/api/chats/${enc(id)}/sender-avatars`),
  refreshContact: (id: string) => req<Chat>('POST', `/api/chats/${enc(id)}/contact`),
  adminStatus: () => req<{
    version: string; node: string; uptimeSec: number; memMB: number; hostMemMB: number; hostFreeMB: number; load: number; cpus: number;
    disk: { freeGB: number; totalGB: number } | null; ffmpeg: boolean; logs: { t: number; level: number; msg: string }[];
    profiles: { name: string; unlocked: boolean; comfort: boolean; accounts: { network: Network; state: string }[] }[];
  }>('GET', '/api/admin/status'),
  adminRestart: () => req('POST', '/api/admin/restart'),
  reconnect: () => req('POST', '/api/reconnect'),
  refreshContacts: () => req('POST', '/api/contacts/refresh'),
  push: () => req<{ key: string; preview: boolean; devices: number }>('GET', '/api/push'),
  watch: () => req<WatchState>('GET', '/api/watch'),
  watchSettings: (b: WatchSettings) => req<WatchState>('PUT', '/api/watch/settings', b),
  watchLink: (code: string, name: string) => req<WatchState>('POST', '/api/watch/link', { code, name }),
  watchRemove: (id: string) => req<WatchState>('DELETE', `/api/watch/devices/${encodeURIComponent(id)}`),
  pushSubscribe: (s: PushSubscription, replaces?: string) => req('POST', '/api/push/subscribe', { subscription: s.toJSON(), replaces }),
  pushUnsubscribe: (endpoint: string) => req('POST', '/api/push/unsubscribe', { endpoint }),
  pushTest: (endpoint: string) => req('POST', '/api/push/test', { endpoint }),
  setPushPreview: (preview: boolean) => req('PUT', '/api/push', { preview }),
  sync: () => req<Chat[]>('POST', '/api/sync'),
  setChatAvatar: (id: string, jpeg: Blob) => { const f = new FormData(); f.append('file', jpeg, 'avatar.jpg'); return req<Chat>('PUT', `/api/chats/${enc(id)}/avatar`, f); },
  removeChatAvatar: (id: string) => req<Chat>('DELETE', `/api/chats/${enc(id)}/avatar`),
  markRead: (id: string) => req('POST', `/api/chats/${enc(id)}/read`),
  messages: (id: string, before?: number) => req<Message[]>('GET', `/api/chats/${enc(id)}/messages${before ? `?before=${before}` : ''}`),
  history: (id: string) => req('POST', `/api/chats/${enc(id)}/history`),
  send: (id: string, text: string, replyTo?: string | null, translate?: boolean) => req('POST', `/api/chats/${enc(id)}/send`, { text, replyTo, translate }),
  translate: (id: string, on: boolean, out?: boolean, lang?: { lang: string | null; langName?: string | null }) => req<Chat>('PUT', `/api/chats/${enc(id)}/translate`, { on, out, ...(lang ?? {}) }),
  translateGuess: (id: string) => req<{ guess: { lang: string; langName: string } | null }>('GET', `/api/chats/${enc(id)}/translate`),
  planned: () => req<Planned[]>('GET', '/api/planned'),
  plan: (p: Partial<Planned> & { kind: Planned['kind']; chatId: string; at: number }) => req<Planned>('POST', '/api/planned', p),
  replan: (id: string, patch: { at?: number; text?: string }) => req<Planned>('PATCH', `/api/planned/${enc(id)}`, patch),
  unplan: (id: string) => req('DELETE', `/api/planned/${enc(id)}`),
  planNow: (id: string) => req('POST', `/api/planned/${enc(id)}/now`, {}),
  gallery: (kind: MediaKind, chats?: string[], before?: number) => req<Message[]>('GET', `/api/gallery?kind=${kind}${chats ? `&chats=${chats.map(enc).join(',')}` : ''}${before ? `&before=${before}` : ''}`),
  aiSearch: (question: string) => req<{ answer: string; messages: Message[]; terms: string[]; scope: 'all' | 'ai' }>('POST', '/api/search/ai', { question }),
  aiSearchScope: () => req<{ all: boolean }>('GET', '/api/search/ai'),
  setAiSearchScope: (all: boolean) => req<{ all: boolean }>('PUT', '/api/search/ai', { all }),
  links: (id: string) => req<{ linked: Chat[]; suggestions: Chat[] }>('GET', `/api/chats/${enc(id)}/link`),
  link: (id: string, other: string) => req<Chat[]>('POST', `/api/chats/${enc(id)}/link`, { other }),
  unlink: (id: string) => req('DELETE', `/api/chats/${enc(id)}/link`),
  setVia: (id: string, via: string | null) => req<Chat[]>('PUT', `/api/chats/${enc(id)}/via`, { via }),
  upload: (id: string, file: Blob, name: string, opts: { caption?: string; width?: number; height?: number; translate?: boolean; replyTo?: string | null; voice?: boolean; duration?: number; video?: { start: number; end: number; crop?: { x: number; y: number; w: number; h: number } }; onProgress?: (p: number) => void } = {}) => {
    const fd = new FormData();
    if (opts.caption) fd.append('caption', opts.caption);
    if (opts.translate) fd.append('translate', '1');
    if (opts.width && opts.height) { fd.append('width', String(opts.width)); fd.append('height', String(opts.height)); }
    if (opts.replyTo) fd.append('replyTo', opts.replyTo);
    if (opts.voice) fd.append('voice', '1');
    if (opts.duration) fd.append('duration', String(opts.duration));
    if (opts.video) fd.append('video', JSON.stringify(opts.video));
    fd.append('file', file, name); // Datei zuletzt, damit die Felder vorher gelesen werden
    if (!opts.onProgress) return req('POST', `/api/chats/${enc(id)}/upload`, fd);
    // Mit Fortschritt: fetch kann das beim Hochladen nicht, daher XHR
    const url = `/api/chats/${enc(id)}/upload`, onProgress = opts.onProgress;
    return new Promise<unknown>((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('POST', url);
      x.withCredentials = true;
      x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      x.upload.onload = () => onProgress(1);
      x.onerror = () => reject(new ApiError(0, T('Keine Verbindung zum Server')));
      x.onload = () => {
        let data: any = null;
        try { data = JSON.parse(x.responseText); } catch { /* keine JSON-Antwort */ }
        if (x.status >= 200 && x.status < 300) return resolve(data);
        if (x.status === 401) window.dispatchEvent(new Event('inbox:unauthorized'));
        reject(new ApiError(x.status, data?.error ?? x.statusText, data));
      };
      x.send(fd);
    });
  },
  vote: (msgId: string, options: number[]) => req('POST', `/api/messages/${enc(msgId)}/vote`, { options }),
  sendPoll: (chatId: string, poll: { question: string; options: string[]; multi: boolean }) => req<Message>('POST', `/api/chats/${enc(chatId)}/poll`, poll),
  react: (msgId: string, emoji: string | null) => req('POST', `/api/messages/${enc(msgId)}/react`, { emoji }),
  // Mit Zeitlimit (große Anhänge über SMTP brauchen Zeit). Bei Abbruch bleibt offen, ob die Nachricht ankam: kein Retry.
  forward: (msgId: string, chatIds: string[]) => {
    const t = timeoutSignal(60_000);
    return req<{ ok: boolean; count: number }>('POST', `/api/messages/${enc(msgId)}/forward`, { chatIds }, t.signal).catch((e) => {
      // Zeitlimit oder 504 vom Gateway/Proxy: Ausgang offen, kein Retry
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || (e instanceof ApiError && e.status === 504)) throw new ApiError(504, T('Keine Antwort vom Server. Bitte im Zielchat prüfen, ob die Nachricht angekommen ist.'));
      // 502: Die Servermeldung enthält Dateiname und Fehlertext und ist nicht übersetzbar
      if (e instanceof ApiError && e.status === 502) throw new ApiError(502, T('Ein Anhang konnte nicht geladen werden. Bitte in den Zielchats prüfen, ob schon etwas angekommen ist.'), e.data);
      throw e;
    }).finally(t.clear);
  },
  edit: (msgId: string, text: string) => req('PATCH', `/api/messages/${enc(msgId)}`, { text }),
  mark: (msgId: string, patch: { pinned?: boolean; starred?: boolean }) => req<Message>('POST', `/api/messages/${enc(msgId)}/mark`, patch),
  pinned: (chats: string[]) => req<Message[]>('GET', `/api/pinned?chats=${chats.map(enc).join(',')}`),
  saveDraft: (chatId: string, text: string, ts: number) => req('PUT', `/api/chats/${enc(chatId)}/draft`, { text, ts }),
  linkPreview: (url: string) => req<LinkPreview>('GET', `/api/linkpreview?url=${enc(url)}`),
  retry: (msgId: string) => req('POST', `/api/messages/${enc(msgId)}/retry`),
  /** Zustell-/Lesebestätigungen einer eigenen Nachricht, je Person (who '' = Messenger nennt keine Person) */
  receipts: (msgId: string) => req<{ status: Message['status']; ts: number; receipts: Receipt[] }>('GET', `/api/messages/${enc(msgId)}/receipts`),
  discard: (msgId: string) => req('DELETE', `/api/messages/${enc(msgId)}/discard`),
  remove: (msgId: string, everyone: boolean) => req('DELETE', `/api/messages/${enc(msgId)}${everyone ? '?everyone=1' : ''}`),
  searchChats: (q: string) => req<Chat[]>('GET', `/api/chats/search?q=${encodeURIComponent(q)}`),
  notes: () => req<{ ttl: number }>('GET', '/api/notes'),
  setNotes: (ttl: number) => req<{ ttl: number }>('PUT', '/api/notes', { ttl }),
  broadcast: (chatIds: string[], text: string) => req<BroadcastJob>('POST', '/api/broadcast', { chatIds, text }),
  broadcastJob: () => req<BroadcastJob | null>('GET', '/api/broadcast'),
  stats: (year: number | 'all') => req<Stats>('GET', `/api/stats?year=${year}&tz=${new Date().getTimezoneOffset()}`),
  startChat: (accountId: string, to: string, subject?: string) => {
    const t = timeoutSignal(20_000);
    return req<Chat>('POST', `/api/accounts/${enc(accountId)}/start-chat`, { to, ...(subject !== undefined ? { subject } : {}) }, t.signal).catch((e) => {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || (e instanceof ApiError && e.status === 504)) throw new ApiError(504, T('Keine Antwort vom Server. Bitte noch einmal versuchen.'));
      throw e;
    }).finally(t.clear);
  },
  senders: (chatId: string) => req<{ options: SenderOption[]; subject: string }>('GET', `/api/chats/${enc(chatId)}/senders`),
  sendFrom: (chatId: string, accountId: string, subject?: string) => req<Chat[]>('POST', `/api/chats/${enc(chatId)}/send-from`, { accountId, ...(subject !== undefined ? { subject } : {}) }),
  // Mit Zeitlimit: sonst bliebe die Sperre gegen Senden bei ausbleibender Antwort für immer. Ein später erfolgreicher
  // Server-Rename ist unschädlich (die Chat-ID bleibt, der neue Titel kommt per chat-Ereignis).
  setSubject: (chatId: string, subject: string) => {
    const t = timeoutSignal(20_000);
    return req<Chat>('PUT', `/api/chats/${enc(chatId)}/subject`, { subject }, t.signal).catch((e) => {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new ApiError(504, T('Keine Antwort vom Server. Bitte noch einmal versuchen.'));
      throw e;
    }).finally(t.clear);
  },
  search: (q: string, chats?: string[], opts?: { unread?: boolean; accounts?: string[] }) => req<Message[]>('GET', `/api/search?q=${encodeURIComponent(q)}${chats ? `&chats=${chats.map(enc).join(',')}` : ''}${opts?.unread ? '&unread=1' : ''}${opts?.accounts?.length ? `&accounts=${opts.accounts.map(enc).join(',')}` : ''}`),

  ai: {
    settings: () => req<AiSettings>('GET', '/api/ai/settings'),
    save: (patch: Record<string, string | null>) => {
      const t = timeoutSignal(30_000);
      return req<AiSettings>('PUT', '/api/ai/settings', patch, t.signal).catch((e) => {
        if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new ApiError(504, T('Keine Antwort vom Server. Bitte noch einmal versuchen.'));
        throw e;
      }).finally(t.clear);
    },
    voices: () => req<Voice[]>('GET', '/api/ai/voices'),
    models: (provider: Exclude<AiProvider, 'anthropic'>) => req<string[]>('GET', `/api/ai/models/${provider}`),
    setChat: (id: string, on: boolean) => req<Chat>('POST', `/api/chats/${enc(id)}/ai`, { on }),
    summary: (id: string) => req<{ text: string }>('POST', `/api/chats/${enc(id)}/ai/summary`, {}),
    quick: (id: string) => req<{ key: string | null; suggestions: string[] }>('POST', `/api/chats/${enc(id)}/ai/quick`, {}),
    suggest: (id: string, hint?: string) => req<{ suggestions: string[] }>('POST', `/api/chats/${enc(id)}/ai/suggest`, { hint }),
    voice: (id: string, text: string, replyTo?: string | null) => req<{ ok: true }>('POST', `/api/chats/${enc(id)}/ai/voice`, { text, replyTo }),
    preview: (id: string, text: string) => req<{ audio: string; mime: string }>('POST', `/api/chats/${enc(id)}/ai/voice`, { text, preview: true }),
    autopilot: (id: string, patch: Partial<Autopilot> & { reset?: boolean }) => req<Chat>('PUT', `/api/chats/${enc(id)}/autopilot`, patch),
    participants: (id: string) => req<{ id: string; name: string }[]>('GET', `/api/chats/${enc(id)}/participants`),
    compose: (id: string, instruction: string, mode: 'text' | 'voice') => req<{ text: string }>('POST', `/api/chats/${enc(id)}/ai/compose`, { instruction, mode }),
    dictate: (audio: Blob) => { const fd = new FormData(); fd.append('file', audio, 'auftrag.' + (audio.type.includes('mp4') ? 'm4a' : audio.type.includes('ogg') ? 'ogg' : 'webm')); return req<{ text: string }>('POST', '/api/ai/dictate', fd); },
    transcribe: (msgId: string) => req<Message>('POST', `/api/messages/${enc(msgId)}/transcribe`, {}),
    catchUp: (id: string, unread: number) => req<{ text: string }>('POST', `/api/chats/${enc(id)}/ai/catchup`, { unread }),
    voiceSummary: (msgId: string) => req<Message>('POST', `/api/messages/${enc(msgId)}/ai/voice-summary`, {}),
    extract: (msgId: string) => req<Extracted>('POST', `/api/messages/${enc(msgId)}/ai/extract`, {}),
    translateOne: (msgId: string) => req<{ message: Message; already: boolean }>('POST', `/api/messages/${enc(msgId)}/translate`, {}),
  },
};

export const enc = encodeURIComponent;

export interface CalEvent { title: string; start: string; end: string; allDay: boolean; location: string; note?: string }
export interface Extracted { events: CalEvent[]; tasks: { title: string; due: string }[]; shopping: { name: string; spec: string }[] }
export interface DavPublic { url: string; user: string; hasPass: boolean; enabled: boolean; contacts: boolean }
export interface OrganizeSettings {
  nextcloud: boolean; calendar: string; calendarName: string; tasks: string; tasksName: string;
  contacts: string; contactsName: string; contactsAt: number; contactsCount: number;
  icloud: DavPublic & { mail: string | null };
  caldav: DavPublic;
  bring: { email: string; hasPass: boolean; list: string; listName: string; enabled: boolean };
}
export const organize = {
  get: () => req<OrganizeSettings>('GET', '/api/organize'),
  set: (patch: Record<string, unknown>) => req<OrganizeSettings>('PUT', '/api/organize', patch),
  calendars: () => req<{ href: string; name: string; events: boolean; tasks: boolean; source: string }[]>('GET', '/api/organize/calendars'),
  setDav: (slot: 'icloud' | 'caldav', b: { url?: string; user: string; pass: string } | { off: true }) => req<OrganizeSettings>('PUT', `/api/organize/dav/${slot}`, b),
  icloudMail: (on: boolean, address?: string) => req<OrganizeSettings>('PUT', '/api/organize/icloud/mail', { on, address }),
  bringLists: () => req<{ id: string; name: string }[]>('GET', '/api/organize/bring/lists'),
  addressBooks: () => req<{ href: string; name: string; source: string }[]>('GET', '/api/organize/addressbooks'),
  syncContacts: () => req<{ message: string; settings: OrganizeSettings }>('POST', '/api/organize/contacts/sync'),
  event: (e: CalEvent) => req<{ message: string }>('POST', '/api/organize/event', e),
  ics: (e: CalEvent) => req<{ ics: string }>('POST', '/api/organize/ics', e),
  task: (t: { title: string; due: string; note?: string; messageId?: string; chatId?: string }) => req<{ message: string; at?: number }>('POST', '/api/organize/task', t),
  bring: (items: { name: string; spec: string }[]) => req<{ message: string }>('POST', '/api/organize/bring', { items }),
};
export type StorageTarget = 'immich' | 'nextcloud';
export interface StorageSettings {
  immich: { enabled: boolean; url: string; hasKey: boolean };
  nextcloud: { enabled: boolean; url: string; user: string; hasPass: boolean; folder: string };
}
export interface ImmichAsset { id: string; video: boolean; name: string; taken: number; duration: string }
export interface ImmichAlbum { id: string; name: string; count: number; cover: string | null; updated: number }
export interface NcListing { path: string; folders: string[]; files: { name: string; size: number; mime: string; modified: number }[] }
export const mailHtmlUrl = (m: Message) => `/api/mailhtml?m=${enc(m.id)}`;
export const attachmentUrl = (m: Message, i: number, download = false) => `/api/attachment?m=${enc(m.id)}&i=${i}${download ? '&download=1' : ''}`;
/** Kleine Vorschau (max. 720 px) für die Chat-Ansicht; GIFs und Sticker bleiben im Original (Animation) */
export const thumbUrl = (m: Message, i: number) => {
  const a = m.attachments[i];
  if (!a || a.kind === 'sticker' || /gif/i.test(a.mime)) return attachmentUrl(m, i);
  return `${attachmentUrl(m, i)}&thumb=1`;
};

/** WebSocket mit automatischem Wiederverbinden */
export function connectEvents(onEvent: (e: HubEvent) => void, onStatus: (online: boolean) => void, onUnauthorized: () => void, onReconnect?: () => void) {
  let ws: WebSocket | null = null;
  let closed = false;
  let delay = 1000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let opened = false;
  let hiddenAt = 0;
  let lastIn = Date.now();
  const open = () => {
    lastIn = Date.now();
    if (timer) { clearTimeout(timer); timer = null; }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const sock = new WebSocket(`${proto}://${location.host}/api/ws`);
    ws = sock;
    sock.onopen = () => {
      delay = 1000; onStatus(true); sendVisibility();
      // Nach einer Unterbrechung verpasste Nachrichten nachholen
      if (opened) onReconnect?.();
      opened = true;
    };
    sock.onmessage = (m) => {
      lastIn = Date.now();
      try {
        const e = JSON.parse(m.data);
        if (e?.type === 'hb') return;
        // Server fragt vor dem Auslassen einer Push-Nachricht nach, ob die App wirklich offen ist. Eine eingefrorene App antwortet nicht.
        // Nur bestätigen, wenn man die App wirklich vor sich hat: Ein Browser-Tab gilt auch als „sichtbar“, wenn sein Fenster
        // hinter anderen liegt. Dann ging dort keine Mitteilung raus und die Nachricht kam auf diesem Gerät nirgends an.
        if (e?.type === 'visCheck') { if (document.visibilityState === 'visible' && document.hasFocus()) sock.send(JSON.stringify({ type: 'visAck', n: e.n })); return; }
        onEvent(e);
      } catch { /* ignore */ }
    };
    sock.onclose = (e) => {
      if (ws !== sock) return; // schon durch eine neue Verbindung ersetzt
      onStatus(false);
      if (closed) return;
      // Sitzung weg (z. B. Server neu gestartet): neu anmelden lassen. Klappt das, ersetzt die App diese Verbindung;
      // sonst nach einer Pause weiter versuchen, damit die App nicht still ohne Live-Nachrichten bleibt
      if (e.code === 4401) { onUnauthorized(); delay = Math.max(delay, 5000); }
      timer = setTimeout(open, delay);
      delay = Math.min(delay * 2, 15000);
    };
  };
  // Zurück aus dem Hintergrund: iOS hält die Verbindung eingefroren und meldet oft nicht, dass sie tot ist.
  // Deshalb nach einer Pause sofort neu verbinden; das holt auch alles nach, was in der Zwischenzeit kam.
  const wake = () => {
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    if (closed) return;
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    if (!ws || ws.readyState > 1 || away > 3000) {
      const old = ws; ws = null;
      if (old) { old.onclose = null; old.onmessage = null; try { old.close(); } catch { /* egal */ } }
      delay = 1000;
      open();
    }
  };
  // Dem Server sagen, ob die App gerade sichtbar ist: dann kommt keine Push-Benachrichtigung
  // Mit dem eigenen Push-Abo, damit der Server nur diesem Gerät die Push-Nachricht spart und die anderen sie trotzdem bekommen
  let endpoint: string | undefined;
  const loadEndpoint = () => navigator.serviceWorker?.ready.then((r) => r.pushManager?.getSubscription()).then((s) => { endpoint = s?.endpoint; }).catch(() => {});
  void loadEndpoint();
  const sendVisibility = () => { if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'visibility', visible: document.visibilityState === 'visible', endpoint })); };
  const onVis = () => { sendVisibility(); wake(); if (document.visibilityState === 'visible') void loadEndpoint().then(sendVisibility); };
  // Solange die App offen ist, regelmäßig „sichtbar“ melden; bleibt das aus (App eingefroren), schickt der Server wieder Push
  // Der Server antwortet auf jede Meldung. Kommt 50 s lang nichts, ist die Verbindung still tot (iOS, WLAN ↔ Mobilfunk):
  // neu verbinden. Vorher kamen dann in der offenen App keine Nachrichten und Hinweise mehr, bis man sie neu öffnete.
  const beat = setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (ws && ws.readyState <= 1 && Date.now() - lastIn > 50_000) { hiddenAt = Date.now() - 10_000; wake(); return; }
    void loadEndpoint().then(sendVisibility);
  }, 20_000);
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('pagehide', sendVisibility);
  window.addEventListener('pageshow', wake);
  window.addEventListener('online', wake);
  open();
  return () => {
    closed = true; if (timer) clearTimeout(timer); clearInterval(beat);
    document.removeEventListener('visibilitychange', onVis); window.removeEventListener('pagehide', sendVisibility);
    window.removeEventListener('pageshow', wake); window.removeEventListener('online', wake); ws?.close();
  };
}
