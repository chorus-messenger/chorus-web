import type { Network } from './api';

/** Empfänger-Erkennung für „Neuer Empfänger“. Muss zu server/src/recipient.ts passen; maßgeblich ist der Server. */

export type RecipientKind = 'phone' | 'email' | 'username';
const MAX_TO = 254;
// Steuerzeichen und unsichtbare Zeichen (wie auf dem Server)
const BAD = new RegExp('[\\x00-\\x1f\\x7f-\\x9f\\u2028\\u2029\\u00ad\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff]');

const EMAIL_LOCAL = /^[^\s@<>,;:"()[\]\\|]{1,64}$/;
const DOMAIN_LABEL = /^(?=.{1,63}$)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
function isEmail(s: string): boolean {
  const at = s.indexOf('@');
  if (at < 1 || at !== s.lastIndexOf('@')) return false;
  const labels = s.slice(at + 1).split('.');
  return EMAIL_LOCAL.test(s.slice(0, at)) && labels.length >= 2 && labels.every((l) => DOMAIN_LABEL.test(l)) && /^[A-Za-z]{2,}$/.test(labels[labels.length - 1]);
}
/** Hier ist die Vorwahl für „0170 …“ fest +49 und beeinflusst nur die Erkennung (ob es eine Nummer sein kann).
 *  Die tatsächliche Vorwahl (CHORUS_COUNTRY) setzt der Server; er bleibt maßgeblich. */
function isPhone(s: string): boolean {
  let p = s.replace(/[\s\-/().]/g, '');
  if (p.startsWith('00')) p = '+' + p.slice(2);
  else if (p.startsWith('0')) p = '+49' + p.slice(1);
  return /^\+\d{7,15}$/.test(p);
}

/** Art der Eingabe oder null, wenn sie (noch) nichts Gültiges ist. Der Server entscheidet endgültig. */
export function recipientKind(raw: string): RecipientKind | null {
  if (raw.length > MAX_TO || BAD.test(raw)) return null;
  const s = raw.trim();
  if (!s) return null;
  if (s.startsWith('@')) return /^@[A-Za-z][A-Za-z0-9_]{4,31}$/.test(s) ? 'username' : null;
  if (s.includes('@')) return isEmail(s) ? 'email' : null;
  return isPhone(s) ? 'phone' : null;
}

/** Welche Empfängerarten ein Konto der jeweiligen Art erreicht */
const KINDS_BY_NETWORK: Record<Network, RecipientKind[]> = {
  whatsapp: ['phone'],
  signal: ['phone'],
  telegram: ['phone', 'username'],
  email: ['email'],
  demo: ['phone', 'email', 'username'],
  notes: [],
};
export const compatible = (network: Network, kind: RecipientKind) => KINDS_BY_NETWORK[network].includes(kind);
