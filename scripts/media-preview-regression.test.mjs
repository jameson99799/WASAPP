// Inline media previews: the bubble must download a small JPEG instead of the
// original 1–3 MB picture, and must never give up media it could serve before.
// Disposable SQLite + local bytes, no gateway, no customers.
// node --test scripts/media-preview-regression.test.mjs
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { deflateSync } from 'node:zlib';
import { existsSync, mkdtempSync, mkdirSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const temp = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(temp, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(temp, 'wa-media-preview-'));
process.env.SEED_DEMO = '0';
process.env.ACCESS_KEY = 'preview-local-key';
process.env.TOKEN_SECRET = 'preview-local-secret';
process.env.WEBHOOK_SECRET = 'preview-local-webhook-secret';

const require = (await import('node:module')).createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
const { registerRoutes } = await import('../server/dist/routes.js');
const service = await import('../server/dist/service.js');
registerRoutes(app);
const { getDb } = await import('../server/dist/db.js');
const db = getDb();

const token = await app
  .inject({ method: 'POST', url: '/api/auth/login', payload: { key: 'preview-local-key' } })
  .then((r) => r.json().token);
const headers = { authorization: `Bearer ${token}` };
const account = service.createAccount({ name: 'preview', provider: 'mock' });
const conv = service.ensureConversation(account.id, '15550007777@c.us', 'Preview customer');

const insert = db.prepare(
  'INSERT INTO messages (id, conversation_id, account_id, direction, type, text, created_at, filename, mimetype) VALUES (?,?,?,?,?,?,?,?,?)',
);

/** Minimal but real PNG so ffmpeg (when installed) can decode it. */
function crc32(buf) {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function gradientPng(width, height) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let at = 0;
  for (let y = 0; y < height; y += 1) {
    raw[at] = 0; // filter: none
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
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // true colour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PHOTO = gradientPng(1200, 800);
const PDF = Buffer.from('%PDF-1.4\n% preview fixture\n', 'utf8');

insert.run('img-1', conv.id, account.id, 'in', 'image', '现场照片', 1000, 'photo.png', 'image/png');
insert.run('doc-1', conv.id, account.id, 'in', 'document', '报价单', 1001, 'quote.pdf', 'application/pdf');
service.storeCachedMedia('img-1', PHOTO, 'image/png');
service.storeCachedMedia('doc-1', PDF, 'application/pdf');

const media = (id, query = '') =>
  app.inject({ method: 'GET', url: `/api/messages/${id}/media${query}`, headers });

const ffmpegAvailable = spawnSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

test('a picture preview is served from the local copy and is cacheable for a month', async () => {
  const res = await media('img-1', '?preview=1');
  assert.equal(res.statusCode, 200);
  assert.ok(res.rawPayload.length > 0);
  assert.match(String(res.headers['content-type']), /^image\//);
  assert.match(String(res.headers['cache-control']), /immutable/);
  assert.ok(res.headers.etag, 'the validator lets the WebView revalidate instead of re-downloading');
});

test('with ffmpeg the bubble gets a JPEG bounded at 960 px, far smaller than the original', async (t) => {
  const res = await media('img-1', '?preview=1');
  if (res.headers['x-media-preview'] !== '1') {
    // No ffmpeg on this machine: the endpoint must still hand back the original
    // rather than a broken bubble.
    assert.equal(res.headers['x-media-preview'], '0');
    assert.ok(res.rawPayload.length >= PHOTO.length * 0.5);
    t.skip('ffmpeg not installed: original bytes are served as a fallback');
    return;
  }
  assert.equal(res.headers['content-type'], 'image/jpeg');
  // JPEG SOI: the bubble must never receive a text error with a 200.
  assert.equal(res.rawPayload[0], 0xff);
  assert.equal(res.rawPayload[1], 0xd8);
  assert.ok(res.rawPayload.length < PHOTO.length / 4, `preview ${res.rawPayload.length} vs original ${PHOTO.length}`);
  const previewDir = path.join(process.env.DATA_DIR, 'media-preview');
  assert.ok(existsSync(previewDir) && readdirSync(previewDir).some((name) => name.endsWith('.jpg')));
});

test('a second preview request is answered from disk without regenerating', async () => {
  const first = await media('img-1', '?preview=1');
  const second = await media('img-1', '?preview=1');
  assert.equal(second.statusCode, 200);
  assert.equal(second.headers.etag, first.headers.etag);
  assert.equal(second.rawPayload.equals(first.rawPayload), true);
});

test('an unchanged preview answers a matching If-None-Match with 304 Not Modified', async () => {
  const first = await media('img-1', '?preview=1');
  assert.equal(first.statusCode, 200);
  assert.ok(first.headers.etag);
  const revalidated = await app.inject({
    method: 'GET',
    url: '/api/messages/img-1/media?preview=1',
    headers: { ...headers, 'if-none-match': String(first.headers.etag) },
  });
  assert.equal(revalidated.statusCode, 304);
  assert.equal(revalidated.rawPayload.length, 0, 'no bytes are re-sent when the cached copy is still valid');
});

test('a document is never fed to the image pipeline', async () => {
  const res = await media('doc-1', '?preview=1');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['x-media-preview'], '0');
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.equal(res.rawPayload.equals(PDF), true);
});

test('the original download path still returns the untouched bytes', async () => {
  const res = await media('img-1');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'image/png');
  assert.equal(res.rawPayload.equals(PHOTO), true);
  assert.match(String(res.headers['cache-control']), /immutable/);
});

test('an unknown message is a 404, not a crash', async () => {
  const res = await media('does-not-exist', '?preview=1');
  assert.equal(res.statusCode, 404);
});

after(() => db.close());
