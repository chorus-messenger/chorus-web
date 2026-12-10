import { test } from 'node:test';
import assert from 'node:assert/strict';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import {
  FORWARD_MARKER, MAX_MAIL_ATTACHMENT_BYTES, escapeHtml, fitsInMail, forwardHeader, forwardHtml, forwardSubject, forwardText, mailSizeEstimate, oneLine, parseForwardTargets, captionFor, errCode, safeErrorLog, conservativeMailSize, safeFileName, limiter, MAIL_OVERHEAD_BYTES, logServerError, withSignature,
} from './forward.js';

// 15.01.2026 13:05 UTC = 14:05 in Berlin (Winterzeit)
const TS = Date.UTC(2026, 0, 15, 13, 5);
const TZ = 'Europe/Berlin';
// Erwartung mit denselben Optionen berechnet, damit der Test nicht von der ICU-Version abhängt (z. B. „um“ oder „,“ zwischen Datum und Uhrzeit)
const DATE = new Intl.DateTimeFormat('de-DE', { dateStyle: 'full', timeStyle: 'short', timeZone: TZ }).format(new Date(TS));

// ---------- Größe ----------

/** Größte Anhangsgröße, die mit 0 Zusatzbytes gerade noch unter die Grenze passt (Base64 + CRLF je 76 Zeichen) */
const MAX_FIT = 19_156_674;

test('mailSizeEstimate: Base64 mit Zeilenumbrüchen, je 3 Bytes 4 Zeichen und CRLF nach 76 Zeichen', () => {
  assert.equal(mailSizeEstimate([]), 0);
  assert.equal(mailSizeEstimate([0]), 0);
  assert.equal(mailSizeEstimate([1]), 6);
  assert.equal(mailSizeEstimate([3]), 6);
  assert.equal(mailSizeEstimate([4]), 10);
  // 57 Bytes = genau eine volle Zeile (76 Zeichen), ein Byte mehr bricht in die zweite Zeile um
  assert.equal(mailSizeEstimate([57]), 78);
  assert.equal(mailSizeEstimate([58]), 84);
});

test('mailSizeEstimate: mehrere Anhänge werden addiert, Zusatzbytes kommen unkodiert dazu', () => {
  assert.equal(mailSizeEstimate([3, 3]), 12);
  assert.equal(mailSizeEstimate([3, 3], 100), 112);
});

test('mailSizeEstimate: negative Größen und negative Zusatzbytes zählen als 0', () => {
  assert.equal(mailSizeEstimate([-5], -10), 0);
  assert.equal(mailSizeEstimate([3, -5], -10), 6);
});

test('fitsInMail: genau an der Grenze passt, ein Byte mehr nicht', () => {
  assert.equal(MAX_MAIL_ATTACHMENT_BYTES, 25 * 1024 * 1024);
  assert.equal(mailSizeEstimate([MAX_FIT]), 26_214_396);
  assert.equal(fitsInMail([{ data: { length: MAX_FIT } }]), true);
  assert.equal(fitsInMail([{ data: { length: MAX_FIT + 1 } }]), false);
});

test('fitsInMail: Zusatzbytes (Text, HTML) zählen mit, bis genau 25 MB passt', () => {
  const f = [{ data: { length: MAX_FIT } }];
  assert.equal(fitsInMail(f, 4), true);
  assert.equal(fitsInMail(f, 5), false);
});

test('fitsInMail: ohne Anhänge passt nur Text bis zur Grenze', () => {
  assert.equal(fitsInMail([], MAX_MAIL_ATTACHMENT_BYTES), true);
  assert.equal(fitsInMail([], MAX_MAIL_ATTACHMENT_BYTES + 1), false);
});

test('fitsInMail: mehrere Dateien werden zusammengerechnet, nicht einzeln geprüft', () => {
  const half = Math.floor(MAX_FIT / 2) + 10;
  assert.equal(fitsInMail([{ data: { length: half } }]), true);
  assert.equal(fitsInMail([{ data: { length: half } }, { data: { length: half } }]), false);
});

// ---------- oneLine ----------

test('oneLine: entfernt CR und LF, auch eingeschleuste Kopfzeilen werden zu einer Zeile', () => {
  assert.equal(oneLine('Hallo\r\nBcc: x@y.de'), 'Hallo Bcc: x@y.de');
  assert.equal(oneLine('a\nb\rc'), 'a b c');
});

test('oneLine: entfernt U+2028, U+2029 und Steuerzeichen', () => {
  assert.equal(oneLine('a\u2028b\u2029c'), 'a b c');
  assert.equal(oneLine('a\u0000b\u0007c\u007fd\u001be'), 'a b c d e');
  assert.doesNotMatch(oneLine('x\u0001\u001f\u2028y'), /[\u0000-\u001f\u007f\u2028\u2029]/);
});

test('oneLine: faltet Leerraum zusammen, trimmt und behandelt null, undefined und leer', () => {
  assert.equal(oneLine('  a   \t b  '), 'a b');
  assert.equal(oneLine(null), '');
  assert.equal(oneLine(undefined), '');
  assert.equal(oneLine(''), '');
});

// ---------- Kopfblock ----------

test('forwardHeader: eingehende Mail zeigt Von = Gegenüber mit Adresse, An = Ich, Datum in fester Zeitzone', () => {
  const h = forwardHeader({
    message: { fromMe: false, senderName: 'Anna', ts: TS },
    chat: { title: 'Angebot', peer: { id: 'anna@example.de', name: 'Anna Beispiel' } },
    timeZone: TZ,
  });
  assert.equal(h, [FORWARD_MARKER, 'Von: Anna Beispiel <anna@example.de>', `Datum: ${DATE}`, 'Betreff: Angebot', 'An: Ich'].join('\n'));
});

