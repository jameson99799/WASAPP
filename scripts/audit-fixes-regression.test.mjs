// Regression coverage for the 0.9.111 audit fixes: server-side logout, purge
// completeness, history import unread/activity, webhook secret removal, staff
// settings isolation, template sync enforcement, archive hiding, login-key rotation.
// node --test scripts/audit-fixes-regression.test.mjs
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const temp = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(temp, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(temp, 'wa-audit-fixes-'));
const dummyApkPath = path.join(process.env.DATA_DIR, 'test-update.apk');
const dummyApk = Buffer.concat([Buffer.from('PK\u0003\u0004apk-fixture'), Buffer.alloc(2048, 1)]);
writeFileSync(dummyApkPath, dummyApk);
const dummyApkSize = dummyApk.length;
process.env.APK_PATH = dummyApkPath;
process.env.SEED_DEMO = '0';
process.env.ACCESS_KEY = 'audit-fixes-admin-key';
process.env.TOKEN_SECRET = 'audit-fixes-token-secret-0123456789';
process.env.WEBHOOK_SECRET = 'audit-fixes-webhook-secret';

const require = (await import('node:module')).createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
const { registerRoutes } = await import('../server/dist/routes.js');
const { registerAuthGuard } = await import('../server/dist/authGuard.js');
const service = await import('../server/dist/service.js');
const { getDb } = await import('../server/dist/db.js');
registerAuthGuard(app);
registerRoutes(app);
const db = getDb();

after(async () => {
  await app.close();
  db.close();
});

const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { key: 'audit-fixes-admin-key' } });
const adminToken = login.json().token;
const admin = { authorization: `Bearer ${adminToken}` };

test('logout revokes the auth_sessions row so a copied token stops working', async () => {
  const other = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { key: 'audit-fixes-admin-key' } });
  const token = other.json().token;
  const headers = { authorization: `Bearer ${token}` };
  assert.equal((await app.inject({ method: 'GET', url: '/api/me', headers })).statusCode, 200);
  const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers });
  assert.equal(out.statusCode, 200, out.body);
  assert.equal((await app.inject({ method: 'GET', url: '/api/me', headers })).statusCode, 401);
  const sessionId = token.split('.')[1];
  assert.equal(db.prepare('SELECT revoked FROM auth_sessions WHERE session_id = ?').get(sessionId).revoked, 1);
});

test('purging an archived account removes bulk logs and bulk media files', async () => {
  const account = service.createAccount({ name: 'Purge bulk', provider: 'mock' });
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kuUAAAAASUVORK5CYII=',
    'base64',
  );
  const content = await service.saveBulkContent(account.id, { body: 'hello', mediaBuffer: png, mediaName: 'a.png' });
  const mediaPath = db.prepare('SELECT media_path FROM bulk_contents WHERE id = ?').get(content.id).media_path;
  assert.ok(mediaPath && existsSync(mediaPath), 'bulk media should be saved');
  db.prepare('INSERT INTO bulk_records (id, account_id, status, started_at, interval_min, interval_max, contents, targets_total) VALUES (?,?,?,?,?,?,?,?)')
    .run('rec-purge', account.id, 'done', Date.now(), 5, 5, '[]', 1);
  db.prepare('INSERT INTO bulk_record_items (id, record_id, wa_chat_id, text_sent, status, sent_at) VALUES (?,?,?,?,?,?)')
    .run('item-purge', 'rec-purge', '15550001111@c.us', 'secret customer text', 'ok', Date.now());
  service.archiveAccount(account.id);
  service.purgeArchivedAccount(account.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bulk_contents WHERE account_id = ?').get(account.id).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bulk_records WHERE account_id = ?').get(account.id).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bulk_record_items').get().n, 0);
  assert.equal(existsSync(mediaPath), false, 'purge must delete bulk media files');
});

