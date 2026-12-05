import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { MAIL_HEAD, cleanMailText, dropAliases, retitleThread, threadIdFor, threadOwner, htmlToText, normSubject, replyHeaders, reSanitizeMailHtml, sanitizeMailHtml, threadKey, tidyPlainText } from './mailtext.js';

test('Betreff ohne Re/AW/WG', () => {
  assert.equal(normSubject('AW: Re: WG: Angebot Küche'), 'Angebot Küche');
  assert.equal(normSubject('Re[2]: Termin'), 'Termin');
  assert.equal(normSubject('Rechnung 12'), 'Rechnung 12');
});

test('Zitat nach „Am … schrieb“ entfernt', () => {
  const t = 'Passt, bis Freitag!\n\nViele Grüße\nAnna\n\nAm 10.11.2026 um 14:02 schrieb Wayne <w@x.de>:\n> Wie wäre Freitag?\n> Gruß';
  assert.equal(cleanMailText(t), 'Passt, bis Freitag!\n\nViele Grüße\nAnna');
});

test('Outlook-Block und Signatur-Trenner', () => {
  const t = 'Danke dir.\n-- \nAnna Berger\nTel 0170\n\nVon: Wayne\nGesendet: Montag\nAn: Anna\nBetreff: x\n\nalt';
  assert.equal(cleanMailText(t), 'Danke dir.');
  const o = 'Hallo\n\nVon: Wayne <w@x.de>\nGesendet: Montag, 10. November\nAn: Anna\nBetreff: Test\n\nalter Text';
  assert.equal(cleanMailText(o), 'Hallo');
});

test('Eingetragene Signatur und „Von meinem iPhone gesendet“', () => {
  const sig = 'Wayne von Ometzinski\nIntersphere\nwww.intersphere.me';
  assert.equal(cleanMailText('Klingt gut!\n\nWayne von Ometzinski\nIntersphere\nwww.intersphere.me', [sig]), 'Klingt gut!');
  assert.equal(cleanMailText('Ok\n\nVon meinem iPhone gesendet'), 'Ok');
});

test('HTML ohne Gmail-Zitat', () => {
  const html = '<div dir="ltr">Hallo <b>Wayne</b>,<br>anbei die Datei.<p>Gruß&nbsp;Tom</p></div><div class="gmail_quote">On Mon wrote:<blockquote>alt</blockquote></div>';
  assert.equal(htmlToText(html), 'Hallo Wayne,\nanbei die Datei.\nGruß Tom');
});

test('Beleg-HTML: Bilder, versteckter Vorschautext und lange Links fallen weg', () => {
  const html = '<html><head><style>p{}</style></head><body><span style="display:none;max-height:0">Vorschau</span>'
    + '<table><tr><td><img src="https://x/logo.png" alt="Logo"></td></tr><tr><td>Receipt from Anthropic</td><td>€21.42</td></tr>'
    + '<tr><td><a href="https://dashboard.stripe.com/receipts/invoices/CAcQARoXChVhY2N0XzFSeXJzQm51bmNzWmZzOS">Download receipt</a></td></tr></table></body></html>';
  assert.equal(htmlToText(html), 'Receipt from Anthropic €21.42\nDownload receipt');
});

test('Klartext: Bild-Platzhalter und lange Links in Klammern entfernt', () => {
  const t = 'Paid (invoice illustration [https://stripe-images.s3.amazonaws.com/emails/invoices_invoice_illustration.png])\nDownload receipt (https://dashboard.stripe.com/receipts/invoices/CAcQARoXChVhY2N0XzFSeXJzQm51bmNzWmZzOS)';
  assert.equal(tidyPlainText(t), 'Paid (invoice illustration)\nDownload receipt');
});

test('HTML für die Originalansicht ohne Skripte und Event-Attribute', () => {
  const s = sanitizeMailHtml('<p onclick="x()">Hi<script>alert(1)</script><a href="javascript:x()">a</a><img src="cid:logo@x"></p>', { 'logo@x': 'data:image/png;base64,AA' });
  assert.ok(!/script>|onclick|javascript:/i.test(s.replace(/script-src/g, '')));
  assert.ok(s.includes('src="data:image/png;base64,AA"'));
  assert.ok(s.includes('Content-Security-Policy'));
});

