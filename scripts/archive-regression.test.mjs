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
const gatewayMedia = new Map();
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
  const mediaMatch = req.method === 'GET'
    ? /^\/sessions\/[^/]+\/messages\/[^/]+\/([^/]+)\/media$/.exec(url.pathname)
    : null;
  if (mediaMatch) {
    const media = gatewayMedia.get(decodeURIComponent(mediaMatch[1]));
    if (media) {
      res.writeHead(200, { 'Content-Type': media.type });
      res.end(Buffer.from(media.bytes));
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('media not found');
    }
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

// ---------- Manual local backups (read-only snapshot accounts) ----------
let manual;
const mediaKey = (id) => String(id).replace(/[^A-Za-z0-9_-]/g, '_');
const mediaPaths = (id) => {
  const key = mediaKey(id);
  return {
    bin: path.join(String(process.env.DATA_DIR), 'media-cache', `${key}.bin`),
    meta: path.join(String(process.env.DATA_DIR), 'media-cache', `${key}.json`),
    preview: path.join(String(process.env.DATA_DIR), 'media-preview', `${key}.jpg`),
  };
};
const mediaEvent = (waChatId, waMessageId, type, text, filename, mimetype, bytes, timestamp) => ({
  waChatId, waMessageId, type, text, filename, mimetype, timestamp,
  ...(bytes ? { mediaBase64: Buffer.from(bytes).toString('base64'), mediaMime: mimetype } : {}),
});

test('manual backup copies only selected content types with fresh ids and independent media', async () => {
  const src = service.createAccount({ name: 'Source phone', provider: 'openwa', config: { baseUrl: gatewayBase, sessionId: 'sess-src', apiKey: 'owa_src' } });
  const c1 = service.ensureConversation(src.id, '15550004001@c.us', 'Media customer');
  const t1 = service.ingest(src.id, mediaEvent('15550004001@c.us', 'mb-t1', 'text', 'Hello text', null, null, null, 1700000001001), { silent: true, translate: false });
  const img1 = service.ingest(src.id, mediaEvent('15550004001@c.us', 'mb-img1', 'image', '[图片]', 'photo.jpg', 'image/jpeg', 'IMAGE-ONE', 1700000001002), { silent: true, translate: false });
  const vid1 = service.ingest(src.id, mediaEvent('15550004001@c.us', 'mb-vid1', 'video', '[视频]', 'clip.mp4', 'video/mp4', 'VIDEO-ONE', 1700000001003), { silent: true, translate: false });
  const aud1 = service.ingest(src.id, mediaEvent('15550004001@c.us', 'mb-aud1', 'audio', '[语音]', 'voice.ogg', 'audio/ogg', 'AUDIO-ONE', 1700000001004), { silent: true, translate: false });
  const doc1 = service.ingest(src.id, mediaEvent('15550004001@c.us', 'mb-doc1', 'document', '[文件]', 'report.pdf', 'application/pdf', 'DOC-ONE', 1700000001005), { silent: true, translate: false });
  const img2 = service.ingest(src.id, mediaEvent('15550004001@c.us', 'mb-img2', 'image', '[图片]', 'uncached.jpg', 'image/jpeg', null, 1700000001006), { silent: true, translate: false });
  // A second conversation with only text must disappear when 聊天记录 is off.
  service.ensureConversation(src.id, '15550004002@c.us', 'Text only customer');
  service.ingest(src.id, mediaEvent('15550004002@c.us', 'mb-t2', 'text', 'Only text', null, null, null, 1700000001007), { silent: true, translate: false });

  const options = { text: false, image: true, video: true, audio: true, file: false };
  const res = await app.inject({ method: 'POST', url: `/api/accounts/${src.id}/backup`, payload: { options }, headers: adminHeaders });
  assert.equal(res.statusCode, 200, res.body);
  const backup = res.json();
  assert.equal(backup.name, 'Source phone备份');
  assert.equal(backup.kind, 'manual');
  assert.equal(backup.sourceName, 'Source phone');
  assert.deepEqual(backup.options, options);
  assert.equal(backup.counts.conversations, 1);
  assert.equal(backup.counts.messages, 4);
  assert.equal(backup.counts.mediaFiles, 3);
  assert.equal(backup.counts.backfilledMedia, 0);
  assert.equal(backup.counts.missingMedia, 1);
  assert.equal(backup.counts.skippedByOption, 3);
  assert.equal(backup.counts.mediaBytes, Buffer.byteLength('IMAGE-ONE') + Buffer.byteLength('VIDEO-ONE') + Buffer.byteLength('AUDIO-ONE'));
  assert.equal(backup.conversations, 1);
  assert.equal(backup.messages, 4);
  const stored = service.accountRow(backup.id);
  assert.equal(JSON.parse(stored.backup_meta).kind, 'manual');
  assert.equal(JSON.parse(stored.config_json).sessionId, '');

  // The backup is listed as a read-only workspace account at the right edge.
  const listed = (await app.inject({ method: 'GET', url: '/api/archive', headers: adminHeaders })).json().find((row) => row.id === backup.id);
  assert.ok(listed, 'manual backup must be listed by /api/archive');
  assert.equal(listed.counts.missingMedia, 1);
  assert.deepEqual(listed.options, options);

  const convs = (await app.inject({ method: 'GET', url: `/api/archive/${backup.id}/conversations`, headers: adminHeaders })).json();
  assert.equal(convs.length, 1);
  const bconv = convs[0];
  assert.notEqual(bconv.id, c1.id);
  assert.notEqual(bconv.contact.id, c1.contact_id);
  assert.equal(bconv.accountId, backup.id);
  assert.equal(bconv.unread, 0);
  const msgsRes = await app.inject({ method: 'GET', url: `/api/conversations/${bconv.id}/messages?limit=50`, headers: adminHeaders });
  assert.equal(msgsRes.statusCode, 200, msgsRes.body);
  const msgs = msgsRes.json();
  assert.deepEqual(msgs.map((m) => m.type).sort(), ['audio', 'image', 'image', 'video']);
  assert.equal(msgs.some((m) => m.waMessageId === 'mb-t1' || m.waMessageId === 'mb-doc1' || m.waMessageId === 'mb-t2'), false, 'unselected content must not be copied');
  const sourceIds = new Set([t1.id, img1.id, vid1.id, aud1.id, doc1.id, img2.id]);
  assert.ok(msgs.every((m) => !sourceIds.has(m.id) && m.conversationId === bconv.id), 'copied rows get fresh ids');

  const copyImg = msgs.find((m) => m.waMessageId === 'mb-img1');
  assert.ok(copyImg);
  assert.ok(existsSync(mediaPaths(copyImg.id).bin), 'media bytes are duplicated under the new message id');
  assert.ok(existsSync(mediaPaths(copyImg.id).meta));
  const media = await app.inject({ method: 'GET', url: `/api/messages/${copyImg.id}/media`, headers: adminHeaders });
  assert.equal(media.statusCode, 200, media.body);
  assert.match(media.headers['content-type'] ?? '', /image\/jpeg/);
  assert.equal(String(media.rawPayload?.toString?.() ?? media.body), 'IMAGE-ONE');

  // Later changes to the source rows, media cache or account never touch the snapshot.
  db.prepare('UPDATE messages SET text = ? WHERE id = ?').run('MUTATED SOURCE', img1.id);
  writeFileSync(mediaPaths(img1.id).bin, 'CHANGED');
  db.prepare('UPDATE contacts SET name = ? WHERE id = ?').run('Renamed source', c1.contact_id);
  const again = service.listMessages(bconv.id).find((m) => m.waMessageId === 'mb-img1');
  assert.equal(again.text, '[图片]');
  const mediaAgain = await app.inject({ method: 'GET', url: `/api/messages/${copyImg.id}/media`, headers: adminHeaders });
  assert.equal(String(mediaAgain.rawPayload?.toString?.() ?? mediaAgain.body), 'IMAGE-ONE');
  assert.equal(service.conversationDto(bconv.id).contact.name, 'Media customer');

  // A backup cannot itself be used as a backup source, and empty options are rejected.
  const nested = await app.inject({ method: 'POST', url: `/api/accounts/${backup.id}/backup`, payload: {}, headers: adminHeaders });
  assert.equal(nested.statusCode, 403, nested.body);
  assert.equal(nested.json().code, 'ACCOUNT_ARCHIVED');
  const empty = await app.inject({ method: 'POST', url: `/api/accounts/${src.id}/backup`, payload: { options: { text: false, image: false, video: false, audio: false, file: false } }, headers: adminHeaders });
  assert.equal(empty.statusCode, 400, empty.body);
  assert.equal(empty.json().code, 'BAD_REQUEST');

  // Restoring while the source still exists picks a distinct name and clears the session.
  const restoredRes = await app.inject({ method: 'POST', url: `/api/accounts/${backup.id}/restore`, headers: adminHeaders });
  assert.equal(restoredRes.statusCode, 200, restoredRes.body);
  assert.deepEqual(restoredRes.json(), { ok: true, account: { id: backup.id, name: 'Source phone（恢复）' } });
  const restoredRow = service.accountRow(backup.id);
  assert.equal(restoredRow.archived, 0);
  assert.equal(restoredRow.backup_meta, null);
  const restoredCfg = JSON.parse(restoredRow.config_json);
  assert.equal(restoredCfg.sessionId, '');
  assert.equal(restoredCfg.baseUrl, gatewayBase);
  assert.equal(restoredCfg.apiKey, 'owa_src');
  const activeIds = (await app.inject({ method: 'GET', url: '/api/accounts', headers: adminHeaders })).json().map((a) => a.id);
  assert.ok(activeIds.includes(backup.id));
  const workspaceConvs = (await app.inject({ method: 'GET', url: `/api/conversations?accountId=${backup.id}`, headers: adminHeaders })).json();
  assert.equal(workspaceConvs.length, 1);
  manual = { src, c1, t1, img1, img2, backup };
});

test('manual backup pulls uncached media from the gateway before copying', async () => {
  const src = service.createAccount({ name: 'Pull phone', provider: 'openwa', config: { baseUrl: gatewayBase, sessionId: 'sess-pull', apiKey: 'owa_pull' } });
  const conv = service.ensureConversation(src.id, '15550005001@c.us', 'Pull customer');
  const pulled = service.ingest(src.id, mediaEvent('15550005001@c.us', 'mb-pull1', 'image', '[图片]', 'pull.jpg', 'image/jpeg', null, 1700000101001), { silent: true, translate: false });
  assert.equal(existsSync(mediaPaths(pulled.id).bin), false, 'fixture starts without cached bytes');
  gatewayMedia.set('mb-pull1', { type: 'image/jpeg', bytes: Buffer.from('PULLED-FROM-GATEWAY') });
  const gone = service.ingest(src.id, mediaEvent('15550005001@c.us', 'mb-pull2', 'video', '[视频]', 'gone.mp4', 'video/mp4', null, 1700000101002), { silent: true, translate: false });
  gatewayMedia.delete('mb-pull2');

  const res = await app.inject({
    method: 'POST', url: `/api/accounts/${src.id}/backup`, headers: adminHeaders,
    payload: { options: { text: true, image: true, video: true, audio: true, file: true } },
  });
  assert.equal(res.statusCode, 200, res.body);
  const backup = res.json();
  assert.equal(backup.counts.backfilledMedia, 1);
  assert.equal(backup.counts.mediaFiles, 1);
  assert.equal(backup.counts.missingMedia, 1);
  assert.equal(backup.counts.mediaBytes, Buffer.byteLength('PULLED-FROM-GATEWAY'));
  assert.ok(existsSync(mediaPaths(pulled.id).bin), 'the gateway fetch also warms the source cache');
  const bconv = (await app.inject({ method: 'GET', url: `/api/archive/${backup.id}/conversations`, headers: adminHeaders })).json()[0];
  const copy = service.listMessages(bconv.id).find((m) => m.waMessageId === 'mb-pull1');
  assert.ok(copy);
  assert.ok(existsSync(mediaPaths(copy.id).bin), 'the snapshot gets its own copy of the pulled bytes');
  assert.equal(existsSync(mediaPaths(copy.id).bin) && readFileSync(mediaPaths(copy.id).bin, 'utf8'), 'PULLED-FROM-GATEWAY');
  const missingCopy = service.listMessages(bconv.id).find((m) => m.waMessageId === 'mb-pull2');
  assert.ok(missingCopy);
  assert.equal(existsSync(mediaPaths(missingCopy.id).bin), false);
  assert.ok(gone);
});

test('manual backup read-only rules block every mutation but keep reads and search working', async () => {
  const { src, backup } = manual;
  // Create a second snapshot (text only) to exercise the rule independently.
  const textOnly = await app.inject({
    method: 'POST', url: `/api/accounts/${src.id}/backup`, headers: adminHeaders,
    payload: { options: { text: true, image: false, video: false, audio: false, file: false } },
  });
  assert.equal(textOnly.statusCode, 200, textOnly.body);
  const second = textOnly.json();
  assert.equal(second.counts.conversations, 2);
  assert.equal(second.counts.messages, 2);
  assert.equal(second.counts.mediaFiles, 0);
  assert.equal(second.counts.skippedByOption, 5);
  const secondConvs = (await app.inject({ method: 'GET', url: `/api/archive/${second.id}/conversations`, headers: adminHeaders })).json();
  assert.equal(secondConvs.length, 2);
  for (const c of secondConvs) {
    const rows = (await app.inject({ method: 'GET', url: `/api/conversations/${c.id}/messages?limit=50`, headers: adminHeaders })).json();
    assert.deepEqual(rows.map((m) => m.type), ['text']);
  }
  const bconv = (await app.inject({ method: 'GET', url: `/api/archive/${second.id}/conversations`, headers: adminHeaders })).json()[0];
  const bmsg = service.listMessages(bconv.id)[0];
  const deny = async (method, url, payload) => {
    const r = await app.inject({ method, url, headers: adminHeaders, ...(payload ? { payload } : {}) });
    assert.equal(r.statusCode, 403, `${method} ${url} -> ${r.statusCode} ${r.body}`);
    assert.equal(r.json().code, 'ACCOUNT_ARCHIVED', `${method} ${url}`);
  };
  await deny('PATCH', `/api/accounts/${second.id}`, { name: 'hacked' });
  await deny('POST', `/api/accounts/${second.id}/backup`, { options: {} });
  await deny('DELETE', `/api/accounts/${second.id}`);
  await deny('POST', `/api/accounts/${second.id}/logout`);
  await deny('POST', `/api/conversations/${bconv.id}/read`);
  await deny('PATCH', `/api/conversations/${bconv.id}`, { targetLang: 'en' });
  await deny('POST', `/api/conversations/${bconv.id}/messages`, { text: 'must not send' });
  await deny('DELETE', `/api/conversations/${bconv.id}`);
  await deny('POST', `/api/messages/${bmsg.id}/react`, { emoji: '👍' });
  // Translating is derived text, not an edit of the snapshot: the archived
  // guard must not block it (the AI call itself may fail without a config).
  for (const [url, payload] of [
    [`/api/messages/${bmsg.id}/translate`, {}],
    [`/api/conversations/${bconv.id}/translate-messages`, { limit: 10 }],
  ]) {
    const r = await app.inject({ method: 'POST', url, headers: adminHeaders, payload });
    assert.notEqual(r.statusCode, 403, `${url} -> ${r.statusCode} ${r.body}`);
    assert.notEqual(r.json?.().code, 'ACCOUNT_ARCHIVED', `${url} must not be treated as a write`);
  }
  await deny('POST', `/api/contacts/sync`, { accountId: second.id });
  await deny('POST', `/api/bulk/run`, { accountId: second.id, recordIds: [] });
  await deny('POST', `/api/sync-all`, { accountId: second.id });
  // Rows were not touched by any rejected call.
  assert.equal(service.accountRow(second.id).name, 'Source phone备份');
  assert.equal(service.listMessages(bconv.id).length, 1);
  // Reads and search keep working inside the snapshot.
  const read = await app.inject({ method: 'GET', url: `/api/conversations/${bconv.id}/messages?limit=50`, headers: adminHeaders });
  assert.equal(read.statusCode, 200, read.body);
  const found = await app.inject({ method: 'GET', url: `/api/search?q=${encodeURIComponent('Only text')}&accountId=${second.id}`, headers: adminHeaders });
  assert.equal(found.statusCode, 200, found.body);
  assert.ok(found.json().some((hit) => hit.conversationId === bconv.id), 'search inside an archived account must return its rows');
  assert.equal((await app.inject({ method: 'GET', url: `/api/archive/${second.id}/conversations`, headers: adminHeaders })).statusCode, 200);
  manual.second = second;
});

test('purging a manual backup removes its rows and copied media without touching the source', async () => {
  const { src, img1 } = manual;
  const res = await app.inject({
    method: 'POST', url: `/api/accounts/${src.id}/backup`, headers: adminHeaders,
    payload: { options: { text: true, image: true, video: true, audio: true, file: true } },
  });
  assert.equal(res.statusCode, 200, res.body);
  const third = res.json();
  const convs = (await app.inject({ method: 'GET', url: `/api/archive/${third.id}/conversations`, headers: adminHeaders })).json();
  assert.equal(convs.length, 2);
  const copyConv = convs.find((c) => service.listMessages(c.id).some((m) => m.waMessageId === 'mb-img1'));
  assert.ok(copyConv, 'image conversation must be in the snapshot');
  const copyImg = service.listMessages(copyConv.id).find((m) => m.waMessageId === 'mb-img1');
  assert.ok(existsSync(mediaPaths(copyImg.id).bin));
  const del = await app.inject({ method: 'DELETE', url: `/api/archive/${third.id}`, headers: adminHeaders });
  assert.equal(del.statusCode, 200, del.body);
  assert.equal(del.json().messages, 7);
  assert.equal(service.listMessages(copyConv.id).length, 0);
  assert.equal(existsSync(mediaPaths(copyImg.id).bin), false, 'copied media cache file must be purged');
  assert.equal(existsSync(mediaPaths(copyImg.id).meta), false);
  // The source account, its rows and its own media cache stay intact.
  assert.ok(service.accountRow(src.id));
  assert.ok(existsSync(mediaPaths(img1.id).bin));
  assert.equal(service.listMessages(manual.c1.id).length, 6);
});

test('restoring a manual backup after the source is archived reuses the original name', async () => {
  const { src, backup } = manual;
  // Archive the original source (admin delete keeps an automatic backup too).
  const archived = await app.inject({ method: 'DELETE', url: `/api/accounts/${src.id}`, headers: adminHeaders });
  assert.equal(archived.statusCode, 200, archived.body);
  const autoRow = (await app.inject({ method: 'GET', url: '/api/archive', headers: adminHeaders })).json().find((row) => row.id === src.id);
  assert.ok(autoRow);
  assert.equal(autoRow.kind, 'auto');
  const res = await app.inject({ method: 'POST', url: `/api/accounts/${manual.second.id}/restore`, headers: adminHeaders });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { ok: true, account: { id: manual.second.id, name: 'Source phone' } });
  const row = service.accountRow(manual.second.id);
  assert.equal(row.archived, 0);
  assert.equal(row.name, 'Source phone');
  assert.equal(row.backup_meta, null);
  const restoredConvs = (await app.inject({ method: 'GET', url: `/api/conversations?accountId=${manual.second.id}`, headers: adminHeaders })).json();
  assert.equal(restoredConvs.length, 2);
  assert.equal((await app.inject({ method: 'GET', url: `/api/archive`, headers: adminHeaders })).json().some((row) => row.id === manual.second.id), false);
  // Existing restored backup is untouched and still active.
  assert.equal(service.accountRow(backup.id).archived, 0);
});

test.after(async () => {
  gateway.closeAllConnections?.();
  await new Promise((resolve) => gateway.close(resolve));
  db.close();
});
