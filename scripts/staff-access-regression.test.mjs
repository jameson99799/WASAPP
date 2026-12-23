// Staff sub-account regression. Disposable SQLite + local gateway fixture;
// no real customer traffic. Run after `npm run build --prefix server`.
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const tempRoot = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(tempRoot, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(tempRoot, 'wa-staff-'));
process.env.SEED_DEMO = '0';
process.env.OPENWA_READ_INTERVAL_MS = '0';
process.env.ACCESS_KEY = 'staff-test-admin-key';
process.env.TOKEN_SECRET = 'staff-test-secret';
process.env.WEBHOOK_SECRET = 'staff-test-webhook-secret';
mkdirSync(path.join(process.env.DATA_DIR, 'gateway'), { recursive: true });
writeFileSync(path.join(process.env.DATA_DIR, 'gateway', '.api-key'), 'owa_k1_staff-gateway-key\n');
process.env.OPENWA_API_KEY_PATH = path.join(process.env.DATA_DIR, 'gateway', '.api-key');

const require = (await import('node:module')).createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
const { registerRoutes } = await import('../server/dist/routes.js');
const { authContext } = await import('../server/dist/auth.js');
const service = await import('../server/dist/service.js');
const { addClient } = await import('../server/dist/ws.js');
// Same global Bearer guard as server/src/index.ts: revoked/invalid tokens are
// refused before routes run.
app.addHook('preHandler', async (req, reply) => {
  const url = req.raw.url ?? '';
  if (!url.startsWith('/api/') || url.startsWith('/api/auth/login') || url.startsWith('/api/webhooks/') || url.startsWith('/api/avatar') || url.startsWith('/api/public-config')) return;
  const header = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
  if (!authContext(token)) return reply.code(401).send({ error: 'unauthorized' });
});
registerRoutes(app);
const { getDb } = await import('../server/dist/db.js');
const db = getDb();

// Local OpenWA gateway fixture: every session reads as connected, /status
// returns the store-backed shape.
const gateway = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (/\/status$/.test(url.pathname)) {
    res.end(JSON.stringify({ statuses: [{ id: 'false_15550007000@c.us_3A1F', contact: { id: '15550007000@c.us', name: 'Alice' }, type: 'text', caption: 'Hi', timestamp: '2026-06-25T08:30:00.000Z' }] }));
  } else {
    res.end(JSON.stringify({ status: 'connected' }));
  }
});
await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
const gatewayBase = `http://127.0.0.1:${gateway.address().port}`;

const accountA = service.createAccount({ name: 'Staff A phone', provider: 'openwa', config: { baseUrl: gatewayBase, sessionId: 'sess-a' } });
const accountB = service.createAccount({ name: 'Staff B phone', provider: 'openwa', config: { baseUrl: gatewayBase, sessionId: 'sess-b' } });
service.ensureConversation(accountA.id, '15550001111@c.us', 'Customer of A');
service.ensureConversation(accountB.id, '15550002222@c.us', 'Customer of B');

const login = async (key) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { key } });
let adminToken = '';
let staffToken = '';

test('admin key logs in with the admin role', async () => {
  const res = await login('staff-test-admin-key');
  assert.equal(res.statusCode, 200);
  adminToken = res.json().token;
  assert.equal(res.json().role, 'admin');
});

test('admin creates a staff account bound to one WhatsApp account', async () => {
  // An unbound staff member is valid: they bind their own WhatsApp later.
  const unbound = await app.inject({ method: 'POST', url: '/api/staff', payload: { label: 'NoBind', loginKey: 'NOBIND1', accountId: '' }, headers: { authorization: `Bearer ${adminToken}` } });
  assert.equal(unbound.statusCode, 200, unbound.body);
  assert.equal(unbound.json().accountId, null);
  const res = await app.inject({ method: 'POST', url: '/api/staff', payload: { label: 'Alice', loginKey: 'A789456', accountId: accountA.id }, headers: { authorization: `Bearer ${adminToken}` } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().accountId, accountA.id);
  const dupe = await app.inject({ method: 'POST', url: '/api/staff', payload: { label: 'Dup', loginKey: 'a789456 ', accountId: accountA.id }, headers: { authorization: `Bearer ${adminToken}` } });
  assert.equal(dupe.statusCode, 400);
  const list = await app.inject({ method: 'GET', url: '/api/staff', headers: { authorization: `Bearer ${adminToken}` } });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().length, 2);
  assert.ok(list.json().some((row) => row.loginKey === 'A789456' && row.accountId === accountA.id));
  assert.ok(list.json().some((row) => row.loginKey === 'NOBIND1' && row.accountId === null));
});

