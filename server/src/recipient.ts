import type { Chat, Network, Recipient, RecipientKind } from './types.js';

/** Empfänger-Prüfung für neue Chats. Reine Funktionen, ohne Netz und Datenbank.
 *  Die Oberfläche (web/src/recipient.ts) spiegelt die Regeln; maßgeblich ist dieses Modul. */

export const MAX_TO = 254;
export const MAX_SUBJECT = 200;

export type RecipientError = 'type' | 'length' | 'control' | 'invalid';
export type ParsedRecipient = ({ ok: true } & Recipient) | { ok: false; code: RecipientError };

const ERROR_TEXT: Record<RecipientError, string> = {
  type: 'Bitte einen Empfänger eingeben.',
  length: 'Der Empfänger ist zu lang.',
  control: 'Der Empfänger enthält unzulässige Zeichen.',
  invalid: 'Bitte eine Telefonnummer mit Ländervorwahl (z. B. +49 170 1234567), eine E-Mail-Adresse oder einen @Benutzernamen eingeben.',
};
export const recipientErrorText = (code: RecipientError) => ERROR_TEXT[code];

/** Landesvorwahl für Nummern mit führender 0: CHORUS_COUNTRY (nur Ziffern, 1 bis 3 Stellen), sonst 49 */
export function defaultCountry(): string {
  const c = (process.env.CHORUS_COUNTRY ?? '').trim().replace(/^\+/, '');
  return /^\d{1,3}$/.test(c) ? c : '49';
}

/** Telefonnummer in das Format +<Ziffern> bringen; null, wenn das nicht geht */
export function normalizePhone(raw: string): string | null {
  let p = raw.replace(/[\s\-/().]/g, '');
  if (p.startsWith('00')) p = '+' + p.slice(2);
  else if (p.startsWith('0')) p = '+' + defaultCountry() + p.slice(1);
  return /^\+\d{7,15}$/.test(p) ? p : null;
}

// Local-Part ohne „|“: der Thread-Schlüssel trennt Adresse und Betreff damit
const EMAIL_LOCAL = /^[^\s@<>,;:"()[\]\\|]{1,64}$/;
const DOMAIN_LABEL = /^(?=.{1,63}$)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
function isEmail(s: string): boolean {
  const at = s.indexOf('@');
  if (at < 1 || at !== s.lastIndexOf('@')) return false;
  const labels = s.slice(at + 1).split('.');
  return EMAIL_LOCAL.test(s.slice(0, at)) && labels.length >= 2 && labels.every((l) => DOMAIN_LABEL.test(l)) && /^[A-Za-z]{2,}$/.test(labels[labels.length - 1]);
}
const USERNAME = /^@([A-Za-z][A-Za-z0-9_]{4,31})$/;

/** Eingabe als Telefonnummer, E-Mail-Adresse oder @Benutzername erkennen. Bei username steht value ohne „@“ */
export function parseRecipient(raw: unknown): ParsedRecipient {
  if (typeof raw !== 'string') return { ok: false, code: 'type' };
  if (raw.length > MAX_TO) return { ok: false, code: 'length' };
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/.test(raw)) return { ok: false, code: 'control' };
  const s = raw.trim();
  if (!s) return { ok: false, code: 'type' };
  if (s.startsWith('@')) {
    const m = USERNAME.exec(s);
    return m ? { ok: true, kind: 'username', value: m[1] } : { ok: false, code: 'invalid' };
  }
  if (s.includes('@')) return isEmail(s) ? { ok: true, kind: 'email', value: s.toLowerCase() } : { ok: false, code: 'invalid' };
  const phone = normalizePhone(s);
  return phone ? { ok: true, kind: 'phone', value: phone } : { ok: false, code: 'invalid' };
}

/** Welche Empfängerarten ein Konto der jeweiligen Art erreicht */
export const KINDS_BY_NETWORK: Record<Network, RecipientKind[]> = {
  whatsapp: ['phone'],
  signal: ['phone'],
  telegram: ['phone', 'username'],
  email: ['email'],
  demo: ['phone', 'email', 'username'],
  notes: [],
};
export const compatible = (network: Network, kind: RecipientKind) => KINDS_BY_NETWORK[network].includes(kind);

/** Empfänger so schreiben, wie ihn parseRecipient wieder einliest */
export const recipientText = (r: Recipient) => (r.kind === 'username' ? '@' + r.value : r.value);

/** Betreff ohne Steuerzeichen (auch Zeilen- und Absatztrenner), Leerraum zusammengezogen, höchstens MAX_SUBJECT Zeichen */
export function cleanSubject(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const s = raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
  // Nach Codepoints kürzen (kein zerschnittenes Surrogatpaar), höchstens MAX_SUBJECT UTF-16-Einheiten
  let out = '';
  for (const ch of s) { if (out.length + ch.length > MAX_SUBJECT) break; out += ch; }
  return out.trim();
}

type ChatLike = Pick<Chat, 'remoteId' | 'info' | 'peer'> & Partial<Pick<Chat, 'network'>>;

/** Volle Nummer eines Einzelchats (+Ziffern) aus Profil, WhatsApp-JID oder Nummer als Chat-ID; sonst null */
export function phoneOfChat(chat: ChatLike): string | null {
  if (chat.info?.phone) {
    const p = normalizePhone(chat.info.phone);
    if (p) return p;
  }
  const wa = /^(\d{7,15})(?::\d+)?@s\.whatsapp\.net$/.exec(chat.remoteId);
  if (wa) return '+' + wa[1];
  return /^\+\d{7,15}$/.test(chat.remoteId) ? chat.remoteId : null;
}

/** E-Mail-Adresse des Gegenübers eines E-Mail-Chats (nur wenn sie als Adresse gültig ist) */
export function emailOfChat(chat: ChatLike): string | null {
  const a = (chat.peer?.id || (chat.remoteId.includes('|') ? chat.remoteId.split('|')[0] : '')).trim();
  const p = parseRecipient(a);
  return p.ok && p.kind === 'email' ? p.value : null;
}

/** @Benutzername (ohne „@“) eines Telegram-Chats. Bei Signal ist info.username der Signal-Name, bei E-Mail die Adresse: die zählen nicht */
export function usernameOfChat(chat: ChatLike): string | null {
  if (chat.network !== 'telegram' && chat.network !== 'demo') return null;
  const u = chat.info?.username;
  if (!u) return null;
  const p = parseRecipient(u.startsWith('@') ? u : '@' + u);
  return p.ok && p.kind === 'username' ? p.value : null;
}