test('Eigener Kopf landet nicht im <style> der Mail (CSS als Text)', () => {
  const mail = '<html><head><style type="text/css">body { color: red; }</style></head><body><p>Hi</p></body></html>';
  const s = sanitizeMailHtml(mail);
  assert.ok(s.includes('<style type="text/css">body { color: red; }</style>'));
  // früher gespeichert: Kopf mitten im <style>, wird beim Ausliefern repariert
  const broken = mail.replace('<style type="text/css">', '<style type="text/css">' + MAIL_HEAD);
  const fixed = reSanitizeMailHtml(broken);
  assert.ok(fixed.includes('<style type="text/css">body { color: red; }</style>'));
  assert.equal(fixed.split(MAIL_HEAD).length, 2);
});

// ---------- Thread-Schlüssel und Antwort-Kopfzeilen ----------
test('threadKey: Groß-/Kleinschreibung der Adresse ändert den Schlüssel nicht', () => {
  assert.equal(threadKey('Anna@Example.DE', 'Angebot'), threadKey('anna@example.de', 'Angebot'));
});

test('threadKey: „Re:“ und Groß-/Kleinschreibung im Betreff ändern den Schlüssel nicht', () => {
  assert.equal(threadKey('a@x.de', 'Re: AW: Angebot'), threadKey('a@x.de', 'angebot'));
});

test('threadKey: verschiedene Betreffe und verschiedene Adressen ergeben verschiedene Schlüssel', () => {
  assert.notEqual(threadKey('a@x.de', 'Angebot'), threadKey('a@x.de', 'Rechnung'));
  assert.notEqual(threadKey('a@x.de', 'Angebot'), threadKey('b@x.de', 'Angebot'));
});

test('threadKey: leerer, fehlender und nur aus „Re:“ bestehender Betreff ergeben den (kein Betreff)-Schlüssel', () => {
  const k = threadKey('a@x.de', '(kein Betreff)');
  assert.equal(threadKey('a@x.de', ''), k);
  assert.equal(threadKey('a@x.de', undefined), k);
  assert.equal(threadKey('a@x.de', null), k);
  assert.equal(threadKey('a@x.de', 'Re:'), k);
});

test('threadKey: entspricht der alten Formel, damit bestehende Chats gleich bleiben', () => {
  const lc = (s: string) => s.trim().toLowerCase();
  const old = (peer: string, subj: string) => `${peer}|${createHash('sha1').update(lc(normSubject(subj) || '(kein Betreff)')).digest('hex').slice(0, 10)}`;
  for (const subj of ['Angebot Küche', 'Re: Angebot Küche', 'AW: WG: Termin [3]', '', '  Leerraum  ', 'Ärger mit ÜBERSCHRIFT']) {
    assert.equal(threadKey('anna@example.de', subj), old('anna@example.de', subj), `Betreff „${subj}“`);
  }
});

test('replyHeaders: ohne lastMid kein „Re:“, kein inReplyTo und keine references', () => {
  const h = replyHeaders({ subj: 'Angebot', refs: [] });
  assert.deepEqual(h, { subject: 'Angebot' });
  assert.ok(!('inReplyTo' in h) && !('references' in h));
});

test('replyHeaders: ohne lastMid werden auch vorhandene refs nicht verwendet', () => {
  assert.deepEqual(replyHeaders({ subj: 'Angebot', refs: ['<a@x>'] }), { subject: 'Angebot' });
});

test('replyHeaders: mit lastMid kommen „Re:“, inReplyTo und references', () => {
  assert.deepEqual(replyHeaders({ subj: 'Angebot', lastMid: '<2@x>', refs: ['<1@x>', '<2@x>'] }),
    { subject: 'Re: Angebot', inReplyTo: '<2@x>', references: ['<1@x>', '<2@x>'] });
});

test('replyHeaders: mit lastMid und ohne refs bleibt references leer', () => {
  const h = replyHeaders({ subj: 'Angebot', lastMid: '<2@x>', refs: [] });
  assert.equal(h.subject, 'Re: Angebot');
  assert.equal((h as any).references, undefined);
});

