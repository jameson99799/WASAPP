// Templates ownership regression: staff scripts sync into the admin's view
// grouped per employee; admin can import/export per group; the sync switch
// gates staff writes. Disposable SQLite only, no gateway needed.
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const tempRoot = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(tempRoot, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(tempRoot, 'wa-tpl-owner-'));
process.env.SEED_DEMO = '0';
process.env.ACCESS_KEY = 'tpl-admin';
process.env.TOKEN_SECRET = 'tpl-secret';
process.env.WEBHOOK_SECRET = 'tpl-webhook';
const require = (await import('node:module')).createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
const { registerRoutes } = await import('../server/dist/routes.js');
const { authContext } = await import('../server/dist/auth.js');
const service = await import('../server/dist/service.js');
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

const login = async (key) => (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { key } })).json();
const admin = await login('tpl-admin');
const adminHeaders = { authorization: `Bearer ${admin.token}` };

service.createAccount({ name: 'Tpl phone', provider: 'openwa', config: { baseUrl: 'http://127.0.0.1:1', sessionId: 'tpl-sess' } });
await app.inject({ method: 'POST', url: '/api/staff', payload: { label: '小王', loginKey: 'WANG999', accountId: '' }, headers: adminHeaders });
const wang = await login('WANG999');
const wangToken = wang.token;
const wangHeaders = { authorization: `Bearer ${wangToken}` };
const wangId = wang.staffUserId ?? null;
assert.ok(wangId, 'staff login must carry its user id for grouping');

test('staff-added templates sync into the admin view grouped by employee', async () => {
  const made = await app.inject({ method: 'POST', url: '/api/templates', payload: { title: 'Wang greeting', body: 'Hello!', category: '问候' }, headers: wangHeaders });  assert.equal(made.statusCode, 200, made.body);
  assert.equal(made.json().owner, wangId);
  assert.match(made.json().ownerName, /小王/);
  // Admin sees it grouped; staff sees admin templates too (read-only shared).
  const adminList = (await app.inject({ method: 'GET', url: '/api/templates', headers: adminHeaders })).json();
  assert.ok(adminList.some((t) => t.owner === wangId && t.title === 'Wang greeting'));
  const shared = await app.inject({ method: 'POST', url: '/api/templates', payload: { title: 'Company policy', body: 'Policy text' }, headers: adminHeaders });
  assert.equal(shared.json().owner, 'admin');
  assert.equal(shared.json().ownerName, '管理员');
  const staffList = (await app.inject({ method: 'GET', url: '/api/templates', headers: wangHeaders })).json();
  assert.ok(staffList.some((t) => t.owner === 'admin' && t.title === 'Company policy'), 'staff reads the shared admin scripts');
  assert.ok(staffList.some((t) => t.owner === wangId));
});

