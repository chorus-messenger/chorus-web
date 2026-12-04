import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanSubject, compatible, defaultCountry, emailOfChat, parseRecipient, phoneOfChat, recipientErrorText, recipientText, usernameOfChat } from './recipient.js';
import type { Network, RecipientKind } from './types.js';

/** CHORUS_COUNTRY für die Dauer von fn setzen (undefined = entfernen) und danach den alten Wert wiederherstellen */
function withCountry<T>(value: string | undefined, fn: () => T): T {
  const old = process.env.CHORUS_COUNTRY;
  if (value === undefined) delete process.env.CHORUS_COUNTRY; else process.env.CHORUS_COUNTRY = value;
  try { return fn(); }
  finally { if (old === undefined) delete process.env.CHORUS_COUNTRY; else process.env.CHORUS_COUNTRY = old; }
}
const phone = (v: string) => ({ ok: true, kind: 'phone', value: v });
const invalid = { ok: false, code: 'invalid' };

// ---------- Telefonnummern ----------

test('parseRecipient: Nummer mit Pluszeichen bleibt unverändert', () => {
  assert.deepEqual(parseRecipient('+491701234567'), phone('+491701234567'));
});

test('parseRecipient: Leerzeichen, Bindestriche, Klammern, Schrägstrich und Punkte werden entfernt', () => {
  assert.deepEqual(parseRecipient('+49 (170) 123-4567'), phone('+491701234567'));
  assert.deepEqual(parseRecipient('+49 170/1234.567'), phone('+491701234567'));
});

test('parseRecipient: führende 0 wird zur Landesvorwahl 49', () => {
  withCountry(undefined, () => assert.deepEqual(parseRecipient('0170 1234567'), phone('+491701234567')));
});

test('parseRecipient: 00 wird zu Plus', () => {
  assert.deepEqual(parseRecipient('0049 170 1234567'), phone('+491701234567'));
});

test('parseRecipient: CHORUS_COUNTRY ersetzt die Vorwahl bei führender 0', () => {
  withCountry('41', () => assert.deepEqual(parseRecipient('079 123 45 67'), phone('+41791234567')));
});

test('parseRecipient: CHORUS_COUNTRY mit Pluszeichen und Leerraum wird akzeptiert', () => {
  withCountry(' +43 ', () => assert.deepEqual(parseRecipient('0664 1234567'), phone('+436641234567')));
});

test('parseRecipient: ungültiger CHORUS_COUNTRY ergibt 49', () => {
  for (const bad of ['abc', '', '4911', '4 9']) {
    withCountry(bad, () => {
      assert.equal(defaultCountry(), '49', `Wert „${bad}“`);
      assert.deepEqual(parseRecipient('0170 1234567'), phone('+491701234567'));
    });
  }
});

test('parseRecipient: CHORUS_COUNTRY ändert eine Nummer mit + nicht', () => {
  withCountry('41', () => assert.deepEqual(parseRecipient('+491701234567'), phone('+491701234567')));
});

test('parseRecipient: zu kurze Nummer wird abgelehnt', () => {
  assert.deepEqual(parseRecipient('+49123'), invalid);
});

test('parseRecipient: 15 Ziffern sind erlaubt, 16 nicht', () => {
  assert.deepEqual(parseRecipient('+123456789012345'), phone('+123456789012345'));
  assert.deepEqual(parseRecipient('+1234567890123456'), invalid);
});

test('parseRecipient: Nummer ohne Vorwahl und ohne führende 0 wird abgelehnt', () => {
  assert.deepEqual(parseRecipient('1701234567'), invalid);
});

test('parseRecipient: Buchstaben in der Nummer werden abgelehnt', () => {
  assert.deepEqual(parseRecipient('+49 170 abc4567'), invalid);
});

// ---------- E-Mail ----------

test('parseRecipient: E-Mail-Adresse wird kleingeschrieben und getrimmt', () => {
  assert.deepEqual(parseRecipient('  Anna.Berger@Example.DE '), { ok: true, kind: 'email', value: 'anna.berger@example.de' });
});

test('parseRecipient: Adresse mit Pipe im Local-Part wird abgelehnt', () => {
  assert.deepEqual(parseRecipient('a|b@example.de'), invalid);
});