// ---------- Threads, Aliase und stabile Chat-IDs ----------

type TRef = { peer: string; subj: string };
const PEER = 'anna@example.de';
const KEY = (subj: string, peer = PEER) => threadKey(peer, subj);

/**
 * Invariante aus mailtext.ts: threadKey(peer, subj) === remoteId ODER alias[threadKey(peer, subj)] === remoteId.
 * Schärfer: Jeder Thread ist über seinen eigenen Betreff auch eindeutig auffindbar (threadOwner === eigene ID)
 */
function assertInvariant(threads: Record<string, TRef>, alias: Record<string, string>) {
  for (const [id, t] of Object.entries(threads)) {
    const k = threadKey(t.peer, t.subj);
    assert.ok(k === id || alias[k] === id, `Invariante verletzt für ${id} (${t.subj})`);
    assert.equal(threadOwner(threads, alias, t.peer, t.subj), id, `Besitz nicht eindeutig für ${id} (${t.subj})`);
  }
  // Keine veralteten Aliase: jeder Alias zeigt auf einen vorhandenen Thread, dessen aktueller Betreff genau diesen Schlüssel ergibt
  for (const [k, id] of Object.entries(alias)) {
    assert.ok(Object.hasOwn(threads, id), `Alias ${k} zeigt auf fehlenden Thread ${id}`);
    assert.equal(threadKey(threads[id].peer, threads[id].subj), k, `veralteter Alias auf ${id}`);
  }
}

/** Neuer Thread wie in handle()/startDirect(): ID bestimmen, Thread und Alias eintragen */
function addThread(threads: Record<string, TRef>, alias: Record<string, string>, subj: string, peer = PEER) {
  const own = threadIdFor(threads, alias, peer, subj);
  threads[own.id] ??= { peer, subj };
  if (own.alias) alias[own.alias] = own.id;
  return own.id;
}

test('threadIdFor: ohne vorhandenen Thread ist die ID der Schlüssel, ohne Alias', () => {
  const r = threadIdFor({}, {}, PEER, 'Angebot');
  assert.deepEqual(r, { id: KEY('Angebot') });
});

test('threadIdFor: vorhandener Thread zum Betreff ergibt dessen ID', () => {
  const threads = { [KEY('Angebot')]: { peer: PEER, subj: 'Angebot' } };
  assert.deepEqual(threadIdFor(threads, {}, PEER, 'Angebot'), { id: KEY('Angebot') });
});

test('threadOwner: ohne Thread und ohne Alias ist niemand Besitzer', () => {
  assert.equal(threadOwner({}, {}, PEER, 'Angebot'), null);
});

test('threadOwner: Groß-/Kleinschreibung, „Re:“ und Adresse in Großbuchstaben ergeben denselben Besitzer', () => {
  const threads = { [KEY('Angebot')]: { peer: PEER, subj: 'Angebot' } };
  assert.equal(threadOwner(threads, {}, 'Anna@Example.DE', 'AW: Re: ANGEBOT'), KEY('Angebot'));
});

test('threadOwner: Alias zeigt auf den umbenannten Thread', () => {
  const threads: Record<string, TRef> = { [KEY('Alt')]: { peer: PEER, subj: 'Alt' } };
  const alias: Record<string, string> = {};
  assert.ok(retitleThread(threads, alias, KEY('Alt'), 'Neu'));
  assert.equal(threadOwner(threads, alias, PEER, 'Neu'), KEY('Alt'));
  assert.equal(threadOwner(threads, alias, PEER, 're: NEU'), KEY('Alt'));
});

test('threadOwner: Alias auf einen nicht vorhandenen Thread wird ignoriert', () => {
  const alias = { [KEY('Neu')]: 'gibt-es-nicht' };
  assert.equal(threadOwner({}, alias, PEER, 'Neu'), null);
  assert.deepEqual(threadIdFor({}, alias, PEER, 'Neu'), { id: KEY('Neu') });
});

