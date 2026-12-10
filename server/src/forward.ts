/** Weiterleiten von Mails: Kopfblock, Betreff und Größenprüfung. Reine Funktionen, ohne Fastify und ohne Adapter. */

/** Höchste Gesamtgröße einer weitergeleiteten Mail (die meisten Mailserver lehnen mehr ab) */
export const MAX_MAIL_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export const FORWARD_MARKER = '---------- Weitergeleitete Nachricht ----------';

/** Geschätzte Größe in der Mail: Anhänge liegen Base64-kodiert darin (4 Bytes je 3, dazu CRLF nach 76 Zeichen), Text und HTML kommen unkodiert dazu */
export function mailSizeEstimate(attachmentSizes: number[], extraBytes = 0): number {
  let sum = Math.max(0, extraBytes);
  for (const n of attachmentSizes) { const b64 = Math.ceil(Math.max(0, n) / 3) * 4; sum += b64 + Math.ceil(b64 / 76) * 2; }
  return sum;
}

/** Passt die Mail (Anhänge nach Kodierung plus Text/HTML) unter die Grenze? */
export function fitsInMail(files: { data: { length: number } }[], extraBytes = 0): boolean {
  return mailSizeEstimate(files.map((f) => f.data.length), extraBytes) <= MAX_MAIL_ATTACHMENT_BYTES;
}

