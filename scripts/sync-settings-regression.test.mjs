// Disposable SQLite + local gateway only. No real customer traffic.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const tempRoot = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(tempRoot, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(tempRoot, 'wa-sync-settings-'));
process.env.SEED_DEMO = '0';
process.env.OPENWA_READ_INTERVAL_MS = '0';
// These tests rewrite state.statuses between assertions on the same account:
// they exercise the live gateway read path, so the 90s status cache must stay off.
process.env.STATUS_CACHE_MS = '0';
const service = await import('../server/dist/service.js');
const { listChats, openWaProvider, readSessionStatus } = await import('../server/dist/providers/openwa.js');
const { getDb } = await import('../server/dist/db.js');
const db = getDb();
const require = createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
const { issueToken } = await import('../server/dist/auth.js');
const adminToken = issueToken();
app.addHook('onRequest', async (req) => { req.headers.authorization = `Bearer ${adminToken}`; });
await (await import('../server/dist/routes.js')).registerRoutes(app);
await app.ready();
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
let base;
let serial = 0;
const states = new Map();
const jid = '15550006111@c.us';
const gateway = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').map(decodeURIComponent);
  const state = states.get(parts[3]);
  if (!state) { res.writeHead(404).end('{}'); return; }
  const endpoint = parts.slice(4).join('/');
  state.calls.push({ endpoint, method: req.method, query: url.search });
  let status = 200;
  let result = {};
  if (endpoint === 'chats') result = state.chats ?? [{ id: jid, name: 'History customer', timestamp: 1700000000 }];
  else if (endpoint === 'messages') {
    if (state.holdMessages) { state.holdMessages.started.resolve(); await state.holdMessages.release.promise; }
    if (state.failMessages) {
      status = Number(state.failMessages) || 500;
      result = { message: 'fixture message read failure' };
    } else {
      result = { messages: url.searchParams.get('after') ? [] : (state.messages ?? [{ id: 'row-one', waMessageId: `message-${parts[3]}`, body: 'Historical text', timestamp: 1700000000 }]), total: state.messages?.length ?? 1 };
    }
  } else if (endpoint === 'channels') { status = state.channelStatus ?? 501; result = status === 200 ? [{ id: '123@newsletter', name: 'News' }] : { message: 'Not supported by this engine' }; }
  else if (endpoint === 'status') result = { statuses: state.statuses ?? [] };
  else if (endpoint === 'contacts') result = [];
  else if (endpoint === 'contacts/profile-pictures') {
    if (state.holdStatusPictures) { state.holdStatusPictures.started.resolve(); await state.holdStatusPictures.release.promise; }
    result = { pictures: {} };
  }
  else if (endpoint.endsWith('profile-picture')) result = { url: null };
  else if (endpoint.endsWith('/phone')) result = { phone: null };
  else if (endpoint.startsWith('contacts/')) result = { id: parts[5], number: /@lid$/.test(parts[5]) ? '' : parts[5].split('@')[0] };
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
});
before(async () => { await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve)); base = `http://127.0.0.1:${gateway.address().port}/api`; });
after(async () => { await app.close(); gateway.closeAllConnections(); await new Promise((resolve) => gateway.close(resolve)); db.close(); });
function fixture(state = {}) {
  const sessionId = `sync-settings-${++serial}`;
  const config = { baseUrl: base, sessionId, apiKey: 'local-only-key' };
  const account = service.createAccount({ name: sessionId, provider: 'openwa', config });
  states.set(sessionId, Object.assign(state, { calls: [] }));
  return { account, state, pa: { id: account.id, provider: 'openwa', config }, sessionId };
}
async function finished(job) {
  if (job.status !== 'running') return;
  await new Promise((resolve, reject) => {
    const timer = setInterval(() => { if (job.status !== 'running') { clearInterval(timer); clearTimeout(deadline); resolve(); } }, 10);
    const deadline = setTimeout(() => { clearInterval(timer); reject(new Error('Sync did not finish')); }, 5000);
  });
}

