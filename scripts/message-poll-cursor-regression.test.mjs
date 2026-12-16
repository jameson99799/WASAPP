// The open chat polls with an (created_at, id) cursor instead of re-downloading
// a fixed 120-row page every tick. Disposable SQLite, no gateway, no customers.
// node --test scripts/message-poll-cursor-regression.test.mjs
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const temp = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(temp, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(temp, 'wa-poll-cursor-'));
process.env.SEED_DEMO = '0';
process.env.ACCESS_KEY = 'cursor-local-key';
process.env.TOKEN_SECRET = 'cursor-local-secret';
process.env.WEBHOOK_SECRET = 'cursor-local-webhook-secret';

const require = (await import('node:module')).createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
const { registerRoutes } = await import('../server/dist/routes.js');
const service = await import('../server/dist/service.js');
registerRoutes(app);
const { getDb } = await import('../server/dist/db.js');
const db = getDb();

const token = await app
  .inject({ method: 'POST', url: '/api/auth/login', payload: { key: 'cursor-local-key' } })
  .then((r) => r.json().token);
const headers = { authorization: `Bearer ${token}` };
const account = service.createAccount({ name: 'cursor', provider: 'mock' });
const conv = service.ensureConversation(account.id, '15550009999@c.us', 'Cursor customer');
const other = service.ensureConversation(account.id, '15550009998@c.us', 'Other customer');

const insert = db.prepare(
  'INSERT INTO messages (id, conversation_id, account_id, direction, type, text, created_at) VALUES (?,?,?,?,?,?,?)',
);
// 12 rows, two per millisecond: the id half of the cursor is what keeps the
// boundary rows from being repeated or skipped.
for (let i = 0; i < 12; i += 1) {
  insert.run(`m-${String(i).padStart(2, '0')}`, conv.id, account.id, 'in', 'text', `Message ${i}`, 1000 + Math.floor(i / 2));
}
insert.run('other-00', other.id, account.id, 'in', 'text', 'Other chat', 1001);

const page = async (query) =>
  app.inject({ method: 'GET', url: `/api/conversations/${conv.id}/messages?${query}`, headers }).then((r) => r.json());

test('a full page still returns the newest window in ascending time order', async () => {
  const rows = await page('limit=120');
  assert.equal(rows.length, 12);
  assert.deepEqual(new Set(rows.map((row) => row.id)).size, 12);
  assert.equal(rows[0].createdAt, 1000);
  assert.equal(rows[11].createdAt, 1005);
  // Another conversation's rows never ride along.
  assert.equal(rows.some((row) => row.id === 'other-00'), false);
});

test('an empty cursor asks for everything after the epoch once', async () => {
  const rows = await page('after=0&limit=200');
  assert.equal(rows.length, 12);
});

test('the cursor returns only rows newer than (created_at, id)', async () => {
  const rows = await page('after=1002&afterId=m-05&limit=200');
  assert.deepEqual(rows.map((row) => row.id), ['m-06', 'm-07', 'm-08', 'm-09', 'm-10', 'm-11']);
});

test('a row sharing the boundary millisecond is neither repeated nor skipped', async () => {
  const rows = await page('after=1002&afterId=m-04&limit=200');
  assert.deepEqual(rows.map((row) => row.id), ['m-05', 'm-06', 'm-07', 'm-08', 'm-09', 'm-10', 'm-11']);
});

test('the newest row makes the next poll an empty array', async () => {
  assert.deepEqual(await page('after=1005&afterId=m-11&limit=200'), []);
});

test('the cursor honours its page cap instead of dumping the conversation', async () => {
  const rows = await page('after=0&limit=1');
  assert.deepEqual(rows.map((row) => row.id), ['m-00']);
  const capped = await page('after=0&limit=5000');
  assert.ok(capped.length <= 500);
});

after(() => db.close());