test('forwardHeader: bei eigener Mail sind Von und An vertauscht', () => {
  const h = forwardHeader({
    message: { fromMe: true, senderName: 'Ich', ts: TS },
    chat: { title: 'Angebot', peer: { id: 'anna@example.de', name: 'Anna' } },
    timeZone: TZ,
  });
  const lines = h.split('\n');
  assert.equal(lines[1], 'Von: Ich');
  assert.equal(lines[4], 'An: Anna <anna@example.de>');
});

test('forwardHeader: ownName ersetzt „Ich“ auf beiden Seiten', () => {
  const base = { chat: { title: 'T', peer: { id: 'a@example.de', name: 'A' } }, ownName: 'max@example.org', timeZone: TZ };
  const incoming = forwardHeader({ ...base, message: { fromMe: false, ts: TS } }).split('\n');
  assert.equal(incoming[4], 'An: max@example.org');
  const own = forwardHeader({ ...base, message: { fromMe: true, ts: TS } }).split('\n');
  assert.equal(own[1], 'Von: max@example.org');
  assert.doesNotMatch(incoming.join('\n'), /Ich/);
});

test('forwardHeader: Zeilenumbruch im ownName schleust keine Zeile ein', () => {
  const h = forwardHeader({ message: { fromMe: true, ts: TS }, chat: { title: 'T', peer: { id: 'a@example.de', name: 'A' } }, ownName: 'max@example.org\nBcc: x@y.de', timeZone: TZ });
  assert.equal(h.split('\n').length, 5);
  assert.equal(h.split('\n')[1], 'Von: max@example.org Bcc: x@y.de');
});

test('forwardHeader: spitze Klammern im ownName werden entfernt', () => {
  const base = { chat: { title: 'T', peer: { id: 'a@example.de', name: 'A' } }, ownName: 'Max <max@example.org>', timeZone: TZ };
  const own = forwardHeader({ ...base, message: { fromMe: true, ts: TS } }).split('\n');
  assert.equal(own[1], 'Von: Max max@example.org');
  const incoming = forwardHeader({ ...base, message: { fromMe: false, ts: TS } }).split('\n');
  assert.equal(incoming[4], 'An: Max max@example.org');
  assert.doesNotMatch(own[1] + incoming[4], /[<>]/);
});

test('forwardHeader: leerer oder nur aus Leerraum bestehender ownName ergibt „Ich“', () => {
  const h = forwardHeader({ message: { fromMe: true, ts: TS }, chat: { title: 'T', peer: { id: 'a@example.de', name: 'A' } }, ownName: '  ', timeZone: TZ });
  assert.equal(h.split('\n')[1], 'Von: Ich');
});

test('forwardHeader: Name gleich Adresse wird nicht doppelt geschrieben', () => {
  const h = forwardHeader({ message: { fromMe: false, ts: TS }, chat: { title: 'T', peer: { id: 'a@example.de', name: 'a@example.de' } }, timeZone: TZ });
  assert.equal(h.split('\n')[1], 'Von: a@example.de');
});

test('forwardHeader: ohne peer dient der Absendername als Gegenüber', () => {
  const h = forwardHeader({ message: { fromMe: false, senderName: 'Berta', ts: TS }, chat: { title: 'T' }, timeZone: TZ });
  const lines = h.split('\n');
  assert.equal(lines[1], 'Von: Berta');
  assert.equal(lines[4], 'An: Ich');
});

test('forwardHeader: ohne Gegenüber entfällt die An-Zeile bei eigener Mail', () => {
  const h = forwardHeader({ message: { fromMe: true, ts: TS }, chat: { title: 'T' }, timeZone: TZ });
  assert.doesNotMatch(h, /^An:/m);
  assert.match(h, /^Von: Ich$/m);
});

test('forwardHeader: Zeilenumbrüche in Name, Adresse und Betreff schleusen keine zusätzliche Zeile ein', () => {
  const h = forwardHeader({
    message: { fromMe: false, ts: TS },
    chat: { title: 'Hi\r\nBcc: evil@example.com', peer: { id: 'a@example.de\nCc: x@y.de', name: 'Anna\u2028Von: Chef' } },
    timeZone: TZ,
  });
  const lines = h.split('\n');
  assert.equal(lines.length, 5);
  assert.deepEqual(lines.map((l) => l.split(':')[0]), [FORWARD_MARKER.split(':')[0], 'Von', 'Datum', 'Betreff', 'An']);
  assert.equal(lines[3], 'Betreff: Hi Bcc: evil@example.com');
});

test('forwardHeader: spitze Klammern im Namen werden entfernt, damit die Adresse eindeutig bleibt', () => {
  const h = forwardHeader({ message: { fromMe: false, ts: TS }, chat: { title: 'T', peer: { id: 'a@example.de', name: 'Anna <fake@evil.de>' } }, timeZone: TZ });
  assert.equal(h.split('\n')[1], 'Von: Anna fake@evil.de <a@example.de>');
});

test('forwardHeader: ungültige Zeitzone fällt auf ISO-Datum zurück statt zu werfen', () => {
  const h = forwardHeader({ message: { fromMe: false, ts: TS }, chat: { title: 'T' }, timeZone: 'Nicht/Existent' });
  assert.match(h, /^Datum: 2026-01-15T13:05:00\.000Z$/m);
});

// ---------- forwardText ----------

test('forwardText: Kopfblock, Leerzeile, getrimmter Text', () => {
  assert.equal(forwardText('KOPF', '  Hallo  \n'), 'KOPF\n\nHallo');
});

