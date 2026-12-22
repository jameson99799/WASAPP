// Account backup (archive) regression: admin deletions keep the whole chat
// history readable, staff unbinding keeps the account, media cache survives.
// Disposable SQLite + local gateway fixture; no real traffic.
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { deflateSync } from 'node:zlib';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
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
const gatewayMediaRequests = [];
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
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
    const mediaId = decodeURIComponent(mediaMatch[1]);
    gatewayMediaRequests.push(mediaId);
    const media = gatewayMedia.get(mediaId);
    if (media?.hold) {
      media.hold.started?.resolve();
      await media.hold.release.promise;
    }
    if (media?.delayMs) await new Promise((resolve) => setTimeout(resolve, media.delayMs));
    if (media?.status && media.status !== 200) {
      res.writeHead(media.status, {
        'Content-Type': 'text/plain',
        ...(media.retryAfter != null ? { 'Retry-After': String(media.retryAfter) } : {}),
      });
      res.end(media.errorBody ?? `gateway status ${media.status}`);
      return;
    }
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

const waitFor = async (check, { timeoutMs = 5000, label = 'condition' } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
};
const waitBackupJob = async (jobId, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await app.inject({ method: 'GET', url: `/api/backup-jobs/${encodeURIComponent(jobId)}`, headers: adminHeaders });
    assert.equal(res.statusCode, 200, res.body);
    last = res.json();
    if (last.status !== 'running') return last;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`backup job ${jobId} did not finish: ${JSON.stringify(last)}`);
};
const startBackupJob = async (accountId, options) => {
  const res = await app.inject({ method: 'POST', url: `/api/accounts/${accountId}/backup`, payload: { options }, headers: adminHeaders });
  assert.equal(res.statusCode, 202, res.body);
  const body = res.json();
  assert.equal(body.ok, true);
  assert.ok(body.job?.id, 'POST /backup must return the background job');
  return body;
};
const runBackupJob = async (accountId, options) => {
  const started = await startBackupJob(accountId, options);
  const job = await waitBackupJob(started.job.id);
  assert.equal(job.status, 'done', `backup job must finish: ${JSON.stringify(job)}`);
  assert.ok(job.backup, 'finished backup job must carry its backup row');
  return { job, started, backup: job.backup };
};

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

