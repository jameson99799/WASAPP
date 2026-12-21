// Account connection stability: status write ordering, idempotent connect,
// read-only QR polling and staff-side status self-healing.
// Local SQLite + a local gateway fixture only; no real WhatsApp traffic.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const tempRoot = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(tempRoot, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(tempRoot, 'wa-stability-'));
process.env.SEED_DEMO = '0';
process.env.OPENWA_READ_INTERVAL_MS = '0';
process.env.TOKEN_SECRET = 'local-stability-secret';
process.env.WEBHOOK_SECRET = 'local-stability-webhook';

const service = await import('../server/dist/service.js');
const { getDb } = await import('../server/dist/db.js');
const { issueToken, issueTokenFor, issueMediaTicket, revokeStaffSessions } = await import('../server/dist/auth.js');
const db = getDb();
const require = createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
app.addHook('onRequest', async (req) => {
  if (!req.headers.authorization) req.headers.authorization = `Bearer ${adminToken}`;
});
await (await import('../server/dist/routes.js')).registerRoutes(app);
await app.ready();

let base;
let adminToken;
const sessions = new Map();
const gatewayState = { deliveryFailures: [] };
const gateway = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').map(decodeURIComponent);
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const sessionId = parts[3] ?? '';
  const action = parts[4] ?? '';
  const sub = parts[5] ?? '';
  const state = sessions.get(sessionId);
  res.setHeader('content-type', 'application/json');
  if (parts[2] === 'health') {
    res.end(JSON.stringify({ status: 'ok', uptime: 3600, memory: { heapUsed: 1048576 } }));
    return;
  }
  if (parts[2] === 'sessions' && parts[3] === 'stats' && parts[4] === 'overview') {
    res.end(JSON.stringify({ sessions: 2, messages: 99 }));
    return;
  }
  if (parts[2] === 'sessions' && parts[4] === 'messages' && parts[7] === 'receipts') {
    const nowSeconds = Math.floor(Date.now() / 1000);
    res.end(JSON.stringify({
      delivery: [{ participant: '333@c.us', timestamp: nowSeconds }],
      read: [{ participant: '444@c.us', timestamp: nowSeconds }],
      played: [{ participant: '555@c.us', timestamp: nowSeconds }],
      deliveryRemaining: 1,
      readRemaining: 2,
      playedRemaining: 3,
    }));
    return;
  }
  if (parts[2] === 'sessions' && !sessionId && req.method === 'GET') {
    res.end(JSON.stringify([...sessions.entries()].map(([id, st]) => ({
      id, name: st.name ?? id, status: st.status, phone: st.phone ?? null, engineLoaded: true,
    }))));
    return;
  }
  if (parts[2] === 'webhooks' && parts[3] === 'delivery-failures') {
    if (req.method === 'GET') {
      res.end(JSON.stringify(gatewayState.deliveryFailures));
      return;
    }
    if (req.method === 'POST') {
      res.end(JSON.stringify({ redriven: 1, delivered: 1, enqueued: 0, failed: 0, skipped: 0, remaining: 0 }));
      return;
    }
  }
  if (parts[2] === 'sessions' && req.method === 'POST' && !action) {
    res.end(JSON.stringify({ id: 'created-session' }));
    return;
  }
  if (!state) {
    res.statusCode = 404;
    res.end('{}');
    return;
  }
  state.hits.push({ method: req.method, action });
  if (req.method === 'DELETE' && !action) {
    sessions.delete(sessionId);
    res.end('{}');
    return;
  }
  if (req.method === 'POST' && action === 'stop') {
    state.status = 'disconnected';
    res.end(JSON.stringify({ id: sessionId, status: 'disconnected' }));
    return;
  }
  if (action === 'media' && sub === 'convert') {
    res.end(JSON.stringify({ available: true }));
    return;
  }
  if (action === 'catalog') {
    if (sub === 'products' && parts[6]) {
      res.end(JSON.stringify({ id: parts[6], name: 'Product ' + parts[6] }));
      return;
    }
    if (sub === 'products') {
      const page = Number(url.searchParams.get('page') ?? 1);
      const products = page === 1
        ? [{ id: 'PROD_1', name: 'One' }, { id: 'PROD_2', name: 'Two' }]
        : [{ id: 'PROD_3', name: 'Three' }];
      res.end(JSON.stringify({ products, pagination: { page, limit: 100, total: 3, totalPages: 2 } }));
      return;
    }
    res.end(JSON.stringify({ id: 'cat-1', name: 'My Shop', productCount: 3, url: 'https://wa.me/c/1' }));
    return;
  }
  if (req.method === 'GET' && !action) {
    if (state.failStatus) {
      res.statusCode = 503;
      res.end('{}');
      return;
    }
    res.end(JSON.stringify({
      id: sessionId,
      status: state.status,
      name: state.name ?? sessionId,
      phone: state.phone ?? null,
      connectedAt: state.connectedAt ?? null,
    }));
    return;
  }
  if (req.method === 'POST' && action === 'start') {
    state.hits.push({ method: 'POST', action: 'start-count' });
    // A restart reloads the stored credentials, exactly like OpenWA does.
    if (state.startRecovers) state.status = 'ready';
    res.end(JSON.stringify({ status: state.status }));
    return;
  }
  if (req.method === 'GET' && action === 'qr') {
    res.end(JSON.stringify({ status: state.status, qrCode: 'data:image/png;base64,AAAA' }));
    return;
  }
  if (action === 'webhooks') {
    if (req.method === 'GET' && !sub) {
      res.end(JSON.stringify(state.webhooks ?? []));
      return;
    }
    if (req.method === 'POST' && sub && parts[6] === 'test') {
      res.end(JSON.stringify({ success: true, statusCode: 200 }));
      return;
    }
    if (req.method === 'DELETE' && sub) {
      state.webhooks = (state.webhooks ?? []).filter((h) => h.id !== sub);
      res.end('{}');
      return;
    }
    res.end(JSON.stringify({ id: 'hook-1', url: '', events: [] }));
    return;
  }
  if (action === 'config') {
    state.configPatch = raw ? JSON.parse(raw) : null;
    res.end(JSON.stringify({
      autoRejectCalls: state.configPatch?.autoRejectCalls ?? false,
      linkPreview: state.configPatch?.linkPreview ?? true,
      maxReconnectAttempts: state.configPatch?.maxReconnectAttempts ?? 5,
    }));
    return;
  }
  res.end('{}');
});

