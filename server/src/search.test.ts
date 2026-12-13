import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store, ftsQuery } from './db.js';

const store = () => new Store(mkdtempSync(join(tmpdir(), 'inbox-test-')), randomBytes(32));
const chat = (s: Store, remoteId: string) => s.upsertChat({ accountId: s.listAccountRows()[0]?.id ?? s.createAccount('signal', 'Test'), network: 'signal', remoteId, title: remoteId, kind: 'direct', lastTs: 0, lastText: '' } as any);
let n = 0;
const msg = (s: Store, chatId: string, text: string, extra: Record<string, unknown> = {}) => s.upsertMessage({ chatId, remoteId: 'r' + (n++), senderId: 'x', senderName: 'X', fromMe: false, ts: 1000 + n,
  text, replyToRemoteId: null, edited: false, deleted: false, attachments: [], status: 'received', ...extra } as any).msg;

test('Suche: Wortanfänge, ohne Akzente, mehrere Wörter, Dateinamen', () => {
  const s = store(); const c = chat(s, 'a');
  msg(s, c.id, 'Einladung zur Geburtstagsfeier am Samstag');
  msg(s, c.id, 'Grüße aus Köln');
  msg(s, c.id, '', { attachments: [{ fileId: 'f', name: 'Rechnung-März.pdf', mime: 'application/pdf', size: 1, kind: 'file' }] });
  assert.equal(s.search('geburtstag').length, 1);
  assert.equal(s.search('koln').length, 1);
  assert.equal(s.search('samstag geburtstag').length, 1);
  assert.equal(s.search('samstag köln').length, 0);
  assert.equal(s.search('rechnung').length, 1);
});

test('Suche: Index folgt Bearbeiten und Löschen', () => {
  const s = store(); const c = chat(s, 'b');
  const m = msg(s, c.id, 'alter Text');
  s.patchMessage(m.id, { text: 'neuer Inhalt' });
  assert.equal(s.search('alter').length, 0);
  assert.equal(s.search('inhalt').length, 1);
  s.removeMessage(m.id);
  assert.equal(s.search('inhalt').length, 0);
});

test('Suche: Filter nach Art und Zeitraum, auch ohne Suchwort', () => {
  const s = store(); const c = chat(s, 'c');
  msg(s, c.id, 'Foto', { attachments: [{ fileId: 'g', name: 'a.jpg', mime: 'image/jpeg', size: 1, kind: 'image' }] });
  msg(s, c.id, 'nur Text');
  assert.equal(s.search('', 50, undefined, undefined, { kind: 'media' }).length, 1);
  assert.equal(s.search('', 50, undefined, undefined, { after: 10_000 }).length, 0);
});

test('ftsQuery: Sonderzeichen werden zu Wortgrenzen', () => {
  assert.equal(ftsQuery('  '), null);
  assert.equal(ftsQuery('Anna "Berger"'), '"Anna"* "Berger"*');
});

test('Adressbuch: Suche, Geburtstage, Absendernamen in Gruppen', () => {
  const s = store();
  const acc = s.createAccount('whatsapp', 'WA');
  const direct = s.upsertChat({ accountId: acc, network: 'whatsapp', remoteId: '491701234567@s.whatsapp.net', title: '491701234567', kind: 'direct', lastTs: 1, lastText: '' } as any);
  const group = s.upsertChat({ accountId: acc, network: 'whatsapp', remoteId: 'g1@g.us', title: 'Familie', kind: 'group', lastTs: 1, lastText: '' } as any);
  s.replaceContacts([
    { name: 'Anna Berger', keys: ['491701234567'], bday: '1990-12-14' },
    { name: 'Max Muster', keys: ['491709999999'], bday: '0000-12-20' },
  ], () => 'x');
  const hits = s.searchContacts('anna');
  assert.equal(hits.length, 1); assert.equal(hits[0].chatId, direct.id);
  const b = s.birthdays(14, new Date(2026, 11, 13));
  assert.deepEqual(b.map((x) => [x.name, x.inDays, x.age]), [['Anna Berger', 1, 36], ['Max Muster', 7, null]]);
  const m = s.upsertMessage({ chatId: group.id, remoteId: 'x1', senderId: '491709999999@s.whatsapp.net', senderName: '+49 170 9999999', fromMe: false, ts: 5,
    text: 'Hallo', replyToRemoteId: null, edited: false, deleted: false, attachments: [], status: 'received' } as any).msg;
  assert.equal(m.senderName, 'Max Muster');
});
