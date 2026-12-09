// Verifies the webhook signature path + edited / reaction / revoked handling
// against a real OpenWA-provider account (no gateway needed: these events are
// applied from the payload alone).
import { createHmac } from 'node:crypto';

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
    body: JSON.stringify({ name: '验证账号', provider: 'openwa', config: { baseUrl: 'http://10.0.0.1/api', apiKey: 'x' } }),
  }).then((r) => r.json());
  console.log('created openwa account', account.id);
}

const chatId = '5511987654321@c.us';
await fetch(`${BASE}/api/dev/simulate`, {
  method: 'POST',
  headers: H,
  body: JSON.stringify({ accountId: account.id, text: '原始文本', waChatId: chatId }),
});
const convs = await fetch(`${BASE}/api/conversations?accountId=${account.id}`, { headers: H }).then((r) => r.json());
const conv = convs.find((c) => c.contact.waId === '5511987654321') ?? convs[0];
const read = () => fetch(`${BASE}/api/conversations/${conv.id}/messages`, { headers: H }).then((r) => r.json());

let rows = await read();
const last = rows[rows.length - 1];
console.log('simulated:', last.waMessageId, '|', last.text, '| status:', last.status);

async function deliver(payload, { sign = true, secret = SECRET } = {}) {
  const body = JSON.stringify(payload);
  const headers = { 'Content-Type': 'application/json' };
  if (sign) headers['X-OpenWA-Signature'] = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  const res = await fetch(`${BASE}/api/webhooks/openwa/${account.id}`, { method: 'POST', headers, body });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

console.log('bad signature     ->', (await deliver({ event: 'message.edited', data: {} }, { secret: 'wrong-secret-0000' })).status);
console.log('no signature      ->', (await deliver({ event: 'message.edited', data: {} }, { sign: false })).status);

console.log('edit              ->', await deliver({
  event: 'message.edited',
  data: { messageId: last.waMessageId, chatId, body: '编辑后的文本' },
}));
rows = await read();
console.log('  rows', rows.length, '| text:', rows[rows.length - 1].text);

console.log('reaction          ->', await deliver({
  event: 'message.reaction',
  data: { messageId: last.waMessageId, chatId, reaction: '👍', senderId: '62811@c.us' },
}));
rows = await read();
console.log('  rows', rows.length, '| reaction:', rows[rows.length - 1].reaction);

console.log('reaction removed  ->', await deliver({
  event: 'message.reaction',
  data: { messageId: last.waMessageId, chatId, reaction: '', senderId: '62811@c.us' },
}));
rows = await read();
console.log('  reaction:', rows[rows.length - 1].reaction);

console.log('revokedId revoke  ->', await deliver({
  event: 'message.revoked',
  data: { id: 'true_x@c.us_NOTIFICATION', revokedId: last.waMessageId, chatId, type: 'revoked', body: '' },
}));
rows = await read();
const revoked = rows.find((m) => m.waMessageId === last.waMessageId);
console.log('  rows', rows.length, '| type:', revoked?.type, '| text:', revoked?.text);

console.log('session.status    ->', await deliver({ event: 'session.status', data: { status: 'connected' } }));
accounts = await fetch(`${BASE}/api/accounts`, { headers: H }).then((r) => r.json());
console.log('  account status:', accounts.find((a) => a.id === account.id)?.status);

console.log('ack delivered     ->', await deliver({ event: 'message.ack', data: { messageId: last.waMessageId, status: 'delivered' } }));
rows = await read();
console.log('  status:', rows.find((m) => m.waMessageId === last.waMessageId)?.status);