test('parseRecipient: leeres Domain-Label wird abgelehnt', () => {
  assert.deepEqual(parseRecipient('a@example..de'), invalid);
  assert.deepEqual(parseRecipient('a@.de'), invalid);
});

test('parseRecipient: Bindestrich am Rand eines Labels wird abgelehnt', () => {
  assert.deepEqual(parseRecipient('a@-example.de'), invalid);
  assert.deepEqual(parseRecipient('a@example-.de'), invalid);
});

test('parseRecipient: Label mit 64 Zeichen wird abgelehnt, mit 63 angenommen', () => {
  assert.deepEqual(parseRecipient(`a@${'b'.repeat(64)}.de`), invalid);
  assert.equal(parseRecipient(`a@${'b'.repeat(63)}.de`).ok, true);
});

test('parseRecipient: Adresse ohne Punkt in der Domain, mit kurzer oder zifferiger Endung wird abgelehnt', () => {
  assert.deepEqual(parseRecipient('a@localhost'), invalid);
  assert.deepEqual(parseRecipient('a@example.d'), invalid);
  assert.deepEqual(parseRecipient('a@example.123'), invalid);
});

test('parseRecipient: mehrere @ und leerer Local-Part werden abgelehnt', () => {
  assert.deepEqual(parseRecipient('a@b@example.de'), invalid);
  assert.deepEqual(parseRecipient('x@example.de, y@example.de'), invalid);
});

test('parseRecipient: Header-Injection mit Zeilenumbruch wird als Steuerzeichen abgelehnt', () => {
  assert.deepEqual(parseRecipient('a@b.de\r\nBcc: x@y.de'), { ok: false, code: 'control' });
});

// ---------- Steuerzeichen, Länge, Typ ----------

test('parseRecipient: Steuerzeichen werden abgelehnt', () => {
  for (const c of ['\x01', '\x7f', '\x85', '\u2028', '\u2029', '\x00', '\n']) {
    assert.deepEqual(parseRecipient(`+49170${c}1234567`), { ok: false, code: 'control' }, `U+${c.charCodeAt(0).toString(16)}`);
  }
});

test('parseRecipient: Länge über 254 wird abgelehnt, genau 254 nicht', () => {
  assert.deepEqual(parseRecipient(' '.repeat(241) + '+491701234567'), phone('+491701234567'));
  assert.deepEqual(parseRecipient(' '.repeat(242) + '+491701234567'), { ok: false, code: 'length' });
});

test('parseRecipient: Eingabe, die kein String ist, wird abgelehnt', () => {
  for (const v of [undefined, null, 49170, {}, ['a@b.de']]) assert.deepEqual(parseRecipient(v), { ok: false, code: 'type' });
});

test('parseRecipient: leere und nur aus Leerraum bestehende Eingabe wird abgelehnt', () => {
  assert.deepEqual(parseRecipient(''), { ok: false, code: 'type' });
  assert.deepEqual(parseRecipient('   '), { ok: false, code: 'type' });
});

// ---------- Benutzername ----------

test('parseRecipient: @max_m ist ein Benutzername und der Wert steht ohne @', () => {
  assert.deepEqual(parseRecipient('@max_m'), { ok: true, kind: 'username', value: 'max_m' });
});

test('parseRecipient: zu kurzer Benutzername oder Ziffer am Anfang wird abgelehnt', () => {
  assert.deepEqual(parseRecipient('@ab'), invalid);
  assert.deepEqual(parseRecipient('@1abc'), invalid);
});

test('parseRecipient: Benutzername mit 32 Zeichen ist erlaubt, mit 33 nicht', () => {
  assert.equal(parseRecipient('@' + 'a'.repeat(32)).ok, true);
  assert.deepEqual(parseRecipient('@' + 'a'.repeat(33)), invalid);
});

test('parseRecipient: „max_m“ ohne @ ist kein Benutzername', () => {
  const r = parseRecipient('max_m');
  assert.equal(r.ok, false);
  assert.ok(!('kind' in r));
});

// ---------- compatible ----------

