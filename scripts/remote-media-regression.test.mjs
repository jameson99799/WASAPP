// Server-side fetch for images dragged out of another web page.
// Covers the SSRF guard, redirect / content-type / size limits against a
// loopback fixture (allowLoopback is a test-only option; the route never sets
// it), plus route-level validation of private targets.
// node --test scripts/remote-media-regression.test.mjs
import assert from 'node:assert/strict';
import { test, after, before } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const temp = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(temp, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(temp, 'wa-remote-media-'));
process.env.SEED_DEMO = '0';
process.env.ACCESS_KEY = 'remote-media-local-key';
process.env.TOKEN_SECRET = 'remote-media-local-secret';
process.env.WEBHOOK_SECRET = 'remote-media-local-webhook-secret';

const { isPublicAddress, fetchRemoteImage, RemoteImageError } = await import('../server/dist/remoteMedia.js');
const require = (await import('node:module')).createRequire(new URL('../server/package.json', import.meta.url));
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kuUAAAAASUVORK5CYII=',
  'base64',
);

let fixture;
let fixtureBase;
const fixtureServer = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/photo.png') {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(PNG);
  } else if (url.pathname === '/redirect-photo') {
    res.writeHead(302, { Location: '/hop-1' });
    res.end();
  } else if (url.pathname === '/hop-1') {
    res.writeHead(302, { Location: '/hop-2' });
    res.end();
  } else if (url.pathname === '/hop-2') {
    res.writeHead(301, { Location: '/CDN/Photo.JPG?size=2' });
    res.end();
  } else if (url.pathname === '/CDN/Photo.JPG') {
    res.writeHead(200, { 'Content-Type': 'image/jpeg; charset=binary' });
    res.end(Buffer.from('jpeg-bytes'));
  } else if (url.pathname === '/redirect-4') {
    res.writeHead(302, { Location: '/redirect-photo' });
    res.end();
  } else if (url.pathname === '/redirect-loop') {
    res.writeHead(302, { Location: '/redirect-loop' });
    res.end();
  } else if (url.pathname === '/redirect-file') {
    res.writeHead(302, { Location: 'file:///etc/passwd' });
    res.end();
  } else if (url.pathname === '/page.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html></html>');
  } else if (url.pathname === '/big-declared') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': '9999' });
    res.end(Buffer.alloc(9999));
  } else if (url.pathname === '/big-stream') {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    for (let i = 0; i < 20; i += 1) res.write(Buffer.alloc(8, 1));
    res.end();
  } else if (url.pathname === '/empty') {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end();
  } else if (url.pathname === '/slow') {
    setTimeout(() => {
      if (!res.destroyed) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(PNG);
      }
    }, 2000).unref();
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('missing');
  }
});

before(async () => {
  await new Promise((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve));
  fixtureBase = `http://127.0.0.1:${fixtureServer.address().port}`;
  fixture = await import('../server/dist/routes.js').then(async ({ registerRoutes }) => {
    const app = require('fastify')();
    await registerRoutes(app);
    return app;
  });
});

after(async () => {
  await fixture?.close();
  const { getDb } = await import('../server/dist/db.js');
  try { getDb().close(); } catch { /* already closed */ }
  fixtureServer.closeAllConnections();
  await new Promise((resolve) => fixtureServer.close(resolve));
});

test('SSRF address guard rejects private, loopback, link-local and reserved addresses', () => {
  for (const ip of [
    '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '127.8.9.10', '169.254.169.254',
    '172.16.0.1', '172.31.255.255', '192.168.1.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', 'fc00::1', 'fd12::1', 'fe80::1',
    'ff02::1', '2001:db8::1', '2001::1', '2002::1', '64:ff9b::7f00:1', 'not-an-ip',
  ]) {
    assert.equal(isPublicAddress(ip), false, `${ip} must not be treated as public`);
  }
  for (const ip of ['1.1.1.1', '8.8.8.8', '172.32.0.1', '192.0.1.1', '2606:4700:4700::1111', '2001:4860:4860::8888']) {
    assert.equal(isPublicAddress(ip), true, `${ip} should be public`);
  }
});

