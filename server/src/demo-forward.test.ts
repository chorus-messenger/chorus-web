import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { DemoAdapter } from './adapters/demo.js';
import type { AdapterEvents } from './types.js';

// Der Demo-Adapter antwortet zeitverzögert; mit Fake-Zeitgeber bleibt kein Timer offen
mock.timers.enable({ apis: ['setTimeout'] });
after(() => mock.timers.reset());

const events = () => ({ status() {}, log() {}, chat() {}, message() {} } as unknown as AdapterEvents);
const code = (n: number) => (e: any) => e?.statusCode === n;

test('Demo: fetchAttachment liefert für das PDF Bytes, die mit %PDF beginnen und mit %%EOF enden', async () => {
  const d = new DemoAdapter(events());
  const buf = await d.fetchAttachment('mail-angebot', 'x', 0, { remoteRef: 'pdf' });
  assert.ok(Buffer.isBuffer(buf));
  assert.equal(buf.subarray(0, 4).toString('latin1'), '%PDF');
  assert.match(buf.toString('latin1').trimEnd(), /%%EOF$/);
});

test('Demo: fetchAttachment ohne bekannte Referenz wirft „Keine Datei“', async () => {
  const d = new DemoAdapter(events());
  await assert.rejects(d.fetchAttachment('x', 'y', 0, {}), /Keine Datei/);
});

test('Demo: sendForward liefert eine ID und sperrt danach den Betreff des neuen Chats (409)', async () => {
  const d = new DemoAdapter(events());
  const t = await d.startDirect({ kind: 'email', value: 'anna@example.de' }, { subject: 'Alt' });
  const id = await d.sendForward!(t.remoteId, { text: 'Kopf', files: [{ data: Buffer.from('x'), name: 'a.pdf', mime: 'application/pdf' }] });
  assert.ok(id);
  await assert.rejects(d.retitle(t.remoteId, 'Neu'), code(409));
});
