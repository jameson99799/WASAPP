// Account backup (archive) regression: admin deletions keep the whole chat
// history readable, staff unbinding keeps the account, media cache survives.
// Disposable SQLite + local gateway fixture; no real traffic.
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const tempRoot = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(tempRoot, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(tempRoot, 'wa-archive-'));
process.env.SEED_DEMO = '0';
process.env.OPENWA_READ_INTERVAL_MS = '0';
process.env.ACCESS_KEY = 'archive-admin';
process.env.TOKEN_SECRET = 'archive-secret';
process.env.WEBHOOK_SECRET = 'archive-webhook';
const require = (await import('node:module')).createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
const { registerRoutes } = await import('../server/dist/routes.js');
const { authContext } = await import('../server/dist/auth.js');
const service = await import('../server/dist/service.js');
const { openWaProvider } = await import('../server/dist/providers/openwa.js');
app.addHook('preHandler', async (req, reply) => {
  const url = req.raw.url ?? '';
  if (!url.startsWith('/api/') || url.startsWith('/api/auth/login') || url.startsWith('/api/webhooks/') || url.startsWith('/api/avatar') || url.startsWith('/api/public-config') || url.startsWith('/api/version')) return;
  const header = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
  if (!authContext(token)) return reply.code(401).send({ error: 'unauthorized' });
});
registerRoutes(app);
const { getDb } = await import('../server/dist/db.js');
const db = getDb();

// Gateway fixture: sessions always exist unless the test toggles goneSessions.
const sessionsSeen = [];
let goneSessions = new Set();
let reconnects = 0;
const gateway = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean); // sessions, <id>, ...
  sessionsSeen.push(url.pathname);
  const isCreate = req.method === 'POST' && parts[0] === 'sessions';
  if (isCreate) {
    let body = '';
    for await (const chunk of req) body += chunk;
    const name = JSON.parse(body || '{}').name ?? 'created';
    reconnects += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: `sess-created-${reconnects}`, name }));
    return;
  }
  const sessionId = parts[1] ?? '';
  if (req.method === 'GET' && url.pathname.endsWith('/sessions')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([]));
    return;
  }
  if (goneSessions.has(sessionId)) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ statusCode: 404, message: 'not found' }));
    return;
  }
  if (url.pathname.endsWith('/logout')) {
    goneSessions.add(sessionId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (url.pathname.endsWith('/status')) {
    res.end(JSON.stringify({ statuses: [] }));
  } else {
    res.end(JSON.stringify({ status: 'connected' }));
  }
});
await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
const gatewayBase = `http://127.0.0.1:${gateway.address().port}`;

const login = async (key) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { key } });
const adminToken = (await login('archive-admin')).json().token;
const adminHeaders = { authorization: `Bearer ${adminToken}` };

const account = service.createAccount({ name: 'Backup phone', provider: 'openwa', config: { baseUrl: gatewayBase, sessionId: 'sess-backup' } });
const conv = service.ensureConversation(account.id, '15550003000@c.us', 'Backup customer');
const message = service.ingest(account.id, { waChatId: '15550003000@c.us', waMessageId: 'arch-1', text: 'Backup text', type: 'text', timestamp: Date.now() }, { translate: false });
// Pre-warm the media cache exactly like a served download would.
const mediaDir = path.join(String(process.env.DATA_DIR), 'media-cache');
mkdirSync(mediaDir, { recursive: true });
writeFileSync(path.join(mediaDir, `${message.id}.bin`), Buffer.from('JPEGDATA'));
writeFileSync(path.join(mediaDir, `${message.id}.json`), JSON.stringify({ contentType: 'image/jpeg', at: Date.now() }));

test('admin delete archives instead of destroying the backup', async () => {
  const res = await app.inject({ method: 'DELETE', url: `/api/accounts/${account.id}`, headers: adminHeaders });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().archived, true);
  // Gone from the workspace lists…
  assert.equal((await app.inject({ method: 'GET', url: '/api/accounts', headers: adminHeaders })).json().some((a) => a.id === account.id), false);
  // …but fully readable from the backup.
  const archive = (await app.inject({ method: 'GET', url: '/api/archive', headers: adminHeaders })).json();
  const row = archive.find((a) => a.id === account.id);
  assert.ok(row, 'archived account must be listed');
  assert.equal(row.conversations, 1);
  assert.equal(row.messages, 1);
  const convs = (await app.inject({ method: 'GET', url: `/api/archive/${account.id}/conversations`, headers: adminHeaders })).json();
  assert.equal(convs.length, 1);
  assert.equal(convs[0].id, conv.id);
  // Chat history is still served directly.
  const msgs = (await app.inject({ method: 'GET', url: `/api/conversations/${conv.id}/messages?limit=50`, headers: adminHeaders })).json();
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].text, 'Backup text');
});

test('media stays readable from the local cache after archiving', async () => {
  const res = await app.inject({ method: 'GET', url: `/api/messages/${message.id}/media`, headers: adminHeaders });
  assert.equal(res.statusCode, 200, res.body);
  assert.match(res.headers['content-type'] ?? '', /image\/jpeg/);
  assert.ok(res.body.includes('JPEGDATA') || res.rawPayload?.includes?.('JPEGDATA'));
  assert.ok(existsSync(path.join(mediaDir, `${message.id}.bin`)), 'cache file must survive archiving');
});

