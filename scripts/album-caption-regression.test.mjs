// Album uploads carry the composer caption: the preview sends one caption with
// several pictures, and the stored conversation row must show it instead of a
// bare "[相册] N 张图片". Disposable SQLite + mock provider, no gateway.
// node --test scripts/album-caption-regression.test.mjs
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const temp = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(temp, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(temp, 'wa-album-caption-'));
process.env.SEED_DEMO = '0';
process.env.ACCESS_KEY = 'album-local-key';
process.env.TOKEN_SECRET = 'album-local-secret';
process.env.WEBHOOK_SECRET = 'album-local-webhook-secret';

const require = (await import('node:module')).createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
const { registerRoutes } = await import('../server/dist/routes.js');
const service = await import('../server/dist/service.js');
await app.register(require('@fastify/multipart'), { limits: { fileSize: 26 * 1024 * 1024, files: 40 } });
registerRoutes(app);
const { getDb } = await import('../server/dist/db.js');
const db = getDb();

after(async () => {
  await app.close();
  db.close();
});

const token = await app
  .inject({ method: 'POST', url: '/api/auth/login', payload: { key: 'album-local-key' } })
  .then((r) => r.json().token);
const headers = { authorization: `Bearer ${token}` };
const account = service.createAccount({ name: 'album', provider: 'mock' });
const conv = service.ensureConversation(account.id, '15550008888@c.us', 'Album customer');

/** Two real (tiny) PNG bytes so the route's 25MB guard and multipart parser both run. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kuUAAAAASUVORK5CYII=',
  'base64',
);

function multipart(fields) {
  const boundary = `----wacrmalbum${Date.now()}${Math.random().toString(36).slice(2, 8)}`;
  const chunks = [];
  for (const field of fields) {
    if (field.filename) {
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${field.name}"; filename="${field.filename}"\r\nContent-Type: ${field.type}\r\n\r\n`,
        ),
      );
      chunks.push(field.value);
      chunks.push(Buffer.from('\r\n'));
    } else {
      chunks.push(
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field.name}"\r\n\r\n${field.value}\r\n`),
      );
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function postAlbum(payload, contentType) {
  return app.inject({
    method: 'POST',
    url: `/api/conversations/${conv.id}/album`,
    headers: { ...headers, 'content-type': contentType },
    payload,
  });
}

test('multipart album upload keeps the caption on the stored message', async () => {
  const { payload, contentType } = multipart([
    { name: 'files', filename: 'one.png', type: 'image/png', value: PNG },
    { name: 'files', filename: 'two.png', type: 'image/png', value: PNG },
    { name: 'caption', value: '这是报价单的两页' },
  ]);
  const res = await postAlbum(payload, contentType);
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.message.type, 'image');
  assert.equal(body.message.text, '[相册] 这是报价单的两页');
  const row = db.prepare('SELECT text FROM messages WHERE id = ?').get(body.message.id);
  assert.equal(row.text, '[相册] 这是报价单的两页');
});

test('JSON album upload also honours the caption, and defaults without one', async () => {
  const withCaption = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conv.id}/album`,
    headers,
    payload: { items: [{ base64: PNG.toString('base64'), mimetype: 'image/png' }], caption: 'JSON 说明' },
  });
  assert.equal(withCaption.statusCode, 200, withCaption.body);
  assert.equal(withCaption.json().message.text, '[相册] JSON 说明');

  const withoutCaption = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conv.id}/album`,
    headers,
    payload: { items: [{ base64: PNG.toString('base64'), mimetype: 'image/png' }] },
  });
  assert.equal(withoutCaption.statusCode, 200, withoutCaption.body);
  assert.equal(withoutCaption.json().message.text, '[相册] 1 张图片');
});

test('an explicit per-item caption wins over the top-level caption', async () => {
  const res = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conv.id}/album`,
    headers,
    payload: {
      items: [{ base64: PNG.toString('base64'), mimetype: 'image/png', caption: '每张自己的说明' }],
      caption: '顶层说明',
    },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().message.text, '[相册] 每张自己的说明');
});