test('forwardText: ohne Text bleibt nur der Kopfblock', () => {
  assert.equal(forwardText('KOPF', ''), 'KOPF');
  assert.equal(forwardText('KOPF', '  \n '), 'KOPF');
  assert.equal(forwardText('KOPF', undefined as unknown as string), 'KOPF');
});

// ---------- forwardSubject ----------

test('forwardSubject: setzt „WG: “ vor den Betreff', () => {
  assert.equal(forwardSubject('Angebot'), 'WG: Angebot');
});

test('forwardSubject: entfernt vorhandene Präfixe WG, Fwd, FW, AW und Re, auch gestapelt und in beliebiger Schreibweise', () => {
  assert.equal(forwardSubject('Re: WG: x'), 'WG: x');
  assert.equal(forwardSubject('AW: x'), 'WG: x');
  assert.equal(forwardSubject('WG: x'), 'WG: x');
  assert.equal(forwardSubject('Fwd: x'), 'WG: x');
  assert.equal(forwardSubject('FW: x'), 'WG: x');
  assert.equal(forwardSubject('aw: Re: wg : x'), 'WG: x');
});

test('forwardSubject: ein Wort, das nur wie ein Präfix beginnt, bleibt unverändert', () => {
  assert.equal(forwardSubject('Report: Q1'), 'WG: Report: Q1');
  assert.equal(forwardSubject('Awesome Angebot'), 'WG: Awesome Angebot');
});

test('forwardSubject: leerer Betreff ergibt „WG: (kein Betreff)“', () => {
  assert.equal(forwardSubject(''), 'WG: (kein Betreff)');
  assert.equal(forwardSubject('   '), 'WG: (kein Betreff)');
  assert.equal(forwardSubject('Re:'), 'WG: (kein Betreff)');
});

test('forwardSubject: CR/LF im Betreff erzeugen keinen Zeilenumbruch', () => {
  const s = forwardSubject('Hi\r\nBcc: x@y.de');
  assert.equal(s, 'WG: Hi Bcc: x@y.de');
  assert.doesNotMatch(s, /[\r\n]/);
});

// ---------- escapeHtml ----------

test('escapeHtml: ersetzt & < > " und \'', () => {
  assert.equal(escapeHtml(`<a href="x">Tom & 'Jerry'</a>`), '&lt;a href=&quot;x&quot;&gt;Tom &amp; &#39;Jerry&#39;&lt;/a&gt;');
});

test('escapeHtml: escaped & zuerst, damit nichts doppelt ersetzt wird', () => {
  assert.equal(escapeHtml('&lt;'), '&amp;lt;');
});

// ---------- forwardHtml ----------

test('forwardHtml: ohne body-Tag wird der Block vorangestellt', () => {
  const out = forwardHtml('A\nB', '<p>Original</p>');
  assert.equal(out, '<div>A<br>B</div><br><p>Original</p>');
});

test('forwardHtml: mit body-Tag steht der Block direkt dahinter', () => {
  const out = forwardHtml('KOPF', '<html><head><title>x</title></head><body><p>Original</p></body></html>');
  assert.equal(out, '<html><head><title>x</title></head><body><div>KOPF</div><br><p>Original</p></body></html>');
});

test('forwardHtml: body mit Attributen und Großschreibung wird erkannt und bleibt erhalten', () => {
  const out = forwardHtml('KOPF', '<HTML><BODY class="mail" style="margin:0"><p>Original</p></BODY></HTML>');
  assert.equal(out, '<HTML><BODY class="mail" style="margin:0"><div>KOPF</div><br><p>Original</p></BODY></HTML>');
});

test('forwardHtml: <bodyguard> ist kein body-Tag', () => {
  const out = forwardHtml('KOPF', '<bodyguard>x</bodyguard>');
  assert.ok(out.startsWith('<div>KOPF</div><br><bodyguard>'));
});