test('Retry-After seconds are honored in full and shared by concurrent session reads', async (t) => {
  let now = 2_000_000_000_000;
  let first = true;
  const starts = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => { now += ms; queueMicrotask(callback); return { unref() {} }; });
  t.mock.method(globalThis, 'fetch', async (url) => {
    starts.push({ url, at: now });
    if (first) { first = false; return new Response('{}', { status: 429, headers: { 'Retry-After': '12' } }); }
    return Response.json([]);
  });
  const pa = { id: 'fake-1', config: { baseUrl: 'http://cooldown-seconds.invalid/api' } };
  await Promise.all([listChats(pa, 'one'), listChats({ ...pa, id: 'fake-2' }, 'two')]);
  assert.ok(starts.slice(1).every((entry) => entry.at - starts[0].at >= 12000), JSON.stringify(starts));
});

test('Retry-After HTTP dates are honored instead of the short fallback', async (t) => {
  let now = 2_000_000_000_000;
  const initial = now;
  let calls = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => { now += ms; queueMicrotask(callback); return { unref() {} }; });
  t.mock.method(globalThis, 'fetch', async () => ++calls === 1
    ? new Response('{}', { status: 429, headers: { 'Retry-After': new Date(initial + 20000).toUTCString() } }) : Response.json([]));
  await listChats({ id: 'date', config: { baseUrl: 'http://cooldown-date.invalid/api' } }, 'date');
  assert.ok(now - initial >= 20000, `Retried after only ${now - initial}ms`);
});

test('gateway read pacing covers different sessions while leaving other gateways independent', async (t) => {
  process.env.OPENWA_READ_INTERVAL_MS = '40';
  t.after(() => { process.env.OPENWA_READ_INTERVAL_MS = '0'; });
  const starts = [];
  t.mock.method(globalThis, 'fetch', async (url) => { starts.push({ url, at: performance.now() }); return Response.json([]); });
  const pa = { id: 'pace', config: { baseUrl: 'http://paced.invalid/api' } };
  await Promise.all([listChats(pa, 'one'), listChats(pa, 'two'), listChats({ id: 'independent', config: { baseUrl: 'http://separate.invalid/api' } }, 'three')]);
  const shared = starts.filter((entry) => entry.url.includes('paced.invalid'));
  assert.ok(shared[1].at - shared[0].at >= 35);
  assert.ok(starts.findIndex((entry) => entry.url.includes('separate.invalid')) < starts.indexOf(shared[1]));
});

test('session status polling shares the history request allowance', async (t) => {
  process.env.OPENWA_READ_INTERVAL_MS = '40';
  t.after(() => { process.env.OPENWA_READ_INTERVAL_MS = '0'; });
  const starts = [];
  t.mock.method(globalThis, 'fetch', async () => { starts.push(performance.now()); return Response.json({ status: 'connected' }); });
  const pa = { id: 'status', config: { baseUrl: 'http://status-pacing.invalid/api' } };
  await Promise.all([listChats(pa, 'one'), readSessionStatus(pa, 'two')]);
  assert.ok(Math.abs(starts[1] - starts[0]) >= 35);
});

test('connect fetches the QR when the gateway reports qr_ready', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    if (path === '/api/sessions') return Response.json({ id: 'qr-session' });
    if (path.endsWith('/start')) return Response.json({ status: 'starting' });
    if (path.endsWith('/qr')) return Response.json({ status: 'qr_ready', qrCode: 'data:image/png;base64,qr' });
    return Response.json({ id: 'qr-session', status: 'qr_ready' });
  });
  const pa = { id: 'qr', name: 'QR Test', provider: 'openwa', config: { baseUrl: 'http://qr.invalid/api' } };
  const result = await openWaProvider.connect(pa);
  assert.equal(result.status, 'qr_ready');
  assert.equal(result.qrCode, 'data:image/png;base64,qr');
  assert.ok(calls.includes('/api/sessions/qr-session/qr'), 'qr_ready must not be treated as online');
});

test('connect skips the QR request for an already connected session', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    if (path === '/api/sessions') return Response.json({ id: 'ready-session' });
    if (path.endsWith('/start')) return Response.json({ status: 'connected' });
    return Response.json({ id: 'ready-session', status: 'connected' });
  });
  const pa = { id: 'ready', name: 'Ready Test', provider: 'openwa', config: { baseUrl: 'http://ready.invalid/api' } };
  const result = await openWaProvider.connect(pa);
  assert.deepEqual(result, { status: 'connected', sessionId: 'ready-session' });
  assert.equal(calls.some((path) => path.endsWith('/qr')), false);
});

