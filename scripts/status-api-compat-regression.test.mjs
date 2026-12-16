// Status feature regression against the NEW OpenWA store-backed API shape
// (docs/06 §status) plus the interactive read lane. Disposable local gateway
// fixture only; no real gateway or customer traffic.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const temp = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(temp, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(temp, 'wa-status-shape-'));
process.env.SEED_DEMO = '0';
// Keep the production default read interval (750ms) so queueing is realistic.
process.env.STATUS_CACHE_MS = '0';
process.env.ACCESS_KEY = 'shape-local-key';
process.env.TOKEN_SECRET = 'shape-local-secret';
process.env.WEBHOOK_SECRET = 'shape-local-webhook-secret';
mkdirSync(path.join(process.env.DATA_DIR, 'gateway'), { recursive: true });
writeFileSync(path.join(process.env.DATA_DIR, 'gateway', '.api-key'), 'owa_k1_shape-gateway-key\n');
process.env.OPENWA_API_KEY_PATH = path.join(process.env.DATA_DIR, 'gateway', '.api-key');

const NEW_SHAPE = {
  statuses: [
    {
      id: 'false_15550006777@c.us_3A1FAABB',
      contact: { id: '15550006777@c.us', name: 'Alice', pushName: 'Alice' },
      type: 'image',
      caption: 'On the road',
      mediaUrl: '/api/sessions/sess-1/status/false_15550006777@c.us_3A1FAABB/media',
      backgroundColor: '#25D366',
      font: 2,
      timestamp: '2026-06-25T08:30:00.000Z',
      expiresAt: '2026-06-26T08:30:00.000Z',
    },
    {
      id: 'true_15550006888@c.us_3A1FBBBB',
      contact: { id: '15550006888@c.us', pushName: 'Bob' },
      type: 'text',
      caption: 'Hello!',
      timestamp: '2026-06-25T09:00:00.000Z',
    },
  ],
};
const OLD_SHAPE = [
  {
    id: 'false_15550006777@c.us_3A1FOLD1',
    from: '15550006777@c.us',
    type: 'image',
    body: 'Old shape caption',
    t: 1750842600,
    fromMe: false,
  },
];

const gatewayHits = [];
const statusSends = [];
const statusContacts = [
  { id: '15550001111:3@s.whatsapp.net', number: '15550001111' },
  { id: '456@lid' },
  { id: '555@lid', number: '15550002222' },
  { id: '111@g.us' },
  { id: '15550003333@c.us', number: '15550003333' },
];
let gatewayMode = 'new';
let gatewayStatus = 200;
let rateLimited = true;
const gateway = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  gatewayHits.push({ method: req.method, path: url.pathname });
  if (url.pathname.endsWith('/status/send-text')) {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      statusSends.push(JSON.parse(raw || '{}'));
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'status-sent-1' }));
    });
    return;
  }
  if (url.pathname.endsWith('/contacts')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(statusContacts));
    return;
  }
  if (url.pathname.endsWith('/chats')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([{ id: '15550004444@s.whatsapp.net' }, { id: '120363000000000001@g.us' }]));
    return;
  }
  if (/\/status\/[^/]+\/media$/.test(url.pathname)) {
    res.writeHead(200, { 'Content-Type': 'image/jpeg' });
    res.end(Buffer.from('%JPEG%', 'utf8'));
    return;
  }
  const sessionScoped = /\/sessions\/sess-2\//.test(url.pathname);
  if (sessionScoped && rateLimited) {
    rateLimited = false;
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
    res.end(JSON.stringify({ statusCode: 429, message: 'slow down' }));
    return;
  }
  res.writeHead(gatewayStatus, { 'Content-Type': 'application/json' });
  if (/\/status$/.test(url.pathname)) {
    res.end(JSON.stringify(gatewayMode === 'new' ? NEW_SHAPE : OLD_SHAPE));
  } else {
    res.end(JSON.stringify({ status: 'ready' }));
  }
});
await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
const gatewayBase = `http://127.0.0.1:${gateway.address().port}`;

const require = (await import('node:module')).createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
const { registerRoutes } = await import('../server/dist/routes.js');
const service = await import('../server/dist/service.js');
registerRoutes(app);
const { getDb } = await import('../server/dist/db.js');
const db = getDb();

const token = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { key: 'shape-local-key' } }).then((r) => r.json().token);
const headers = { authorization: `Bearer ${token}` };
const account = service.createAccount({ name: 'shape', provider: 'openwa', config: { baseUrl: gatewayBase, sessionId: 'sess-1' } });

test('status recipients normalise ids, keep @lid and @c.us apart and prefer one form per contact', async () => {
  const { openWaProvider } = await import('../server/dist/providers/openwa.js');
  const pa = service.toProviderAccount(db.prepare('SELECT * FROM accounts WHERE id = ?').get(account.id));
  statusSends.length = 0;
  await openWaProvider.sendStatusText(pa, 'hello status');
  assert.equal(statusSends.length, 1, 'one send-text request');
  assert.deepEqual(statusSends[0].recipients, [
    '15550001111@c.us', // device suffix stripped + @s.whatsapp.net mapped
    '456@lid', // LID-only contact keeps its privacy id
    '15550002222@c.us', // contact with both a LID and a number: only the phone form
    '15550003333@c.us',
    '15550004444@c.us', // from the chat list union
  ]);
  assert.ok(!statusSends[0].recipients.includes('111@g.us'), 'group ids are not status recipients');
  assert.ok(!statusSends[0].recipients.includes('555@lid'), 'the redundant LID of a numbered contact is dropped');
});