test('forwardHtml: Kopf mit Skript und & wird escaped, es entsteht kein aktives Element', () => {
  const out = forwardHtml('Von: <script>alert(1)</script> & Co', '<p>x</p>');
  assert.ok(!out.includes('<script>'));
  assert.ok(out.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; Co'));
});

test('forwardHtml: Zeilenumbrüche im Kopf werden zu <br>, keine rohen Zeilenumbrüche im Block', () => {
  const out = forwardHtml('1\n2\n3', '');
  assert.equal(out, '<div>1<br>2<br>3</div><br>');
});

// ---------- withSignature ----------

test('withSignature: ohne </body> wird hinten angehängt', () => {
  assert.equal(withSignature('<p>Hi</p>', 'Max'), '<p>Hi</p><br>-- <br>Max');
});

test('withSignature: mit </body> steht die Signatur davor, auch bei Großschreibung', () => {
  assert.equal(withSignature('<body><p>Hi</p></body></html>', 'Max'), '<body><p>Hi</p><br>-- <br>Max</body></html>');
  assert.equal(withSignature('<BODY><p>Hi</p></BODY>', 'Max'), '<BODY><p>Hi</p><br>-- <br>Max</BODY>');
});

test('withSignature: Signatur wird escaped, Zeilenumbrüche (auch CRLF) werden zu <br>', () => {
  const out = withSignature('<p>x</p>', 'Max <m@x.de>\r\nFirma & Co');
  assert.equal(out, '<p>x</p><br>-- <br>Max &lt;m@x.de&gt;<br>Firma &amp; Co');
});

test('withSignature: bei mehreren </body> geht die Signatur vor das letzte', () => {
  const out = withSignature('<body>a</body><body>b</body>', 'S');
  assert.equal(out, '<body>a</body><body>b<br>-- <br>S</body>');
});

// ---------- Kopfblock ohne Chat (Messenger-Quelle) ----------

test('forwardHeader: ohne chat (Messenger-Quelle) fehlt „Betreff“, Von ist der Absender, An steht nur mit bekanntem Gegenüber', () => {
  const h = forwardHeader({ message: { fromMe: false, senderName: 'Anna', ts: TS }, timeZone: TZ }).split('\n');
  assert.deepEqual(h, [FORWARD_MARKER, 'Von: Anna', `Datum: ${DATE}`, 'An: Ich']);
  assert.ok(!h.some((l) => l.startsWith('Betreff:')));
});

test('forwardHeader: ohne chat und eigene Nachricht fehlt die An-Zeile, Von ist „Ich“', () => {
  const h = forwardHeader({ message: { fromMe: true, senderName: 'Ich', ts: TS }, timeZone: TZ }).split('\n');
  assert.deepEqual(h, [FORWARD_MARKER, 'Von: Ich', `Datum: ${DATE}`]);
  assert.doesNotMatch(h.join('\n'), /^An:/m);
});

test('forwardHeader: eigene Nachricht mit chat, aber ohne peer hat keine An-Zeile und „Ich“ nur einmal', () => {
  const h = forwardHeader({ message: { fromMe: true, senderName: 'Ich', ts: TS }, chat: { title: 'Thema' }, timeZone: TZ }).split('\n');
  assert.deepEqual(h, [FORWARD_MARKER, 'Von: Ich', `Datum: ${DATE}`, 'Betreff: Thema']);
});

// ---------- parseForwardTargets ----------

const code400 = (e: any) => e?.statusCode === 400;

test('parseForwardTargets: kein Array (undefined, null, String, Objekt) ergibt 400', () => {
  for (const bad of [undefined, null, 'abc', { 0: 'a', length: 1 }, 5]) assert.throws(() => parseForwardTargets(bad), code400);
});

test('parseForwardTargets: leere Liste ergibt 400', () => {
  assert.throws(() => parseForwardTargets([]), code400);
});

test('parseForwardTargets: 100 Einträge sind erlaubt, 101 ergeben 400', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`);
  assert.equal(parseForwardTargets(ids(100)).length, 20);
  assert.throws(() => parseForwardTargets(ids(101)), code400);
});

test('parseForwardTargets: Nicht-Strings ([1], [{}], [null]) ergeben 400, auch wenn gültige dabei sind', () => {
  assert.throws(() => parseForwardTargets([1]), code400);
  assert.throws(() => parseForwardTargets([{}]), code400);
  assert.throws(() => parseForwardTargets([null]), code400);
  assert.throws(() => parseForwardTargets(['a', 7]), code400);
});

test('parseForwardTargets: Eintrag mit 300 Zeichen ist gültig, mit 301 ergibt 400', () => {
  assert.deepEqual(parseForwardTargets(['x'.repeat(300)]), ['x'.repeat(300)]);
  assert.throws(() => parseForwardTargets(['x'.repeat(301)]), code400);
});

test('parseForwardTargets: Duplikate werden entfernt, die Reihenfolge bleibt', () => {
  assert.deepEqual(parseForwardTargets(['a', 'b', 'a', 'c', 'b']), ['a', 'b', 'c']);
});

test('parseForwardTargets: mehr als 20 verschiedene IDs werden auf 20 begrenzt (die ersten)', () => {
  const ids = Array.from({ length: 25 }, (_, i) => `c${i}`);
  assert.deepEqual(parseForwardTargets(ids), ids.slice(0, 20));
});

test('parseForwardTargets: ein leerer String als ID ergibt 400', () => {
  assert.throws(() => parseForwardTargets(['']), code400);
  assert.throws(() => parseForwardTargets(['a', '']), code400);
});

test('parseForwardTargets: der Fehler ist „Kein Zielchat gewählt“', () => {
  assert.throws(() => parseForwardTargets([]), /Kein Zielchat gewählt/);
});

// ---------- captionFor ----------

test('captionFor: normale Datei bekommt den Text als Caption', () => {
  assert.equal(captionFor('Hallo', { mime: 'application/pdf' }), 'Hallo');
  assert.equal(captionFor('Hallo', { mime: 'image/png', voice: false }), 'Hallo');
});

test('captionFor: Sprachnachricht ergibt undefined', () => {
  assert.equal(captionFor('Hallo', { mime: 'audio/ogg', voice: true }), undefined);
  assert.equal(captionFor('Hallo', { mime: 'application/octet-stream', voice: true }), undefined);
});

test('captionFor: audio/* (kein voice) ergibt undefined', () => {
  assert.equal(captionFor('Hallo', { mime: 'audio/mpeg' }), undefined);
});

test('captionFor: Text mit genau 1024 Zeichen ergibt eine Caption, mit 1025 undefined', () => {
  assert.equal(captionFor('x'.repeat(1024), { mime: 'image/png' }), 'x'.repeat(1024));
  assert.equal(captionFor('x'.repeat(1025), { mime: 'image/png' }), undefined);
});

test('captionFor: ein eigenes maxLen wird beachtet', () => {
  assert.equal(captionFor('abcde', { mime: 'image/png' }, 5), 'abcde');
  assert.equal(captionFor('abcdef', { mime: 'image/png' }, 5), undefined);
  assert.equal(captionFor('x'.repeat(2000), { mime: 'image/png' }, 3000), 'x'.repeat(2000));
});

test('captionFor: ohne Text ergibt undefined', () => {
  assert.equal(captionFor('', { mime: 'application/pdf' }), undefined);
});

test('captionFor: ohne Datei ergibt undefined', () => {
  assert.equal(captionFor('Hallo', undefined), undefined);
  assert.equal(captionFor('Hallo', null), undefined);
});

// ---------- errCode ----------

test('errCode: ein kurzer Bezeichner in code bleibt erhalten', () => {
  assert.equal(errCode({ code: 'ECONNRESET' }), 'ECONNRESET');
  assert.equal(errCode(Object.assign(new Error('x'), { code: 'EAUTH' })), 'EAUTH');
});

test('errCode: ein code mit Nummer, Adresse, Leerzeichen oder zu lang ergibt undefined', () => {
  assert.equal(errCode({ code: '4915112345678' }), undefined);
  assert.equal(errCode({ code: 'a@b.de' }), undefined);
  assert.equal(errCode({ code: 'ECONN RESET' }), undefined);
  assert.equal(errCode({ code: 'E' }), undefined);
  assert.equal(errCode({ code: 'E' + 'x'.repeat(30) }), 'E' + 'x'.repeat(30)); // Obergrenze: 31 Zeichen
  assert.equal(errCode({ code: 'E' + 'x'.repeat(31) }), undefined);
  assert.equal(errCode({ code: 42 }), undefined);
});

test('errCode: responseCode 100 bis 599 als ganze Zahl wird zum String', () => {
  assert.equal(errCode({ responseCode: 550 }), '550');
  assert.equal(errCode({ responseCode: 100 }), '100');
  assert.equal(errCode({ responseCode: 599 }), '599');
});

test('errCode: responseCode außerhalb, mit Nachkomma oder als String ergibt undefined', () => {
  for (const r of [99, 600, 550.5, '550', NaN, null]) assert.equal(errCode({ responseCode: r }), undefined);
});

test('errCode: ein ungültiger code fällt auf einen gültigen responseCode zurück', () => {
  assert.equal(errCode({ code: 'a@b.de', responseCode: 550 }), '550');
});

test('errCode: null, undefined, String und leeres Objekt ergeben undefined', () => {
  assert.equal(errCode(null), undefined);
  assert.equal(errCode(undefined), undefined);
  assert.equal(errCode('ECONNRESET'), undefined);
  assert.equal(errCode({}), undefined);
});

test('errCode: numerisches code, statusCode und status (100 bis 599) werden zum String', () => {
  assert.equal(errCode({ code: 420 }), '420');
  assert.equal(errCode({ statusCode: 428 }), '428');
  assert.equal(errCode({ status: 503 }), '503');
});

test('errCode: ein String-code hat Vorrang vor statusCode', () => {
  assert.equal(errCode({ code: 'ETIMEDOUT', statusCode: 428 }), 'ETIMEDOUT');
});

test('errCode: statusCode 99, 600 und \'428\' als String ergeben undefined', () => {
  assert.equal(errCode({ statusCode: 99 }), undefined);
  assert.equal(errCode({ statusCode: 600 }), undefined);
  assert.equal(errCode({ statusCode: '428' }), undefined);
  assert.equal(errCode({ status: 99.5 }), undefined);
});

// ---------- safeErrorLog ----------

test('safeErrorLog: quiet, 502 und cause mit responseCode 550 ergibt Status und Code', () => {
  const err = Object.assign(new Error('x'), { statusCode: 502, quiet: true, cause: { responseCode: 550 } });
  assert.deepEqual(safeErrorLog(err), { status: 502, code: '550' });
});

test('safeErrorLog: quiet und 502 ohne Code ergibt nur den Status', () => {
  const r = safeErrorLog(Object.assign(new Error('x'), { statusCode: 502, quiet: true }));
  assert.deepEqual(r, { status: 502 });
  assert.ok(!('code' in r!));
});

test('safeErrorLog: nicht quiet ergibt null, auch bei 502', () => {
  assert.equal(safeErrorLog(Object.assign(new Error('x'), { statusCode: 502 })), null);
  assert.equal(safeErrorLog(Object.assign(new Error('x'), { statusCode: 502, quiet: 'ja' })), null);
});

test('safeErrorLog: quiet mit 4xx (oder ohne statusCode) ergibt null', () => {
  assert.equal(safeErrorLog(Object.assign(new Error('x'), { statusCode: 413, quiet: true })), null);
  assert.equal(safeErrorLog(Object.assign(new Error('x'), { quiet: true })), null);
});

test('safeErrorLog: null, undefined und Strings ergeben null', () => {
  assert.equal(safeErrorLog(null), null);
  assert.equal(safeErrorLog(undefined), null);
  assert.equal(safeErrorLog('boom'), null);
});

test('safeErrorLog: Meldung, Dateiname und Adresse stecken nie im Ergebnis', () => {
  const err = Object.assign(new Error('Anhang „streng-geheim.pdf“ für bert@example.de'), {
    statusCode: 502, quiet: true, cause: Object.assign(new Error('550 <bert@example.de> streng-geheim.pdf'), { responseCode: 550, code: 'bert@example.de' }),
  });
  const json = JSON.stringify(safeErrorLog(err));
  for (const needle of ['streng-geheim', 'bert@example.de', 'Anhang', '<']) assert.ok(!json.includes(needle), json);
  assert.equal(json, '{"status":502,"code":"550","name":"Error"}');
});

test('safeErrorLog: der Klassenname der Ursache kommt mit (TypeError), ein plain Objekt liefert keinen name', () => {
  assert.deepEqual(safeErrorLog(Object.assign(new Error('x'), { statusCode: 502, quiet: true, cause: new TypeError('boom') })), { status: 502, name: 'TypeError' });
  assert.deepEqual(safeErrorLog(Object.assign(new Error('x'), { statusCode: 502, quiet: true, cause: { responseCode: 550 } })), { status: 502, code: '550' });
});

test('safeErrorLog: ein Klassenname mit Ziffern oder Sonderzeichen liefert keinen name', () => {
  for (const name of ['X-1', 'Err0r', 'a@b.de', 'E', 'X'.repeat(31), '']) {
    const cause = Object.assign(new Error('x'), { name });
    assert.ok(!('name' in safeErrorLog(Object.assign(new Error('x'), { statusCode: 502, quiet: true, cause }))!), name);
  }
});

test('safeErrorLog: cause mit code ETIMEDOUT ergibt Code und Klassenname', () => {
  const cause = Object.assign(new Error('Zeit'), { code: 'ETIMEDOUT' });
  assert.deepEqual(safeErrorLog(Object.assign(new Error('x'), { statusCode: 502, quiet: true, cause })), { status: 502, code: 'ETIMEDOUT', name: 'Error' });
});

test('safeErrorLog: statusCode 500 liefert ein Ergebnis, 499 liefert null', () => {
  assert.deepEqual(safeErrorLog(Object.assign(new Error('x'), { statusCode: 500, quiet: true })), { status: 500 });
  assert.equal(safeErrorLog(Object.assign(new Error('x'), { statusCode: 499, quiet: true })), null);
});

test('errCode: eine Telefonnummer als Zahl in code ergibt undefined', () => {
  assert.equal(errCode({ code: 491701234567 }), undefined);
});

// ---------- logServerError ----------

function fakeLog() {
  const calls: unknown[][] = [];
  return { calls, log: { error: (...a: unknown[]) => { calls.push(a); } } };
}

test('logServerError: ein quiet-Fehler wird nur mit Status, Code, Klassenname und festem Text geloggt, nichts von Meldung, Stack oder Adresse', () => {
  const { calls, log } = fakeLog();
  const err = Object.assign(new Error('Anhang „streng-geheim.pdf“ für bert@example.de'), {
    statusCode: 502, quiet: true, cause: Object.assign(new TypeError('550 <bert@example.de> streng-geheim.pdf'), { responseCode: 550 }),
  });
  logServerError(log, err);
  assert.deepEqual(calls, [[{ status: 502, code: '550', name: 'TypeError' }, 'Anfrage fehlgeschlagen']]);
  const json = JSON.stringify(calls);
  for (const needle of ['streng-geheim', 'bert@example.de', 'logServerError', ' at ']) assert.ok(!json.includes(needle), json);
});

test('logServerError: ein normaler 500er-Fehler wird mit dem Error-Objekt selbst geloggt', () => {
  const { calls, log } = fakeLog();
  const err = Object.assign(new Error('kaputt'), { statusCode: 500 });
  logServerError(log, err);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 1);
  assert.equal(calls[0][0], err);
});

test('logServerError: ein Fehler ohne statusCode (Programmfehler) wird vollständig geloggt', () => {
  const { calls, log } = fakeLog();
  const err = new TypeError('undefined ist keine Funktion');
  logServerError(log, err);
  assert.deepEqual(calls, [[err]]);
});

// Verhalten der Funktion: sie filtert nicht nach Status. Ein Fehler unter 500 (auch ein als quiet markierter) liefert bei safeErrorLog null und wird deshalb vollständig geloggt.
test('logServerError: Fehler unter 500 werden nicht gekürzt, sondern vollständig mit dem Error-Objekt geloggt', () => {
  for (const err of [Object.assign(new Error('nicht gefunden'), { statusCode: 404 }), Object.assign(new Error('zu groß'), { statusCode: 413, quiet: true })]) {
    const { calls, log } = fakeLog();
    logServerError(log, err);
    assert.deepEqual(calls, [[err]]);
  }
});

test('conservativeMailSize: größer als die reine Base64-Schätzung, mit Text und HTML dreifach', () => {
  assert.ok(conservativeMailSize([{ size: 1000 }], 0) > mailSizeEstimate([1000]) + MAIL_OVERHEAD_BYTES);
  assert.ok(conservativeMailSize([], 1000, 1000) >= MAIL_OVERHEAD_BYTES + 6400);
});

test('conservativeMailSize: ein Anhang, der nach der reinen Base64-Schätzung knapp unter dem Limit läge, wird abgelehnt', () => {
  const att = { size: Math.floor((MAX_MAIL_ATTACHMENT_BYTES * 3) / 4) - 1000 };
  assert.ok(conservativeMailSize([att], 2000, 2000) > MAX_MAIL_ATTACHMENT_BYTES);
});

test('limiter: höchstens n Aufgaben gleichzeitig, alle laufen', async () => {
  const run = limiter(2);
  let active = 0, peak = 0, n = 0;
  await Promise.all(Array.from({ length: 6 }, () => run(async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 5)); active--; n++; })));
  assert.equal(peak, 2);
  assert.equal(n, 6);
});

test('conservativeMailSize: Signatur zählt in Text und HTML, lange Dateinamen werden neunfach gerechnet', () => {
  const base = conservativeMailSize([], 10, 10);
  assert.ok(conservativeMailSize([], 10, 10, 1000) > base + 3200 * 6);
  assert.ok(conservativeMailSize([{ size: 3, nameBytes: 100 }], 0) - conservativeMailSize([{ size: 3 }], 0) === 100 * 9);
});

test('limiter: nie mehr als max gleichzeitig, auch beim Wecken (Platz wird übergeben)', async () => {
  const run = limiter(1);
  let active = 0, peak = 0;
  await Promise.all(Array.from({ length: 5 }, () => run(async () => { active++; peak = Math.max(peak, active); await Promise.resolve(); active--; })));
  assert.equal(peak, 1);
});

test('conservativeMailSize: Dateinamen mit 20000 Anführungszeichen oder Zeilenumbrüchen bleiben unter der Schätzung (echter MailComposer)', async () => {
  for (const name of ['"'.repeat(20000), '\r\n'.repeat(20000)]) {
    const raw = await new MailComposer({ from: 'a@example.org', to: 'b@example.de', subject: 'x', text: 'hallo', attachments: [{ filename: name, content: Buffer.from('abc'), contentType: 'application/pdf' }] }).compile().build();
    const est = conservativeMailSize([{ size: 3, nameBytes: Buffer.byteLength(name) }], 5);
    assert.ok(raw.length < est, `tatsächlich ${raw.length}, geschätzt ${est}`);
  }
});

// ---------- safeFileName ----------

test('safeFileName: CR, LF, NUL, Tab, DEL, U+2028 und U+2029 werden entfernt, der Rest bleibt', () => {
  assert.equal(safeFileName('a\r\nb\0c\td\u007fe\u2028f\u2029g.pdf'), 'abcdefg.pdf');
});

test('safeFileName: Umlaute, Leerzeichen innen und Sonderzeichen bleiben unverändert', () => {
  assert.equal(safeFileName('Übersicht Q1 – 2026 (final).pdf'), 'Übersicht Q1 – 2026 (final).pdf');
  assert.equal(safeFileName('Urlaub 😀.jpg'), 'Urlaub 😀.jpg');
});

test('safeFileName: Leerraum außen wird entfernt, leere, nur aus Leerraum oder Steuerzeichen bestehende Namen und null ergeben „datei“', () => {
  assert.equal(safeFileName('  a.pdf  '), 'a.pdf');
  for (const n of ['', '   ', '\r\n', '\0\u0007\u001f', null, undefined]) assert.equal(safeFileName(n), 'datei');
});

test('safeFileName: Schrägstriche und Rückwärtsschrägstriche werden zu „_“', () => {
  assert.equal(safeFileName('../../etc/passwd'), '.._.._etc_passwd');
  assert.equal(safeFileName('C:\\Users\\x\\a.pdf'), 'C:_Users_x_a.pdf');
});

test('safeFileName: genau 255 Zeichen bleiben ganz, 256 werden auf 255 gekürzt', () => {
  assert.equal(safeFileName('x'.repeat(255)), 'x'.repeat(255));
  assert.equal(safeFileName('x'.repeat(256)), 'x'.repeat(255));
});

test('safeFileName: Steuerzeichen zählen nicht gegen die Länge (erst entfernen, dann kürzen)', () => {
  assert.equal(safeFileName('\r\n'.repeat(300) + 'x'.repeat(255)), 'x'.repeat(255));
});

test('safeFileName: beim Kürzen bleibt die Endung (bis 9 Zeichen nach dem Punkt) erhalten', () => {
  assert.equal(safeFileName('y'.repeat(300) + '.pdf'), 'y'.repeat(251) + '.pdf');
  assert.equal(safeFileName('y'.repeat(300) + '.123456789'), 'y'.repeat(245) + '.123456789');
});

test('safeFileName: eine Endung mit mehr als 9 Zeichen nach dem Punkt zählt nicht als Endung und wird mit abgeschnitten', () => {
  assert.equal(safeFileName('y'.repeat(300) + '.abcdefghij'), 'y'.repeat(255));
});

test('safeFileName: ein kurzer Name mit langer Endung bleibt unverändert, solange er nicht über 255 Zeichen kommt', () => {
  assert.equal(safeFileName('a.abcdefghijklmnop'), 'a.abcdefghijklmnop');
});

test('safeFileName: Emoji an der Grenze wird nicht zerschnitten, mit Endung genau erwartetes Ergebnis', () => {
  const out = safeFileName('a'.repeat(254) + '😀.pdf');
  assert.equal(out, 'a'.repeat(251) + '.pdf');
  assert.ok(out.isWellFormed());
});

test('safeFileName: Emoji ohne Endung an der Grenze: 255 Zeichen (Codepoints), das letzte Emoji bleibt ganz', () => {
  const out = safeFileName('a'.repeat(254) + '😀😀');
  assert.equal(out, 'a'.repeat(254) + '😀');
  assert.equal(Array.from(out).length, 255);
  assert.ok(out.isWellFormed());
});

test('safeFileName: Leerzeichen, die nach dem Kürzen am Ende des Namens vor der Endung stehen, werden entfernt', () => {
  assert.equal(safeFileName('a'.repeat(250) + ' ' + 'z'.repeat(8) + '.pdf'), 'a'.repeat(250) + '.pdf');
});

test('safeFileName: Punkt und Doppelpunkt-Namen bleiben unverändert (Hinweis: „.“ und „..“ sind als Dateiname weiter möglich)', () => {
  assert.equal(safeFileName('.'), '.');
  assert.equal(safeFileName('..'), '..');
});

// ---------- limiter: Last ----------

test('limiter: bei 5 Aufgaben und max 2 laufen nie mehr als 2 gleichzeitig, auch wenn beim Wecken neue Aufgaben ankommen', async () => {
  const run = limiter(2);
  let active = 0, peak = 0, done = 0;
  const gates: (() => void)[] = [];
  const extra: Promise<void>[] = [];
  const task = (spawn = false) => async () => {
    active++; peak = Math.max(peak, active);
    await new Promise<void>((r) => gates.push(r));
    active--; done++;
    // genau im Moment des Weckens kommen neue Aufgaben an (nicht abwarten, sonst hielte die Aufgabe ihren eigenen Platz)
    if (spawn) extra.push(run(task()));
  };
  const all = [run(task(true)), run(task(true)), run(task()), run(task()), run(task())];
  // Gates der Reihe nach öffnen, bis alles (5 + 2 späte) durch ist
  for (let guard = 0; guard < 100 && done < 7; guard++) {
    await new Promise((r) => setImmediate(r));
    gates.shift()?.();
  }
  await Promise.all([...all, ...extra]);
  assert.ok(peak <= 2, `Spitze ${peak}`);
  assert.equal(peak, 2);
  assert.equal(done, 7);
  assert.equal(active, 0);
});

test('limiter: Stresslauf mit 60 Aufgaben nach festem Plan, die teils selbst neue starten, überschreitet nie max und lässt keine zurück', async () => {
  const run = limiter(2);
  let active = 0, peak = 0, finished = 0;
  const all: Promise<void>[] = [];
  // Fester Plan statt Zufall: Dauer in Mikrotask-Schritten, jede dritte Aufgabe startet eine Folgeaufgabe
  const job = (i: number, depth: number): Promise<void> => {
    const p = run(async () => {
      active++; peak = Math.max(peak, active);
      for (let k = 0; k < (i * 7) % 5; k++) await Promise.resolve();
      if (depth < 1 && i % 3 === 0) all.push(job(i + 1000, depth + 1));
      active--; finished++;
    });
    return p;
  };
  for (let i = 0; i < 60; i++) all.push(job(i, 0));
  for (let n = -1; n !== all.length;) { n = all.length; await Promise.all(all); }
  assert.equal(all.length, 80); // 60 + 20 Folgeaufgaben
  assert.equal(finished, 80);
  assert.equal(peak, 2);
  assert.equal(active, 0);
});

test('limiter: eine fehlschlagende Aufgabe reicht den Fehler weiter und gibt ihren Platz trotzdem frei', async () => {
  const run = limiter(1);
  const bad = run(async () => { throw new Error('kaputt'); });
  const next = run(async () => 'ok');
  await assert.rejects(bad, /kaputt/);
  assert.equal(await next, 'ok');
  assert.equal(await run(async () => 'wieder frei'), 'wieder frei');
});

test('limiter: max 0 oder negativ wird wie 1 behandelt, die Aufgaben laufen nacheinander', async () => {
  for (const max of [0, -3]) {
    const run = limiter(max);
    let active = 0, peak = 0;
    await Promise.all(Array.from({ length: 4 }, () => run(async () => { active++; peak = Math.max(peak, active); await Promise.resolve(); active--; })));
    assert.equal(peak, 1);
  }
});

test('limiter: der Rückgabewert der Aufgabe kommt beim Aufrufer an, die Reihenfolge der Wartenden bleibt', async () => {
  const run = limiter(1);
  const order: number[] = [];
  const res = await Promise.all([1, 2, 3].map((n) => run(async () => { await Promise.resolve(); order.push(n); return n * 10; })));
  assert.deepEqual(res, [10, 20, 30]);
  assert.deepEqual(order, [1, 2, 3]);
});

test('safeFileName: lange Namen behalten ihre Endung, höchstens 255 Codepoints', () => {
  const out = safeFileName('x'.repeat(300) + '.pdf');
  assert.ok(out.endsWith('.pdf'));
  assert.equal(Array.from(out).length, 255);
  assert.ok(safeFileName('😀'.repeat(300) + '.docx').endsWith('.docx'));
});

test('safeFileName: Pfadtrenner werden zu Unterstrichen', () => {
  assert.equal(safeFileName('../etc\\passwd/x.pdf'), '.._etc_passwd_x.pdf');
});

// ---------- Schätzung gegen den echten MailComposer ----------

test('conservativeMailSize: Text und HTML mit Umlauten und „=“ bleiben für viele Muster über der echten Größe (MailComposer)', async () => {
  const pieces = ['ä', 'ö€', '=', '=3D', 'ü', '😀', 'x', ' ', '\n', '\r\n', '<p>', '</p>', '=\n', '="a"', '&amp;', 'ß'];
  let seed = 12345;
  const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff);
  for (let round = 0; round < 40; round++) {
    const build = (len: number) => { let o = ''; for (let k = 0; k < len; k++) o += pieces[next() % pieces.length]; return o; };
    const text = build(200 + (round * 37) % 1500);
    const html = '<html><body>' + build(200 + (round * 53) % 1500) + '</body></html>';
    const raw = await new MailComposer({ from: 'a@example.org', to: 'b@example.de', subject: 'Betreff', text, html }).compile().build();
    const est = conservativeMailSize([], Buffer.byteLength(text), Buffer.byteLength(html));
    assert.ok(raw.length < est, `Muster ${round}: tatsächlich ${raw.length}, geschätzt ${est}`);
  }
});

test('conservativeMailSize: nur „=“ und nur Umlaute, ohne Zeilenumbruch (ungünstigste Kodierung), bleiben über der echten Größe', async () => {
  for (const ch of ['=', 'ä', '€']) {
    const text = ch.repeat(5000);
    const raw = await new MailComposer({ from: 'a@example.org', to: 'b@example.de', subject: 'x', text, html: `<p>${text}</p>` }).compile().build();
    assert.ok(raw.length < conservativeMailSize([], Buffer.byteLength(text), Buffer.byteLength(`<p>${text}</p>`)), ch);
  }
});
