import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { logReq, loggerOptions, quietNotFound } from './logreq.js';

const ADDRESS_URL = '/api/chats/anna@example.de%7Cabc/messages?q=x';
const fakeReq = (over: Record<string, unknown> = {}) => ({
  method: 'GET', url: ADDRESS_URL, host: 'chorus.example.org', ip: '203.0.113.7', socket: { remotePort: 51234 },
  routeOptions: { url: '/api/chats/:id/messages' }, ...over,
});

test('logReq: mit Route steht das Routen-Template in url, weder Pfad noch Query', () => {
  const out = logReq(fakeReq());
  assert.equal(out.url, '/api/chats/:id/messages');
  assert.ok(!JSON.stringify(out).includes('?q=x'));
});

test('logReq: ohne routeOptions ist url „[redacted]“', () => {
  assert.equal(logReq(fakeReq({ routeOptions: undefined })).url, '[redacted]');
});

test('logReq: routeOptions ohne url oder mit einem Wert, der kein String ist, ergibt „[redacted]“', () => {
  assert.equal(logReq(fakeReq({ routeOptions: {} })).url, '[redacted]');
  assert.equal(logReq(fakeReq({ routeOptions: { url: 42 } })).url, '[redacted]');
  assert.equal(logReq(fakeReq({ routeOptions: { url: null } })).url, '[redacted]');
});

test('logReq: method, host, remoteAddress und remotePort werden übernommen', () => {
  assert.deepEqual(logReq(fakeReq()), {
    method: 'GET', url: '/api/chats/:id/messages', host: 'chorus.example.org', remoteAddress: '203.0.113.7', remotePort: 51234,
  });
});

test('logReq: aus req.url (Adresse im Pfad, Query) landet nichts im Ergebnis, auch nicht ohne Route', () => {
  for (const req of [fakeReq(), fakeReq({ routeOptions: undefined })]) {
    const text = JSON.stringify(logReq(req));
    assert.ok(!text.includes('anna'), text);
    assert.ok(!text.includes('example.de'), text);
    assert.ok(!text.includes('abc'), text);
    assert.ok(!text.includes('q=x'), text);
  }
});

test('logReq: fehlt socket, kommt remotePort als undefined statt eines Fehlers', () => {
  assert.equal(logReq(fakeReq({ socket: undefined })).remotePort, undefined);
});

// ---------- Verdrahtung mit echtem Fastify ----------

const UNKNOWN_URL = '/api/x/bob@example.org';
const FORBIDDEN = ['anna', 'example.de', 'bob', 'example.org', 'q=x'];

function collector() {
  const lines: string[] = [];
  return { lines, stream: { write(line: string) { lines.push(line); } } };
}

test('Fastify mit loggerOptions und quietNotFound: Adressen und Query erscheinen nirgends im Log, die Route steht als Template drin', async () => {
  const { lines, stream } = collector();
  const app = Fastify({ logger: { ...loggerOptions(stream, 'info'), base: null } });
  try {
    app.get('/api/chats/:id/messages', async () => ({ ok: true }));
    quietNotFound(app);
    const found = await app.inject({ method: 'GET', url: ADDRESS_URL });
    const missing = await app.inject({ method: 'GET', url: UNKNOWN_URL });
    assert.equal(found.statusCode, 200);
    assert.equal(missing.statusCode, 404);
    assert.deepEqual(missing.json(), { error: 'Nicht gefunden' });
    const log = lines.join('\n');
    assert.ok(log.length > 0);
    for (const word of FORBIDDEN) assert.ok(!log.includes(word), `Log enthält „${word}“`);
    assert.ok(log.includes('/api/chats/:id/messages'), log);
  } finally { await app.close(); }
});

test('Gegenprobe: Fastify mit Standard-Serializern loggt die Adresse, der Test misst also etwas', async () => {
  const { lines, stream } = collector();
  const app = Fastify({ logger: { level: 'info', stream, base: null } });
  try {
    app.get('/api/chats/:id/messages', async () => ({ ok: true }));
    await app.inject({ method: 'GET', url: ADDRESS_URL });
    await app.inject({ method: 'GET', url: UNKNOWN_URL });
    const log = lines.join('\n');
    assert.ok(log.includes('anna'), 'Route-Anfrage');
    assert.ok(log.includes('bob'), '404-Zeile');
  } finally { await app.close(); }
});

test('Dritte Probe: loggerOptions ohne quietNotFound loggt die Adresse über die Fastify-404-Meldung, quietNotFound ist also nötig', async () => {
  const { lines, stream } = collector();
  const app = Fastify({ logger: { ...loggerOptions(stream, 'info'), base: null } });
  try {
    app.get('/api/chats/:id/messages', async () => ({ ok: true }));
    const missing = await app.inject({ method: 'GET', url: UNKNOWN_URL });
    assert.equal(missing.statusCode, 404);
    assert.ok(lines.join('\n').includes('bob'));
  } finally { await app.close(); }
});