/** Einzeilig machen: keine Zeilenumbrüche oder Steuerzeichen (Schutz vor Kopfzeilen-Einschleusung) */
export function oneLine(s: string | null | undefined): string {
  return String(s ?? '').replaceAll(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replaceAll(/\s+/g, ' ').trim();
}

function person(name: string | null | undefined, address: string | null | undefined): string {
  const n = oneLine(name).replaceAll(/[<>]/g, '');
  const a = oneLine(address).replaceAll(/[<>]/g, '');
  if (n && a && n !== a) return `${n} <${a}>`;
  return n || a;
}

export interface ForwardHeaderInput {
  /** Die weitergeleitete Nachricht */
  message: { fromMe: boolean; senderName?: string | null; ts: number };
  /** Der Chat der Nachricht: Titel = Betreff, peer = Gegenüber. Bei Messenger-Quellen weglassen (dann ohne „Betreff“) */
  chat?: { title: string; peer?: { id: string; name: string } | null };
  /** Name der eigenen Seite (Standard „Ich“) */
  ownName?: string;
  /** Zeitzone für das Datum (Standard: die des Servers) */
  timeZone?: string;
}

/** Kopfblock einer weitergeleiteten Mail. Bei eigenen Mails sind Von und An vertauscht. */
export function forwardHeader(i: ForwardHeaderInput): string {
  const own = oneLine(i.ownName).replaceAll(/[<>]/g, '') || 'Ich';
  // Bei eigenen Nachrichten ist senderName die eigene Seite, nicht das Gegenüber
  const other = person(i.chat?.peer?.name ?? (i.message.fromMe ? '' : i.message.senderName), i.chat?.peer?.id);
  const from = i.message.fromMe ? own : other || oneLine(i.message.senderName);
  // Ohne bekanntes Gegenüber entfällt „An“ (sonst stünde dort „Ich“ neben „Von: Ich“)
  const to = i.message.fromMe ? other : own;
  let date: string;
  try { date = new Intl.DateTimeFormat('de-DE', { dateStyle: 'full', timeStyle: 'short', ...(i.timeZone ? { timeZone: i.timeZone } : {}) }).format(new Date(i.message.ts)); }
  catch { date = new Date(i.message.ts).toISOString(); }
  const lines = [FORWARD_MARKER, `Von: ${from}`, `Datum: ${date}`];
  if (i.chat) lines.push(`Betreff: ${oneLine(i.chat.title)}`);
  if (to) lines.push(`An: ${to}`);
  return lines.join('\n');
}

/** Kopfblock vor den Text setzen */
export function forwardText(header: string, text: string): string {
  const t = (text ?? '').trim();
  return t ? `${header}\n\n${t}` : header;
}

export function escapeHtml(s: string): string {
  return s.replaceAll(/&/g, '&amp;').replaceAll(/</g, '&lt;').replaceAll(/>/g, '&gt;').replaceAll(/"/g, '&quot;').replaceAll(/'/g, '&#39;');
}

/** Kopfblock (als escapter Text) direkt nach dem body-Tag einsetzen; ohne body-Tag voranstellen */
export function forwardHtml(header: string, storedHtml: string): string {
  const block = `<div>${escapeHtml(header).replaceAll(/\n/g, '<br>')}</div><br>`;
  const m = /<body\b[^>]*>/i.exec(storedHtml);
  if (!m) return block + storedHtml;
  const at = m.index + m[0].length;
  return storedHtml.slice(0, at) + block + storedHtml.slice(at);
}

/** Betreff der ersten Mail in einem Chat: „WG: …“ (ohne doppeltes Präfix) */
export function forwardSubject(subject: string): string {
  const s = oneLine(subject).replace(/^((wg|fwd?|aw|re)\s*:\s*)+/i, '');
  return `WG: ${s || '(kein Betreff)'}`;
}

/** Signatur ans Ende des HTML setzen, vor </body> falls vorhanden */
export function withSignature(html: string, sig: string): string {
  const block = `<br>-- <br>${escapeHtml(sig).replaceAll(/\r?\n/g, '<br>')}`;
  const i = html.toLowerCase().lastIndexOf('</body>');
  return i < 0 ? html + block : html.slice(0, i) + block + html.slice(i);
}

/** Zielchats aus dem Request: Form prüfen (sonst 400), Duplikate entfernen, auf 20 begrenzen. Ob die Chats existieren, prüft der Hub. */
export function parseForwardTargets(raw: unknown): string[] {
  const bad = () => Object.assign(new Error('Kein Zielchat gewählt'), { statusCode: 400 });
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) throw bad();
  if (!raw.every((c) => typeof c === 'string' && c.length >= 1 && c.length <= 300)) throw bad();
  return [...new Set<string>(raw)].slice(0, 20);
}

/** Längste Bildunterschrift, die alle Messenger annehmen (Telegram lehnt mehr als 1024 Zeichen ab) */
export const MAX_CAPTION_LENGTH = 1024;

/** Text als Bildunterschrift des ersten Anhangs, wenn das geht. Sprach- und Audionachrichten haben keine Unterschrift (WhatsApp verwirft sie), zu lange Texte auch nicht: dann undefined, der Text geht extra. */
export function captionFor(text: string, firstFile?: { voice?: boolean; mime: string } | null, maxLen = MAX_CAPTION_LENGTH): string | undefined {
  if (!text || text.length > maxLen || !firstFile || firstFile.voice || firstFile.mime.startsWith('audio/')) return undefined;
  return text;
}

/** Fehlercode fürs Log: nur ein Bezeichner wie „EENVELOPE“ oder ein HTTP-/SMTP-Code (100 bis 599), nie Freitext oder Ziffernfolgen wie Telefonnummern */
export function errCode(e: unknown): string | undefined {
  const x = e as { code?: unknown; responseCode?: unknown; statusCode?: unknown; status?: unknown } | null | undefined;
  if (typeof x?.code === 'string' && /^[A-Za-z]\w{1,30}$/.test(x.code)) return x.code;
  for (const r of [x?.code, x?.responseCode, x?.statusCode, x?.status]) {
    if (typeof r === 'number' && Number.isInteger(r) && r >= 100 && r <= 599) return String(r);
  }
  return undefined;
}

/** Für den Fehler-Handler: bewusst als „quiet“ markierte Serverfehler (≥ 500) werden nur mit Status, Code und Klassenname der Ursache geloggt, nie mit Meldung, Stack oder Text.
 *  Alle anderen liefern null und werden vollständig geloggt (Programmfehler sollen mit Stack sichtbar bleiben). */
export function safeErrorLog(err: unknown): { status: number; code?: string; name?: string } | null {
  const x = err as { quiet?: unknown; statusCode?: unknown; cause?: unknown } | null | undefined;
  if (x?.quiet !== true || typeof x.statusCode !== 'number' || x.statusCode < 500) return null;
  const code = errCode(x.cause);
  // Klassenname (TypeError, SqliteError …), damit Programmfehler hinter der Markierung nicht ganz unsichtbar sind
  const n = (x.cause as { name?: unknown } | null | undefined)?.name;
  const name = typeof n === 'string' && /^[A-Za-z]{2,30}$/.test(n) ? n : undefined;
  return { status: x.statusCode, ...(code ? { code } : {}), ...(name ? { name } : {}) };
}

/** Serverfehler (≥ 500) ins Log schreiben: „quiet“-Fehler nur gekürzt, alle anderen vollständig mit Stack */
export function logServerError(log: { error: (...a: unknown[]) => void }, err: unknown): void {
  const safe = safeErrorLog(err);
  if (safe) log.error(safe, 'Anfrage fehlgeschlagen'); else log.error(err);
}

/** Fester Puffer für MIME-Kopfzeilen und Boundaries (die Signatur des Kontos kommt getrennt dazu) */
export const MAIL_OVERHEAD_BYTES = 32 * 1024;
/** Je Anhang: eigene MIME-Kopfzeilen und Boundary */
const PART_OVERHEAD_BYTES = 1024;

/**
 * Vorsichtige Obergrenze für die fertige Mail, ohne sie zu bauen (bei 20 Zielen würde jedes Bauen bis zu 25 MB Puffer kosten):
 * Anhänge Base64 mit CRLF nach 76 Zeichen, dazu je Anhang Kopfzeilen und der Dateiname 9-fach plus 128 (Content-Type name= und
 * Content-Disposition filename=, je mit Kodierung nach RFC 2231; Anführungszeichen und Umbrüche wachsen am stärksten, gemessen bis zum 8-fachen), Text und HTML im ungünstigsten Fall quoted-printable
 * (3,2 Bytes je Byte). Die Signatur des Kontos kommt in den Text und, escaped (bis 6-fach), ins HTML.
 */
export function conservativeMailSize(attachments: { size: number; nameBytes?: number }[], textBytes: number, htmlBytes = 0, signatureBytes = 0): number {
  const sig = Math.max(0, signatureBytes);
  const text = Math.max(0, textBytes) + sig;
  const html = htmlBytes > 0 ? htmlBytes + sig * 6 : 0;
  let sum = MAIL_OVERHEAD_BYTES + Math.ceil(text * 3.2) + Math.ceil(html * 3.2);
  for (const a of attachments) sum += mailSizeEstimate([a.size]) + PART_OVERHEAD_BYTES + (a.nameBytes ?? 0) * 9 + 128;
  return sum;
}

/** Läuft höchstens `max` Aufgaben gleichzeitig; die übrigen warten der Reihe nach. Beim Wecken wird der Platz direkt übergeben, nie laufen mehr als `max`. */
export function limiter(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= Math.max(1, max)) await new Promise<void>((r) => waiting.push(r)); // Platz wird übergeben, active bleibt gleich
    else active++;
    try { return await fn(); }
    finally {
      const w = waiting.shift();
      if (w) w(); else active--;
    }
  };
}

/** Dateiname für ausgehende Anhänge: ohne Steuerzeichen (auch CR/LF), Pfadtrenner als „_“, höchstens 255 Zeichen (Codepoints, kein Surrogatpaar wird zerschnitten, eine Endung bis 10 Zeichen bleibt erhalten); leer ergibt „datei“ */
export function safeFileName(name: string | null | undefined): string {
  const n = String(name ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, '').replace(/[/\\]/g, '_').trim();
  const chars = Array.from(n);
  if (chars.length > 255) {
    const ext = /\.[^.]{1,9}$/u.exec(n)?.[0] ?? '';
    const extLen = Array.from(ext).length;
    return Array.from(n.slice(0, n.length - ext.length)).slice(0, 255 - extLen).join('').trim() + ext;
  }
  return n || 'datei';
}
