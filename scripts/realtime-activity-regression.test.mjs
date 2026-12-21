// HTTP activity fallback: a phone whose realtime socket stalls on a direct
// cross-border link polls this endpoint for new inbound messages. Disposable
// SQLite, no gateway or customers.
// node --test scripts/realtime-activity-regression.test.mjs
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const temp = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(temp, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(temp, 'wa-activity-'));
process.env.SEED_DEMO = '0';
process.env.OPENWA_READ_INTERVAL_MS = '0';
process.env.ACCESS_KEY = 'activity-test-admin-key';
process.env.TOKEN_SECRET = 'activity-test-secret';
process.env.WEBHOOK_SECRET = 'activity-test-webhook-secret';

const require = (await import('node:module')).createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
const { registerRoutes } = await import('../server/dist/routes.js');
const service = await import('../server/dist/service.js');
registerRoutes(app);
const { getDb } = await import('../server/dist/db.js');
const db = getDb();

const login = async (key) =>
  app.inject({ method: 'POST', url: '/api/auth/login', payload: { key } });
const admin = (await login('activity-test-admin-key')).json();
const adminHeaders = { authorization: `Bearer ${admin.token}` };

const accountA = service.createAccount({ name: 'Activity A', provider: 'mock' });
const accountB = service.createAccount({ name: 'Activity B', provider: 'mock' });
const convA = service.ensureConversation(accountA.id, '15550008111@c.us', 'Activity customer');
const convGroup = service.ensureConversation(accountA.id, '120363000008111@g.us', 'Activity group', true);
db.prepare('UPDATE conversations SET muted = 1 WHERE id = ?').run(convGroup.id);
const convB = service.ensureConversation(accountB.id, '15550008222@c.us', 'Other customer');

const insert = db.prepare(
  'INSERT INTO messages (id, conversation_id, account_id, direction, type, text, created_at, sender_name, status) VALUES (?,?,?,?,?,?,?,?,?)',
);
const seedIn = (id, conv, accountId, text, createdAt, type = 'text') =>
  insert.run(id, conv.id, accountId, 'in', type, text, createdAt, 'Sender', 'read');

const activity = (query, headers = adminHeaders) =>
  app.inject({ method: 'GET', url: `/api/activity${query}`, headers });

const cursorQuery = (cursor) => `?after=${cursor.row}&afterId=${encodeURIComponent(cursor.id)}`;

let adminCursor;
let staffToken = '';

// Seed history before the first poll: it must never be replayed as a push.
seedIn('old-inbound', convA, accountA.id, 'History before baseline', 1000);

test('the first poll only establishes a high-water cursor and replays no history', async () => {
  const res = await activity('');
  assert.equal(res.statusCode, 200);
  const data = res.json();
  assert.deepEqual(data.messages, []);
  assert.ok(Number.isInteger(data.cursor?.row) && data.cursor.row > 0, `cursor: ${res.body}`);
  adminCursor = data.cursor;
});

test('a new inbound message is delivered once, with its conversation metadata', async () => {
  seedIn('new-inbound', convA, accountA.id, 'Fresh inbound', 2000);
  const first = (await activity(cursorQuery(adminCursor))).json();
  assert.equal(first.messages.length, 1);
  const item = first.messages[0];
  assert.equal(item.conversationId, convA.id);
  assert.equal(item.accountId, accountA.id);
  assert.equal(item.contactName, 'Activity customer');
  assert.equal(item.isGroup, false);
  assert.equal(item.muted, false);
  assert.equal(item.unread, true);
  assert.equal(item.message.id, 'new-inbound');
  assert.equal(item.message.text, 'Fresh inbound');
  assert.equal(item.message.direction, 'in');
  assert.ok(first.cursor.row > adminCursor.row);
  adminCursor = first.cursor;

  const second = (await activity(cursorQuery(adminCursor))).json();
  assert.deepEqual(second.messages, []);
  assert.deepEqual(second.cursor, adminCursor);
});

test('a delayed message with an old WhatsApp timestamp still arrives after the cursor', async () => {
  seedIn('delayed-inbound', convA, accountA.id, 'Delayed but new to us', 1);
  const data = (await activity(cursorQuery(adminCursor))).json();
  assert.deepEqual(data.messages.map((item) => item.message.id), ['delayed-inbound']);
  adminCursor = data.cursor;
});