test('threadOwner: Thread unter dem Schlüssel, der inzwischen einen anderen Betreff trägt, ist kein Besitzer', () => {
  // Thread steht unter dem alten Schlüssel, heißt aber „Neu“: der alte Betreff gehört ihm nicht mehr
  const threads = { [KEY('Alt')]: { peer: PEER, subj: 'Neu' } };
  assert.equal(threadOwner(threads, {}, PEER, 'Alt'), null);
});

test('retitleThread: Umbenennen setzt subj und genau einen Alias, die ID bleibt', () => {
  const threads: Record<string, TRef> = { [KEY('Alt')]: { peer: PEER, subj: 'Alt' } };
  const alias: Record<string, string> = {};
  assert.equal(retitleThread(threads, alias, KEY('Alt'), 'Neu'), true);
  assert.deepEqual(Object.keys(threads), [KEY('Alt')]);
  assert.equal(threads[KEY('Alt')].subj, 'Neu');
  assert.deepEqual(alias, { [KEY('Neu')]: KEY('Alt') });
  assertInvariant(threads, alias);
});

test('retitleThread: Rückbenennung auf den ursprünglichen Betreff entfernt den Alias', () => {
  const threads: Record<string, TRef> = { [KEY('Alt')]: { peer: PEER, subj: 'Alt' } };
  const alias: Record<string, string> = {};
  retitleThread(threads, alias, KEY('Alt'), 'Neu');
  assert.equal(retitleThread(threads, alias, KEY('Alt'), 'Alt'), true);
  assert.deepEqual(alias, {});
  assert.equal(threads[KEY('Alt')].subj, 'Alt');
  assertInvariant(threads, alias);
});

test('retitleThread: mehrfaches Umbenennen hinterlässt nur einen Alias pro Thread', () => {
  const threads: Record<string, TRef> = { [KEY('Alt')]: { peer: PEER, subj: 'Alt' } };
  const alias: Record<string, string> = {};
  for (const s of ['Eins', 'Zwei', 'Drei']) {
    assert.ok(retitleThread(threads, alias, KEY('Alt'), s));
    assertInvariant(threads, alias);
  }
  assert.deepEqual(alias, { [KEY('Drei')]: KEY('Alt') });
});

test('retitleThread: nur andere Schreibweise ändert subj, aber nicht die Aliase', () => {
  const threads: Record<string, TRef> = { [KEY('Alt')]: { peer: PEER, subj: 'Alt' } };
  const alias: Record<string, string> = {};
  assert.ok(retitleThread(threads, alias, KEY('Alt'), 'ALT'));
  assert.equal(threads[KEY('Alt')].subj, 'ALT');
  assert.deepEqual(alias, {});
});

test('retitleThread: Kollision mit einem anderen Thread ergibt false und ändert nichts', () => {
  const threads: Record<string, TRef> = { [KEY('A')]: { peer: PEER, subj: 'A' }, [KEY('B')]: { peer: PEER, subj: 'B' } };
  const alias: Record<string, string> = {};
  const before = structuredClone({ threads, alias });
  assert.equal(retitleThread(threads, alias, KEY('B'), 'a'), false);
  assert.deepEqual({ threads, alias }, before);
});

test('retitleThread: Kollision mit dem Alias eines anderen Threads ergibt false und ändert nichts', () => {
  const threads: Record<string, TRef> = { [KEY('A')]: { peer: PEER, subj: 'A' }, [KEY('B')]: { peer: PEER, subj: 'B' } };
  const alias: Record<string, string> = {};
  retitleThread(threads, alias, KEY('A'), 'Neu');
  const before = structuredClone({ threads, alias });
  assert.equal(retitleThread(threads, alias, KEY('B'), 'Neu'), false);
  assert.deepEqual({ threads, alias }, before);
});

test('retitleThread: unbekannte remoteId ergibt false', () => {
  assert.equal(retitleThread({}, {}, 'x', 'Neu'), false);
});