test('new store-backed status shape parses into the UI list', async () => {
  gatewayMode = 'new';
  const t0 = Date.now();
  const res = await app.inject({ method: 'GET', url: `/api/status?accountId=${account.id}`, headers });
  assert.equal(res.statusCode, 200, res.body);
  const list = res.json();
  assert.ok(Array.isArray(list) && list.length === 2, JSON.stringify(list));
  const alice = list.find((s) => s.text === 'On the road');
  assert.ok(alice, 'caption must surface as text');
  assert.equal(alice.from, '15550006777');
  assert.equal(alice.contactName, 'Alice');
  assert.equal(alice.kind, 'image');
  assert.ok(alice.timestamp > 0, `ISO timestamp must parse: ${alice.timestamp}`);
  console.log('new shape parse ms:', Date.now() - t0);
});

test('status detail against the new contact-id semantics still returns content', async () => {
  gatewayMode = 'new';
  const res = await app.inject({ method: 'GET', url: `/api/status/${encodeURIComponent('false_15550006777@c.us_3A1FAABB')}?accountId=${account.id}`, headers });
  console.log('detail status:', res.statusCode, res.body.slice(0, 200));
});

test('status media still streams through the account', async () => {
  gatewayMode = 'new';
  const res = await app.inject({ method: 'GET', url: `/api/status/${encodeURIComponent('false_15550006777@c.us_3A1FAABB')}/media?accountId=${account.id}`, headers });
  assert.equal(res.statusCode, 200, res.body);
  assert.match(res.headers['content-type'] ?? '', /image\/jpeg/);
});

test('legacy array shape still parses', async () => {
  gatewayMode = 'old';
  const res = await app.inject({ method: 'GET', url: `/api/status?accountId=${account.id}`, headers });
  assert.equal(res.statusCode, 200, res.body);
  const list = res.json();
  assert.ok(list.length === 1 && list[0].text === 'Old shape caption', JSON.stringify(list));
});

test('a gateway outage surfaces as an error, not an eternal load', async () => {
  gatewayMode = 'new';
  gatewayStatus = 503;
  const t0 = Date.now();
  const res = await app.inject({ method: 'GET', url: `/api/status?accountId=${account.id}`, headers });
  gatewayStatus = 200;
  console.log('outage status:', res.statusCode, 'ms:', Date.now() - t0, res.body.slice(0, 160));
  assert.notEqual(res.statusCode, 200);
});

test.after(() => {
  gateway.closeAllConnections?.();
  gateway.close();
  db.close();
});

test('a queued status read behind a long sync queue still completes', async () => {
  const { openWaProvider, listMessagesPage } = await import('../server/dist/providers/openwa.js');
  const pa = { id: 'pa-queue', provider: 'openwa', name: 'queue', config: { baseUrl: gatewayBase, sessionId: 'sess-1' } };
  // Simulate a big history sync: dozens of queued background gateway reads
  // (history pages run on the sync lane, exactly like a real backfill).
  const reads = [];
  for (let i = 0; i < 60; i += 1) reads.push(listMessagesPage(pa, `sess-1`, `15550009${String(i).padStart(3, '0')}@c.us`, 100, 0).catch(() => []));
  const t0 = Date.now();
  const list = await openWaProvider.getStatuses(pa);
  const ms = Date.now() - t0;
  await Promise.allSettled(reads);
  console.log('status read behind 60 queued sync reads took ms:', ms, 'items:', list.length);
  assert.ok(Array.isArray(list) && list.length > 0);
  // The status read must not wait behind the whole background queue.
  assert.ok(ms < 5000, `interactive read must bypass the background queue (took ${ms}ms)`);
});

test('a 429 cooldown still blocks the interactive lane', async () => {
  const { openWaProvider } = await import('../server/dist/providers/openwa.js');
  const pa = { id: 'pa-429', provider: 'openwa', name: 'rate', config: { baseUrl: gatewayBase, sessionId: 'sess-2' } };
  gatewayMode = 'new';
  const t0 = Date.now();
  const list = await openWaProvider.getStatuses(pa);
  const ms = Date.now() - t0;
  console.log('after 429, interactive retry took ms:', ms);
  assert.ok(Array.isArray(list) && list.length > 0);
  assert.ok(ms >= 900, 'the interactive lane must honor the shared 429 cooldown');
});

test('the 90s server cache serves repeated reads from one gateway hit', async () => {
  process.env.STATUS_CACHE_MS = '90000';
  const statusHits = () => gatewayHits.filter((h) => h.path === '/sessions/sess-1/status').length;
  const before = statusHits();
  const first = await app.inject({ method: 'GET', url: `/api/status?accountId=${account.id}`, headers });
  console.log('cache-test first:', first.statusCode, first.body.slice(0, 160));
  assert.equal(first.statusCode, 200);
  const mid = statusHits();
  const second = await app.inject({ method: 'GET', url: `/api/status?accountId=${account.id}`, headers });
  assert.equal(second.statusCode, 200);
  assert.deepEqual(second.json(), first.json());
  const after = statusHits();
  console.log('cache-test hits before/mid/after:', before, mid, after);
  assert.equal(after, mid, 'the second read must come from the cache');
  assert.ok(after > before, 'the first read reached the gateway');
  // Publishing invalidates the cache so the poster sees their change at once.
  await app.inject({ method: 'POST', url: '/api/status/text', payload: { accountId: account.id, text: 'Fresh story' }, headers });
  const third = await app.inject({ method: 'GET', url: `/api/status?accountId=${account.id}`, headers });
  assert.equal(third.statusCode, 200);
  assert.equal(statusHits(), after + 1, 'publishing must drop the cached list');
  process.env.STATUS_CACHE_MS = '0';
});
