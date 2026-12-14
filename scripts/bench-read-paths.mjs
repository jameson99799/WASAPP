// Benchmarks the read paths the phone waits on, using a throwaway database.
// Run: node scripts/bench-read-paths.mjs
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const tempRoot = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Temp', 'opencode');
const dataDir = mkdtempSync(path.join(tempRoot, 'wa-bench-'));
process.env.DATA_DIR = dataDir;
process.env.SEED_DEMO = '0';
process.env.OPENWA_READ_INTERVAL_MS = '0';

const service = await import('../server/dist/service.js');
const { getDb } = await import('../server/dist/db.js');
const db = getDb();

const account = service.createAccount({ name: 'bench', provider: 'mock' });
const conv = service.ensureConversation(account.id, '15550000001@c.us', 'Bench contact');
const now = Date.now();
const insert = db.prepare(
  'INSERT INTO messages (id, conversation_id, account_id, wa_message_id, wa_chat_id, direction, type, text, translation, translated_lang, sender_name, sender_id, sender_phone, mentions_json, status, created_at, raw, filename, mimetype, forwarded) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
);
db.exec('BEGIN');
for (let i = 0; i < 5000; i += 1) {
  insert.run(`bm${i}`, conv.id, account.id, `wabm${i}`, '15550000001@c.us', 'in', 'text',
    `Benchmark message ${i} with some realistic customer wording in it`, i % 3 === 0 ? `译文 ${i}` : null,
    'zh', null, null, null, null, 'received', now - (5000 - i) * 1000, null, null, null, 0);
}
db.exec('COMMIT');

const time = (label, fn, runs = 20) => {
  const started = performance.now();
  for (let i = 0; i < runs; i += 1) fn();
  const per = (performance.now() - started) / runs;
  console.log(`${label}: ${per.toFixed(2)} ms/op`);
};

time('listMessages(200)', () => service.listMessages(conv.id, 200));
time('conversationDto', () => service.conversationDto(conv.id));

// 400 conversations with one last message each, like a busy account.
db.exec('BEGIN');
for (let c = 0; c < 400; c += 1) {
  const item = service.ensureConversation(account.id, `1555001${String(c).padStart(4, '0')}@c.us`, `Contact ${c}`);
  db.prepare('INSERT INTO messages (id, conversation_id, account_id, wa_message_id, wa_chat_id, direction, type, text, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(`lm${c}`, item.id, account.id, `wa-lm${c}`, `1555001${String(c).padStart(4, '0')}@c.us`, 'in', 'text', `Last message ${c}`, 'received', now - c * 1000);
}
db.exec('COMMIT');

time('listConversations(400)', () => service.listConversations(account.id), 10);

// Payload size of 200 messages, roughly what the phone downloads (before gzip).
const payload = JSON.stringify(service.listMessages(conv.id, 200));
console.log(`200-message JSON: ${(payload.length / 1024).toFixed(1)} KiB`);