test('exhausted gateway throttling is a structured rate-limit error', async (t) => {
  t.mock.method(globalThis, 'setTimeout', (callback) => { queueMicrotask(callback); return { unref() {} }; });
  t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 429 }));
  await assert.rejects(listChats({ id: 'rate', config: { baseUrl: 'http://throttled.invalid/api' } }, 'rate'), (e) => e.code === 'GATEWAY_RATE_LIMITED' && e.status === 429 && /限流/.test(e.message));
});

test('unsupported channel listing returns an explicit capability error without retrying', async () => {
  const { account, state } = fixture();
  const res = await app.inject({ method: 'GET', url: `/api/channels?accountId=${account.id}` });
  assert.equal(res.statusCode, 501);
  assert.equal(res.json().code, 'GATEWAY_UNSUPPORTED');
  assert.match(res.json().error, /不支持.*频道/);
  assert.equal(state.calls.filter((c) => c.endpoint === 'channels').length, 1);
});

test('full sync reuses its initial history page rather than requesting it twice', async () => {
  const { account, state } = fixture();
  const conv = service.ensureConversation(account.id, jid);
  const job = await service.startFullConversationSync(conv.id);
  await finished(job);
  assert.equal(job.status, 'done');
  assert.equal(service.listMessages(conv.id).length, 1);
  assert.equal(state.calls.filter((c) => c.endpoint === 'messages' && !new URLSearchParams(c.query).get('after')).length, 1);
});

test('an empty unresolved LID history never probes a phone with the same digits', async () => {
  const { account, state } = fixture({ messages: [] });
  const privacy = '123456789012345@lid';
  const conv = service.ensureConversation(account.id, privacy);
  const job = await service.startFullConversationSync(conv.id);
  await finished(job);
  assert.equal(job.status, 'done');
  assert.ok(state.calls.filter((c) => c.endpoint === 'messages').every((c) => new URLSearchParams(c.query).get('chatId') === privacy));
});

test('local-only deletion removes jobs and labels, preserves the contact and never calls WhatsApp', async () => {
  const { account, state } = fixture();
  const conv = service.ensureConversation(account.id, jid);
  service.ingest(account.id, { waChatId: jid, text: 'Delete me', waMessageId: 'delete-local', timestamp: 1700000000 }, { silent: true, translate: false });
  db.prepare('INSERT INTO sync_jobs VALUES (?,?,?)').run(conv.id, JSON.stringify({ conversationId: conv.id, status: 'error' }), Date.now());
  const label = service.createLocalLabel(account.id, 'Local', 0);
  service.addConversationLocalLabel(conv.id, label.id);
  const response = await app.inject({ method: 'DELETE', url: `/api/conversations/${conv.id}?localOnly=true` });
  assert.equal(response.statusCode, 200);
  assert.equal(state.calls.length, 0, 'a local delete must not wait on or delete from the gateway');
  assert.equal(db.prepare('SELECT 1 FROM sync_jobs WHERE conversation_id = ?').get(conv.id), undefined);
  assert.equal(db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(conv.id), undefined);
  assert.equal(db.prepare('SELECT 1 FROM conversation_local_labels WHERE conversation_id = ?').get(conv.id), undefined);
  assert.equal(service.listMessages(conv.id).length, 0);
  assert.ok(db.prepare('SELECT id FROM contacts WHERE id = ?').get(conv.contact_id));
});

test('history discovery cannot restore a locally deleted conversation for this account', async () => {
  const { account } = fixture();
  const other = fixture().account;
  const conv = service.ensureConversation(account.id, jid);
  await app.inject({ method: 'DELETE', url: `/api/conversations/${conv.id}?localOnly=true` });
  await service.discoverAccountChats(account.id);
  assert.equal(service.listConversations(account.id).length, 0);
  await service.discoverAccountChats(other.id);
  assert.equal(service.listConversations(other.id).length, 1);
  const restored = service.createConversationForContact(account.id, jid, 'Restored');
  assert.ok(restored.id);
});