test('threadIdFor: Schlüssel durch einen wegbenannten Thread belegt ergibt k~2, dann k~3', () => {
  const threads: Record<string, TRef> = {};
  const alias: Record<string, string> = {};
  const first = addThread(threads, alias, 'Alt');
  retitleThread(threads, alias, first, 'Neu');
  assertInvariant(threads, alias);

  const second = addThread(threads, alias, 'Alt');
  assert.equal(second, `${KEY('Alt')}~2`);
  assert.equal(alias[KEY('Alt')], second);
  assertInvariant(threads, alias);

  retitleThread(threads, alias, second, 'Noch neuer');
  const third = addThread(threads, alias, 'Alt');
  assert.equal(third, `${KEY('Alt')}~3`);
  assertInvariant(threads, alias);
  assert.equal(threadOwner(threads, alias, PEER, 'Neu'), first);
  assert.equal(threadOwner(threads, alias, PEER, 'Noch neuer'), second);
  assert.equal(threadOwner(threads, alias, PEER, 'Alt'), third);
});

test('threadIdFor: eine weitere Mail zum alten Betreff landet im neuen Thread, nicht in einem dritten', () => {
  const threads: Record<string, TRef> = {};
  const alias: Record<string, string> = {};
  const first = addThread(threads, alias, 'Alt');
  retitleThread(threads, alias, first, 'Neu');
  const second = addThread(threads, alias, 'Alt');
  assert.equal(addThread(threads, alias, 'Re: ALT'), second);
  assert.equal(addThread(threads, alias, 'Neu'), first);
  assert.equal(Object.keys(threads).length, 2);
});

test('threadIdFor: Antwort auf den neuen Betreff eines umbenannten Threads landet in diesem Thread', () => {
  const threads: Record<string, TRef> = {};
  const alias: Record<string, string> = {};
  const id = addThread(threads, alias, 'Alt');
  retitleThread(threads, alias, id, 'Neu');
  assert.deepEqual(threadIdFor(threads, alias, PEER, 'Re: Neu'), { id });
});

test('Threads verschiedener Gegenüber mit gleichem Betreff kollidieren nicht', () => {
  const threads: Record<string, TRef> = {};
  const alias: Record<string, string> = {};
  const a = addThread(threads, alias, 'Alt', 'anna@example.de');
  const b = addThread(threads, alias, 'Alt', 'tom@example.de');
  assert.notEqual(a, b);
  assert.ok(retitleThread(threads, alias, a, 'Neu'));
  assert.ok(retitleThread(threads, alias, b, 'Neu'));
  assertInvariant(threads, alias);
});

test('dropAliases: entfernt nur Aliase, die auf die remoteId zeigen', () => {
  const alias = { k1: 'a', k2: 'b', k3: 'a' };
  dropAliases(alias, 'a');
  assert.deepEqual(alias, { k2: 'b' });
});

test('dropAliases: unbekannte remoteId lässt alles unverändert', () => {
  const alias = { k1: 'a' };
  dropAliases(alias, 'x');
  assert.deepEqual(alias, { k1: 'a' });
});

// Alle echten Schlüssel enthalten „|“; wirken kann nur eine von außen kommende remoteId (retitle/dropAliases) und ein manipulierter Alias-Wert
test('Prototype-Pollution: Alias-Wert wie constructor/__proto__ zeigt auf keinen Thread, niemand wird Besitzer', () => {
  for (const v of ['__proto__', 'constructor', 'toString']) {
    const alias = { [KEY('Neu')]: v };
    assert.equal(threadOwner({}, alias, PEER, 'Neu'), null, v);
    assert.deepEqual(threadIdFor({}, alias, PEER, 'Neu'), { id: KEY('Neu') }, v);
  }
});

test('Prototype-Pollution: dropAliases mit __proto__ oder constructor als remoteId ändert nichts und lässt das Prototyp-Objekt in Ruhe', () => {
  const alias: Record<string, string> = { k: 'a' };
  for (const id of ['__proto__', 'constructor', 'toString']) dropAliases(alias, id);
  assert.deepEqual(alias, { k: 'a' });
  assert.equal(Object.getPrototypeOf(alias), Object.prototype);
});

test('Prototype-Pollution: remoteId constructor/__proto__/toString ohne Thread ergibt false statt Fehler', () => {
  for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) assert.equal(retitleThread({}, {}, id, 'Neu'), false, id);
});