test('a staff key logs in and is scoped to its WhatsApp account', async () => {
  const res = await login('A789456');
  assert.equal(res.statusCode, 200, res.body);
  staffToken = res.json().token;
  assert.equal(res.json().role, 'staff');
  assert.equal(res.json().accountId, accountA.id);

  const staffHeaders = { authorization: `Bearer ${staffToken}` };
  const accounts = await app.inject({ method: 'GET', url: '/api/accounts', headers: staffHeaders });
  assert.deepEqual(accounts.json().map((a) => a.id), [accountA.id]);

  const conversations = await app.inject({ method: 'GET', url: '/api/conversations', headers: staffHeaders });
  assert.equal(conversations.json().length, 1);
  assert.equal(conversations.json()[0].accountId, accountA.id);
  // An explicit foreign accountId must not widen the list.
  const forced = await app.inject({ method: 'GET', url: `/api/conversations?accountId=${accountB.id}`, headers: staffHeaders });
  assert.equal(forced.statusCode, 403, forced.body);
  const foreign = await app.inject({ method: 'GET', url: `/api/conversations/${conversations.json()[0].id}`, headers: staffHeaders });
  assert.equal(foreign.statusCode, 200);
  const otherConv = service.ensureConversation(accountB.id, '15550002222@c.us', 'Customer of B');
  const foreignConv = await app.inject({ method: 'GET', url: `/api/conversations/${otherConv.id}`, headers: staffHeaders });
  assert.equal(foreignConv.statusCode, 404, foreignConv.body);
});