for (const mode of ['full', 'recent', 'account']) {
  test(`deleting during ${mode} history fetch cannot resurrect the conversation`, async () => {
    const hold = { started: deferred(), release: deferred() };
    const { account, state } = fixture({ holdMessages: hold });
    const conv = service.ensureConversation(account.id, jid);
    const work = mode === 'full' ? service.startFullConversationSync(conv.id)
      : mode === 'recent' ? service.syncConversationHistory(conv.id) : service.syncAccountHistory(account.id);
    await hold.started.promise;
    await app.inject({ method: 'DELETE', url: `/api/conversations/${conv.id}?localOnly=true` });
    state.holdMessages = null;
    hold.release.resolve();
    const result = await work;
    if (mode === 'full') await finished(result);
    assert.equal(service.listConversations(account.id).length, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE account_id = ?').get(account.id).n, 0);
    assert.equal(db.prepare('SELECT 1 FROM sync_jobs WHERE conversation_id = ?').get(conv.id), undefined);
  });
}

test('an account remark is trimmed while session, credentials and history stay attached', async () => {
  const { account } = fixture();
  const before = service.accountRow(account.id);
  const conv = service.ensureConversation(account.id, jid);
  const res = await app.inject({ method: 'PATCH', url: `/api/accounts/${account.id}`, payload: { name: '  售后手机  ' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().name, '售后手机');
  assert.equal(service.accountRow(account.id).config_json, before.config_json);
  assert.equal(service.conversationDto(conv.id).accountId, account.id);
});

test('blank and overlong account remarks are rejected without mutating the existing account', async () => {
  const { account } = fixture();
  for (const name of ['   ', 'x'.repeat(101)]) {
    const res = await app.inject({ method: 'PATCH', url: `/api/accounts/${account.id}`, payload: { name } });
    assert.equal(res.statusCode, 400);
    assert.equal(service.accountRow(account.id).name, account.name);
  }
});

test('a fresh live message restores the conversation without triggering a reimport of deleted history', async () => {
  const { account, state } = fixture();
  const conv = service.ensureConversation(account.id, jid);
  await app.inject({ method: 'DELETE', url: `/api/conversations/${conv.id}?localOnly=true` });
  service.ingest(account.id, { waChatId: jid, text: 'A new live message', waMessageId: 'fresh-after-delete', timestamp: Date.now() + 1 }, { translate: false });
  const restored = service.listConversations(account.id)[0];
  assert.ok(restored.id !== conv.id);
  await new Promise((resolve) => setTimeout(resolve, 1800));
  assert.deepEqual(service.listMessages(restored.id).map((m) => m.text), ['A new live message']);
  assert.equal(state.calls.filter((c) => c.endpoint === 'messages').length, 0);
});

test('a new server process preserves deletion exclusions and cannot rediscover deleted history', async () => {
  const { account } = fixture();
  const conv = service.ensureConversation(account.id, jid);
  await app.inject({ method: 'DELETE', url: `/api/conversations/${conv.id}?localOnly=true` });
  const run = `
    import assert from 'node:assert/strict';
    const service = await import(${JSON.stringify(new URL('../server/dist/service.js', import.meta.url).href)});
    const { getDb } = await import(${JSON.stringify(new URL('../server/dist/db.js', import.meta.url).href)});
    service.restoreSyncJobs();
    await service.discoverAccountChats(${JSON.stringify(account.id)});
    assert.equal(service.listConversations(${JSON.stringify(account.id)}).length, 0);
    assert.ok(getDb().prepare('SELECT 1 FROM deleted_conversations WHERE account_id = ?').get(${JSON.stringify(account.id)}));
    getDb().close();
  `;
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', run], { env: process.env, timeout: 7000 });
});

test('old webhook deliveries stay deleted and an unresolved LID with the same digits stays separate', async () => {
  const { account } = fixture();
  const conv = service.ensureConversation(account.id, jid);
  await app.inject({ method: 'DELETE', url: `/api/conversations/${conv.id}?localOnly=true` });
  const ignored = service.ingest(account.id, { waChatId: jid, text: 'Delayed old delivery', waMessageId: 'delayed-webhook', timestamp: 1700000000 }, { translate: false });
  assert.equal(ignored, null);
  const privacy = jid.replace('@c.us', '@lid');
  const separate = service.ingest(account.id, { waChatId: privacy, text: 'Separate identity', waMessageId: 'privacy-after-delete', timestamp: 1700000000 }, { silent: true, translate: false });
  assert.ok(separate);
  assert.equal(service.listConversations(account.id).length, 1);
  const privateContact = service.conversationDto(separate.conversationId).contact;
  assert.equal(privateContact.waId, privacy);
  assert.notEqual(privateContact.id, conv.contact_id);
  assert.ok(db.prepare('SELECT 1 FROM deleted_conversations WHERE account_id = ? AND wa_chat_id = ?').get(account.id, jid));
});

test('status content returns while optional sender picture lookup is unavailable', async () => {
  const hold = { started: deferred(), release: deferred() };
  const { account } = fixture({ holdStatusPictures: hold, statuses: [
    { id: 'false_15550006222_story', from: '15550006222@c.us', type: 'text', body: 'Visible story', timestamp: 1700000000 },
  ] });
  let response;
  const request = app.inject({ method: 'GET', url: `/api/status?accountId=${account.id}` }).then((res) => { response = res; return res; });
  let deadline;
  try {
    await Promise.race([request, new Promise((resolve) => { deadline = setTimeout(resolve, 350); })]);
    assert.ok(response, 'dynamic content must not wait for optional sender photo/name requests');
    assert.equal(response.statusCode, 200);
    assert.equal(response.json()[0].text, 'Visible story');
  } finally {
    clearTimeout(deadline);
    hold.release.resolve();
    await request;
  }
});

test('thirty status senders do not turn one list read into dozens of gateway profile reads', async () => {
  const { account, state } = fixture({ statuses: Array.from({ length: 30 }, (_, i) => ({
    id: `false_${15550006300 + i}_story`, from: `${15550006300 + i}@c.us`, type: 'text', body: `Story ${i}`, timestamp: 1700000000 + i,
  })) });
  const res = await app.inject({ method: 'GET', url: `/api/status?accountId=${account.id}` });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().length, 30);
  assert.deepEqual(state.calls.map((c) => c.endpoint), ['status'], 'listing stories must not trigger sender-by-sender metadata reads');
});

test('status sender names and photos still use the directory for the selected account', async () => {
  const statuses = [{ id: 'false_15550006444_story', from: '15550006444@c.us', type: 'image', caption: 'Photo caption', timestamp: 1700000000 }];
  const first = fixture({ statuses }).account;
  const second = fixture({ statuses }).account;
  for (const [account, name, avatar] of [[first, 'First account contact', 'https://example.com/first.jpg'], [second, 'Second account contact', 'https://example.com/second.jpg']]) {
    const conv = service.ensureConversation(account.id, '15550006444@c.us', name);
    db.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run(avatar, conv.contact_id);
    const res = await app.inject({ method: 'GET', url: `/api/status?accountId=${account.id}` });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json()[0].contactName, name);
    assert.equal(res.json()[0].contactAvatar, avatar);
    assert.equal(res.json()[0].kind, 'image');
    assert.equal(res.json()[0].text, 'Photo caption');
  }
});

test('an unresolved status LID never inherits the same-digit phone contact name or photo', async () => {
  const { account } = fixture({ statuses: [
    { id: 'false_15550006777_story', from: '15550006777@lid', type: 'text', body: 'Privacy sender story', timestamp: 1700000000 },
  ] });
  const phone = service.ensureConversation(account.id, '15550006777@c.us', 'Different phone identity');
  db.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run('https://example.com/phone.jpg', phone.contact_id);
  const res = await app.inject({ method: 'GET', url: `/api/status?accountId=${account.id}` });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json()[0].from, '15550006777@lid');
  assert.notEqual(res.json()[0].contactName, 'Different phone identity');
  assert.equal(res.json()[0].contactAvatar, null);
});

