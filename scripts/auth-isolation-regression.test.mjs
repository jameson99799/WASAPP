// Runs current source and the production HTTP/WS guards against disposable data.
// node --test scripts/auth-isolation-regression.test.mjs
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { createHmac } from 'node:crypto';

const require = createRequire(new URL('../server/package.json', import.meta.url));
require('tsx/esm/api').register();
const temp = mkdtempSync(path.join(process.env.LOCALAPPDATA, 'Temp/opencode/wa-auth-isolation-'));
Object.assign(process.env, {
  DATA_DIR: temp, SEED_DEMO: '0', ACCESS_KEY: 'fixture-admin', TOKEN_SECRET: 'fixture-token-secret',
  WEBHOOK_SECRET: 'fixture-webhook', OPENWA_DB_PATH: path.join(temp, 'absent.sqlite'),
  OPENWA_API_KEY_PATH: path.join(temp, 'absent.key'), HOST: '127.0.0.1', PORT: '0',
});
const auth = await import('../server/src/auth.ts');
const service = await import('../server/src/service.ts');
const { getDb } = await import('../server/src/db.ts');
const db = getDb();
const accountA = service.createAccount({ name: 'A', provider: 'mock' });
const accountB = service.createAccount({ name: 'B', provider: 'mock' });
const convA = service.ensureConversation(accountA.id, '15550000001@c.us', 'A customer');
const convB = service.ensureConversation(accountB.id, '15550000002@c.us', 'B customer');
db.prepare('INSERT INTO messages (id,conversation_id,account_id,direction,text,created_at) VALUES (?,?,?,?,?,?)')
  .run('private-message', convB.id, accountB.id, 'in', 'B private', Date.now());
db.prepare('INSERT INTO ai_configs (id,name,api_key,created_at) VALUES (?,?,?,?)').run('private-ai', 'Private', 'fixture-key', Date.now());
for (const conversationId of [convA.id, convB.id]) {
  db.prepare('INSERT INTO sync_jobs (conversation_id,payload,updated_at) VALUES (?,?,?)')
    .run(conversationId, JSON.stringify({ conversationId, status: 'complete', total: 10, fetched: 10, inserted: 10 }), Date.now());
}
const makeStaff = (id, accountId = '') => {
  db.prepare('INSERT INTO staff_users (id,label,login_key,account_id,created_at) VALUES (?,?,?,?,?)').run(id, id, id, accountId, Date.now());
  return auth.issueTokenFor('staff', accountId || null, id);
};
const admin = auth.issueToken();
const unbound = makeStaff('unbound');
const bound = makeStaff('bound', accountA.id);
const child = spawn(process.execPath, ['--import', pathToFileURL(require.resolve('tsx')).href, fileURLToPath(new URL('../server/src/index.ts', import.meta.url))], {
  cwd: temp, env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
const base = await new Promise((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error(`Startup timed out: ${logs}`)), 15000);
  child.once('exit', (code) => { clearTimeout(timeout); reject(new Error(`Server exited ${code}: ${logs}`)); });
  child.stderr.on('data', (data) => { logs += data; });
  child.stdout.on('data', (data) => {
    logs += data;
    const match = logs.match(/Server listening at (http:\/\/127\.0\.0\.1:\d+)/);
    if (match) { clearTimeout(timeout); resolve(match[1]); }
  });
});
const request = async (method, url, token = admin, body) => {
  const res = await fetch(base + url, { method, headers: {
    ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}),
  }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() };
};
const WebSocket = require('ws');
const sockets = [];
const connect = async (token) => {
  const ticket = await request('POST', '/api/ws-ticket', token);
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/ws?ticket=' + encodeURIComponent(ticket.body.ticket));
  const events = [];
  socket.on('message', (data) => events.push(JSON.parse(data)));
  sockets.push(socket);
  await once(socket, 'open');
  return { socket, events };
};
const publishAccount = (id) => request('PATCH', '/api/accounts/' + id, admin, { name: id + '-updated' });
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

