// Account connection stability: status write ordering, idempotent connect,
// read-only QR polling and staff-side status self-healing.
// Local SQLite + a local gateway fixture only; no real WhatsApp traffic.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const tempRoot = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(tempRoot, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(tempRoot, 'wa-stability-'));
process.env.SEED_DEMO = '0';
process.env.OPENWA_READ_INTERVAL_MS = '0';
process.env.TOKEN_SECRET = 'local-stability-secret';
process.env.WEBHOOK_SECRET = 'local-stability-webhook';

const service = await import('../server/dist/service.js');
const { getDb } = await import('../server/dist/db.js');
const { issueToken, issueTokenFor } = await import('../server/dist/auth.js');
const db = getDb();
const require = createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
app.addHook('onRequest', async (req) => {
  if (!req.headers.authorization) req.headers.authorization = `Bearer ${adminToken}`;
});
await (await import('../server/dist/routes.js')).registerRoutes(app);
await app.ready();

let base;
let adminToken;
const sessions = new Map();
const gateway = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').map(decodeURIComponent);
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const sessionId = parts[3] ?? '';
  const action = parts[4] ?? '';
  const state = sessions.get(sessionId);
  res.setHeader('content-type', 'application/json');
  if (parts[2] === 'sessions' && req.method === 'POST' && !action) {
    res.end(JSON.stringify({ id: 'created-session' }));
    return;
  }
  if (!state) {
    res.statusCode = 404;
    res.end('{}');
    return;
  }
  state.hits.push({ method: req.method, action });
  if (req.method === 'GET' && !action) {
    if (state.failStatus) {
      res.statusCode = 503;
      res.end('{}');
      return;
    }
    res.end(JSON.stringify({
      id: sessionId,
      status: state.status,
      name: state.name ?? sessionId,
      phone: state.phone ?? null,
      connectedAt: state.connectedAt ?? null,
    }));
    return;
  }
  if (req.method === 'POST' && action === 'start') {
    state.hits.push({ method: 'POST', action: 'start-count' });
    // A restart reloads the stored credentials, exactly like OpenWA does.
    if (state.startRecovers) state.status = 'ready';
    res.end(JSON.stringify({ status: state.status }));
    return;
  }
  if (req.method === 'GET' && action === 'qr') {
    res.end(JSON.stringify({ status: state.status, qrCode: 'data:image/png;base64,AAAA' }));
    return;
  }
  if (action === 'webhooks') {
    if (req.method === 'GET') {
      res.end(JSON.stringify([]));
      return;
    }
    res.end(JSON.stringify({ id: 'hook-1', url: '', events: [] }));
    return;
  }
  res.end('{}');
});