test('compatible: Matrix aus Netz und Empfängerart', () => {
  const kinds: RecipientKind[] = ['phone', 'email', 'username'];
  const expected: Record<Network, RecipientKind[]> = {
    whatsapp: ['phone'],
    signal: ['phone'],
    telegram: ['phone', 'username'],
    email: ['email'],
    demo: ['phone', 'email', 'username'],
    notes: [],
  };
  for (const [network, allowed] of Object.entries(expected) as [Network, RecipientKind[]][]) {
    for (const kind of kinds) assert.equal(compatible(network, kind), allowed.includes(kind), `${network} / ${kind}`);
  }
});

// ---------- cleanSubject ----------

test('cleanSubject: Zeilenumbrüche und Steuerzeichen werden entfernt', () => {
  const out = cleanSubject('Hallo\r\nBcc: x@y.de\x00\x07\u2028Ende');
  assert.doesNotMatch(out, /[\x00-\x1f\x7f-\x9f\u2028\u2029]/);
  assert.equal(out, 'Hallo Bcc: x@y.de Ende');
});

test('cleanSubject: Leerraum wird zusammengezogen und getrimmt', () => {
  assert.equal(cleanSubject('  a   b \t c  '), 'a b c');
});

test('cleanSubject: auf 200 Zeichen gekürzt, 200 bleiben erhalten', () => {
  assert.equal(cleanSubject('a'.repeat(200)).length, 200);
  assert.equal(cleanSubject('a'.repeat(201)).length, 200);
  assert.equal(cleanSubject('a'.repeat(500)).length, 200);
});

test('cleanSubject: nach dem Kürzen steht am Ende kein Leerzeichen', () => {
  assert.equal(cleanSubject('a'.repeat(199) + ' bbb'), 'a'.repeat(199));
});

test('cleanSubject: Eingabe, die kein String ist, ergibt einen leeren Text', () => {
  assert.equal(cleanSubject(undefined), '');
  assert.equal(cleanSubject(42), '');
});

// ---------- phoneOfChat ----------

test('phoneOfChat: WhatsApp-JID liefert die volle Nummer', () => {
  assert.equal(phoneOfChat({ remoteId: '491701234567@s.whatsapp.net' }), '+491701234567');
});

test('phoneOfChat: WhatsApp-JID mit Gerätenummer :12 liefert die Nummer', () => {
  assert.equal(phoneOfChat({ remoteId: '491701234567:12@s.whatsapp.net' }), '+491701234567');
});

test('phoneOfChat: @lid ohne bekannte Nummer ergibt null', () => {
  assert.equal(phoneOfChat({ remoteId: '123456789012345@lid' }), null);
});

test('phoneOfChat: @lid mit info.phone liefert diese Nummer', () => {
  assert.equal(phoneOfChat({ remoteId: '123456789012345@lid', info: { phone: '+491701234567' } as any }), '+491701234567');
});

test('phoneOfChat: Signal-Chat mit +Nummer als ID liefert die Nummer', () => {
  assert.equal(phoneOfChat({ remoteId: '+491701234567' }), '+491701234567');
});

test('phoneOfChat: Signal-UUID mit info.phone liefert die Nummer, ohne info.phone null', () => {
  const uuid = '0b0a7e0e-6a3c-4f63-9d79-1c2f7f4a9c11';
  assert.equal(phoneOfChat({ remoteId: uuid, info: { phone: '+49 170 1234567' } as any }), '+491701234567');
  assert.equal(phoneOfChat({ remoteId: uuid }), null);
});

test('phoneOfChat: info.phone hat Vorrang vor der ID', () => {
  assert.equal(phoneOfChat({ remoteId: '+491701234567', info: { phone: '+4915112345678' } as any }), '+4915112345678');
});

test('phoneOfChat: unbrauchbares info.phone fällt auf die ID zurück', () => {
  assert.equal(phoneOfChat({ remoteId: '+491701234567', info: { phone: 'keine' } as any }), '+491701234567');
});

// ---------- emailOfChat ----------

test('emailOfChat: nimmt peer.id kleingeschrieben', () => {
  assert.equal(emailOfChat({ remoteId: 'x|abc', peer: { id: 'Anna@Example.DE', name: 'Anna' } }), 'anna@example.de');
});

test('emailOfChat: ohne peer wird der Teil der remoteId vor dem | genommen', () => {
  assert.equal(emailOfChat({ remoteId: 'anna@example.de|0123456789' }), 'anna@example.de');
});