test('a status LID resolves local metadata only through its recorded mapping', async () => {
  const { account } = fixture({ statuses: [
    { id: 'false_status@broadcast_story', from: '123456789012345@lid', type: 'text', body: 'Mapped story', timestamp: 1700000000 },
  ] });
  const mapped = service.ensureConversation(account.id, '15550006888@c.us', 'Mapped sender');
  db.prepare('UPDATE contacts SET lid = ? WHERE id = ?').run('123456789012345', mapped.contact_id);
  const res = await app.inject({ method: 'GET', url: `/api/status?accountId=${account.id}` });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json()[0].contactName, 'Mapped sender');
});

test('a phone status never inherits metadata from a same-digit unresolved privacy conversation', async () => {
  const { account } = fixture({ statuses: [
    { id: 'false_15550006999_story', from: '15550006999@c.us', type: 'text', body: 'Phone story', timestamp: 1700000000 },
  ] });
  const privacy = service.ensureConversation(account.id, '15550006999@lid', 'Other privacy identity');
  db.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run('https://example.com/privacy.jpg', privacy.contact_id);
  const res = await app.inject({ method: 'GET', url: `/api/status?accountId=${account.id}` });
  assert.equal(res.statusCode, 200);
  assert.notEqual(res.json()[0].contactName, 'Other privacy identity');
  assert.equal(res.json()[0].contactAvatar, null);
});