before(async () => {
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${gateway.address().port}/api`;
  adminToken = issueToken();
});

after(async () => {
  await app.close();
  await new Promise((resolve) => gateway.close(resolve));
  db.close();
});

function openwaAccount(name, sessionId) {
  const account = service.createAccount({
    name,
    provider: 'openwa',
    config: { baseUrl: base, apiKey: 'fixture-key', sessionId },
  });
  sessions.set(sessionId, { status: 'ready', hits: [] });
  return account;
}

test('a slower, older status observation cannot overwrite a newer one', () => {
  const account = openwaAccount('stale-probe', 'sess-order');
  service.updateAccountConfig(account.id, {}, 'ready', 2_000);
  // A probe that started at t=1s answers after the webhook wrote "ready".
  service.updateAccountConfig(account.id, {}, 'qr_ready', 1_000);
  assert.equal(service.listAccounts().find((a) => a.id === account.id).status, 'ready');
  // A genuinely newer observation still applies.
  service.updateAccountConfig(account.id, {}, 'qr_ready', 3_000);
  assert.equal(service.listAccounts().find((a) => a.id === account.id).status, 'qr_ready');
});

test('connecting an already linked account never restarts the engine', async () => {
  const account = openwaAccount('already-linked', 'sess-ready');
  const state = sessions.get('sess-ready');
  const result = await service.connectAccount(account.id);
  assert.equal(result.status, 'ready');
  assert.equal(result.sessionId, 'sess-ready');
  assert.equal(state.hits.filter((h) => h.action === 'start-count').length, 0);
});

test('QR polling on a starting session reads the code without restarting it', async () => {
  const account = openwaAccount('scanning', 'sess-qr');
  const state = sessions.get('sess-qr');
  state.status = 'qr_ready';
  const first = await service.accountQr(account.id);
  assert.equal(first.status, 'qr_ready');
  assert.match(String(first.qrCode), /^data:image\/png/);
  const second = await service.accountQr(account.id);
  assert.equal(second.status, 'qr_ready');
  assert.equal(state.hits.filter((h) => h.action === 'start-count').length, 0);
});

test('diagnostics reports the live gateway state without echoing the API key', async () => {
  const account = openwaAccount('diagnose', 'sess-diag');
  const response = await app.inject({
    method: 'GET',
    url: `/api/accounts/${account.id}/diagnostics`,
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.account.id, account.id);
  assert.equal(body.gateway.liveStatus, 'ready');
  assert.equal(body.account.apiKeyPresent, true);
  assert.ok(!JSON.stringify(body).includes('fixture-key'), 'the API key must never be echoed');
  assert.ok(Array.isArray(body.webhooks));
});

test('an inbound delivery repairs a stale offline status', async () => {
  const account = openwaAccount('webhook-heal', 'sess-hook');
  getDb().prepare('UPDATE accounts SET status = ? WHERE id = ?').run('disconnected', account.id);
  const response = await app.inject({
    method: 'POST',
    url: `/api/webhooks/openwa/${account.id}?secret=${encodeURIComponent(String(process.env.WEBHOOK_SECRET))}`,
    payload: {
      event: 'message.received',
      data: { id: 'wa-heal-1', chatId: '15550001111@c.us', body: 'still alive', type: 'text' },
    },
  });
  assert.equal(response.statusCode, 200);
  for (let i = 0; i < 100; i += 1) {
    if (getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status === 'ready') break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'ready');
});

test('the status monitor reconciles without any client read', async () => {
  const account = openwaAccount('monitor', 'sess-monitor');
  getDb().prepare('UPDATE accounts SET status = ? WHERE id = ?').run('disconnected', account.id);
  const stopMonitor = service.startAccountStatusMonitor(40);
  try {
    for (let i = 0; i < 150; i += 1) {
      if (getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status === 'ready') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    // A leaked 40 ms monitor would keep probing every account for the rest of
    // the file and make the status assertions below race it.
    stopMonitor();
  }
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'ready');
});

test('a transient gateway error never writes a fake status', async () => {
  const account = openwaAccount('flaky', 'sess-flaky');
  getDb().prepare('UPDATE accounts SET status = ? WHERE id = ?').run('ready', account.id);
  sessions.get('sess-flaky').failStatus = true;
  await assert.rejects(() => service.refreshAccountStatus(account.id));
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'ready');
  // Even a caller that passes the transport token explicitly cannot store it.
  service.updateAccountConfig(account.id, {}, 'error', Date.now() + 10);
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'ready');
});

test('a QR poll during a gateway error does not restart the session', async () => {
  const account = openwaAccount('qr-flaky', 'sess-qr-flaky');
  const state = sessions.get('sess-qr-flaky');
  state.failStatus = true;
  const result = await service.accountQr(account.id);
  assert.equal(result.status, 'connecting');
  assert.equal(state.hits.filter((hit) => hit.action === 'start-count').length, 0);
});

test('an offline session with a linked phone is restarted automatically', async () => {
  const account = openwaAccount('auto-recover', 'sess-rec');
  const state = sessions.get('sess-rec');
  state.status = 'qr_ready';
  state.phone = '15550001234';
  state.startRecovers = true;
  service.updateAccountConfig(account.id, {}, 'ready', Date.now() - 1000);
  await service.recoverOfflineAccount(account.id);
  const starts = () => state.hits.filter((hit) => hit.action === 'start-count').length;
  assert.equal(starts(), 1, 'the engine must be restarted once');
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'ready');
  // A second pass inside the backoff window must not restart it again.
  state.status = 'qr_ready';
  await service.recoverOfflineAccount(account.id);
  assert.equal(starts(), 1, 'the 2 minute backoff must hold');
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'initializing');
});

test('a session that is already initializing is not restarted', async () => {
  const account = openwaAccount('initializing', 'sess-init');
  const state = sessions.get('sess-init');
  state.status = 'initializing';
  state.phone = '15550001234';
  service.updateAccountConfig(account.id, {}, 'ready', Date.now() - 1000);
  await service.recoverOfflineAccount(account.id);
  assert.equal(state.hits.filter((hit) => hit.action === 'start-count').length, 0, 'a starting engine must be left alone');
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'initializing');
});

test('a session that was never linked is left for the operator to scan', async () => {
  const account = openwaAccount('needs-scan', 'sess-scan');
  const state = sessions.get('sess-scan');
  state.status = 'qr_ready';
  state.phone = null;
  state.connectedAt = null;
  service.updateAccountConfig(account.id, {}, 'disconnected', Date.now());
  await service.recoverOfflineAccount(account.id);
  assert.equal(state.hits.filter((hit) => hit.action === 'start-count').length, 0);
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'qr_ready');
});

function insertOutbound(convId, accountId, waId, status = 'sent') {
  getDb().prepare(
    'INSERT INTO messages (id, conversation_id, account_id, wa_message_id, wa_chat_id, direction, type, text, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  ).run('msg-' + waId, convId, accountId, waId, '15550002222@c.us', 'out', 'text', 'sent text', status, Date.now());
}

async function webhook(accountId, event, data, sessionId) {
  return app.inject({
    method: 'POST',
    url: `/api/webhooks/openwa/${accountId}?secret=${encodeURIComponent(String(process.env.WEBHOOK_SECRET))}`,
    payload: sessionId ? { event, data, sessionId } : { event, data },
  });
}

const statusOf = (id) => getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(id).status;

test('a brief socket drop is shown as 连接中, not 离线', async () => {
  const account = openwaAccount('blip', 'sess-blip');
  service.applyAccountStatus(account.id, 'connected');
  assert.equal(statusOf(account.id), 'connected');
  const dropped = await webhook(account.id, 'session.disconnected', { sessionId: 'sess-blip' });
  assert.equal(dropped.statusCode, 200);
  assert.equal(statusOf(account.id), 'initializing', 'a single close must not paint 离线');
  await webhook(account.id, 'session.authenticated', { sessionId: 'sess-blip' });
  assert.equal(statusOf(account.id), 'connected');
});

test('a drop that persists past the grace window becomes 离线', async () => {
  const account = openwaAccount('long-drop', 'sess-longdrop');
  service.applyAccountStatus(account.id, 'connected');
  process.env.ACCOUNT_OFFLINE_GRACE_MS = '40';
  try {
    await webhook(account.id, 'session.disconnected', { sessionId: 'sess-longdrop' });
    assert.equal(statusOf(account.id), 'initializing');
    await new Promise((resolve) => setTimeout(resolve, 60));
    await webhook(account.id, 'session.disconnected', { sessionId: 'sess-longdrop' });
    assert.equal(statusOf(account.id), 'disconnected');
  } finally {
    delete process.env.ACCOUNT_OFFLINE_GRACE_MS;
  }
});

test('after an explicit unlink the next QR shows 等待扫码 immediately', async () => {
  const account = openwaAccount('relink', 'sess-relink');
  service.applyAccountStatus(account.id, 'connected');
  // The operator unlinks the device: history is forgotten, status disconnected.
  service.resetAccountStatusHistory(account.id);
  service.updateAccountConfig(account.id, {}, 'disconnected');
  await webhook(account.id, 'session.status', { status: 'qr_ready', sessionId: 'sess-relink' });
  assert.equal(statusOf(account.id), 'qr_ready', 'a fresh scan is not smoothed into 连接中');
});
test('status deliveries from a replaced engine are ignored', async () => {
  const account = openwaAccount('stale-engine', 'sess-current');
  service.applyAccountStatus(account.id, 'connected');
  const stale = await webhook(account.id, 'session.disconnected', { sessionId: 'sess-old' }, 'sess-old');
  assert.equal(stale.statusCode, 200);
  assert.equal(statusOf(account.id), 'connected', 'an old session must not repaint the account');
  // The current engine still writes normally.
  await webhook(account.id, 'session.disconnected', { sessionId: 'sess-current' }, 'sess-current');
  assert.equal(statusOf(account.id), 'initializing');
});

test('recovery leaves a fresh blip alone but restarts a long outage', async () => {
  const account = openwaAccount('recovery-gate', 'sess-gate');
  sessions.get('sess-gate').status = 'disconnected';
  sessions.get('sess-gate').phone = '15550001111';
  service.applyAccountStatus(account.id, 'connected');
  service.applyAccountStatus(account.id, 'disconnected');
  await service.recoverOfflineAccount(account.id);
  assert.equal(
    sessions.get('sess-gate').hits.filter((hit) => hit.action === 'start-count').length,
    0,
    'a drop younger than a minute must not restart the engine',
  );
  process.env.ACCOUNT_RECOVERY_MIN_OFFLINE_MS = '0';
  try {
    await service.recoverOfflineAccount(account.id);
  } finally {
    delete process.env.ACCOUNT_RECOVERY_MIN_OFFLINE_MS;
  }
  assert.ok(
    sessions.get('sess-gate').hits.some((hit) => hit.action === 'start-count'),
    'a sustained outage is still recovered',
  );
});
test('a file we sent is served from local cache, never from the gateway', async () => {
  const account = openwaAccount('sent-media', 'sess-sentmedia');
  const conv = service.ensureConversation(account.id, '15550002222@c.us', 'Sent media contact');
  const bytes = Buffer.from('%PDF-1.4\nfixture quote bytes', 'utf8');
  const sent = await service.sendMediaMessage(account.id, conv.id, {
    buffer: bytes,
    mimetype: 'application/pdf',
    filename: '报价单.pdf',
  });
  assert.equal(sent.type, 'document');
  assert.equal(sent.filename, '报价单.pdf');
  const state = sessions.get('sess-sentmedia');
  const before = state.hits.length;
  const media = await service.getMessageMedia(sent.id);
  assert.equal(media.status, 200);
  assert.equal(media.detail, 'cache', 'the uploaded bytes are reused');
  assert.match(media.contentType, /application\/pdf/);
  assert.deepEqual(Buffer.from(media.bytes), bytes);
  assert.equal(state.hits.length, before, 'opening our own file must not hit the gateway');
});
test('chat.update mirrors a mute/archive made on the phone', async () => {
  const account = openwaAccount('chat-update', 'sess-chatupdate');
  const conv = service.ensureConversation(account.id, '15550002222@c.us', 'Chat update contact');
  const muted = await webhook(account.id, 'chat.update', { sessionId: 'sess-chatupdate', chatId: '15550002222@c.us', muted: true, archived: false, changedAt: Date.now() });
  assert.equal(muted.statusCode, 200);
  assert.equal(service.conversationDto(conv.id).muted, true);
  await webhook(account.id, 'chat.update', { sessionId: 'sess-chatupdate', chatId: '15550002222@c.us', muted: false, archived: true, changedAt: Date.now() });
  assert.equal(service.conversationDto(conv.id).muted, false);
  assert.equal(service.conversationDto(conv.id).archived, true);
});

test('chat.update also understands muteEndTime and isArchived', async () => {
  const account = openwaAccount('chat-update-variants', 'sess-chatvariants');
  const conv = service.ensureConversation(account.id, '15550003333@c.us', 'Variant contact');
  await webhook(account.id, 'chat.update', { sessionId: 'sess-chatvariants', chatId: '15550003333@c.us', muteEndTime: Date.now() + 3600_000, isArchived: true });
  assert.equal(service.conversationDto(conv.id).muted, true);
  assert.equal(service.conversationDto(conv.id).archived, true);
  await webhook(account.id, 'chat.update', { sessionId: 'sess-chatvariants', chatId: '15550003333@c.us', muteEndTime: 0, isArchived: false });
  assert.equal(service.conversationDto(conv.id).muted, false);
  assert.equal(service.conversationDto(conv.id).archived, false);
});

test('a 1:1 message.receipt advances the tick; group receipts do not', async () => {
  const account = openwaAccount('receipts', 'sess-receipts');
  const dm = service.ensureConversation(account.id, '15550002222@c.us', 'Receipt contact');
  insertOutbound(dm.id, account.id, 'wam-dm-1', 'sent');
  const first = await webhook(account.id, 'message.receipt', { messageId: 'wam-dm-1', chatId: '15550002222@c.us', participant: '15550002222@c.us', status: 'read' });
  assert.equal(first.statusCode, 200);
  const dmRow = getDb().prepare('SELECT status FROM messages WHERE wa_message_id = ?').get('wam-dm-1').status;
  assert.equal(dmRow, 'read');
  const group = service.ensureConversation(account.id, '120363000000000001@g.us', 'Receipt group', true);
  insertOutbound(group.id, account.id, 'wam-group-1', 'sent');
  await webhook(account.id, 'message.receipt', { messageId: 'wam-group-1', chatId: '120363000000000001@g.us', participant: '15550002222@c.us', status: 'read' });
  const groupRow = getDb().prepare('SELECT status FROM messages WHERE wa_message_id = ?').get('wam-group-1').status;
  assert.equal(groupRow, 'sent', 'group ticks follow the aggregate ack only');
});

test('restoring sync jobs clears a stale running status', async () => {
  const account = openwaAccount('sync-restore', 'sess-syncrestore');
  const conv = service.ensureConversation(account.id, '15550002222@c.us', 'Sync restore contact');
  getDb().prepare('UPDATE conversations SET sync_status = ? WHERE id = ?').run('running', conv.id);
  getDb().prepare('INSERT INTO sync_jobs (conversation_id, payload, updated_at) VALUES (?,?,?) ON CONFLICT(conversation_id) DO UPDATE SET payload = excluded.payload').run(
    conv.id,
    JSON.stringify({ conversationId: conv.id, status: 'running', total: 0, fetched: 0, inserted: 0, startedAt: Date.now() }),
    Date.now(),
  );
  service.restoreSyncJobs();
  assert.equal(getDb().prepare('SELECT sync_status FROM conversations WHERE id = ?').get(conv.id).sync_status, 'error');
  assert.equal(service.getSyncJob(conv.id)?.status, 'error');
});

test('force-kill restarts the engine through the gateway', async () => {
  const account = openwaAccount('force-kill', 'sess-forcekill');
  const response = await app.inject({
    method: 'POST',
    url: `/api/accounts/${account.id}/force-kill`,
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(response.statusCode, 200);
  const state = sessions.get('sess-forcekill');
  assert.ok(state.hits.some((hit) => hit.action === 'force-kill'), 'the gateway was asked to kill the engine');
  let started = false;
  for (let i = 0; i < 100; i += 1) {
    started = state.hits.some((hit) => hit.action === 'start-count');
    if (started) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(started, 'the engine is started again');
});

test('media sent as a reply keeps the quote', async () => {
  const account = openwaAccount('media-reply', 'sess-mediareply');
  const conv = service.ensureConversation(account.id, '15550002222@c.us', 'Media reply contact');
  const original = service.ingest(account.id, { waChatId: '15550002222@c.us', waMessageId: 'wam-media-original', text: 'Original media question', type: 'text', timestamp: 1700000000000 }, { silent: true, translate: false });
  const sent = await service.sendMediaMessage(account.id, conv.id, {
    buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    mimetype: 'image/jpeg',
    filename: 'photo.jpg',
    replyToWaId: original.waMessageId,
  });
  assert.equal(sent.replyTo.waMessageId, original.waMessageId);
  assert.match(sent.replyTo.text, /Original media question/);
});
test('a staff list read also self-heals a stale stored status', async () => {
  const account = openwaAccount('staff-owned', 'sess-heal');
  getDb().prepare('UPDATE accounts SET status = ? WHERE id = ?').run('qr_ready', account.id);
  getDb()
    .prepare('INSERT INTO staff_users (id, label, login_key, account_id, created_at) VALUES (?,?,?,?,?)')
    .run('staff-heal', '员工 A', 'key-heal', account.id, Date.now());
  const staffToken = issueTokenFor('staff', account.id, 'staff-heal');
  const response = await app.inject({
    method: 'GET',
    url: '/api/accounts',
    headers: { authorization: `Bearer ${staffToken}` },
  });
  assert.equal(response.statusCode, 200);
  // The probe is throttled and fire-and-forget; wait for the write.
  for (let i = 0; i < 100; i += 1) {
    const status = getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status;
    if (status === 'ready') break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(account.id).status, 'ready');
});

const webhookPost = (accountId, payload) =>
  app.inject({
    method: 'POST',
    url: `/api/webhooks/openwa/${accountId}?secret=${encodeURIComponent(String(process.env.WEBHOOK_SECRET))}`,
    payload,
  });

test('group reactions keep one entry per sender instead of overwriting each other', async () => {
  const account = openwaAccount('group-reactions', 'sess-group-react');
  const chatId = '120363000000000009@g.us';
  const waId = 'wa-group-react-1';
  let response = await webhookPost(account.id, {
    event: 'message.received',
    data: { id: waId, chatId, body: 'group hello', type: 'text', author: '111@c.us', pushName: 'Alice' },
  });
  assert.equal(response.statusCode, 200);
  const readRow = () =>
    getDb().prepare('SELECT reaction, reactions_json FROM messages WHERE wa_message_id = ?').get(waId);

  response = await webhookPost(account.id, {
    event: 'message.reaction',
    data: { messageId: waId, chatId, reaction: '👍', senderId: '111@c.us' },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(readRow().reactions_json), { '111@c.us': '👍' });

  // A second member reacts: the first one must survive.
  response = await webhookPost(account.id, {
    event: 'message.reaction',
    data: { messageId: waId, chatId, reaction: '❤️', senderId: '222@c.us' },
  });
  assert.equal(response.statusCode, 200);
  let row = readRow();
  assert.deepEqual(JSON.parse(row.reactions_json), { '111@c.us': '👍', '222@c.us': '❤️' });
  assert.equal(row.reaction, '👍❤️');

  // Removing one member's reaction leaves the other's in place.
  response = await webhookPost(account.id, {
    event: 'message.reaction',
    data: { messageId: waId, chatId, reaction: '', senderId: '111@c.us' },
  });
  assert.equal(response.statusCode, 200);
  row = readRow();
  assert.deepEqual(JSON.parse(row.reactions_json), { '222@c.us': '❤️' });
  assert.equal(row.reaction, '❤️');

  // A post-apply snapshot replaces the map wholesale.
  response = await webhookPost(account.id, {
    event: 'message.reaction',
    data: { messageId: waId, chatId, reaction: '😂', senderId: '333@c.us', reactions: { '222@c.us': '❤️', '333@c.us': '😂' } },
  });
  assert.equal(response.statusCode, 200);
  row = readRow();
  assert.deepEqual(JSON.parse(row.reactions_json), { '222@c.us': '❤️', '333@c.us': '😂' });

  // Our own local reaction survives a snapshot that does not mention us:
  // previously the wholesale replace deleted 'me' and the chip disappeared
  // whenever somebody else reacted.
  getDb()
    .prepare('UPDATE messages SET reactions_json = ? WHERE wa_message_id = ?')
    .run(JSON.stringify({ '222@c.us': '❤️', me: '🔥' }), waId);
  await webhookPost(account.id, {
    event: 'message.reaction',
    data: { messageId: waId, chatId, reactions: { '222@c.us': '❤️' } },
  });
  row = readRow();
  assert.deepEqual(JSON.parse(row.reactions_json), { '222@c.us': '❤️', me: '🔥' });

  // If the snapshot already carries the same emoji (our reaction echoed under
  // our own jid), 'me' is not duplicated.
  await webhookPost(account.id, {
    event: 'message.reaction',
    data: { messageId: waId, chatId, reactions: { '222@c.us': '❤️', '999@c.us': '🔥' } },
  });
  row = readRow();
  assert.deepEqual(JSON.parse(row.reactions_json), { '222@c.us': '❤️', '999@c.us': '🔥' });
});

test('1:1 reactions from the customer and our own account coexist', async () => {
  const account = openwaAccount('direct-reactions', 'sess-direct-react');
  const chatId = '15550003333@c.us';
  const waId = 'wa-direct-react-1';
  let response = await webhookPost(account.id, {
    event: 'message.received',
    data: { id: waId, chatId, body: 'hello direct', type: 'text' },
  });
  assert.equal(response.statusCode, 200);
  const readMsg = () =>
    getDb().prepare('SELECT id, conversation_id FROM messages WHERE wa_message_id = ?').get(waId);
  const msg = readMsg();
  const conv = getDb().prepare('SELECT id, contact_id FROM conversations WHERE id = ?').get(msg.conversation_id);
  const contactRow = getDb().prepare('SELECT wa_id FROM contacts WHERE id = ?').get(conv.contact_id);
  const customerId = String(contactRow.wa_id);

  await webhookPost(account.id, {
    event: 'message.reaction',
    data: { messageId: waId, chatId, reaction: '👍', senderId: customerId },
  });
  // Our own linked account (a different jid) reacts as well.
  await webhookPost(account.id, {
    event: 'message.reaction',
    data: { messageId: waId, chatId, reaction: '🔥', senderId: '99999999999@c.us' },
  });
  const row = getDb().prepare('SELECT reaction, reactions_json FROM messages WHERE id = ?').get(msg.id);
  const map = JSON.parse(row.reactions_json);
  assert.equal(map[customerId], '👍');
  assert.equal(map.me, '🔥');
  assert.equal(row.reaction, '👍🔥');
});

test('per-member receipts persist: one member delivered, another read', async () => {
  const account = openwaAccount('group-receipts', 'sess-group-receipts');
  const chatId = '120363000000000011@g.us';
  const waId = 'wa-group-receipt-1';
  let response = await webhookPost(account.id, {
    event: 'message.received',
    data: { id: waId, chatId, body: 'group receipt', type: 'text', author: '111@c.us', pushName: 'Alice' },
  });
  assert.equal(response.statusCode, 200);
  await webhookPost(account.id, {
    event: 'message.receipt',
    data: { messageId: waId, chatId, participant: '111@c.us', status: 'delivered' },
  });
  await webhookPost(account.id, {
    event: 'message.receipt',
    data: { messageId: waId, chatId, participant: '222@c.us', status: 'read' },
  });
  // A late "delivered" for someone already read must not downgrade them.
  await webhookPost(account.id, {
    event: 'message.receipt',
    data: { messageId: waId, chatId, participant: '222@c.us', status: 'delivered' },
  });
  const row = getDb().prepare('SELECT id FROM messages WHERE wa_message_id = ?').get(waId);
  response = await app.inject({
    method: 'GET',
    url: `/api/messages/${row.id}/receipts`,
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(response.statusCode, 200, response.body);
  const body = JSON.parse(response.body);
  const statuses = Object.fromEntries(body.members.map((m) => [m.participant, m.status]));
  assert.deepEqual(statuses, {
    '111@c.us': 'delivered',
    '222@c.us': 'read',
    '333@c.us': 'delivered',
    '444@c.us': 'read',
    '555@c.us': 'played',
  });
  assert.equal(body.receipts.deliveryRemaining, 1, 'gateway remaining counts pass through');
});

test('diagnostics lists gateway sessions, webhooks and the transcoder state', async () => {
  const account = openwaAccount('ops-diag', 'sess-ops');
  sessions.get('sess-ops').webhooks = [{ id: 'hook-1', url: 'http://127.0.0.1:1/hook', events: ['message.received'] }];
  sessions.set('sess-orphan', { status: 'disconnected', hits: [], name: 'leftover' });
  const response = await app.inject({
    method: 'GET',
    url: `/api/accounts/${account.id}/diagnostics`,
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.ok(body.gatewaySessions.some((item) => item.id === 'sess-ops' && item.current === true));
  assert.ok(body.gatewaySessions.some((item) => item.id === 'sess-orphan' && item.current === false));
  assert.equal(body.mediaConversion.available, true);
  assert.equal(body.webhooks[0].id, 'hook-1');
  assert.equal(body.gatewayHealth.status, 'ok');
  assert.equal(body.gatewayStats.sessions, 2);
  assert.equal(body.sessionConfig.maxReconnectAttempts, 5);
});

test('session config knobs are writable and only the documented fields are forwarded', async () => {
  const account = openwaAccount('ops-config', 'sess-config');
  sessions.set('sess-config', { status: 'ready', hits: [] });
  let response = await app.inject({
    method: 'PATCH',
    url: `/api/accounts/${account.id}/session-config`,
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { autoRejectCalls: true, linkPreview: false, maxReconnectAttempts: 7, danger: 'ignored' },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(sessions.get('sess-config').configPatch, {
    autoRejectCalls: true,
    linkPreview: false,
    maxReconnectAttempts: 7,
  });
  response = await app.inject({
    method: 'PATCH',
    url: `/api/accounts/${account.id}/session-config`,
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { maxReconnectAttempts: 999 },
  });
  assert.equal(response.statusCode, 400);
  assert.match(JSON.parse(response.body).error, /0–100/);
});

test('orphan gateway sessions can be deleted, the account session cannot', async () => {
  const account = openwaAccount('ops-cleanup', 'sess-live');
  sessions.set('sess-gone', { status: 'disconnected', hits: [] });
  let response = await app.inject({
    method: 'DELETE',
    url: `/api/accounts/${account.id}/gateway-sessions/sess-live`,
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.ok(response.statusCode >= 400, 'the live session is refused');
  assert.match(JSON.parse(response.body).error, /不能删除当前账号正在使用的会话/);
  assert.ok(sessions.has('sess-live'));
  response = await app.inject({
    method: 'DELETE',
    url: `/api/accounts/${account.id}/gateway-sessions/sess-gone`,
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(sessions.has('sess-gone'), false);
});

test('stopping a session keeps the pairing and marks the account offline', async () => {
  const account = openwaAccount('ops-stop', 'sess-stop');
  service.updateAccountConfig(account.id, {}, 'ready', Date.now());
  const response = await app.inject({
    method: 'POST',
    url: `/api/accounts/${account.id}/stop`,
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(sessions.get('sess-stop').status, 'disconnected');
  assert.equal(service.listAccounts().find((a) => a.id === account.id).status, 'disconnected');
  // Still paired on the gateway: no QR scan needed to start it again.
  assert.ok(sessions.has('sess-stop'));
});

test('webhook test/delete and dead-letter redrive reach the gateway', async () => {
  const account = openwaAccount('ops-hooks', 'sess-hooks');
  const state = sessions.get('sess-hooks');
  state.webhooks = [{ id: 'hook-9', url: 'http://127.0.0.1:1/hook', events: ['message.received'] }];
  gatewayState.deliveryFailures = [{
    id: 'fail-9', webhookId: 'hook-9', sessionId: 'sess-hooks', event: 'message.received',
    attempts: 3, lastStatusCode: 502, lastError: 'HTTP 502', replayable: true,
    createdAt: '2026-12-15T00:00:00.000Z',
  }];
  const authed = { authorization: `Bearer ${adminToken}` };
  let response = await app.inject({ method: 'POST', url: `/api/accounts/${account.id}/webhooks/hook-9/test`, headers: authed });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { success: true, statusCode: 200 });
  response = await app.inject({ method: 'GET', url: `/api/accounts/${account.id}/webhook-failures`, headers: authed });
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body)[0].event, 'message.received');
  response = await app.inject({ method: 'POST', url: `/api/accounts/${account.id}/webhook-failures/redrive`, headers: authed });
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).delivered, 1);
  response = await app.inject({ method: 'DELETE', url: `/api/accounts/${account.id}/webhooks/hook-9`, headers: authed });
  assert.equal(response.statusCode, 200);
  assert.equal(state.webhooks.length, 0);
});

test('the catalog pages through every product and detail is a direct lookup', async () => {
  const account = openwaAccount('catalog', 'sess-catalog');
  const products = await service.getCatalogProducts(account.id);
  assert.deepEqual(products.map((p) => p.id), ['PROD_1', 'PROD_2', 'PROD_3']);
  const catalog = await service.getCatalog(account.id);
  assert.equal(catalog.name, 'My Shop');
  await assert.rejects(service.getCatalog(account.id, '15550001111@c.us'), /只支持查看本账号的商品目录/);
  const response = await app.inject({
    method: 'GET',
    url: `/api/catalog/products/PROD_3?accountId=${account.id}`,
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(JSON.parse(response.body).id, 'PROD_3');
});

test('an album with fewer than 2 photos is refused before hitting the gateway', async () => {
  const { openWaProvider } = await import('../server/dist/providers/openwa.js');
  const account = openwaAccount('album', 'sess-album');
  const pa = service.toProviderAccount(getDb().prepare('SELECT * FROM accounts WHERE id = ?').get(account.id));
  await assert.rejects(
    openWaProvider.sendAlbum(pa, '15550001111@c.us', [{ base64: 'AA==', mimetype: 'image/jpeg' }]),
    /2–30/,
  );
  assert.equal(sessions.get('sess-album').hits.length, 0, 'nothing reached the gateway');
});

test('a revoked staff login can no longer read the avatar proxy', async () => {
  const account = openwaAccount('avatar-revoke', 'sess-avatar');
  getDb()
    .prepare('INSERT INTO staff_users (id, label, login_key, account_id, created_at) VALUES (?,?,?,?,?)')
    .run('staff-avatar', 'staff avatar', 'key-avatar', account.id, Date.now());
  const staffToken = issueTokenFor('staff', account.id, 'staff-avatar');
  const { ticket } = issueMediaTicket(staffToken);
  revokeStaffSessions(account.id, 'staff-avatar');
  // The invalid bearer keeps the app-level hook from injecting the admin token.
  const headers = { authorization: 'Bearer invalid' };
  const ticketed = await app.inject({
    method: 'GET',
    url: `/api/avatar?ticket=${encodeURIComponent(ticket)}&url=${encodeURIComponent('https://pps.whatsapp.net/v/t61/avatar.jpg')}`,
    headers,
  });
  assert.equal(ticketed.statusCode, 401, 'revoking the login kills its media ticket');
  const legacy = await app.inject({
    method: 'GET',
    url: `/api/avatar?token=${encodeURIComponent(staffToken)}&url=${encodeURIComponent('https://pps.whatsapp.net/v/t61/avatar.jpg')}`,
    headers,
  });
  assert.equal(legacy.statusCode, 401, 'the session token is no longer accepted from the URL');
});