test('retitleThread: Rückbenennung auf einen Betreff, dessen Schlüssel ein ~2-Thread besetzt, ergibt false und ändert nichts', () => {
  const threads: Record<string, TRef> = {};
  const alias: Record<string, string> = {};
  const a = addThread(threads, alias, 'Alt');
  assert.ok(retitleThread(threads, alias, a, 'Neu'));
  const b = addThread(threads, alias, 'Alt');
  assert.equal(b, `${KEY('Alt')}~2`);
  const before = structuredClone({ threads, alias });
  assert.equal(retitleThread(threads, alias, a, 'Alt'), false);
  assert.deepEqual({ threads, alias }, before);
  assertInvariant(threads, alias);
});

test('retitleThread: ein anderer Thread darf auf den frei gewordenen alten Betreff umbenannt werden und wird dessen Besitzer', () => {
  const threads: Record<string, TRef> = {};
  const alias: Record<string, string> = {};
  const a = addThread(threads, alias, 'Alt');
  const b = addThread(threads, alias, 'B');
  assert.ok(retitleThread(threads, alias, a, 'Neu'));
  assert.ok(retitleThread(threads, alias, b, 'Alt'));
  assert.equal(alias[KEY('Alt')], b);
  assert.equal(threadOwner(threads, alias, PEER, 'Alt'), b);
  assert.equal(threadOwner(threads, alias, PEER, 'Neu'), a);
  assertInvariant(threads, alias);
});

test('Legacy: ein Thread, dessen subj nicht zur ID passt, hat keinen Besitzer; der Betreff der ID wird als neuer Thread mit ~2 angelegt', () => {
  // Dokumentiert das aktuelle Verhalten: ohne Alias wird so ein Thread nicht gefunden (kein Selbstheilen)
  const threads: Record<string, TRef> = { [KEY('Alt')]: { peer: PEER, subj: 'Anderer' } };
  assert.equal(threadOwner(threads, {}, PEER, 'Anderer'), null);
  assert.equal(threadOwner(threads, {}, PEER, 'Alt'), null);
  assert.deepEqual(threadIdFor(threads, {}, PEER, 'Alt'), { id: `${KEY('Alt')}~2`, alias: KEY('Alt') });
  assert.deepEqual(threadIdFor(threads, {}, PEER, 'Anderer'), { id: KEY('Anderer') });
});

// ---------- Zufallsfolge mit festem Seed ----------

/** Kleiner deterministischer Zufallsgenerator (mulberry32), keine Abhängigkeit */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

for (const seed of [1, 42, 20261204]) {
  test(`Zufallsfolge (Seed ${seed}): nach jedem Schritt gilt die Invariante samt eindeutigem Besitz`, () => {
    const rnd = prng(seed);
    const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
    const subjects = ['A', 'B', 'C', 'D', 'Neu'];
    const peers = ['anna@example.de', 'tom@example.de'];
    const threads: Record<string, TRef> = {};
    const alias: Record<string, string> = {};
    const seen = { add: 0, retitle: 0, retitleRefused: 0, del: 0 };
    for (let i = 0; i < 400; i++) {
      const r = rnd();
      const ids = Object.keys(threads);
      if (r < 0.45 || !ids.length) {
        const subj = pick(subjects), peer = pick(peers);
        const id = addThread(threads, alias, subj, peer);
        assert.equal(threadOwner(threads, alias, peer, subj), id);
        seen.add++;
      } else if (r < 0.85) {
        const id = pick(ids);
        const ok = retitleThread(threads, alias, id, pick(subjects));
        if (ok) seen.retitle++; else seen.retitleRefused++;
      } else {
        const id = pick(ids);
        delete threads[id];
        dropAliases(alias, id);
        seen.del++;
      }
      assertInvariant(threads, alias);
    }
    // Die Folge muss alle Operationen wirklich ausgeführt haben, sonst prüft sie nichts
    assert.ok(seen.add > 20 && seen.retitle > 20 && seen.retitleRefused > 0 && seen.del > 10, JSON.stringify(seen));
  });
}
