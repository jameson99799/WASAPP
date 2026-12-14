// Source-level regression for cross-lane pacing; uses only a fake gateway.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../server/package.json', import.meta.url));
require('tsx/esm/api').register();
process.env.OPENWA_READ_INTERVAL_MS = '90';
const { listChats, readSessionStatus } = await import('../server/src/providers/openwa.ts');

test('concurrent gateway lanes recheck pacing after the same cooldown sleep', async (t) => {
  const starts = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    starts.push({ url: String(url), at: performance.now() });
    return String(url).includes('/chats?') ? Response.json([]) : Response.json({ status: 'connected' });
  });
  const account = { id: 'scheduler', config: { baseUrl: 'http://cross-lane-pacing.invalid/api' } };

  await listChats(account, 'warmup');
  await Promise.all([
    listChats(account, 'sync-lane'),
    readSessionStatus(account, 'probe-lane'),
  ]);

  assert.equal(starts.length, 3);
  const concurrentStarts = starts.slice(1).sort((a, b) => a.at - b.at);
  assert.ok(
    concurrentStarts[1].at - concurrentStarts[0].at >= 45,
    `shared gateway reads started too close together: ${JSON.stringify(starts)}`,
  );
});
