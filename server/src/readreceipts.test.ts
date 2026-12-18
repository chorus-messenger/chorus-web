import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from './db.js';
import { Hub } from './hub.js';

/** Signal-artiger Adapter: merkt sich bestätigte Nachrichten, kann auf Wunsch fehlschlagen */
function fake() {
  const st = { read: [] as string[][], fail: false, ev: null as any };
  const f = ({ events }: any) => {
    st.ev = events;
    return {
      start: async () => {}, stop: async () => {}, logout: async () => {}, input: async () => {},
      markRead: async () => {},
      markReadMany: async (_c: string, ids: string[]) => { if (st.fail) throw new Error('nicht verbunden'); st.read.push(ids); },
    } as any;
  };
  return { f, st };
}
const msg = (ts: number, fromMe: boolean) => ({
  chatRemoteId: 'anna', remoteId: `${ts}:${fromMe ? 'me' : 'anna'}`, senderId: fromMe ? 'me' : 'anna', senderName: 'Anna', fromMe, ts,
  text: 'x', replyToRemoteId: null, edited: false, deleted: false, attachments: [], status: fromMe ? 'sent' : 'received',
});

test('Lesebestätigungen: alle ungelesenen, nach Neustart nichts vergessen, Fehler später nachholen, Uhrzeit des Absenders egal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-rr-'));
  const key = randomBytes(32);
  const s = new Store(dir, key);
  const a = fake();
  let hub = new Hub(s, { signal: a.f } as any, dir);
  const acc = await hub.addAccount('signal', 'Signal', {});
  const cid = `${acc.id}:anna`;
  const now = Date.now();
  a.st.ev.message(msg(now - 60_000, true));
  // Antwort mit nachgehender Uhr: „älter“ als meine Nachricht, kam aber gerade an → zählt als ungelesen
  a.st.ev.message(msg(now - 65_000, false));
  a.st.ev.message(msg(now - 50_000, false));
  assert.equal(s.getChat(cid)!.unread, 2);

  // Signal gerade weg: nichts geht raus, Zähler trotzdem 0
  a.st.fail = true;
  await hub.markRead(cid);
  assert.equal(a.st.read.length, 0);
  assert.equal(s.getChat(cid)!.unread, 0);

  // Neustart (Update): neuer Hub, Signal wieder da → beim nächsten Lesen kommen beide nachträglich raus
  await hub.stopAll();
  a.st.fail = false;
  hub = new Hub(s, { signal: a.f } as any, dir);
  await hub.startAll?.();
  a.st.ev?.message(msg(now - 40_000, false));
  await hub.markRead(cid);
  assert.deepEqual(a.st.read.at(-1), [`${now - 65_000}:anna`, `${now - 50_000}:anna`, `${now - 40_000}:anna`]);
  // Schon bestätigt: kein zweites Mal
  await hub.markRead(cid);
  assert.equal(a.st.read.length, 1);
  await hub.stopAll();
});