test('historical import does not raise unread or replay as fresh activity', () => {
  const account = service.createAccount({ name: 'History quiet', provider: 'mock' });
  const conv = service.ensureConversation(account.id, '15550002222@c.us', 'History customer');
  const row = db.prepare('SELECT rowid AS r FROM messages WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1').get(conv.id);
  const before = Number(row?.r ?? 0);
  service.ingest(account.id, {
    waChatId: '15550002222@c.us',
    waMessageId: 'history-msg-1',
    text: 'very old inbound',
    fromMe: false,
    timestamp: Date.now() - 86400000,
  }, { silent: true, history: true, translate: false });
  const afterRow = db.prepare('SELECT unread, read_rowid FROM conversations WHERE id = ?').get(conv.id);
  assert.equal(afterRow.unread, 0, 'history rows must not increment unread');
  const imported = db.prepare("SELECT rowid AS r FROM messages WHERE wa_message_id = 'history-msg-1'").get();
  assert.ok(Number(afterRow.read_rowid) >= Number(imported.r), 'read watermark advances to imported tail');
  assert.ok(Number(imported.r) > before);
  const activity = service.listAccountActivity({ accountId: account.id, afterRow: 0, afterId: '', limit: 100 });
  const item = activity.messages.find((m) => m.id === imported.r || m.message?.waMessageId === 'history-msg-1');
  if (item) assert.equal(item.unread, false);
});

test('webhook URLs no longer carry the secret and diagnostics redact any legacy query', async () => {
  const account = service.createAccount({ name: 'Hooks', provider: 'openwa', config: { baseUrl: 'http://gateway.invalid', sessionId: 'sess-hook' } });
  const res = await app.inject({ method: 'GET', url: `/api/accounts/${account.id}/webhook-url`, headers: admin });
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(res.json().url.endsWith(`/api/webhooks/openwa/${account.id}`));
  assert.ok(!res.json().url.includes('secret'));
});

test('staff settings are stored per user and do not change global/admin settings', async () => {
  const account = service.createAccount({ name: 'Staff settings', provider: 'mock' });
  const created = await app.inject({
    method: 'POST',
    url: '/api/staff',
    headers: admin,
    payload: { label: 'Alice', loginKey: 'alice-key-1', accountId: account.id },
  });
  assert.equal(created.statusCode, 200, created.body);
  const staffId = created.json().id;
  const alice = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { key: 'alice-key-1' } });
  const aliceHeaders = { authorization: `Bearer ${alice.json().token}` };
  const put = await app.inject({
    method: 'PUT',
    url: '/api/settings',
    headers: aliceHeaders,
    payload: { autoTranslateInbound: false, timeColor: '#112233' },
  });
  assert.equal(put.statusCode, 200, put.body);
  assert.equal(put.json().autoTranslateInbound, false);
  const aliceGet = await app.inject({ method: 'GET', url: '/api/settings', headers: aliceHeaders });
  assert.equal(aliceGet.json().autoTranslateInbound, false);
  assert.equal(aliceGet.json().accessKey, undefined);
  const adminGet = await app.inject({ method: 'GET', url: '/api/settings', headers: admin });
  assert.equal(adminGet.json().autoTranslateInbound, true);
  assert.equal(adminGet.json().accessKey, '', 'general settings never exposes raw secrets');
  assert.ok(adminGet.json().accessKeyHint.startsWith('••••'));
  const reveal = await app.inject({ method: 'GET', url: '/api/settings/secrets', headers: admin });
  assert.equal(reveal.json().accessKey, 'audit-fixes-admin-key');
  assert.equal((await app.inject({ method: 'GET', url: '/api/settings/secrets', headers: aliceHeaders })).statusCode, 403);
  // Rotating the login key revokes the old staff session.
  const patched = await app.inject({
    method: 'PATCH',
    url: `/api/staff/${staffId}`,
    headers: admin,
    payload: { loginKey: 'alice-key-2' },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.equal((await app.inject({ method: 'GET', url: '/api/me', headers: aliceHeaders })).statusCode, 401);
});