test('legacy issueToken remains accepted by production guard', async () => {
  assert.equal((await request('GET', '/api/staff')).status, 200);
  assert.equal((await request('GET', '/api/staff', null)).status, 401);
});
test('existing v2 staff tokens retain scope and honor revocation', async () => {
  const payload = `v2.legacy-staff-session.${Date.now() + 60000}`;
  const token = payload + '.' + createHmac('sha256', process.env.TOKEN_SECRET).update(payload).digest('base64url');
  db.prepare('INSERT INTO auth_sessions (session_id,role,account_id,staff_user_id,revoked,created_at) VALUES (?,?,?,?,?,?)')
    .run('legacy-staff-session', 'staff', accountA.id, 'bound', 0, Date.now());
  assert.equal(auth.authContext(token).role, 'staff');
  assert.equal((await request('GET', '/api/staff', token)).status, 403);
  db.prepare('UPDATE auth_sessions SET revoked = 1 WHERE session_id = ?').run('legacy-staff-session');
  assert.equal((await request('GET', '/api/staff', token)).status, 401);
});
test('revoked staff cannot fall through to admin', async () => {
  const token = makeStaff('revoked', accountA.id);
  db.prepare('UPDATE auth_sessions SET revoked = 1 WHERE staff_user_id = ?').run('revoked');
  assert.equal((await request('GET', '/api/staff', token)).status, 401);
});
test('deleted staff and missing tracked sessions fail closed', async () => {
  const deleted = makeStaff('deleted', accountA.id);
  db.prepare('DELETE FROM staff_users WHERE id = ?').run('deleted');
  assert.equal((await request('GET', '/api/staff', deleted)).status, 401);
  const missing = makeStaff('missing', accountA.id);
  db.prepare('DELETE FROM auth_sessions WHERE session_id = ?').run(missing.split('.')[1]);
  assert.equal(auth.authContext(missing), null);
  assert.equal((await request('GET', '/api/staff', missing)).status, 401);
});
test('failed session persistence cannot issue an admin-capable staff token', () => {
  db.exec("CREATE TRIGGER reject_session BEFORE INSERT ON auth_sessions BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  try { assert.throws(() => auth.issueTokenFor('staff', null, 'unbound')); }
  finally { db.exec('DROP TRIGGER reject_session'); }
});
test('session lookup failures deny access rather than becoming admin', () => {
  const prepare = db.prepare;
  db.prepare = function (sql) {
    if (sql.includes('FROM auth_sessions')) throw new Error('fixture read failure');
    return prepare.call(this, sql);
  };
  try { assert.equal(auth.authContext(bound), null); assert.equal(auth.authContext(admin), null); }
  finally { db.prepare = prepare; }
});
test('unbound staff cannot read or mutate foreign conversations or account controls', async () => {
  const cases = [
    ['GET', `/api/conversations/${convB.id}/messages`],
    ['PATCH', `/api/conversations/${convB.id}`, { note: 'unauthorized' }],
    ['POST', `/api/accounts/${accountB.id}/status`],
    ['POST', `/api/accounts/${accountB.id}/connect`],
    ['GET', `/api/accounts/${accountB.id}/qr`],
    ['POST', `/api/accounts/${accountB.id}/pairing-code`, { phoneNumber: '15550000001' }],
    ['POST', `/api/conversations/${convB.id}/sync-latest`],
    ['POST', `/api/accounts/${accountB.id}/sync-history`],
    ['POST', `/api/accounts/${accountB.id}/logout`],
    ['POST', '/api/messages/private-message/react', { emoji: 'x' }],
    ['DELETE', '/api/messages/private-message'],
  ];
  for (const [method, url, body] of cases) {
    const response = await request(method, url, unbound, body);
    assert.ok([403, 404].includes(response.status), `${method} ${url}: ${response.status}`);
  }
});
test('sync job metadata is restricted to the staff account', async () => {
  assert.equal((await request('GET', '/api/sync-jobs', admin)).body.length, 2);
  assert.deepEqual((await request('GET', '/api/sync-jobs', unbound)).body, []);
  assert.deepEqual((await request('GET', '/api/sync-jobs', bound)).body.map((job) => job.conversationId), [convA.id]);
});
test('bound and unbound staff cannot send rich messages or create foreign groups', async () => {
  for (const token of [bound, unbound]) {
    for (const [suffix, body] of [
      ['location', { latitude: 1, longitude: 2 }], ['contact', { name: 'X', number: '15550000003' }],
      ['poll', { name: 'X', options: ['A', 'B'] }], ['sticker', { base64: 'AA==' }], ['album', { items: [] }],
    ]) {
      assert.equal((await request('POST', `/api/conversations/${convB.id}/${suffix}`, token, body)).status, 404, suffix);
    }
    assert.equal((await request('POST', '/api/groups', token, { accountId: accountB.id, name: 'Foreign', participants: [] })).status, 403);
  }
});
test('unbound staff cannot inspect AI config and overview stays scoped', async () => {
  assert.deepEqual((await request('GET', '/api/ai-configs', unbound)).body, []);
  assert.deepEqual((await request('GET', '/api/overview', unbound)).body, { accounts: 0, conversations: 0, unread: 0 });
  const overview = await request('GET', '/api/overview', bound);
  assert.equal(overview.status, 200);
  assert.equal(overview.body.accounts, 1);
  assert.equal(overview.body.conversations, 1);
});
test('WS tickets inherit staff scope and reject revocation before consumption', async () => {
  // The long-lived token is no longer accepted in the query string.
  const legacy = await request('POST', '/api/ws-ticket?token=' + encodeURIComponent(bound), null);
  assert.equal(legacy.status, 401);
  const response = await request('POST', '/api/ws-ticket', bound);
  assert.equal(response.status, 200);
  // Tickets belong to the actual server process: exercise its WS handshake.
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/ws?ticket=' + response.body.ticket);
  const events = [];
  socket.on('message', (data) => events.push(JSON.parse(data)));
  sockets.push(socket);
  await once(socket, 'open');
  await publishAccount(accountB.id); await publishAccount(accountA.id); await settle();
  assert.ok(events.some((e) => e.type === 'account.updated' && e.account.id === accountA.id));
  assert.ok(!events.some((e) => e.type === 'account.updated' && e.account.id === accountB.id));
  const token = makeStaff('ticket-revoked', accountA.id);
  const ticket = await request('POST', '/api/ws-ticket', token);
  db.prepare('UPDATE auth_sessions SET revoked = 1 WHERE staff_user_id = ?').run('ticket-revoked');
  const rejected = new WebSocket(base.replace('http:', 'ws:') + '/ws?ticket=' + ticket.body.ticket);
  rejected.on('error', () => {});
  const [, res] = await once(rejected, 'unexpected-response');
  assert.equal(res.statusCode, 401); rejected.terminate();
});
test('unbound sockets receive no foreign events and follow live bind and unbind', async () => {
  const token = makeStaff('live');
  const { events } = await connect(token);
  await publishAccount(accountB.id); await settle();
  assert.ok(!events.some((e) => e.type === 'account.updated'));
  db.prepare('UPDATE staff_users SET account_id = ? WHERE id = ?').run(accountA.id, 'live');
  await publishAccount(accountA.id); await settle();
  assert.ok(events.some((e) => e.type === 'account.updated' && e.account.id === accountA.id));
  events.length = 0;
  await request('DELETE', '/api/my-binding', token);
  await publishAccount(accountA.id); await settle();
  assert.ok(!events.some((e) => e.type === 'account.updated'));
  db.prepare('UPDATE staff_users SET account_id = ? WHERE id = ?').run(accountB.id, 'live');
  await publishAccount(accountA.id); await publishAccount(accountB.id); await settle();
  assert.ok(events.some((e) => e.type === 'account.updated' && e.account.id === accountB.id));
  assert.ok(!events.some((e) => e.type === 'account.updated' && e.account.id === accountA.id));
});
test('revoking an existing WS client closes it before further events', async () => {
  const token = makeStaff('socket-revoked', accountA.id);
  const { socket, events } = await connect(token);
  db.prepare('UPDATE auth_sessions SET revoked = 1 WHERE staff_user_id = ?').run('socket-revoked');
  const closed = once(socket, 'close');
  await publishAccount(accountA.id);
  await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('revoked socket stayed open')), 1000))]);
  assert.ok(!events.some((e) => e.type === 'account.updated'));
});
test('admin rebind revokes the target staff session without revoking a coworker', async () => {
  const token = makeStaff('admin-rebind');
  const coworker = makeStaff('coworker', accountA.id);
  const { socket } = await connect(token);
  const closed = once(socket, 'close');
  assert.equal((await request('PATCH', '/api/staff/admin-rebind', admin, { accountId: accountB.id })).status, 200);
  assert.equal((await request('GET', '/api/me', token)).status, 401);
  assert.equal((await request('GET', '/api/me', coworker)).status, 200);
  await publishAccount(accountA.id);
  await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('rebound socket stayed open')), 1000))]);
});
test('idle sockets are revalidated on heartbeat', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    const ws = await import('../server/src/ws.ts?heartbeat-regression');
    let valid = true;
    let terminated = false;
    const socket = { readyState: 1, send() {}, terminate() { terminated = true; } };
    ws.addClient(socket, { authContext: () => valid ? { role: 'staff', accountId: accountA.id, staffUserId: 'bound' } : null });
    valid = false;
    t.mock.timers.tick(30000);
    assert.equal(terminated, true);
    assert.equal(ws.clientCount(), 0);
  } finally { t.mock.timers.reset(); }
});
after(async () => {
  for (const socket of sockets) socket.terminate();
  const exited = once(child, 'exit'); child.kill(); await exited; db.close();
});