test('emailOfChat: ungültige Adresse oder kein E-Mail-Chat ergibt null', () => {
  assert.equal(emailOfChat({ remoteId: 'x|abc', peer: { id: 'kein-mail', name: 'x' } }), null);
  assert.equal(emailOfChat({ remoteId: '+491701234567' }), null);
});

// ---------- usernameOfChat ----------

test('usernameOfChat: Telegram-Chat liefert den Namen ohne @', () => {
  assert.equal(usernameOfChat({ remoteId: '1', network: 'telegram', info: { username: 'max_m' } as any }), 'max_m');
  assert.equal(usernameOfChat({ remoteId: '1', network: 'telegram', info: { username: '@max_m' } as any }), 'max_m');
});

test('usernameOfChat: Demo-Chat liefert den Namen', () => {
  assert.equal(usernameOfChat({ remoteId: '1', network: 'demo', info: { username: 'max_m' } as any }), 'max_m');
});

test('usernameOfChat: Signal-Benutzername zählt nicht', () => {
  assert.equal(usernameOfChat({ remoteId: '1', network: 'signal', info: { username: 'max_m.01' } as any }), null);
});

test('usernameOfChat: ohne Netz, ohne Namen und mit ungültigem Namen ergibt null', () => {
  assert.equal(usernameOfChat({ remoteId: '1', info: { username: 'max_m' } as any }), null);
  assert.equal(usernameOfChat({ remoteId: '1', network: 'telegram' }), null);
  assert.equal(usernameOfChat({ remoteId: '1', network: 'telegram', info: { username: 'ab' } as any }), null);
});

// ---------- weitere gültige und ungültige Eingaben ----------

test('parseRecipient: Adresse mit Plus-Tag, Subdomain und Bindestrich in der Domain ist gültig', () => {
  assert.deepEqual(parseRecipient('anna+tag@example.de'), { ok: true, kind: 'email', value: 'anna+tag@example.de' });
  assert.equal(parseRecipient('a@mail.example.co.uk').ok, true);
  assert.equal(parseRecipient('a@my-domain.de').ok, true);
});

test('parseRecipient: Adresse mit Anzeigename, Strichpunkt oder Anführungszeichen wird abgelehnt', () => {
  for (const bad of ['Anna <a@b.de>', 'a@b.de;c@d.de', '"a b"@x.de']) assert.deepEqual(parseRecipient(bad), invalid, bad);
});

test('parseRecipient: LF, Tab und abschließendes LF in der Adresse gelten als Steuerzeichen', () => {
  for (const bad of ['a@b.de\nBcc: x@y.de', 'a@b.de\tx', 'a@b.de\n']) assert.deepEqual(parseRecipient(bad), { ok: false, code: 'control' }, JSON.stringify(bad));
});

test('parseRecipient: @abcd (zu kurz) und @ allein sind ungültig', () => {
  assert.deepEqual(parseRecipient('@abcd'), invalid);
  assert.deepEqual(parseRecipient('@'), invalid);
});

test('parseRecipient: Groß-/Kleinschreibung des Benutzernamens bleibt erhalten', () => {
  assert.deepEqual(parseRecipient('@Max_M'), { ok: true, kind: 'username', value: 'Max_M' });
});

test('parseRecipient: 7 Ziffern sind gültig, 6 nicht', () => {
  assert.deepEqual(parseRecipient('+1234567'), phone('+1234567'));
  assert.deepEqual(parseRecipient('+123456'), invalid);
});

// ---------- recipientText, recipientErrorText ----------

test('recipientText: das Ergebnis liest parseRecipient wieder als denselben Empfänger ein', () => {
  for (const raw of ['+49 170 1234567', 'Anna@Example.DE', '@Max_M']) {
    const p = parseRecipient(raw);
    assert.ok(p.ok);
    const r = { kind: p.kind, value: p.value };
    assert.deepEqual(parseRecipient(recipientText(r)), p, raw);
  }
});

test('recipientText: Benutzername bekommt wieder ein @', () => {
  assert.equal(recipientText({ kind: 'username', value: 'max_m' }), '@max_m');
  assert.equal(recipientText({ kind: 'phone', value: '+491701234567' }), '+491701234567');
});