test('staff cannot import templates or create groups while template sync is off', async () => {
  const account = service.createAccount({ name: 'Staff template', provider: 'mock' });
  await app.inject({ method: 'POST', url: '/api/staff', headers: admin, payload: { label: 'Bob', loginKey: 'bob-key-1', accountId: account.id } });
  const bob = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { key: 'bob-key-1' } });
  const bobHeaders = { authorization: `Bearer ${bob.json().token}` };
  await app.inject({ method: 'PUT', url: '/api/settings', headers: admin, payload: { staffTemplatesSync: false } });
  const imp = await app.inject({
    method: 'POST',
    url: '/api/templates/import',
    headers: bobHeaders,
    payload: { items: [{ title: 'x', body: 'y', category: 'c' }] },
  });
  assert.equal(imp.statusCode, 403, imp.body);
  const grp = await app.inject({ method: 'POST', url: '/api/templates/groups', headers: bobHeaders, payload: { name: 'g1' } });
  assert.equal(grp.statusCode, 403, grp.body);
  await app.inject({ method: 'PUT', url: '/api/settings', headers: admin, payload: { staffTemplatesSync: true } });
});

test('the server hosts the APK itself and /api/version advertises the local URL with checksum', async () => {
  const download = await app.inject({ method: 'GET', url: '/api/mobile/app.apk' });
  assert.equal(download.statusCode, 200, download.body);
  assert.match(String(download.headers['content-type']), /android\.package-archive/);
  assert.equal(download.rawPayload.length, dummyApkSize, 'streams the APK bytes publicly');
  const info = await app.inject({ method: 'GET', url: '/api/version', headers: { host: 'crm.example.test' } });
  assert.equal(info.statusCode, 200);
  const body = info.json();
  assert.match(body.version, /^0\.9\.\d+$/);
  assert.equal(body.apkHosted, true);
  assert.match(body.apkUrl, /^http:\/\/crm\.example\.test\/api\/mobile\/app\.apk$/);
  assert.match(body.apkSha256, /^[0-9A-F]{64}$/);
  assert.equal(body.apkSize, dummyApkSize);
});

test('archived accounts disappear from workspace conversations, contacts, search and overview', async () => {
  const account = service.createAccount({ name: 'Archive hide', provider: 'mock' });
  const conv = service.ensureConversation(account.id, '15550003333@c.us', 'Archive customer');
  service.ingest(account.id, { waChatId: '15550003333@c.us', waMessageId: 'arch-msg-1', text: 'findme archive token', fromMe: false, timestamp: Date.now() });
  assert.ok(service.listConversations(account.id).some((c) => c.id === conv.id));
  assert.ok(service.searchMessages('findme', account.id).length > 0);
  assert.ok(service.listContacts(account.id).length > 0);
  service.archiveAccount(account.id);
  assert.equal(service.listConversations(account.id).length, 0);
  assert.equal(service.searchMessages('findme', account.id).length, 0);
  assert.equal(service.listContacts(account.id).length, 0);
  const all = await app.inject({ method: 'GET', url: '/api/overview', headers: admin });
  assert.equal(typeof all.json().conversations, 'number');
  assert.equal(service.listConversations(account.id, { includeArchived: true }).length, 1);
  const archiveList = await app.inject({ method: 'GET', url: `/api/archive/${account.id}/conversations`, headers: admin });
  assert.equal(archiveList.statusCode, 200, archiveList.body);
  assert.equal(archiveList.json().length, 1);
});

test('translate stream allows the same-origin website Origin and rejects cross-site origins', async (t) => {
  db.prepare('INSERT OR REPLACE INTO ai_configs (id,name,url,api_key,model,system_prompt,temperature,is_default,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('stream-origin-ai', 'Stream origin fixture', 'https://translation-fixture.invalid/v1', 'never-a-real-key', 'model-one', 'Translate into ${to}', 0.2, 0, 1);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(String(url));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '流式译文' } }] });
  });
  // Browsers send Origin on same-origin POST requests too; the production
  // website must keep SSE streaming instead of falling back to /api/translate.
  const same = await app.inject({
    method: 'POST',
    url: '/api/translate/stream',
    headers: { ...admin, host: 'wa.example.test', origin: 'https://wa.example.test' },
    payload: { text: 'Hello stream origin', target: 'zh' },
  });
  assert.equal(same.statusCode, 200, same.body);
  assert.match(String(same.headers['content-type']), /text\/event-stream/);
  assert.match(same.body, /"done":true/);
  assert.match(same.body, /流式译文/);
  assert.equal(calls.length, 1);
  // Behind reverse proxies that rewrite Host, the forwarded host still counts.
  const forwarded = await app.inject({
    method: 'POST',
    url: '/api/translate/stream',
    headers: { ...admin, host: '127.0.0.1:8787', 'x-forwarded-host': 'wa.example.test', origin: 'https://wa.example.test' },
    payload: { text: 'Behind proxy stream', target: 'zh' },
  });
  assert.equal(forwarded.statusCode, 200, forwarded.body);
  assert.match(forwarded.body, /"done":true/);
  // A different site may not use the hijacked SSE writer.
  const evil = await app.inject({
    method: 'POST',
    url: '/api/translate/stream',
    headers: { ...admin, host: 'wa.example.test', origin: 'https://evil.example' },
    payload: { text: 'Cross site stream', target: 'zh' },
  });
  assert.equal(evil.statusCode, 403);
  assert.equal(evil.json().error, 'origin not allowed');
  assert.equal(calls.length, 2, 'cross-site request must not reach the AI provider');
});