test('staff cannot reach admin surfaces but can run its own account', async () => {
  const h = { authorization: `Bearer ${staffToken}` };
  assert.equal((await app.inject({ method: 'GET', url: '/api/ai-configs', headers: h })).statusCode, 200);
  assert.ok(Array.isArray((await app.inject({ method: 'GET', url: '/api/ai-configs', headers: h })).json()));
  assert.equal((await app.inject({ method: 'POST', url: '/api/ai-configs', payload: { name: 'x', url: 'http://x', model: 'm', temperature: 0.2, systemPrompt: '' }, headers: h })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/accounts', payload: { name: 'nope', provider: 'openwa' }, headers: h })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/accounts/${accountB.id}`, headers: h })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: `/api/accounts/${accountB.id}/webhook-url`, headers: h })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/openwa-api-key', headers: h })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/staff', headers: h })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/status/${encodeURIComponent('false_15550007000@c.us_3A1F')}?accountId=${accountA.id}`, headers: h })).statusCode, 200);
  // Own-account connection surfaces work.
  assert.equal((await app.inject({ method: 'POST', url: `/api/accounts/${accountA.id}/status`, headers: h })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: `/api/accounts/${accountB.id}/status`, headers: h })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/sync-all', payload: { accountId: accountA.id }, headers: h })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/sync-all', payload: { accountId: accountB.id }, headers: h })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: `/api/status?accountId=${accountB.id}`, headers: h })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: `/api/contacts?accountId=${accountA.id}`, headers: h })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/api/search?q=x&accountId=${accountB.id}`, headers: h })).statusCode, 403);
  // settings reads are sanitized, writes limited to preference fields
  const settings = await app.inject({ method: 'GET', url: '/api/settings', headers: h });
  assert.equal(settings.json().accessKey, undefined);
  assert.equal(settings.json().serverAddress, undefined);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings', payload: { accessKey: 'hacked' }, headers: h })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings', payload: { timeColor: '#123456' }, headers: h })).statusCode, 200);
  // The configurable translation-edit shortcut defaults to F2 and is persisted per user.
  assert.equal(settings.json().editPreviewHotkey, 'F2');
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings', payload: { editPreviewHotkey: 'F9' }, headers: h })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/settings', headers: h })).json().editPreviewHotkey, 'F9');
  // Invalid values are ignored (keeps the saved F9).
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings', payload: { editPreviewHotkey: 'Ctrl+K' }, headers: h })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/settings', headers: h })).json().editPreviewHotkey, 'F9');
});

test('websocket fanout filters other accounts away from staff clients', async () => {
  const events = [];
  const staffClient = { readyState: 1, send: (data) => events.push(JSON.parse(data)), staffAccountId: accountA.id };
  const adminClient = { readyState: 1, send: (data) => { /* admin receives all */ } };
  addClient(staffClient);
  addClient(adminClient);
  try {
    const staffConv = service.ensureConversation(accountA.id, '15550001111@c.us', 'Customer of A');
    service.ingest(accountA.id, { waChatId: '15550001111@c.us', waMessageId: `staff-ws-${Date.now()}`, text: 'For A', type: 'text' }, { translate: false });
    assert.ok(events.some((e) => e.type === 'message.new' && e.accountId === accountA.id), 'own-account message must arrive');
    service.ingest(accountB.id, { waChatId: '15550002222@c.us', waMessageId: `staff-ws-b-${Date.now()}`, text: 'For B', type: 'text' }, { translate: false });
    assert.ok(!events.some((e) => e.type === 'message.new' && e.accountId === accountB.id), 'other-account message must be filtered');
    assert.ok(staffConv, 'sanity');
  } finally {
    staffClient.readyState = 3;
    adminClient.readyState = 3;
  }
});

test('gateway defaults power simplified account creation for admin and staff', async () => {
  const adminHeaders = { authorization: `Bearer ${adminToken}` };
  // Admin sets the shared gateway defaults once.
  const saved = await app.inject({ method: 'PUT', url: '/api/settings', payload: { gatewayBaseUrl: 'http://127.0.0.1:9/api', gatewayApiKey: 'owa_k1_default-gateway' }, headers: adminHeaders });
  assert.equal(saved.statusCode, 200, saved.body);
  // Simplified admin creation: no baseUrl/apiKey in the payload.
  const simple = await app.inject({ method: 'POST', url: '/api/accounts', payload: { name: 'Simplified phone', provider: 'openwa' }, headers: adminHeaders });
  assert.equal(simple.statusCode, 200, simple.body);
  const cfg = JSON.parse(String((getDb().prepare('SELECT config_json FROM accounts WHERE id = ?').get(simple.json().id)).config_json));
  assert.equal(cfg.baseUrl, 'http://127.0.0.1:9/api');
  assert.equal(cfg.apiKey, 'owa_k1_default-gateway');
  // Staff settings are sanitized and staff cannot change admin fields.
  const staffHeaders = { authorization: `Bearer ${staffToken}` };
  const staffSettings = await app.inject({ method: 'GET', url: '/api/settings', headers: staffHeaders });
  assert.equal(staffSettings.json().gatewayApiKey, undefined);
  assert.equal(staffSettings.json().gatewayBaseUrl, undefined);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings', payload: { gatewayBaseUrl: 'http://evil' }, headers: staffHeaders })).statusCode, 403);
});

test('an unbound staff member creates and binds its own WhatsApp account', async () => {
  const adminHeaders = { authorization: `Bearer ${adminToken}` };
  const created = await app.inject({ method: 'POST', url: '/api/staff', payload: { label: 'Bob', loginKey: 'B777777', accountId: '' }, headers: adminHeaders });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.json().accountId, null);
  assert.match(created.json().accountName, /未绑定/);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { key: 'b777777' } });
  assert.equal(login.statusCode, 200, login.body);
  const bobToken = login.json().token;
  const bobHeaders = { authorization: `Bearer ${bobToken}` };
  assert.equal(login.json().accountId, null);
  // No binding yet: empty lists, data endpoints refuse.
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/accounts', headers: bobHeaders })).json(), []);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/conversations', headers: bobHeaders })).json(), []);
  assert.equal((await app.inject({ method: 'GET', url: '/api/status?accountId=whatever', headers: bobHeaders })).statusCode, 403);
  // Self-binding: create the WhatsApp account, which binds it automatically.
  const bind = await app.inject({ method: 'POST', url: '/api/accounts', payload: { name: 'Bob 的手机', provider: 'openwa' }, headers: bobHeaders });
  assert.equal(bind.statusCode, 200, bind.body);
  const newId = bind.json().id;
  const cfg = JSON.parse(String((getDb().prepare('SELECT config_json FROM accounts WHERE id = ?').get(newId)).config_json));
  assert.equal(cfg.baseUrl, 'http://127.0.0.1:9/api', 'staff accounts inherit the gateway defaults');
  assert.equal(cfg.apiKey, 'owa_k1_default-gateway');
  const staffRow = getDb().prepare("SELECT account_id FROM staff_users WHERE login_key = 'B777777'").get();
  assert.equal(staffRow.account_id, newId);
  // The same token now scopes to the new account without re-login.
  const mine = await app.inject({ method: 'GET', url: '/api/accounts', headers: bobHeaders });
  assert.deepEqual(mine.json().map((a) => a.id), [newId]);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/conversations', headers: bobHeaders })).json().length, 0);
  // One account per staff member.
  assert.equal((await app.inject({ method: 'POST', url: '/api/accounts', payload: { name: 'second', provider: 'openwa' }, headers: bobHeaders })).statusCode, 403);
  // The admin sees the new account and the binding.
  assert.ok((await app.inject({ method: 'GET', url: '/api/accounts', headers: adminHeaders })).json().some((a) => a.id === newId));
});

test('deleting the staff login revokes its tokens immediately', async () => {
  const h = { authorization: `Bearer ${adminToken}` };
  const list = await app.inject({ method: 'GET', url: '/api/staff', headers: h });
  const row = list.json().find((r) => r.loginKey === 'A789456');
  const res = await app.inject({ method: 'DELETE', url: `/api/staff/${row.id}`, headers: h });
  assert.equal(res.statusCode, 200);
  const after = await app.inject({ method: 'GET', url: '/api/conversations', headers: { authorization: `Bearer ${staffToken}` } });
  assert.equal(after.statusCode, 401);
  const adminStill = await app.inject({ method: 'GET', url: '/api/conversations', headers: { authorization: `Bearer ${adminToken}` } });
  assert.equal(adminStill.statusCode, 200);
});

test.after(async () => {
  gateway.closeAllConnections?.();
  await new Promise((resolve) => gateway.close(resolve));
  db.close();
});