test('recipientErrorText: jeder Fehlercode hat einen eigenen, nicht leeren Text', () => {
  const texts = (['type', 'length', 'control', 'invalid'] as const).map((c) => recipientErrorText(c));
  for (const t of texts) assert.ok(t.length > 0);
  assert.equal(new Set(texts).size, 4);
});

// ---------- weitere Chat-Auswertung ----------

test('phoneOfChat: WhatsApp-Gruppe (@g.us) ergibt null', () => {
  assert.equal(phoneOfChat({ remoteId: '120363012345678901@g.us' }), null);
  assert.equal(phoneOfChat({ remoteId: '491701234567-1600000000@g.us' }), null);
});

test('emailOfChat: CR/LF in peer.id ergibt null', () => {
  assert.equal(emailOfChat({ remoteId: 'x|abc', peer: { id: 'a@b.de\r\nBcc: x@y.de', name: 'x' } }), null);
});

// ---------- cleanSubject: Surrogatpaare ----------

test('cleanSubject: ein Emoji an der Grenze wird ganz weggelassen, nicht zerschnitten', () => {
  const out = cleanSubject('a'.repeat(199) + '\u{1F600}');
  assert.equal(out, 'a'.repeat(199));
  assert.doesNotMatch(out, /[\uD800-\uDFFF]/);
});

test('cleanSubject: ein Emoji, das noch hineinpasst, bleibt erhalten', () => {
  const out = cleanSubject('a'.repeat(198) + '\u{1F600}b');
  assert.equal(out, 'a'.repeat(198) + '\u{1F600}');
  assert.equal(out.length, 200);
});

// ---------- Grenzen, unsichtbare Zeichen, IDN ----------

test('parseRecipient: Local-Part mit 64 Zeichen ist gültig, mit 65 ungültig', () => {
  assert.equal(parseRecipient(`${'a'.repeat(64)}@example.de`).ok, true);
  assert.deepEqual(parseRecipient(`${'a'.repeat(65)}@example.de`), invalid);
});

test('parseRecipient: unsichtbare und Bidi-Zeichen werden als Steuerzeichen abgelehnt', () => {
  for (const c of ['\u200b', '\u202e', '\u00ad', '\u200f', '\u2060', '\u2066', '\ufeff']) {
    assert.deepEqual(parseRecipient(`a@b.de${c}`), { ok: false, code: 'control' }, `U+${c.charCodeAt(0).toString(16)}`);
    assert.deepEqual(parseRecipient(`+49170${c}1234567`), { ok: false, code: 'control' }, `U+${c.charCodeAt(0).toString(16)}`);
  }
});

// Tatsächliches Verhalten: Domains mit Umlauten (IDN in Unicode-Schreibweise) werden abgelehnt; nur die Punycode-Form xn-- geht durch
test('parseRecipient: IDN-Domain in Unicode-Schreibweise wird abgelehnt, die Punycode-Form angenommen', () => {
  assert.deepEqual(parseRecipient('a@münchen.de'), invalid);
  assert.equal(parseRecipient('a@xn--mnchen-3ya.de').ok, true);
});

test('parseRecipient: @abcde (5 Zeichen) ist ein gültiger Benutzername', () => {
  assert.deepEqual(parseRecipient('@abcde'), { ok: true, kind: 'username', value: 'abcde' });
});

test('emailOfChat: leere peer.id nutzt den Teil der remoteId vor dem |', () => {
  assert.equal(emailOfChat({ remoteId: 'anna@example.de|abc', peer: { id: '', name: 'x' } }), 'anna@example.de');
});

test('usernameOfChat: E-Mail- und WhatsApp-Chats ergeben null, auch mit info.username', () => {
  assert.equal(usernameOfChat({ remoteId: '1', network: 'email', info: { username: 'max_m' } as any }), null);
  assert.equal(usernameOfChat({ remoteId: '1', network: 'whatsapp', info: { username: 'max_m' } as any }), null);
});

test('cleanSubject: unsichtbare Zeichen werden durch ein Leerzeichen ersetzt', () => {
  assert.equal(cleanSubject('a\u200bb'), 'a b');
  assert.equal(cleanSubject('a\u202eb'), 'a b');
  assert.equal(cleanSubject('a\ufeffb\u00adc'), 'a b c');
});