before(async () => {
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${gateway.address().port}/api`;
  adminToken = issueToken();
});

after(async () => {
  await app.close();
  await new Promise((resolve) => gateway.close(resolve));
  db.close();
});

function openwaAccount(name, sessionId) {
  const account = service.createAccount({
    name,
    provider: 'openwa',
    config: { baseUrl: base, apiKey: 'fixture-key', sessionId },
  });
  sessions.set(sessionId, { status: 'ready', hits: [] });
  return account;
}

test('a slower, older status observation cannot overwrite a newer one', () => {
  const account = openwaAccount('stale-probe', 'sess-order');
  service.updateAccountConfig(account.id, {}, 'ready', 2_000);
  // A probe that started at t=1s answers after the webhook wrote "ready".
  service.updateAccountConfig(account.id, {}, 'qr_ready', 1_000);
  assert.equal(service.listAccounts().find((a) => a.id === account.id).status, 'ready');
  // A genuinely newer observation still applies.
  service.updateAccountConfig(account.id, {}, 'qr_ready', 3_000);
  assert.equal(service.listAccounts().find((a) => a.id === account.id).status, 'qr_ready');
});

test('connecting an already linked account never restarts the engine', async () => {
  const account = openwaAccount('already-linked', 'sess-ready');
  const state = sessions.get('sess-ready');
  const result = await service.connectAccount(account.id);
  assert.equal(result.status, 'ready');
  assert.equal(result.sessionId, 'sess-ready');
  assert.equal(state.hits.filter((h) => h.action === 'start-count').length, 0);
});

test('QR polling on a starting session reads the code without restarting it', async () => {
  const account = openwaAccount('scanning', 'sess-qr');
  const state = sessions.get('sess-qr');
  state.status = 'qr_ready';
  const first = await service.accountQr(account.id);
  assert.equal(first.status, 'qr_ready');
  assert.match(String(first.qrCode), /^data:image\/png/);
  const second = await service.accountQr(account.id);
  assert.equal(second.status, 'qr_ready');
  assert.equal(state.hits.filter((h) => h.action === 'start-count').length, 0);
});

test('diagnostics reports the live gateway state without echoing the API key', async () => {
  const account = openwaAccount('diagnose', 'sess-diag');
  const response = await app.inject({
    method: 'GET',
    url: `/api/accounts/${account.id}/diagnostics`,
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.account.id, account.id);
  assert.equal(body.gateway.liveStatus, 'ready');
  assert.equal(body.account.apiKeyPresent, true);
  assert.ok(!JSON.stringify(body).includes('fixture-key'), 'the API key must never be echoed');
  assert.ok(Array.isArray(body.webhooks));
});

test('an inbound delivery repairs a stale offline status', async () => {
  const account = openwaAccount('webhook-heal', 'sess-hook');
  getDb().prepare('UPDATE accounts SET status = ? WHERE id = ?').run('disconnected', account.id);
  const response = await app.inject({
    method: 'POST',
    url: `/api/webhooks/openwa/${account.id}?secret=${encodeURIComponent(String(process.env.WEBHOOK_SECRET))}`,
    payload: {
      event: 'message.received',
      data: { id: 'wa-heal-1', chatId: '15550001111@c.us', body: 'still alive', type: 'text' },
    },
  });
  assert.equal(response.statusCode, 200);
  for (let i = 0; i < 100; i += 1) {
    if (getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status === 'ready') break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'ready');
});

test('the status monitor reconciles without any client read', async () => {
  const account = openwaAccount('monitor', 'sess-monitor');
  getDb().prepare('UPDATE accounts SET status = ? WHERE id = ?').run('disconnected', account.id);
  service.startAccountStatusMonitor(40);
  for (let i = 0; i < 150; i += 1) {
    if (getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status === 'ready') break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'ready');
});

test('a transient gateway error never writes a fake status', async () => {
  const account = openwaAccount('flaky', 'sess-flaky');
  getDb().prepare('UPDATE accounts SET status = ? WHERE id = ?').run('ready', account.id);
  sessions.get('sess-flaky').failStatus = true;
  await assert.rejects(() => service.refreshAccountStatus(account.id));
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'ready');
  // Even a caller that passes the transport token explicitly cannot store it.
  service.updateAccountConfig(account.id, {}, 'error', Date.now() + 10);
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'ready');
});

test('a QR poll during a gateway error does not restart the session', async () => {
  const account = openwaAccount('qr-flaky', 'sess-qr-flaky');
  const state = sessions.get('sess-qr-flaky');
  state.failStatus = true;
  const result = await service.accountQr(account.id);
  assert.equal(result.status, 'connecting');
  assert.equal(state.hits.filter((hit) => hit.action === 'start-count').length, 0);
});

test('an offline session with a linked phone is restarted automatically', async () => {
  const account = openwaAccount('auto-recover', 'sess-rec');
  const state = sessions.get('sess-rec');
  state.status = 'qr_ready';
  state.phone = '15550001234';
  state.startRecovers = true;
  service.updateAccountConfig(account.id, {}, 'ready', Date.now() - 1000);
  await service.recoverOfflineAccount(account.id);
  const starts = () => state.hits.filter((hit) => hit.action === 'start-count').length;
  assert.equal(starts(), 1, 'the engine must be restarted once');
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'ready');
  // A second pass inside the backoff window must not restart it again.
  state.status = 'qr_ready';
  await service.recoverOfflineAccount(account.id);
  assert.equal(starts(), 1, 'the 2 minute backoff must hold');
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'initializing');
});

test('a session that is already initializing is not restarted', async () => {
  const account = openwaAccount('initializing', 'sess-init');
  const state = sessions.get('sess-init');
  state.status = 'initializing';
  state.phone = '15550001234';
  service.updateAccountConfig(account.id, {}, 'ready', Date.now() - 1000);
  await service.recoverOfflineAccount(account.id);
  assert.equal(state.hits.filter((hit) => hit.action === 'start-count').length, 0, 'a starting engine must be left alone');
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'initializing');
});

test('a session that was never linked is left for the operator to scan', async () => {
  const account = openwaAccount('needs-scan', 'sess-scan');
  const state = sessions.get('sess-scan');
  state.status = 'qr_ready';
  state.phone = null;
  state.connectedAt = null;
  service.updateAccountConfig(account.id, {}, 'disconnected', Date.now());
  await service.recoverOfflineAccount(account.id);
  assert.equal(state.hits.filter((hit) => hit.action === 'start-count').length, 0);
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'qr_ready');
});

test('a staff list read also self-heals a stale stored status', async () => {
  const account = openwaAccount('staff-owned', 'sess-heal');
  getDb().prepare('UPDATE accounts SET status = ? WHERE id = ?').run('qr_ready', account.id);
  getDb()
    .prepare('INSERT INTO staff_users (id, label, login_key, account_id, created_at) VALUES (?,?,?,?,?)')
    .run('staff-heal', '员工 A', 'key-heal', account.id, Date.now());
  const staffToken = issueTokenFor('staff', account.id, 'staff-heal');
  const response = await app.inject({
    method: 'GET',
    url: '/api/accounts',
    headers: { authorization: `Bearer ${staffToken}` },
  });
  assert.equal(response.statusCode, 200);
  // The probe is throttled and fire-and-forget; wait for the write.
  for (let i = 0; i < 100; i += 1) {
    const status = getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status;
    if (status === 'ready') break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'ready');
});
