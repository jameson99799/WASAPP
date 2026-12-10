// Verifies the webhook signature path + edited / reaction / revoked handling
// against a real OpenWA-provider account (no gateway needed: these events are
// applied from the payload alone).
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';

const BASE = process.env.VERIFY_BASE ?? 'http://127.0.0.1:8791';
const SECRET = process.env.VERIFY_SECRET ?? '0123456789abcdef';

const login = await fetch(`${BASE}/api/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ key: process.env.VERIFY_KEY ?? 'dev-key' }),
}).then((r) => r.json());
const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` };

let accounts = await fetch(`${BASE}/api/accounts`, { headers: H }).then((r) => r.json());
let account = accounts.find((a) => a.provider === 'openwa');
if (!account) {
  account = await fetch(`${BASE}/api/accounts`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ name: '验证账号', provider: 'openwa', config: { baseUrl: 'http://127.0.0.1:1', apiKey: 'x' } }),
  }).then((r) => r.json());
  console.log('created openwa account', account.id);
}

const chatId = '5511987654321@c.us';
const waMessageId = `verify-${randomUUID()}`;
const incoming = await deliver({
  event: 'message.received',
  data: { id: waMessageId, chatId, body: '原始文本', type: 'text' },
});
assert.equal(incoming.status, 200, JSON.stringify(incoming.body));
assert.ok(incoming.body.messageId, 'signed incoming event must store a message');
const convs = await fetch(`${BASE}/api/conversations?accountId=${account.id}`, { headers: H }).then((r) => r.json());
const conv = convs.find((c) => c.contact.waId === '5511987654321');
assert.ok(conv, 'signed incoming event must create a conversation in the OpenWA account');
const read = () => fetch(`${BASE}/api/conversations/${conv.id}/messages`, { headers: H }).then((r) => r.json());

let rows = await read();
const last = rows.find((m) => m.waMessageId === waMessageId);
assert.ok(last);
const initialCount = rows.length;
const current = () => rows.find((m) => m.waMessageId === waMessageId);
console.log('signed incoming:', last.waMessageId, '|', last.text, '| status:', last.status);

async function deliver(payload, { sign = true, secret = SECRET } = {}) {
  const body = JSON.stringify(payload);
  const headers = { 'Content-Type': 'application/json' };
  if (sign) headers['X-OpenWA-Signature'] = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  const res = await fetch(`${BASE}/api/webhooks/openwa/${account.id}`, { method: 'POST', headers, body });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

assert.equal((await deliver({ event: 'message.edited', data: {} }, { secret: 'wrong-secret-0000' })).status, 401);
assert.equal((await deliver({ event: 'message.edited', data: {} }, { sign: false })).status, 401);
console.log('bad / missing signatures rejected');

assert.equal((await deliver({
  event: 'message.edited',
  data: { messageId: last.waMessageId, chatId, body: '编辑后的文本' },
})).status, 200);
rows = await read();
assert.equal(rows.length, initialCount);
assert.equal(current().text, '编辑后的文本');
console.log('edit updates the existing message');

assert.equal((await deliver({
  event: 'message.reaction',
  data: { messageId: last.waMessageId, chatId, reaction: '👍', senderId: '62811@c.us' },
})).status, 200);
rows = await read();
assert.equal(rows.length, initialCount);
assert.equal(current().reaction, '👍');

assert.equal((await deliver({
  event: 'message.reaction',
  data: { messageId: last.waMessageId, chatId, reaction: '', senderId: '62811@c.us' },
})).status, 200);
rows = await read();
assert.ok(!current().reaction);
console.log('reactions can be added and removed');

assert.equal((await deliver({
  event: 'message.revoked',
  data: { id: 'true_x@c.us_NOTIFICATION', revokedId: last.waMessageId, chatId, type: 'revoked', body: '' },
})).status, 200);
rows = await read();
const revoked = rows.find((m) => m.waMessageId === last.waMessageId);
assert.equal(rows.length, initialCount);
assert.equal(revoked?.type, 'revoked');
console.log('revokedId revokes the original message without a duplicate');

assert.equal((await deliver({ event: 'session.status', data: { status: 'connected' } })).status, 200);
accounts = await fetch(`${BASE}/api/accounts`, { headers: H }).then((r) => r.json());
assert.equal(accounts.find((a) => a.id === account.id)?.status, 'connected');

assert.equal((await deliver({ event: 'message.ack', data: { messageId: last.waMessageId, status: 'delivered' } })).status, 200);
rows = await read();
assert.equal(current().status, 'delivered');
console.log('session status and delivery receipt updated');
console.log('ALL PASS');
