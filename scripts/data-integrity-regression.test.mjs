// Audit trail and parent-row cleanup on a disposable SQLite database.
// node --test scripts/data-integrity-regression.test.mjs
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const temp = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(temp, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(temp, 'wa-data-integrity-'));
process.env.SEED_DEMO = '0';
process.env.ACCESS_KEY = 'integrity-key';
process.env.TOKEN_SECRET = 'integrity-secret';
process.env.WEBHOOK_SECRET = 'integrity-webhook';

const require = (await import('node:module')).createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
const { registerRoutes } = await import('../server/dist/routes.js');
const service = await import('../server/dist/service.js');
const { getDb } = await import('../server/dist/db.js');
registerRoutes(app);
const db = getDb();

after(async () => {
  await app.close();
  db.close();
});

const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { key: 'integrity-key' } });
const token = login.json().token;
const admin = { authorization: `Bearer ${token}` };

const auditRows = async () => {
  const res = await app.inject({ method: 'GET', url: '/api/audit', headers: admin });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
};

test('admin actions are audited without storing secret values', async () => {
  const initial = await auditRows();
  assert.equal(initial[0].action, 'login');

  const account = service.createAccount({ name: 'Audit account', provider: 'mock' });
  let res = await app.inject({
    method: 'POST',
    url: '/api/staff',
    headers: admin,
    payload: { label: 'Auditor', loginKey: 'audit-key-1', accountId: account.id },
  });
  assert.equal(res.statusCode, 200, res.body);
  const staffId = res.json().id;

  res = await app.inject({
    method: 'PATCH',
    url: `/api/staff/${staffId}`,
    headers: admin,
    payload: { label: 'Auditor 2', loginKey: 'audit-key-2' },
  });
  assert.equal(res.statusCode, 200, res.body);

  res = await app.inject({ method: 'DELETE', url: `/api/staff/${staffId}`, headers: admin });
  assert.equal(res.statusCode, 200, res.body);

  // Changing the access key is recorded by field name only.
  res = await app.inject({
    method: 'PUT',
    url: '/api/settings',
    headers: admin,
    payload: { accessKey: 'brand-new-secret-key' },
  });
  assert.equal(res.statusCode, 200, res.body);

  const rows = await auditRows();
  const actions = rows.map((row) => row.action);
  for (const action of ['staff.create', 'staff.update', 'staff.delete', 'settings.update']) {
    assert.ok(actions.includes(action), `${action} missing from ${actions.join(',')}`);
  }
  const settingsRow = rows.find((row) => row.action === 'settings.update');
  assert.deepEqual(settingsRow.detail.fields, ['accessKey']);
  assert.ok(!JSON.stringify(rows).includes('brand-new-secret-key'), 'secret values never reach the audit log');
  assert.ok(!JSON.stringify(rows).includes('audit-key-2'), 'staff login keys never reach the audit log');
});

test('staff cannot read the audit log', async () => {
  const account = service.createAccount({ name: 'Staff audit', provider: 'mock' });
  const created = await app.inject({
    method: 'POST',
    url: '/api/staff',
    headers: admin,
    payload: { label: 'Limited', loginKey: 'limited-key', accountId: account.id },
  });
  assert.equal(created.statusCode, 200, created.body);
  const staffLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { key: 'limited-key' } });
  const res = await app.inject({ method: 'GET', url: '/api/audit', headers: { authorization: `Bearer ${staffLogin.json().token}` } });
  assert.equal(res.statusCode, 403);
});

test('deleting a conversation removes its per-recipient receipts', async () => {
  const account = service.createAccount({ name: 'Delete receipts', provider: 'mock' });
  const message = service.ingest(account.id, { waChatId: '15550009991@c.us', waMessageId: 'receipt-del-1', text: 'hello' });
  const convId = message.conversationId;
  db.prepare('INSERT INTO message_receipts (message_id, participant, status, updated_at) VALUES (?,?,?,?)').run(message.id, '111@c.us', 'read', Date.now());
  await service.deleteConversationChat(convId, { localOnly: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_receipts WHERE message_id = ?').get(message.id).n, 0);
});

test('purging an archived backup removes receipts and revokes its sessions', async () => {
  const account = service.createAccount({ name: 'Purge receipts', provider: 'mock' });
  const message = service.ingest(account.id, { waChatId: '15550009992@c.us', waMessageId: 'receipt-purge-1', text: 'hello' });
  db.prepare('INSERT INTO message_receipts (message_id, participant, status, updated_at) VALUES (?,?,?,?)').run(message.id, '222@c.us', 'delivered', Date.now());
  db.prepare('INSERT INTO auth_sessions (session_id, role, account_id, revoked, created_at) VALUES (?,?,?,?,?)').run('purge-session', 'staff', account.id, 0, Date.now());
  service.archiveAccount(account.id);
  service.purgeArchivedAccount(account.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_receipts WHERE message_id = ?').get(message.id).n, 0);
  const session = db.prepare('SELECT revoked FROM auth_sessions WHERE session_id = ?').get('purge-session');
  assert.equal(session.revoked, 1, 'sessions of a purged account are revoked');
});

test('maintenance removes orphans but keeps recently revoked sessions for the v2 fallback check', () => {
  db.prepare('INSERT INTO message_receipts (message_id, participant, status, updated_at) VALUES (?,?,?,?)').run('missing-message', 'x@c.us', 'read', Date.now());
  const old = Date.now() - 32 * 24 * 60 * 60 * 1000;
  db.prepare('INSERT INTO auth_sessions (session_id, role, account_id, revoked, created_at) VALUES (?,?,?,?,?)').run('old-session', 'admin', null, 0, old);
  db.prepare('INSERT INTO auth_sessions (session_id, role, account_id, revoked, created_at) VALUES (?,?,?,?,?)').run('recent-revoked', 'admin', null, 1, Date.now());
  service.runMaintenance();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_receipts WHERE message_id = ?').get('missing-message').n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE session_id = ?').get('old-session').n, 0);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE session_id = ?').get('recent-revoked').n,
    1,
    'a recent revoked row must stay: deleting it would make a v2 token fall back to admin access',
  );
});