test('status sender payload variants keep their identity without treating body text as a sender', async () => {
  const { account, state } = fixture();
  const saved = service.ensureConversation(account.id, '15550007070@c.us', 'Saved sender');
  db.prepare('UPDATE contacts SET lid = ? WHERE id = ?').run('123456789012346', saved.contact_id);
  const cases = [
    { sender: { from: { id: '15550007070' } }, want: '15550007070', name: 'Saved sender' },
    { sender: { from: { _id: '15550007070' } }, want: '15550007070', name: 'Saved sender' },
    { sender: { from: { _serialized: '15550007070:2@s.whatsapp.net' } }, want: '15550007070', name: 'Saved sender' },
    { sender: { from: 'status@broadcast', author: '123456789012346@lid' }, want: '123456789012346@lid', name: 'Saved sender' },
    { sender: { id: 'false_15550007070_encoded' }, want: '15550007070', name: 'Saved sender' },
    { sender: { _data: { from: '123456789012346@lid' } }, want: '123456789012346@lid', name: 'Saved sender' },
    { sender: {}, want: '', name: '联系人' },
  ];
  for (const { sender, want, name } of cases) {
    state.statuses = [{ id: 'fixture-story', type: 'text', body: 'Mention 15550007070@c.us in content', timestamp: 1700000000, ...sender }];
    const res = await app.inject({ method: 'GET', url: `/api/status?accountId=${account.id}` });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json()[0].from, want, JSON.stringify(sender));
    assert.equal(res.json()[0].contactName, name, JSON.stringify(sender));
  }
});