test('outbound and revoked rows never trigger a new-message poll result', async () => {
  insert.run('out-row', convA.id, accountA.id, 'out', 'text', 'Sent from the PC', 3000, null, 'sent');
  seedIn('revoked-row', convA, accountA.id, '[已删除]', 3001, 'revoked');
  const data = (await activity(cursorQuery(adminCursor))).json();
  assert.deepEqual(data.messages, []);
  // The cursor stays put so a later real message is not skipped.
  assert.deepEqual(data.cursor, adminCursor);
});

test('group and mute flags ride along for the native notification filter', async () => {
  seedIn('group-inbound', convGroup, accountA.id, 'Group ping', 4000);
  const data = (await activity(cursorQuery(adminCursor))).json();
  assert.equal(data.messages.length, 1);
  assert.equal(data.messages[0].conversationId, convGroup.id);
  assert.equal(data.messages[0].isGroup, true);
  assert.equal(data.messages[0].muted, true);
  adminCursor = data.cursor;
});

test('staff activity is pinned to the bound account and foreign filters are refused', async () => {
  const created = await app.inject({
    method: 'POST',
    url: '/api/staff',
    headers: adminHeaders,
    payload: { label: 'Activity staff', loginKey: 'ACTIVITY1', accountId: accountA.id },
  });
  assert.equal(created.statusCode, 200, created.body);
  const staffLogin = await login('ACTIVITY1');
  assert.equal(staffLogin.statusCode, 200);
  staffToken = staffLogin.json().token;
  const staffHeaders = { authorization: `Bearer ${staffToken}` };

  const baseline = (await activity('', staffHeaders)).json();
  assert.deepEqual(baseline.messages, []);

  // B's message is ingested first so its rowid sits below A's.
  seedIn('other-account-inbound', convB, accountB.id, 'For account B only', 5000);
  seedIn('staff-account-inbound', convA, accountA.id, 'For account A only', 5001);

  const seen = (await activity(cursorQuery(baseline.cursor), staffHeaders)).json();
  assert.deepEqual(seen.messages.map((item) => item.message.id), ['staff-account-inbound']);
  assert.equal(seen.messages[0].accountId, accountA.id);

  const foreign = await activity(`?accountId=${encodeURIComponent(accountB.id)}`, staffHeaders);
  assert.equal(foreign.statusCode, 403);
});

test('the admin poll sees both accounts in ingestion order', async () => {
  const data = (await activity(cursorQuery(adminCursor))).json();
  assert.deepEqual(data.messages.map((item) => item.message.id), ['other-account-inbound', 'staff-account-inbound']);
  adminCursor = data.cursor;
});

test('reading a conversation marks its activity rows as read so a replay is not notify-worthy', async () => {
  const cursorBefore = adminCursor;
  seedIn('read-watermark-row', convA, accountA.id, 'Unread then read', 7000);
  const unreadPoll = (await activity(cursorQuery(cursorBefore))).json();
  const unreadItem = unreadPoll.messages.find((item) => item.message.id === 'read-watermark-row');
  assert.equal(unreadItem?.unread, true, 'a new inbound row starts unread');

  await service.markConversationRead(convA.id);
  const replay = (await activity(cursorQuery(cursorBefore))).json();
  const replayItem = replay.messages.find((item) => item.message.id === 'read-watermark-row');
  assert.equal(replayItem?.unread, false, 'the read watermark must survive a replay of the same cursor');
  adminCursor = replay.cursor;

  seedIn('after-read-row', convA, accountA.id, 'New after read', 7001);
  const next = (await activity(cursorQuery(adminCursor))).json();
  const nextItem = next.messages.find((item) => item.message.id === 'after-read-row');
  assert.equal(nextItem?.unread, true, 'messages after the read watermark are unread again');
  assert.equal(next.messages.find((item) => item.message.id === 'read-watermark-row'), undefined);
  adminCursor = next.cursor;
});

test('a narrow limit pages through a burst without losing a message', async () => {
  for (let i = 0; i < 5; i += 1) seedIn(`burst-${i}`, convA, accountA.id, `Burst ${i}`, 6000 + i);
  const page1 = (await activity(`${cursorQuery(adminCursor)}&limit=2`)).json();
  assert.deepEqual(page1.messages.map((item) => item.message.id), ['burst-0', 'burst-1']);
  const page2 = (await activity(`${cursorQuery(page1.cursor)}&limit=2`)).json();
  assert.deepEqual(page2.messages.map((item) => item.message.id), ['burst-2', 'burst-3']);
  const page3 = (await activity(`${cursorQuery(page2.cursor)}&limit=2`)).json();
  assert.deepEqual(page3.messages.map((item) => item.message.id), ['burst-4']);
});

after(() => db.close());
