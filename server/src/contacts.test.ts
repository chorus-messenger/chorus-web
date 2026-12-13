import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseVcards, parseBooks } from './contacts.js';
import { phoneKey, chatKeys } from './db.js';

test('vCard: Name, Nummern, Bild, gefaltete Zeilen', () => {
  const png = Buffer.alloc(200, 7).toString('base64');
  const v = `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Anna Beispiel\r\nTEL;TYPE=CELL:0171 234 56\r\n 78\r\nitem1.EMAIL:anna@example.de\r\nPHOTO;ENCODING=b;TYPE=JPEG:${png}\r\nEND:VCARD\r\nBEGIN:VCARD\r\nVERSION:4.0\r\nN:Muster;Max;;;\r\nTEL:+31 6 1234 5678\r\nEND:VCARD\r\nBEGIN:VCARD\r\nFN:Ohne Nummer\r\nEND:VCARD\r\n`;
  const c = parseVcards(v);
  assert.equal(c.length, 2);
  assert.equal(c[0].name, 'Anna Beispiel');
  assert.deepEqual(c[0].phones, ['0171 234 5678']);
  assert.equal(c[0].photo?.length, 200);
  assert.equal(c[1].name, 'Max Muster');
});

test('Nummern und Chat-Schlüssel', () => {
  assert.equal(phoneKey('0171 2345678'), '491712345678');
  assert.equal(phoneKey('+49 (171) 234-5678'), '491712345678');
  assert.equal(phoneKey('0049 171 2345678'), '491712345678');
  assert.equal(phoneKey('112'), null);
  assert.deepEqual(chatKeys('491712345678@s.whatsapp.net'), ['491712345678']);
  assert.deepEqual(chatKeys('+491712345678'), ['491712345678']);
  assert.deepEqual(chatKeys('abc-uuid', '+31 6 12345678'), ['31612345678']);
  assert.deepEqual(chatKeys('x@y.de|abc', null, 'X@Y.de'), ['x@y.de']);
});

test('Adressbücher ohne automatisch erzeugte', () => {
  const xml = `<d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav">
<d:response><d:href>/remote.php/dav/addressbooks/users/w/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
<d:response><d:href>/remote.php/dav/addressbooks/users/w/contacts/</d:href><d:propstat><d:prop><d:displayname>Kontakte</d:displayname><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype></d:prop></d:propstat></d:response>
<d:response><d:href>/remote.php/dav/addressbooks/users/w/z-app-generated--contactsinteraction--recent/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype></d:prop></d:propstat></d:response>
</d:multistatus>`;
  assert.deepEqual(parseBooks(xml), [{ href: '/remote.php/dav/addressbooks/users/w/contacts/', name: 'Kontakte' }]);
});

test('Adressbuch-Quellen: Pfade nur für Nextcloud, URLs nur unterhalb der fremden Sammlung', async () => {
  const { Contacts } = await import('./contacts.js');
  const c = new Contacts({} as any, [
    { label: 'Nextcloud', auth: '', home: 'https://cloud.example.de/remote.php/dav/addressbooks/users/w/', full: false },
    { label: 'iCloud', auth: '', home: 'https://p63-contacts.icloud.com/123/carddavhome/', full: true },
  ]);
  assert.equal(c.okBook('/remote.php/dav/addressbooks/users/w/contacts/'), true);
  assert.equal(c.okBook('https://p63-contacts.icloud.com/123/carddavhome/card/'), true);
  assert.equal(c.okBook('https://p63-contacts.icloud.com/123/carddavhome/'), false);
  assert.equal(c.okBook('https://evil.example/123/carddavhome/card/'), false);
  assert.equal(c.okBook('/123/carddavhome/card/'), false);
});

test('Geburtstag aus der vCard', async () => {
  const { parseBday, parseVcards } = await import('./contacts.js');
  assert.equal(parseBday('1985-02-14'), '1985-02-14');
  assert.equal(parseBday('19850214'), '1985-02-14');
  assert.equal(parseBday('--0214'), '0000-02-14');
  assert.equal(parseBday('--02-14'), '0000-02-14');
  assert.equal(parseBday('1985-13-01'), null);
  const [c] = parseVcards('BEGIN:VCARD\r\nFN:Anna Berger\r\nTEL:+49 170 1234567\r\nBDAY:1990-12-14\r\nEND:VCARD');
  assert.equal(c.bday, '1990-12-14');
});