test('remote image fetch follows limited redirects, checks content type and enforces byte limits', async () => {
  const direct = await fetchRemoteImage(`${fixtureBase}/photo.png`, { allowLoopback: true });
  assert.deepEqual(direct.buffer, PNG);
  assert.equal(direct.mimetype, 'image/png');
  assert.equal(direct.filename, 'photo.png');
  assert.equal(direct.finalUrl, `${fixtureBase}/photo.png`);

  const redirects = await fetchRemoteImage(`${fixtureBase}/redirect-photo`, { allowLoopback: true });
  assert.equal(redirects.mimetype, 'image/jpeg');
  assert.equal(redirects.filename, 'Photo.JPG');
  assert.equal(redirects.finalUrl, `${fixtureBase}/CDN/Photo.JPG?size=2`);
  assert.deepEqual(redirects.buffer, Buffer.from('jpeg-bytes'));

  await assert.rejects(
    () => fetchRemoteImage(`${fixtureBase}/redirect-4`, { allowLoopback: true }),
    (e) => e instanceof RemoteImageError && e.statusCode === 502 && /重定向次数过多/.test(e.message),
  );
  await assert.rejects(
    () => fetchRemoteImage(`${fixtureBase}/redirect-file`, { allowLoopback: true }),
    (e) => e instanceof RemoteImageError && e.statusCode === 400 && /只支持 http\/https/.test(e.message),
  );
  await assert.rejects(
    () => fetchRemoteImage(`${fixtureBase}/page.html`, { allowLoopback: true }),
    (e) => e instanceof RemoteImageError && e.statusCode === 415 && /不是可发送的图片格式/.test(e.message),
  );
  await assert.rejects(
    () => fetchRemoteImage(`${fixtureBase}/big-declared`, { allowLoopback: true, maxBytes: 64 }),
    (e) => e instanceof RemoteImageError && e.statusCode === 413,
  );
  await assert.rejects(
    () => fetchRemoteImage(`${fixtureBase}/big-stream`, { allowLoopback: true, maxBytes: 64 }),
    (e) => e instanceof RemoteImageError && e.statusCode === 413,
  );
  await assert.rejects(
    () => fetchRemoteImage(`${fixtureBase}/empty`, { allowLoopback: true }),
    (e) => e instanceof RemoteImageError && e.statusCode === 502 && /为空/.test(e.message),
  );
  await assert.rejects(
    () => fetchRemoteImage(`${fixtureBase}/missing.png`, { allowLoopback: true }),
    (e) => e instanceof RemoteImageError && e.statusCode === 502 && /HTTP 404/.test(e.message),
  );
  await assert.rejects(
    () => fetchRemoteImage(`${fixtureBase}/slow`, { allowLoopback: true, timeoutMs: 250 }),
    (e) => e instanceof RemoteImageError && e.statusCode === 504,
  );
});

test('remote image fetch blocks loopback, credentials and non-http schemes without connecting', async () => {
  await assert.rejects(
    () => fetchRemoteImage(`${fixtureBase}/photo.png`),
    (e) => e instanceof RemoteImageError && e.statusCode === 400 && /不允许访问内网地址/.test(e.message),
  );
  await assert.rejects(
    () => fetchRemoteImage(`http://localhost:${fixtureServer.address().port}/photo.png`),
    (e) => e instanceof RemoteImageError && e.statusCode === 400 && /不允许访问内网地址/.test(e.message),
  );
  await assert.rejects(
    () => fetchRemoteImage('http://169.254.169.254/latest/meta-data/photo.png'),
    (e) => e instanceof RemoteImageError && e.statusCode === 400 && /不允许访问内网地址/.test(e.message),
  );
  await assert.rejects(
    () => fetchRemoteImage('file:///C:/secret.png'),
    (e) => e instanceof RemoteImageError && e.statusCode === 400 && /只支持 http\/https/.test(e.message),
  );
  await assert.rejects(
    () => fetchRemoteImage('http://user:pass@8.8.8.8/photo.png'),
    (e) => e instanceof RemoteImageError && e.statusCode === 400 && /不能包含账号密码/.test(e.message),
  );
  await assert.rejects(
    () => fetchRemoteImage('not a url'),
    (e) => e instanceof RemoteImageError && e.statusCode === 400 && /格式不正确/.test(e.message),
  );
  await assert.rejects(
    () => fetchRemoteImage(`https://example.com/${'a'.repeat(5000)}.png`),
    (e) => e instanceof RemoteImageError && e.statusCode === 400 && /过长/.test(e.message),
  );
});

test('POST /api/remote-image rejects private targets and invalid input', async () => {
  const login = await fixture.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { key: 'remote-media-local-key' },
  });
  const token = login.json().token;
  assert.ok(token, login.body);
  const headers = { authorization: `Bearer ${token}` };
  const post = (payload) => fixture.inject({ method: 'POST', url: '/api/remote-image', headers, payload });

  const privateTarget = await post({ url: 'http://127.0.0.1:9/photo.png' });
  assert.equal(privateTarget.statusCode, 400, privateTarget.body);
  assert.equal(privateTarget.json().code, 'REMOTE_IMAGE');
  assert.match(privateTarget.json().error, /不允许访问内网地址/);

  const metadataTarget = await post({ url: 'http://169.254.169.254/latest/meta-data/iam.png' });
  assert.equal(metadataTarget.statusCode, 400, metadataTarget.body);
  assert.match(metadataTarget.json().error, /不允许访问内网地址/);

  const fileScheme = await post({ url: 'file:///etc/passwd' });
  assert.equal(fileScheme.statusCode, 400, fileScheme.body);
  assert.match(fileScheme.json().error, /只支持 http\/https/);

  const missing = await post({});
  assert.equal(missing.statusCode, 400, missing.body);
  assert.match(missing.json().error, /缺少图片地址/);

  const unauthorized = await fixture.inject({
    method: 'POST',
    url: '/api/remote-image',
    payload: { url: 'http://127.0.0.1:9/photo.png' },
  });
  assert.notEqual(unauthorized.statusCode, 200, 'authentication is required');
});
