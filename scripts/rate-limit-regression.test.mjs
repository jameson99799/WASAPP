// In-process API rate limiter: fixed window, per token / per IP, webhooks exempt.
// node --test scripts/rate-limit-regression.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const tempRoot = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(tempRoot, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(tempRoot, 'wa-rate-limit-'));
process.env.SEED_DEMO = '0';
process.env.ACCESS_KEY = 'fixture-admin';
process.env.TOKEN_SECRET = 'fixture-token-secret';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const { createRateLimiter, registerRateLimit } = await import('../server/dist/rateLimit.js');
const { issueTokenFor } = await import('../server/dist/auth.js');

test('the limiter allows the budget, then refuses until the window resets', () => {
  const hit = createRateLimiter({ max: 3, windowMs: 1000 });
  assert.equal(hit('a', 0).allowed, true);
  assert.equal(hit('a', 10).allowed, true);
  const third = hit('a', 20);
  assert.equal(third.allowed, true);
  assert.equal(third.remaining, 0);
  const fourth = hit('a', 30);
  assert.equal(fourth.allowed, false);
  assert.equal(fourth.retryAfterSeconds, 1);
  // Another client keeps its own bucket.
  assert.equal(hit('b', 40).allowed, true);
  // The next window starts fresh.
  assert.equal(hit('a', 1001).allowed, true);
});

test('the API hook throttles one client, keeps tokens separate and never blocks webhooks', async () => {
  const app = require('fastify')();
  registerRateLimit(app, { max: 2, windowMs: 60_000 });
  app.get('/api/ping', async () => ({ ok: true }));
  app.post('/api/webhooks/openwa/acc', async () => ({ ok: true }));
  app.get('/api/other', async () => ({ ok: true }));

  const tokenOne = issueTokenFor('admin');
  const tokenTwo = issueTokenFor('admin');
  const call = (url, token = tokenOne) =>
    app.inject({ method: url.includes('webhooks') ? 'POST' : 'GET', url, headers: { authorization: `Bearer ${token}` } });

  assert.equal((await call('/api/ping')).statusCode, 200);
  assert.equal((await call('/api/ping')).statusCode, 200);
  const limited = await call('/api/ping');
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().error, '请求过于频繁，请稍后再试');
  assert.ok(Number(limited.headers['retry-after']) >= 1);

  // A different *signed* login token is a different client.
  assert.equal((await call('/api/other', tokenTwo)).statusCode, 200);
  // Forged/rotating fake bearer tokens fall back to the shared IP bucket
  // instead of minting a fresh unlimited bucket per invented token.
  assert.equal((await call('/api/other', 'fake-token-1')).statusCode, 200);
  assert.equal((await call('/api/other', 'fake-token-2')).statusCode, 200);
  assert.equal((await call('/api/other', 'fake-token-3')).statusCode, 429);

  // Gateway deliveries are never throttled, however many arrive.
  for (let i = 0; i < 6; i += 1) assert.equal((await call('/api/webhooks/openwa/acc')).statusCode, 200);
  await app.close();
});

test('trustProxy resolves the client IP from X-Forwarded-For behind loopback nginx', async () => {
  const app = require('fastify')({ trustProxy: ['127.0.0.1', '::1'] });
  app.get('/ip', async (req) => ({ ip: req.ip }));
  const res = await app.inject({
    method: 'GET',
    url: '/ip',
    remoteAddress: '127.0.0.1',
    headers: { 'x-forwarded-for': '203.0.113.9' },
  });
  assert.equal(res.json().ip, '203.0.113.9');
  await app.close();
});

test('the API hook reports the remaining budget', async () => {
  const app = require('fastify')();
  registerRateLimit(app, { max: 5, windowMs: 60_000 });
  app.get('/api/ping', async () => ({ ok: true }));
  const res = await app.inject({ method: 'GET', url: '/api/ping' });
  assert.equal(res.headers['x-ratelimit-limit'], '5');
  assert.equal(res.headers['x-ratelimit-remaining'], '4');
  await app.close();
});