test('archived accounts ignore webhooks', async () => {
  service.ingest(account.id, { waChatId: '15550003000@c.us', waMessageId: 'arch-2', text: 'Late webhook', type: 'text', timestamp: Date.now() }, { translate: false });
  const rows = service.listMessages(conv.id);
  assert.equal(rows.find((m) => m.waMessageId === 'arch-2'), undefined, 'ingest must drop archived-account events');
  assert.ok(rows.some((m) => m.waMessageId === 'arch-1'));
});

test('restore brings the account back to the workspace', async () => {
  const res = await app.inject({ method: 'POST', url: `/api/accounts/${account.id}/restore`, headers: adminHeaders });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((await app.inject({ method: 'GET', url: '/api/accounts', headers: adminHeaders })).json().some((a) => a.id === account.id), true);
  assert.equal((await app.inject({ method: 'GET', url: '/api/archive', headers: adminHeaders })).json().some((a) => a.id === account.id), false);
  // Re-archive for the purge test.
  await app.inject({ method: 'DELETE', url: `/api/accounts/${account.id}`, headers: adminHeaders });
});

test('purging the backup removes chat rows and cached media files', async () => {
  const res = await app.inject({ method: 'DELETE', url: `/api/archive/${account.id}`, headers: adminHeaders });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().messages, 1);
  assert.equal((await app.inject({ method: 'GET', url: '/api/archive', headers: adminHeaders })).json().length, 0);
  assert.equal(existsSync(path.join(mediaDir, `${message.id}.bin`)), false, 'cached media must be purged with the backup');
  assert.equal(existsSync(path.join(mediaDir, `${message.id}.json`)), false, 'cached media must be purged with the backup');
});

test('staff unbinding keeps the account in the admin workspace', async () => {
  // Gateway defaults so the staff can create their own account later.
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { gatewayBaseUrl: gatewayBase, gatewayApiKey: 'owa_k1_x' }, headers: adminHeaders });
  await app.inject({ method: 'POST', url: '/api/staff', payload: { label: 'Dana', loginKey: 'DANA123', accountId: '' }, headers: adminHeaders });
  const staffToken = (await login('dana123')).json().token;
  const staffHeaders = { authorization: `Bearer ${staffToken}` };
  const created = await app.inject({ method: 'POST', url: '/api/accounts', payload: { name: 'Dana phone', provider: 'openwa' }, headers: staffHeaders });
  assert.equal(created.statusCode, 200, created.body);
  const accountId = created.json().id;
  assert.ok((await app.inject({ method: 'GET', url: '/api/accounts', headers: adminHeaders })).json().some((a) => a.id === accountId), 'staff-created account belongs to the admin workspace');
  // Staff deletes the staff-side binding only.
  const unbind = await app.inject({ method: 'DELETE', url: '/api/my-binding', headers: staffHeaders });
  assert.equal(unbind.statusCode, 200, unbind.body);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/accounts', headers: staffHeaders })).json(), []);
  assert.ok((await app.inject({ method: 'GET', url: '/api/accounts', headers: adminHeaders })).json().some((a) => a.id === accountId), 'admin keeps the account and its chats');
  const staffRow = getDb().prepare("SELECT account_id FROM staff_users WHERE login_key = 'DANA123'").get();
  assert.equal(staffRow.account_id, '', 'the staff row stays for a future binding');
});

test('staff can rename its own bound account but nothing else', async () => {
  await app.inject({ method: 'POST', url: '/api/staff', payload: { label: 'Eve', loginKey: 'EVE1234', accountId: '' }, headers: adminHeaders });
  const staffToken = (await login('EVE1234')).json().token;
  const staffHeaders = { authorization: `Bearer ${staffToken}` };
  const created = await app.inject({ method: 'POST', url: '/api/accounts', payload: { name: 'Eve phone', provider: 'openwa' }, headers: staffHeaders });
  const accountId = created.json().id;
  const renamed = await app.inject({ method: 'PATCH', url: `/api/accounts/${accountId}`, payload: { name: 'Eve 售后号' }, headers: staffHeaders });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.equal(renamed.json().name, 'Eve 售后号');
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/accounts/${accountId}`, payload: { name: 'x', config: { baseUrl: 'http://evil' } }, headers: staffHeaders })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/accounts/${account.id ?? 'acc-other'}`, payload: { name: 'nope' }, headers: staffHeaders })).statusCode, 404);
});

test('re-scanning after unlink recreates the gateway session and merges back', async () => {
  goneSessions = new Set(['sess-relink']);
  const pa = { id: 'pa-relink', provider: 'openwa', name: 'Relink phone', config: { baseUrl: gatewayBase, sessionId: 'sess-relink', apiKey: 'owa_k1_x' } };
  const result = await openWaProvider.connect(pa);
  assert.match(String(result.sessionId), /^sess-created-\d+$/, 'connect must recreate a deleted gateway session');
  assert.equal(result.status, 'connected');
  assert.ok(reconnects >= 1, 'connect must recreate a deleted gateway session');
  assert.ok(sessionsSeen.includes(`/sessions/${result.sessionId}/start`), 'the recreated session is started');
});

test.after(async () => {
  gateway.closeAllConnections?.();
  await new Promise((resolve) => gateway.close(resolve));
  db.close();
});