test('staff edit and delete only their own scripts', async () => {
  const list = (await app.inject({ method: 'GET', url: '/api/templates', headers: wangHeaders })).json();
  const mine = list.find((t) => t.owner === wangId);
  const shared = list.find((t) => t.owner === 'admin');
  const edited = await app.inject({ method: 'PATCH', url: `/api/templates/${mine.id}`, payload: { body: 'Hello edited!' }, headers: wangHeaders });
  assert.equal(edited.statusCode, 200, edited.body);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/templates/${shared.id}`, payload: { body: 'hijack' }, headers: wangHeaders })).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/templates/${shared.id}`, headers: wangHeaders })).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/templates/${mine.id}`, headers: wangHeaders })).statusCode, 200);
});

test('the sync switch gates staff writes without touching reads', async () => {
  const off = await app.inject({ method: 'PUT', url: '/api/settings', payload: { staffTemplatesSync: false }, headers: adminHeaders });
  assert.equal(off.statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/templates', payload: { title: 'Blocked', body: 'x' }, headers: wangHeaders })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/templates', headers: wangHeaders })).statusCode, 200);
  const on = await app.inject({ method: 'PUT', url: '/api/settings', payload: { staffTemplatesSync: true }, headers: adminHeaders });
  assert.equal(on.statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/templates', payload: { title: 'Synced again', body: 'y' }, headers: wangHeaders })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings', payload: { staffTemplatesSync: false }, headers: wangHeaders })).statusCode, 403, 'staff cannot flip the switch');
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { staffTemplatesSync: true }, headers: adminHeaders });
});

test('admin imports into a chosen employee group and exports it back', async () => {
  const res = await app.inject({ method: 'POST', url: '/api/templates/import', payload: {
    items: [
      { title: 'Imported for Wang', body: 'Wang script', category: '导入', lang: 'en', sort: 10 },
    ],
    owner: wangId,
  }, headers: adminHeaders });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().imported, 1);
  const list = (await app.inject({ method: 'GET', url: '/api/templates', headers: adminHeaders })).json();
  assert.ok(list.some((t) => t.owner === wangId && t.title === 'Imported for Wang'));
  // Export scoped to that employee, then re-import with owner:'keep'.
  const dumped = (await app.inject({ method: 'GET', url: `/api/templates/export?owner=${wangId}`, headers: adminHeaders })).json();
  assert.equal(dumped.items.length, 2, 'one synced + one imported');
  assert.ok(dumped.items.every((t) => t.owner === wangId));
  await app.inject({ method: 'DELETE', url: `/api/templates/${list.find((t) => t.title === 'Imported for Wang').id}`, headers: adminHeaders });
  const back = await app.inject({ method: 'POST', url: '/api/templates/import', payload: { items: dumped.items, owner: 'keep' }, headers: adminHeaders });
  assert.equal(back.json().imported, 1);
  const after = (await app.inject({ method: 'GET', url: '/api/templates', headers: adminHeaders })).json();
  assert.ok(after.some((t) => t.owner === wangId && t.title === 'Imported for Wang'), 'round-trip preserves the group');
});

test('staff export contains only its own group and imports land there', async () => {
  const dumped = (await app.inject({ method: 'GET', url: '/api/templates/export', headers: wangHeaders })).json();
  assert.ok(dumped.items.length >= 2, 'synced + imported scripts');
  assert.ok(dumped.items.every((t) => t.owner === wangId), 'staff export must not include admin scripts');
  assert.ok(dumped.items.some((t) => t.ownerName.includes('小王')));
  const reimport = await app.inject({ method: 'POST', url: '/api/templates/import', payload: { items: [
    { title: 'Wang own import', body: 'own text', category: '导入', lang: 'en', sort: 20 },
  ] }, headers: wangHeaders });
  assert.equal(reimport.statusCode, 200, reimport.body);
  const list = (await app.inject({ method: 'GET', url: '/api/templates', headers: adminHeaders })).json();
  assert.ok(list.some((t) => t.title === 'Wang own import' && t.owner === wangId), 'staff import lands in the staff group automatically');
});

test('template groups can be created, emptied, moved and purged', async () => {
  // Admin creates an empty group.
  const made = await app.inject({ method: 'POST', url: '/api/templates/groups', payload: { name: '新分组' }, headers: adminHeaders });
  assert.equal(made.statusCode, 200, made.body);
  const dupe = await app.inject({ method: 'POST', url: '/api/templates/groups', payload: { name: '通用' }, headers: adminHeaders });
  assert.equal(dupe.statusCode, 400, 'a group with scripts already exists');
  const list = (await app.inject({ method: 'GET', url: '/api/templates/groups', headers: adminHeaders })).json();
  assert.ok(list.some((g) => g.name === '新分组' && g.count === 0));
  // Deleting a non-empty group is refused with the script count.
  const refused = await app.inject({ method: 'DELETE', url: `/api/templates/groups/${encodeURIComponent('通用')}`, headers: adminHeaders });
  assert.equal(refused.statusCode, 400, refused.body);
  // Move the scripts away, then the group deletes cleanly.
  const moved = await app.inject({ method: 'POST', url: '/api/templates/groups/move', payload: { from: '通用', to: '新分组' }, headers: adminHeaders });
  assert.equal(moved.statusCode, 200, moved.body);
  assert.ok(moved.json().moved >= 1);
  const detail = (await app.inject({ method: 'GET', url: `/api/templates/groups/${encodeURIComponent('新分组')}`, headers: adminHeaders })).json();
  assert.equal(detail.count, moved.json().moved);
  const del = await app.inject({ method: 'DELETE', url: `/api/templates/groups/${encodeURIComponent('通用')}`, headers: adminHeaders });
  assert.equal(del.statusCode, 200);
  // Purge removes the group and everything in it.
  await app.inject({ method: 'POST', url: '/api/templates/groups/purge', payload: { name: '新分组' }, headers: adminHeaders });
  assert.equal((await app.inject({ method: 'GET', url: '/api/templates/groups', headers: adminHeaders })).json().some((g) => g.name === '新分组'), false);
  const staffList = (await app.inject({ method: 'GET', url: '/api/templates', headers: wangHeaders })).json();
  assert.ok(staffList.every((t) => t.category !== '新分组'), 'purged scripts are gone');
  assert.equal((await app.inject({ method: 'POST', url: '/api/templates/groups/move', payload: { from: 'a', to: 'b' }, headers: wangHeaders })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/templates/groups/${encodeURIComponent('导入')}`, headers: wangHeaders })).statusCode, 403);
});

test('sync off hides admin scripts from staff', async () => {
  const off = await app.inject({ method: 'PUT', url: '/api/settings', payload: { staffTemplatesSync: false }, headers: adminHeaders });
  assert.equal(off.statusCode, 200);
  const staffList = (await app.inject({ method: 'GET', url: '/api/templates', headers: wangHeaders })).json();
  assert.ok(staffList.every((t) => t.owner === wangId), 'sync off must hide the shared admin scripts');
  assert.equal((await app.inject({ method: 'POST', url: '/api/templates', payload: { title: 'Blocked', body: 'x' }, headers: wangHeaders })).statusCode, 403);
  await app.inject({ method: 'POST', url: '/api/templates', payload: { title: 'Shared again', body: 'shared text' }, headers: adminHeaders });
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { staffTemplatesSync: true }, headers: adminHeaders });
  const staffList2 = (await app.inject({ method: 'GET', url: '/api/templates', headers: wangHeaders })).json();
  assert.ok(staffList2.some((t) => t.owner === 'admin'), 'sync on restores the shared view');
});

test.after(async () => {
  db.close();
});