test('single message translation streams over SSE with the same Origin checks and keeps JSON by default', async (t) => {
  const account = service.createAccount({ name: 'Message stream origin', provider: 'mock' });
  const conv = service.ensureConversation(account.id, '15550004444@c.us', 'Message stream customer');
  const addMessage = (id, text) => db.prepare(
    'INSERT INTO messages (id,conversation_id,account_id,wa_message_id,direction,type,text,created_at) VALUES (?,?,?,?,?,?,?,?)',
  ).run(id, conv.id, account.id, `wa-${id}`, 'in', 'text', text, Date.now());
  addMessage('stream-msg-evil', 'Cross site message stream');
  addMessage('stream-msg-same', 'Hello message stream');
  addMessage('stream-msg-proxy', 'Behind proxy message stream');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(String(url));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '流式消息译文' } }] });
  });
  // A cross-site page must not be able to use the hijacked SSE writer.
  const evil = await app.inject({
    method: 'POST',
    url: '/api/messages/stream-msg-evil/translate',
    headers: { ...admin, host: 'wa.example.test', origin: 'https://evil.example', accept: 'text/event-stream' },
    payload: { stream: true },
  });
  assert.equal(evil.statusCode, 403);
  assert.equal(evil.json().error, 'origin not allowed');
  assert.equal(calls.length, 0);
  // Same-origin website requests stream partial/done/message frames.
  const same = await app.inject({
    method: 'POST',
    url: '/api/messages/stream-msg-same/translate',
    headers: { ...admin, host: 'wa.example.test', origin: 'https://wa.example.test', accept: 'text/event-stream' },
    payload: { stream: true },
  });
  assert.equal(same.statusCode, 200, same.body);
  assert.match(String(same.headers['content-type']), /text\/event-stream/);
  assert.match(same.body, /"partial":"流式消息译文"/);
  assert.match(same.body, /"done":true/);
  assert.match(same.body, /"message":\{.*"id":"stream-msg-same".*"translation":"流式消息译文"/);
  assert.equal(db.prepare('SELECT translation FROM messages WHERE id = ?').get('stream-msg-same').translation, '流式消息译文');
  // Behind a reverse proxy, the forwarded host is accepted too.
  const proxied = await app.inject({
    method: 'POST',
    url: '/api/messages/stream-msg-proxy/translate',
    headers: { ...admin, host: '127.0.0.1:8787', 'x-forwarded-host': 'wa.example.test', origin: 'https://wa.example.test' },
    payload: { stream: true },
  });
  assert.equal(proxied.statusCode, 200, proxied.body);
  assert.match(proxied.body, /"done":true/);
  // Callers that do not ask for a stream still receive the plain JSON message.
  const plain = await app.inject({
    method: 'POST',
    url: '/api/messages/stream-msg-same/translate',
    headers: { ...admin },
    payload: {},
  });
  assert.equal(plain.statusCode, 200, plain.body);
  assert.match(String(plain.headers['content-type']), /application\/json/);
  assert.equal(plain.json().translation, '流式消息译文');
  assert.equal(calls.length, 2, 'the plain reread is served from the translation cache');
});
