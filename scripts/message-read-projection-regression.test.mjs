// Checks actual SQLite result materialization, without timing thresholds or real data.
// node --test scripts/message-read-projection-regression.test.mjs
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
const require = createRequire(new URL('../server/package.json', import.meta.url));
require('tsx/esm/api').register();
process.env.DATA_DIR = mkdtempSync(path.join(process.env.LOCALAPPDATA, 'Temp/opencode/wa-read-projection-'));
process.env.SEED_DEMO = '0';
process.env.OPENWA_DB_PATH = path.join(process.env.DATA_DIR, 'absent.sqlite');
const { getDb } = await import('../server/src/db.ts');
const service = await import('../server/src/service.ts');
const db = getDb();
const account = service.createAccount({ name: 'Fixture', provider: 'mock' });
const conv = service.ensureConversation(account.id, '15550000001@c.us', 'Fixture customer');
const insert = db.prepare('INSERT INTO messages (id,conversation_id,account_id,direction,text,translation,sender_id,sender_name,created_at,raw) VALUES (?,?,?,?,?,?,?,?,?,?)');
const raw = 'x'.repeat(256 * 1024);
db.exec('BEGIN');
for (let i = 0; i < 200; i++) insert.run('fixture-' + i, conv.id, account.id, 'in', 'Message ' + i, 'Translation ' + i, '15550000001@c.us', 'Fixture', i + 1, raw);
db.exec('COMMIT');
let materializedRawBytes = 0;
const prepare = db.prepare;
db.prepare = function (...args) {
  const stmt = prepare.apply(this, args);
  return new Proxy(stmt, { get(target, key) {
    const value = Reflect.get(target, key);
    if (typeof value !== 'function') return value;
    return (...values) => {
      const result = value.apply(target, values);
      if (key === 'all' || key === 'get') {
        for (const row of Array.isArray(result) ? result : [result]) materializedRawBytes += row?.raw?.length ?? 0;
      }
      return result;
    };
  } });
};
test('listMessages returns the selected messages without materializing raw payloads', (t) => {
  materializedRawBytes = 0;
  const start = performance.now();
  const messages = service.listMessages(conv.id, 200);
  t.diagnostic(`200 messages: ${(performance.now() - start).toFixed(1)} ms; raw materialized: ${materializedRawBytes} bytes`);
  assert.equal(messages.length, 200);
  assert.equal(messages[0].text, 'Message 0');
  assert.equal(messages[199].translation, 'Translation 199');
  assert.equal(materializedRawBytes, 0);
});
for (const [name, read] of [
  ['conversationDto', () => service.conversationDto(conv.id)],
  ['listConversations', () => service.listConversations(account.id)[0]],
]) test(`${name} only materializes last-message summary fields`, () => {
  materializedRawBytes = 0;
  const conversation = read();
  assert.equal(conversation.accountId, account.id);
  assert.deepEqual(conversation.lastMessage, { text: 'Message 199', translation: 'Translation 199', direction: 'in', createdAt: 200 });
  assert.equal(materializedRawBytes, 0);
});
after(() => { db.prepare = prepare; db.close(); });
