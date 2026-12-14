import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from './db.js';
import { Hub } from './hub.js';

/** Minimaler Adapter: Nummer → WhatsApp-JID, @Name nur, wenn tg=true */
function fake(tg: boolean) {
  const calls: string[] = [];
  const f = () => ({
    start: async () => {}, stop: async () => {}, logout: async () => {}, input: async () => {},
    resolvePhone: async (p: string) => { calls.push(p); return { remoteId: `${p.slice(1)}@s.whatsapp.net`, title: p }; },
    ...(tg ? { resolveUsername: async (n: string) => { calls.push(n); return { remoteId: '777', title: 'Anna' }; } } : {}),
  }) as any;
  return { f, calls };
}

test('Neuer Chat: Nummer normalisieren, vorhandenen Chat nehmen, @Name nur bei Telegram, zusammenführen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-sc-'));
  const s = new Store(dir, randomBytes(32));
  const wa = fake(false), tg = fake(true);
  const hub = new Hub(s, { whatsapp: wa.f, telegram: tg.f } as any, dir);
  const w = await hub.addAccount('whatsapp', 'WhatsApp', {});
  const t = await hub.addAccount('telegram', 'Telegram', {});

  const c1 = await hub.startChat(w.id, '0170 123 4567');
  assert.equal(c1.remoteId, '491701234567@s.whatsapp.net');
  assert.deepEqual(wa.calls, ['+491701234567']);
  // Zweiter Versuch mit anderer Schreibweise: derselbe Chat, kein neuer Abgleich beim Messenger
  const c2 = await hub.startChat(w.id, '+49 (170) 1234567');
  assert.equal(c2.id, c1.id);
  assert.equal(wa.calls.length, 1);

  await assert.rejects(hub.startChat(w.id, '@anna_b'), /nur bei Telegram/);
  await assert.rejects(hub.startChat(w.id, '12'), /Ländervorwahl/);

  assert.equal(hub.phoneOfChat(c1.id), '+491701234567');
  const c3 = await hub.startChat(t.id, '@anna_b', { linkTo: c1.id });
  const a = s.getChat(c1.id)!, b = s.getChat(c3.id)!;
  assert.ok(a.link && a.link === b.link);
  assert.equal(a.sendVia, c3.id);
  await hub.stopAll();
});
