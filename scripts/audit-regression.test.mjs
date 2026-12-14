// Run after `npm run build --prefix server`. Uses only a new temporary database.
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const tempRoot = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(tempRoot, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(tempRoot, 'wa-regression-'));
process.env.SEED_DEMO = '0';
process.env.ACCESS_KEY = 'audit-local-key';
process.env.TOKEN_SECRET = 'audit-local-secret';
process.env.WEBHOOK_SECRET = 'audit-local-webhook-secret';
// 网关密钥文件：与生产同构（同机部署时 CRM 直接读取 data/.api-key）。
mkdirSync(path.join(process.env.DATA_DIR, 'gateway'), { recursive: true });
writeFileSync(path.join(process.env.DATA_DIR, 'gateway', '.api-key'), 'owa_k1_audit-gateway-key\n');
process.env.OPENWA_API_KEY_PATH = path.join(process.env.DATA_DIR, 'gateway', '.api-key');

const require = createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
const { registerRoutes } = await import('../server/dist/routes.js');
const service = await import('../server/dist/service.js');
const { getDb } = await import('../server/dist/db.js');
const { issueToken } = await import('../server/dist/auth.js');
await registerRoutes(app);
await app.ready();
const db = getDb();
after(async () => { await app.close(); db.close(); });

const headers = { authorization: `Bearer ${issueToken()}` };
const inject = (method, url, payload, remoteAddress) => app.inject({ method, url, payload, remoteAddress, headers });
const login = (ip, key = 'wrong') => inject('POST', '/api/auth/login', { key }, ip);
const account = service.createAccount({ name: 'Audit Mock', provider: 'mock', config: {} });
const offline = service.createAccount({ name: 'Offline Gateway', provider: 'openwa', config: { baseUrl: 'http://127.0.0.1:1', sessionId: 'audit-session' } });

test('login lockout expires and a single failure starts a new window', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await login('192.0.2.10')).statusCode, 401);
    assert.equal((await login('192.0.2.10', 'audit-local-key')).statusCode, 429);
    t.mock.timers.tick(15 * 60 * 1000 + 1);
    assert.equal((await login('192.0.2.10')).statusCode, 401);
    assert.equal((await login('192.0.2.10', 'audit-local-key')).statusCode, 200);
  } finally { t.mock.timers.reset(); }
});

test('login cleanup preserves recent failed attempts under many client IPs', async () => {
  for (let i = 0; i < 1001; i++) await login(`198.51.${Math.floor(i / 250)}.${i % 250 + 1}`);
  for (let i = 0; i < 4; i++) await login('198.51.0.1');
  assert.equal((await login('198.51.0.1', 'audit-local-key')).statusCode, 429);
});

test('openwa api key endpoint returns the gateway key file contents', async () => {
  const res = await inject('GET', '/api/openwa-api-key');
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().key, 'owa_k1_audit-gateway-key');
});

test('catalog network errors are structured Chinese 502 responses', async () => {
  for (const endpoint of ['/api/catalog', '/api/catalog/products']) {
    const res = await inject('GET', `${endpoint}?accountId=${offline.id}`);
    assert.equal(res.statusCode, 502);
    assert.match(res.json().error, /网关/);
  }
});

test('AI network errors identify the AI service and preserve the client session', async () => {
  db.prepare('INSERT INTO ai_configs (id,name,url,api_key,model,created_at) VALUES (?,?,?,?,?,?)')
    .run('offline-ai', 'Offline AI', 'http://127.0.0.1:1', 'test', 'test', Date.now());
  const res = await inject('POST', '/api/translate', { text: 'Hello audit', target: 'zh', configId: 'offline-ai' });
  assert.equal(res.statusCode, 502);
  assert.equal(res.json().code, 'AI_NETWORK');
  assert.doesNotMatch(res.json().error, /WhatsApp|OpenWA/);
});

