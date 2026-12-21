// In-process API rate limiter: fixed window, per token / per IP, webhooks exempt.
// node --test scripts/rate-limit-regression.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const { createRateLimiter, registerRateLimit } = await import('../server/dist/rateLimit.js');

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

  const call = (url, token = 'token-one') =>
    app.inject({ method: url.includes('webhooks') ? 'POST' : 'GET', url, headers: { authorization: `Bearer ${token}` } });

  assert.equal((await call('/api/ping')).statusCode, 200);
  assert.equal((await call('/api/ping')).statusCode, 200);
  const limited = await call('/api/ping');
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().error, '请求过于频繁，请稍后再试');
  assert.ok(Number(limited.headers['retry-after']) >= 1);

  // A different login token is a different client.
  assert.equal((await call('/api/other', 'token-two')).statusCode, 200);

  // Gateway deliveries are never throttled, however many arrive.
  for (let i = 0; i < 6; i += 1) assert.equal((await call('/api/webhooks/openwa/acc')).statusCode, 200);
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