test('global sync requires and scopes to one account', async () => {
  const a = fixture({ chats: [] });
  const b = fixture({ chats: [] });
  service.ensureConversation(a.account.id, '15550008001@c.us', 'Only A');
  service.ensureConversation(b.account.id, '15550008002@c.us', 'Only B');

  const missing = await app.inject({ method: 'POST', url: '/api/sync-all' });
  assert.equal(missing.statusCode, 400);

  const res = await app.inject({ method: 'POST', url: '/api/sync-all', payload: { accountId: a.account.id } });
  assert.equal(res.statusCode, 200);
  const job = res.json();
  assert.equal(job.accountId, a.account.id);
  assert.equal(job.accountName, a.account.name);

  const deadline = Date.now() + 5000;
  while (service.getGlobalSyncJob()?.running && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(service.getGlobalSyncJob()?.running, false);
});

test('reset and directory writes require a single account', async () => {
  const a = fixture({ chats: [] });
  const b = fixture({ chats: [] });
  service.ensureConversation(a.account.id, '15550008003@c.us', 'Reset A');
  service.ensureConversation(b.account.id, '15550008004@c.us', 'Reset B');

  const missingReset = await app.inject({ method: 'POST', url: '/api/sync-all/reset' });
  assert.equal(missingReset.statusCode, 400);
  const reset = await app.inject({ method: 'POST', url: '/api/sync-all/reset', payload: { accountId: a.account.id } });
  assert.equal(reset.statusCode, 200);
  assert.equal(reset.json().reset, 1);

  const missingContacts = await app.inject({ method: 'POST', url: '/api/contacts/sync', payload: {} });
  assert.equal(missingContacts.statusCode, 400);
  const missingDedupe = await app.inject({ method: 'POST', url: '/api/dedupe', payload: {} });
  assert.equal(missingDedupe.statusCode, 400);

  const deadline = Date.now() + 5000;
  while (service.getGlobalSyncJob()?.running && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});

test('concurrent account history syncs share a single gateway pass', async () => {
  const hold = { started: deferred(), release: deferred() };
  const { account, state } = fixture({ holdMessages: hold });
  const first = service.syncAccountHistory(account.id);
  await hold.started.promise;
  const second = service.syncAccountHistory(account.id);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(state.calls.filter((c) => c.endpoint === 'chats').length, 1, 'a second request must reuse the running sync');
  assert.equal(state.calls.filter((c) => c.endpoint === 'messages').length, 1);
  hold.release.resolve();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1, r2);
  assert.deepEqual(r1, { conversations: 1, messages: 1, failed: 0 });
  assert.equal(service.listConversations(account.id)[0].unread, 0);
  state.holdMessages = null;
  await service.syncAccountHistory(account.id);
  assert.equal(state.calls.filter((c) => c.endpoint === 'messages').length, 2, 'the dedupe entry is released after completion');
});

test('account history sync stays quiet and keeps the saved contact name', async () => {
  const { account, state } = fixture({
    chats: [{ id: jid, name: 'Gateway Name', timestamp: 1700000000, unreadCount: 9 }],
    messages: [{ id: 'q-1', waMessageId: 'quiet-1', body: 'Quiet history', timestamp: 1700000000 }],
  });
  const conv = service.ensureConversation(account.id, jid, 'Saved Name');
  db.prepare('UPDATE contacts SET is_my_contact = 1 WHERE id = ?').run(conv.contact_id);
  db.prepare('UPDATE conversations SET unread = 4 WHERE id = ?').run(conv.id);
  const res = await service.syncAccountHistory(account.id);
  assert.equal(res.failed, 0);
  const after = service.listConversations(account.id)[0];
  assert.equal(after.unread, 4, 'history sync must keep the local unread count and ignore gateway unreadCount');
  assert.equal(after.contact.name, 'Saved Name', 'saved contact names must not be overwritten by history sync');
  assert.equal(service.listMessages(conv.id).length, 1);
  assert.ok(state.calls.some((c) => c.endpoint === 'messages'));

  const fresh = fixture({
    chats: [{ id: jid, name: 'Fresh chat', timestamp: 1700000000, unreadCount: 12 }],
    messages: [{ id: 'f-1', waMessageId: 'fresh-1', body: 'First import', timestamp: 1700000000 }],
  });
  await service.syncAccountHistory(fresh.account.id);
  const imported = service.listConversations(fresh.account.id)[0];
  assert.equal(imported.unread, 0, 'a first history import must not mark every chat unread');
});

test('global sync catches up a completed conversation with one recent page and stays quiet', async () => {
  const { account, state } = fixture({
    messages: [{ id: 'new-1', waMessageId: 'recent-1', body: 'Recent only', timestamp: 1700000500 }],
  });
  const conv = service.ensureConversation(account.id, jid, 'Done chat');
  db.prepare("UPDATE conversations SET sync_status = 'complete', sync_total = 500, sync_fetched = 500, last_synced_at = ? WHERE id = ?").run(Date.now() - 60000, conv.id);
  const job = service.startGlobalSync(account.id);
  const deadline = Date.now() + 5000;
  while (service.getGlobalSyncJob(account.id)?.running && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const done = service.getGlobalSyncJob(account.id);
  assert.equal(done.running, false);
  assert.equal(done.failed, 0);
  assert.equal(done.messages, 1);
  assert.equal(service.listMessages(conv.id).some((m) => m.waMessageId === 'recent-1'), true);
  assert.equal(service.listConversations(account.id)[0].unread, 0);
  const pageReads = state.calls.filter((c) => c.endpoint === 'messages');
  assert.equal(pageReads.length, 1, 'a completed conversation reads only its newest page');
  assert.equal(new URLSearchParams(pageReads[0].query).get('limit'), '100');
  assert.equal(new URLSearchParams(pageReads[0].query).get('after'), null);
});

test('global sync counts failed chats, keeps running state accurate and never touches other accounts', async () => {
  const a = fixture({ chats: [], failMessages: 400 });
  const b = fixture({ chats: [] });
  service.ensureConversation(a.account.id, jid, 'Failing chat');
  service.ensureConversation(b.account.id, '15550008099@c.us', 'Other account');
  const res = await app.inject({ method: 'POST', url: '/api/sync-all', payload: { accountId: a.account.id } });
  assert.equal(res.statusCode, 200, res.body);
  const deadline = Date.now() + 5000;
  while (service.getGlobalSyncJob(a.account.id)?.running && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const job = service.getGlobalSyncJob(a.account.id);
  assert.equal(job.running, false, 'finally must reset running even when every chat fails');
  assert.equal(job.failed, 1);
  assert.match(String(job.lastError ?? ''), /400|messages|读取|同步/);
  assert.equal(job.completed, 1);
  assert.equal(b.state.calls.length, 0, 'another account is never synced or probed');
});