const previewPaths = (id) => path.join(String(process.env.DATA_DIR), 'media-preview', `${mediaKey(id)}.jpg`);
const previewDir = () => path.join(String(process.env.DATA_DIR), 'media-preview');
function crc32(buf) {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
/** A real picture so ffmpeg (when installed) can produce a thumbnail. */
function gradientPng(width, height) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let at = 0;
  for (let y = 0; y < height; y += 1) {
    raw[at] = 0;
    at += 1;
    for (let x = 0; x < width; x += 1) {
      raw[at] = (x * 255) / width;
      raw[at + 1] = (y * 255) / height;
      raw[at + 2] = 128;
      at += 3;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
const ffmpegBin = [process.env.FFMPEG_PATH, 'ffmpeg']
  .filter(Boolean)
  .find((bin) => {
    try {
      return spawnSync(bin, ['-version'], { stdio: 'ignore', timeout: 5000 }).status === 0;
    } catch {
      return false;
    }
  }) || '';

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
  const { backup, job, started } = await runBackupJob(src.id, options);
  assert.equal(started.job.status, 'running', 'POST returns before the copy finishes');
  assert.equal(started.reused, false);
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
  assert.equal(job.phase, 'done');
  assert.equal(job.backupId, backup.id);
  assert.equal(job.progress.percent, 100);
  assert.equal(job.progress.label, '备份完成');
  assert.ok(job.finishedAt >= job.createdAt, 'finished job carries timestamps');
  assert.deepEqual(job.options, options);
  assert.deepEqual(job.counts, backup.counts);
  assert.equal(job.counts.messages, 4);
  assert.equal(job.failures.not_found, 1, 'an uncached media missing on the gateway is classified');
  assert.equal(backup.failures.not_found, 1);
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

  const { job, backup } = await runBackupJob(src.id, { text: true, image: true, video: true, audio: true, file: true });
  assert.equal(job.counts.backfilledMedia, 1);
  assert.equal(job.counts.mediaFiles, 1);
  assert.equal(job.counts.missingMedia, 1);
  assert.equal(job.counts.mediaBytes, Buffer.byteLength('PULLED-FROM-GATEWAY'));
  assert.equal(job.progress.pulled, 1, 'progress reports the backfilled count');
  assert.equal(job.progress.failed, 1, 'progress reports the failed count');
  assert.equal(job.failures.not_found, 1, 'the missing video is classified as not_found');
  assert.deepEqual(backup.failures, { not_found: 1 });
  assert.equal(backup.counts.mediaFiles, 1);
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
  const textOnly = { options: { text: true, image: false, video: false, audio: false, file: false } };
  const { backup: second } = await runBackupJob(src.id, textOnly.options);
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
  const { backup: third } = await runBackupJob(src.id, { text: true, image: true, video: true, audio: true, file: true });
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

test('backup job endpoints report missing jobs and reject non-admin callers', async () => {
  const missing = await app.inject({ method: 'GET', url: '/api/backup-jobs/bkj-does-not-exist', headers: adminHeaders });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().code, 'BACKUP_JOB_NOT_FOUND');
  await app.inject({ method: 'POST', url: '/api/staff', payload: { label: 'BackupStaff', loginKey: 'BKSTAFF1', accountId: '' }, headers: adminHeaders });
  const staffToken = (await login('BKSTAFF1')).json().token;
  const staffHeaders = { authorization: `Bearer ${staffToken}` };
  const src = service.createAccount({ name: 'Staffdeny phone', provider: 'mock' });
  for (const [method, url, payload] of [
    ['POST', `/api/accounts/${src.id}/backup`, { options: { text: true } }],
    ['GET', '/api/backup-jobs', undefined],
    ['GET', '/api/backup-jobs/any-job', undefined],
  ]) {
    const res = await app.inject({ method, url, headers: staffHeaders, ...(payload ? { payload } : {}) });
    assert.equal(res.statusCode, 403, `${method} ${url} -> ${res.body}`);
  }
  assert.equal((await app.inject({ method: 'GET', url: '/api/backup-jobs' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/api/backup-jobs/any-job' })).statusCode, 401);
});

test('manual backup runs as a background job, reports progress and reuses an active job', async () => {
  const src = service.createAccount({ name: 'Bg phone', provider: 'openwa', config: { baseUrl: gatewayBase, sessionId: 'sess-bg', apiKey: 'owa_bg' } });
  service.ensureConversation(src.id, '15550006001@c.us', 'Bg customer');
  const msg = service.ingest(src.id, mediaEvent('15550006001@c.us', 'mb-bg1', 'document', '[文件]', 'bg.bin', 'application/octet-stream', null, Date.now()), { silent: true, translate: false });
  const hold = { started: deferred(), release: deferred() };
  gatewayMedia.set('mb-bg1', { status: 200, type: 'application/octet-stream', bytes: Buffer.from('BG-MEDIA'), hold });
  const options = { text: true, image: true, video: true, audio: true, file: true };
  try {
    const t0 = Date.now();
    const started = await startBackupJob(src.id, options);
    assert.ok(Date.now() - t0 < 1000, 'POST /backup must return without waiting for media');
    assert.equal(started.reused, false);
    assert.match(started.job.id, /^bkj-/);
    assert.equal(started.job.status, 'running');
    assert.equal(started.job.accountId, src.id);
    assert.equal(started.job.sourceName, 'Bg phone');
    assert.equal(started.job.phase, 'backfilling');
    assert.ok(started.job.progress.percent >= 10 && started.job.progress.percent < 100);
    assert.equal(started.job.backup, null);
    assert.ok(started.job.createdAt > 0);

    // A second tap while the job runs reuses it instead of copying twice.
    const again = await startBackupJob(src.id, options);
    assert.equal(again.reused, true);
    assert.equal(again.job.id, started.job.id);
    await hold.started.promise;

    const running = (await app.inject({ method: 'GET', url: `/api/backup-jobs/${started.job.id}`, headers: adminHeaders })).json();
    assert.equal(running.status, 'running');
    assert.equal(running.phase, 'backfilling');
    const listed = (await app.inject({ method: 'GET', url: `/api/backup-jobs?accountId=${src.id}`, headers: adminHeaders })).json();
    assert.equal(listed.jobs.length, 1);
    assert.equal(listed.jobs[0].id, started.job.id);
    assert.ok((await app.inject({ method: 'GET', url: '/api/backup-jobs', headers: adminHeaders })).json().jobs.some((j) => j.id === started.job.id));
    const duringArchive = (await app.inject({ method: 'GET', url: '/api/archive', headers: adminHeaders })).json();
    assert.equal(duringArchive.some((row) => row.kind === 'manual' && row.sourceName === 'Bg phone'), false, 'no snapshot exists before copying finishes');
    assert.equal(Number(service.accountRow(src.id).archived), 0);

    hold.release.resolve();
    const job = await waitBackupJob(started.job.id);
    assert.equal(job.status, 'done');
    assert.equal(job.phase, 'done');
    assert.equal(job.progress.percent, 100);
    assert.equal(job.progress.pulled, 1);
    assert.equal(job.progress.failed, 0);
    assert.deepEqual(job.failures, {});
    assert.equal(job.counts.backfilledMedia, 1);
    assert.equal(job.backupId, job.backup.id);
    assert.equal(job.backup.kind, 'manual');
    assert.equal(job.backup.counts.backfilledMedia, 1);
    assert.equal(job.backup.counts.missingMedia, 0);
    assert.ok(existsSync(mediaPaths(msg.id).bin), 'backfilled bytes warm the source cache');
    const bconv = (await app.inject({ method: 'GET', url: `/api/archive/${job.backupId}/conversations`, headers: adminHeaders })).json()[0];
    const copy = service.listMessages(bconv.id).find((m) => m.waMessageId === 'mb-bg1');
    assert.equal(readFileSync(mediaPaths(copy.id).bin, 'utf8'), 'BG-MEDIA', 'snapshot got its own copied bytes');

    // Audit records the start and the finished snapshot.
    const audit = db.prepare("SELECT action, target FROM audit_log WHERE account_id = ? AND action LIKE 'account.backup%' ORDER BY id").all(src.id);
    assert.ok(audit.some((row) => row.action === 'account.backup.start' && row.target === started.job.id));
    assert.ok(audit.some((row) => row.action === 'account.backup' && row.target === job.backupId));

    // Once finished a new POST starts a new job instead of reusing the old one.
    const next = await startBackupJob(src.id, { text: true, image: false, video: false, audio: false, file: false });
    assert.equal(next.reused, false);
    assert.notEqual(next.job.id, started.job.id);
    const nextJob = await waitBackupJob(next.job.id);
    assert.equal(nextJob.status, 'done');
  } finally {
    hold.release.resolve();
  }
});

test('background backup classifies why each uncached media failed and copies what it could pull', async () => {
  const src = service.createAccount({ name: 'Classify phone', provider: 'openwa', config: { baseUrl: gatewayBase, sessionId: 'sess-classify', apiKey: 'owa_cls' } });
  service.ensureConversation(src.id, '15550007001@c.us', 'Classify customer');
  const now = Date.now();
  const missing404 = service.ingest(src.id, mediaEvent('15550007001@c.us', 'mb-cl-404', 'video', '[视频]', 'gone.mp4', 'video/mp4', null, now), { silent: true, translate: false });
  const limited = service.ingest(src.id, mediaEvent('15550007001@c.us', 'mb-cl-429', 'video', '[视频]', 'slow.mp4', 'video/mp4', null, now + 1), { silent: true, translate: false });
  const broke = service.ingest(src.id, mediaEvent('15550007001@c.us', 'mb-cl-500', 'video', '[视频]', 'bad.mp4', 'video/mp4', null, now + 2), { silent: true, translate: false });
  gatewayMedia.delete('mb-cl-404');
  // Retry-After 0 keeps the shared gateway fixture free for the following requests.
  gatewayMedia.set('mb-cl-429', { status: 429, type: 'text/plain', retryAfter: 0 });
  gatewayMedia.set('mb-cl-500', { status: 500, type: 'text/plain' });
  gatewayMedia.set('mb-cl-good', { status: 200, type: 'application/octet-stream', bytes: Buffer.from('GOOD-DOC') });
  const good = service.ingest(src.id, mediaEvent('15550007001@c.us', 'mb-cl-good', 'document', '[文件]', 'good.bin', 'application/octet-stream', null, now + 3), { silent: true, translate: false });
  assert.ok(missing404 && limited && broke && good);

  const { job, backup } = await runBackupJob(src.id, { text: true, image: true, video: true, audio: true, file: true });
  assert.equal(job.status, 'done');
  assert.deepEqual(job.failures, { not_found: 1, rate_limited: 1, gateway_error: 1 });
  assert.equal(job.counts.backfilledMedia, 1);
  assert.equal(job.counts.missingMedia, 3);
  assert.equal(job.counts.mediaFiles, 1);
  assert.deepEqual(backup.failures, job.failures);
  assert.equal(backup.counts.missingMedia, 3);
  assert.equal(backup.counts.backfilledMedia, 1);
  const listed = (await app.inject({ method: 'GET', url: '/api/archive', headers: adminHeaders })).json().find((row) => row.id === backup.id);
  assert.deepEqual(listed.failures, { not_found: 1, rate_limited: 1, gateway_error: 1 });
  const bconv = (await app.inject({ method: 'GET', url: `/api/archive/${backup.id}/conversations`, headers: adminHeaders })).json()[0];
  const copies = service.listMessages(bconv.id);
  const copyGood = copies.find((m) => m.waMessageId === 'mb-cl-good');
  assert.ok(copyGood);
  assert.equal(readFileSync(mediaPaths(copyGood.id).bin, 'utf8'), 'GOOD-DOC');
  for (const waId of ['mb-cl-404', 'mb-cl-429', 'mb-cl-500']) {
    const copy = copies.find((m) => m.waMessageId === waId);
    assert.ok(copy, `${waId} keeps its message row`);
    assert.equal(existsSync(mediaPaths(copy.id).bin), false);
  }
});

test('a hung gateway media request times out in the background instead of failing the backup', async () => {
  const src = service.createAccount({ name: 'Timeout phone', provider: 'openwa', config: { baseUrl: gatewayBase, sessionId: 'sess-timeout', apiKey: 'owa_to' } });
  service.ensureConversation(src.id, '15550009001@c.us', 'Timeout customer');
  service.ingest(src.id, mediaEvent('15550009001@c.us', 'mb-to1', 'image', '[图片]', 'slow.jpg', 'image/jpeg', null, Date.now()), { silent: true, translate: false });
  const hold = { started: deferred(), release: deferred() };
  gatewayMedia.set('mb-to1', { status: 200, type: 'image/jpeg', bytes: Buffer.from('LATE-BYTES'), hold });
  const prevBudget = process.env.BACKUP_BACKFILL_BUDGET_MS;
  const prevSoft = process.env.BACKUP_BACKFILL_SOFT_TIMEOUT_MS;
  process.env.BACKUP_BACKFILL_BUDGET_MS = '4000';
  process.env.BACKUP_BACKFILL_SOFT_TIMEOUT_MS = '120';
  try {
    const t0 = Date.now();
    const { job, backup } = await runBackupJob(src.id, { text: true, image: true, video: true, audio: true, file: true });
    assert.ok(Date.now() - t0 < 2500, 'the timed-out pull must not hold the job');
    assert.equal(job.status, 'done');
    assert.deepEqual(job.failures, { timeout: 1 });
    assert.deepEqual(backup.failures, { timeout: 1 });
    assert.equal(backup.counts.missingMedia, 1);
    assert.equal(backup.counts.backfilledMedia, 0);
    assert.equal(backup.counts.mediaFiles, 0);
  } finally {
    if (prevBudget === undefined) delete process.env.BACKUP_BACKFILL_BUDGET_MS;
    else process.env.BACKUP_BACKFILL_BUDGET_MS = prevBudget;
    if (prevSoft === undefined) delete process.env.BACKUP_BACKFILL_SOFT_TIMEOUT_MS;
    else process.env.BACKUP_BACKFILL_SOFT_TIMEOUT_MS = prevSoft;
    hold.release.resolve();
  }
});

test('archiving the source while a backup job runs fails the job without leaving a partial snapshot', async () => {
  const src = service.createAccount({ name: 'Race phone', provider: 'openwa', config: { baseUrl: gatewayBase, sessionId: 'sess-race', apiKey: 'owa_race' } });
  service.ensureConversation(src.id, '15550010001@c.us', 'Race customer');
  service.ingest(src.id, mediaEvent('15550010001@c.us', 'mb-race1', 'image', '[图片]', 'race.jpg', 'image/jpeg', null, Date.now()), { silent: true, translate: false });
  const hold = { started: deferred(), release: deferred() };
  gatewayMedia.set('mb-race1', { status: 200, type: 'image/jpeg', bytes: Buffer.from('RACE-BYTES'), hold });
  try {
    const started = await startBackupJob(src.id, { text: true, image: true, video: true, audio: true, file: true });
    await hold.started.promise;
    const archived = await app.inject({ method: 'DELETE', url: `/api/accounts/${src.id}`, headers: adminHeaders });
    assert.equal(archived.statusCode, 200, archived.body);
    assert.equal(archived.json().archived, true);
    hold.release.resolve();
    const job = await waitBackupJob(started.job.id);
    assert.equal(job.status, 'failed');
    assert.equal(job.phase, 'failed');
    assert.equal(job.errorCode, 'ACCOUNT_ARCHIVED');
    assert.match(job.error, /归档/);
    assert.equal(job.backup, null);
    assert.equal(job.backupId, null);
    assert.equal(job.counts, null);
    assert.ok(job.finishedAt >= job.createdAt);
    assert.equal(job.progress.label, '备份失败');
    // The job stays readable after its source was archived (GET is not a write).
    const readable = await app.inject({ method: 'GET', url: `/api/backup-jobs/${started.job.id}`, headers: adminHeaders });
    assert.equal(readable.statusCode, 200, readable.body);
    assert.equal(readable.json().status, 'failed');
    const listed = await app.inject({ method: 'GET', url: `/api/backup-jobs?accountId=${src.id}`, headers: adminHeaders });
    assert.equal(listed.statusCode, 200, listed.body);
    assert.equal(listed.json().jobs.some((item) => item.id === started.job.id), true);
    const audit = db.prepare("SELECT action, target FROM audit_log WHERE account_id = ? AND action = 'account.backup.failed'").all(src.id);
    assert.ok(audit.some((row) => row.target === started.job.id), 'failed jobs are audited');
    const rows = (await app.inject({ method: 'GET', url: '/api/archive', headers: adminHeaders })).json();
    assert.equal(rows.some((row) => row.kind === 'manual' && row.sourceName === 'Race phone'), false, 'no partial manual snapshot may remain');
    assert.ok(rows.some((row) => row.id === src.id && row.kind === 'auto'), 'the automatic deletion archive still exists');
  } finally {
    hold.release.resolve();
  }
});

test('manual backup reuses complete thumbnails and never copies a truncated preview', async () => {
  const src = service.createAccount({ name: 'Preview reuse phone', provider: 'mock' });
  service.ensureConversation(src.id, '15550011001@c.us', 'Preview customer');
  const readyMsg = service.ingest(src.id, mediaEvent('15550011001@c.us', 'mb-pv-ready', 'image', '[图片]', 'ready.jpg', 'image/jpeg', null, Date.now()), { silent: true, translate: false });
  const shortMsg = service.ingest(src.id, mediaEvent('15550011001@c.us', 'mb-pv-short', 'image', '[图片]', 'short.jpg', 'image/jpeg', null, Date.now() + 1), { silent: true, translate: false });
  service.storeCachedMedia(readyMsg.id, Buffer.from('READY-IMAGE-BYTES'), 'image/jpeg');
  service.storeCachedMedia(shortMsg.id, Buffer.from('SHORT-IMAGE-BYTES'), 'image/jpeg');
  mkdirSync(previewDir(), { recursive: true });
  const readyPreview = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(600, 7), Buffer.from([0xff, 0xd9])]);
  writeFileSync(previewPaths(readyMsg.id), readyPreview);
  const truncatedPreview = Buffer.alloc(100, 3);
  writeFileSync(previewPaths(shortMsg.id), truncatedPreview);

  const { job, backup } = await runBackupJob(src.id, { text: true, image: true, video: false, audio: false, file: false });
  assert.equal(job.counts.previewsReused, 1);
  assert.equal(job.counts.previewsGenerated, 0);
  assert.equal(job.previews.reused, 1);
  assert.equal(job.previews.generated, 0);
  assert.equal(job.previews.failed, 1, 'the sub-512-byte preview is not trusted');
  assert.equal(backup.counts.previewsReused, 1);
  assert.equal(backup.counts.previewsGenerated, 0);
  // The bad source thumbnail is left alone (not overwritten with a tiny file).
  assert.equal(readFileSync(previewPaths(shortMsg.id)).length, 100);
  const bconv = (await app.inject({ method: 'GET', url: `/api/archive/${backup.id}/conversations`, headers: adminHeaders })).json()[0];
  const copies = service.listMessages(bconv.id);
  const copyReady = copies.find((m) => m.waMessageId === 'mb-pv-ready');
  const copyShort = copies.find((m) => m.waMessageId === 'mb-pv-short');
  assert.ok(copyReady && copyShort);
  assert.deepEqual(readFileSync(previewPaths(copyReady.id)), readyPreview, 'the complete thumbnail is copied under the new id');
  assert.equal(existsSync(previewPaths(copyShort.id)), false, 'a truncated thumbnail is never copied into a backup');
});

test('manual backup pre-generates missing thumbnails before copying (needs ffmpeg)', async (t) => {
  if (!ffmpegBin) {
    t.skip('ffmpeg not installed: thumbnail pre-generation is skipped');
    return;
  }
  const prevFfmpeg = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = ffmpegBin;
  try {
    const src = service.createAccount({ name: 'Preview gen phone', provider: 'mock' });
    service.ensureConversation(src.id, '15550012001@c.us', 'Preview gen customer');
    const msg = service.ingest(src.id, mediaEvent('15550012001@c.us', 'mb-pv-gen', 'image', '[图片]', 'gen.png', 'image/png', null, Date.now()), { silent: true, translate: false });
    service.storeCachedMedia(msg.id, gradientPng(320, 200), 'image/png');
    assert.equal(existsSync(previewPaths(msg.id)), false, 'fixture starts without a preview');
    const { job, backup } = await runBackupJob(src.id, { text: true, image: true, video: false, audio: false, file: false });
    assert.equal(job.counts.previewsGenerated, 1);
    assert.equal(job.counts.previewsReused, 0);
    assert.equal(job.previews.generated, 1);
    assert.equal(job.previews.failed, 0);
    assert.equal(backup.counts.previewsGenerated, 1);
    assert.ok(existsSync(previewPaths(msg.id)), 'the source preview is warmed too');
    assert.ok(statSync(previewPaths(msg.id)).size >= 512);
    assert.deepEqual(readFileSync(previewPaths(msg.id)).subarray(0, 2), Buffer.from([0xff, 0xd8]), 'generated preview is a JPEG');
    const bconv = (await app.inject({ method: 'GET', url: `/api/archive/${backup.id}/conversations`, headers: adminHeaders })).json()[0];
    const copy = service.listMessages(bconv.id).find((m) => m.waMessageId === 'mb-pv-gen');
    assert.ok(copy);
    assert.deepEqual(readFileSync(previewPaths(copy.id)), readFileSync(previewPaths(msg.id)), 'backup gets the generated thumbnail');
    // Opening the backup bubble is answered by the copied preview: no ffmpeg runs on read.
    const served = await app.inject({ method: 'GET', url: `/api/messages/${copy.id}/media?preview=1`, headers: adminHeaders });
    assert.equal(served.statusCode, 200, served.body);
    assert.equal(served.headers['content-type'], 'image/jpeg');
    assert.deepEqual(Buffer.from(served.rawPayload), readFileSync(previewPaths(copy.id)));
    const leftovers = existsSync(previewDir()) ? readdirSync(previewDir()).filter((name) => name.includes('.job-')) : [];
    assert.deepEqual(leftovers, [], 'temporary job preview files are cleaned up');
  } finally {
    if (prevFfmpeg === undefined) delete process.env.FFMPEG_PATH;
    else process.env.FFMPEG_PATH = prevFfmpeg;
  }
});

test('createManualBackup compatibility wrapper returns the finished snapshot and keeps validation codes', async () => {
  const src = service.createAccount({ name: 'Wrapper phone', provider: 'openwa', config: { baseUrl: gatewayBase, sessionId: 'sess-wrapper', apiKey: 'owa_wrap' } });
  service.ensureConversation(src.id, '15550013001@c.us', 'Wrapper customer');
  service.ingest(src.id, mediaEvent('15550013001@c.us', 'mb-wrap1', 'text', 'Wrapper text', null, null, null, Date.now()), { silent: true, translate: false });
  const row = await service.createManualBackup(src.id, { text: true, image: false, video: false, audio: false, file: false });
  assert.equal(row?.kind, 'manual');
  assert.equal(row?.name, 'Wrapper phone备份');
  assert.equal(row?.counts.messages, 1);
  await assert.rejects(
    () => service.createManualBackup(src.id, { text: false, image: false, video: false, audio: false, file: false }),
    (error) => error.code === 'BAD_REQUEST',
  );
  const archived = await app.inject({ method: 'DELETE', url: `/api/accounts/${src.id}`, headers: adminHeaders });
  assert.equal(archived.statusCode, 200, archived.body);
  await assert.rejects(() => service.createManualBackup(src.id, { text: true }), (error) => error.code === 'ACCOUNT_ARCHIVED');
});

test.after(async () => {
  gateway.closeAllConnections?.();
  await new Promise((resolve) => gateway.close(resolve));
  db.close();
});