test('disabled bulk content stays disabled after a reload and a media-only update', async () => {
  const created = await inject('PUT', '/api/bulk/contents', { accountId: account.id, body: 'Disabled content', enabled: false });
  assert.equal(created.statusCode, 200);
  const id = created.json().id;
  const loaded = (await inject('GET', `/api/bulk/config?accountId=${account.id}`)).json();
  assert.equal(loaded.contents.find((c) => c.id === id).enabled, false);
  await inject('PUT', '/api/bulk/contents', { accountId: account.id, id, removeMedia: true });
  const updated = (await inject('GET', `/api/bulk/config?accountId=${account.id}`)).json().contents.find((c) => c.id === id);
  assert.equal(updated.enabled, false);
  assert.equal(updated.body, 'Disabled content');
});

test('bulk recipients are deduplicated across conversations and phone numbers', async () => {
  const conv = service.ensureConversation(account.id, '15550001234@c.us', 'Audit Recipient');
  const content = await service.saveBulkContent(account.id, { body: 'Audit greeting', enabled: true });
  const res = await inject('POST', '/api/bulk/run', {
    accountId: account.id, conversationIds: [conv.id, conv.id], contentIds: [content.id],
    customNumbers: ['+1 (555) 000-1234', '15550001234'], intervalMin: 0, intervalMax: 9999,
  });
  const result = res.json();
  try {
    assert.equal(res.statusCode, 200);
    assert.equal(result.total, 1);
    assert.deepEqual(result.interval, [5, 500]);
  } finally {
    if (result.recordId) {
      service.stopBulkRun(account.id, result.recordId);
      await new Promise((resolve) => setTimeout(resolve, 550));
    }
  }
});

test('restart recovery closes interrupted bulk records without losing progress', () => {
  db.prepare('INSERT INTO bulk_records (id,account_id,status,started_at,interval_min,interval_max,contents,targets_total,ok,failed) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('interrupted-run', account.id, 'running', 1, 5, 10, '[]', 3, 1, 1);
  service.recoverInterruptedBulkRuns();
  const row = db.prepare('SELECT * FROM bulk_records WHERE id = ?').get('interrupted-run');
  assert.equal(row.status, 'stopped');
  assert.ok(row.finished_at > 1);
  assert.equal(row.ok, 1);
  assert.equal(row.failed, 1);
  assert.equal(service.getBulkActive(account.id), null);
});

test('failed device logout reports failure and retains the account and conversation', async () => {
  const conv = service.ensureConversation(offline.id, '15550009999@c.us', 'Keep History');
  db.prepare('UPDATE accounts SET status = ? WHERE id = ?').run('connected', offline.id);
  const res = await inject('POST', `/api/accounts/${offline.id}/logout`);
  assert.equal(res.statusCode, 502);
  assert.equal(service.accountRow(offline.id).status, 'connected');
  assert.ok(service.conversationDto(conv.id));
});

test('bulk record fractional limits are normalized before querying SQLite', async () => {
  const res = await inject('GET', `/api/bulk/records?accountId=${account.id}&limit=1.5`);
  assert.equal(res.statusCode, 200);
  assert.ok(Array.isArray(res.json()));
});

test('conversation translation accepts fractional limits without a SQLite failure', async () => {
  const conv = service.ensureConversation(account.id, '15550007777@c.us', 'Empty translation');
  const res = await inject('POST', `/api/conversations/${conv.id}/translate-messages`, { limit: 1.5 });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().translated, 0);
});

for (const endpoint of ['/api/status?', '/api/channels?', '/api/provider-templates?', '/api/search/remote?q=audit', '/api/labels?', '/api/labels/audit-label/chats?', '/api/channels/audit-channel/messages?', `/api/conversations/${service.ensureConversation(offline.id, '15550008888@c.us', 'Labels').id}/labels?`]) {
  test(`gateway failures return structured errors: ${endpoint}`, async () => {
    const res = await inject('GET', `${endpoint}${endpoint.includes('=') ? '&' : ''}accountId=${offline.id}`);
    assert.equal(res.statusCode, 502, endpoint);
    assert.match(res.json().error, /网关/, endpoint);
  });
}
