// Disposable SQLite + local media gateway only. MEDIA_TEST_SOURCE=1 permits
// source verification without rebuilding the shared server/dist during audits.
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { createServer } from 'node:http';
import { createCipheriv, createHash, createHmac, hkdfSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, utimesSync } from 'node:fs';
import path from 'node:path';

const temp = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(temp, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(temp, 'wa-media-performance-'));
process.env.OPENWA_DB_PATH = path.join(process.env.DATA_DIR, 'openwa-fixture.sqlite');
process.env.SEED_DEMO = '0';
process.env.OPENWA_READ_INTERVAL_MS = '0';
process.env.ACCESS_KEY = 'local-media-test';
process.env.TOKEN_SECRET = 'local-media-secret';
process.env.WEBHOOK_SECRET = 'local-media-webhook';

const stored = new DatabaseSync(process.env.OPENWA_DB_PATH);
stored.exec(`CREATE TABLE baileys_stored_messages (sessionId TEXT, waMessageId TEXT, serializedMessage TEXT, createdAt INTEGER);
  CREATE TABLE messages (sessionId TEXT, waMessageId TEXT, id TEXT);`);
const source = process.env.MEDIA_TEST_SOURCE === '1';
if (source) {
  const { register } = await import('../server/node_modules/tsx/dist/esm/api/index.mjs');
  register();
}
const moduleUrl = (name) => new URL(`../server/${source ? 'src' : 'dist'}/${name}.${source ? 'ts' : 'js'}`, import.meta.url);
const service = await import(moduleUrl('service'));
const { recoverOpenwaMedia } = await import(moduleUrl('openwa-media'));
const { openWaProvider } = await import(moduleUrl('providers/openwa'));
const { getDb } = await import(moduleUrl('db'));
const db = getDb();
const plain = Buffer.from('PK\x03\x04fixture-document-payload');
const mediaKey = Buffer.alloc(32, 7);
// Independent fixture generation follows WhatsApp's HMAC(iv || ciphertext).
const keyMaterial = Buffer.from(hkdfSync('sha256', mediaKey, Buffer.alloc(32), 'WhatsApp Document Keys', 112));
const iv = keyMaterial.subarray(0, 16);
const cipher = createCipheriv('aes-256-cbc', keyMaterial.subarray(16, 48), iv);
const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
const mac = createHmac('sha256', keyMaterial.subarray(48, 80)).update(iv).update(ciphertext).digest().subarray(0, 10);
const encrypted = Buffer.concat([ciphertext, mac]);
const saveStored = (sessionId, id, content) => stored.prepare('INSERT INTO baileys_stored_messages VALUES (?,?,?,?)').run(
  sessionId, id, JSON.stringify({ message: { documentMessage: { mimetype: 'application/zip', mediaKey, ...content } } }), Date.now(),
);

const hits = [];
const handlers = new Map();
const gateway = createServer(async (req, res) => {
  const parts = new URL(req.url, 'http://localhost').pathname.split('/').map(decodeURIComponent);
  const hit = { session: parts[2], chat: parts[4], id: parts[5] };
  hits.push(hit);
  const handler = handlers.get(hit.id);
  if (handler) return handler(req, res, hit);
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('missing');
});
await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${gateway.address().port}`;
const createAccount = (sessionId, gatewayUrl = baseUrl) => service.createAccount({
  name: sessionId, provider: 'openwa', config: { baseUrl: gatewayUrl, sessionId },
});
const account = createAccount('media-session');
const addMedia = (id, owner = account, chat = '15550001234@c.us') => service.ingest(owner.id, {
  waChatId: chat, waMessageId: id, type: 'document', filename: 'fixture.zip', mimetype: 'audio/ogg',
  text: 'fixture.zip', timestamp: Date.now(),
}, { translate: false });
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const sendBytes = (res, bytes = plain) => {
  res.writeHead(200, { 'Content-Type': 'audio/ogg' });
  res.end(bytes);
};
const withRecoveryFetch = async (fn) => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(new URL(url).hostname, 'mmg.whatsapp.net', 'test must never fetch a real CDN');
    return new Response(encrypted);
  };
  try { return await fn(); } finally { globalThis.fetch = original; }
};

test('recovery decrypts an authenticated WhatsApp media payload', async () => {
  saveStored('crypto', 'CRYPTO01', { url: 'https://mmg.whatsapp.net/fixture.enc' });
  const result = await withRecoveryFetch(() => recoverOpenwaMedia('crypto', ['CRYPTO01']));
  assert.ok(result, 'valid HMAC(iv || ciphertext) must decrypt');
  assert.deepEqual(result.bytes, plain);
});

test('recovery accepts base64 keys and directPath without a URL', async () => {
  saveStored('direct', 'DIRECT01', { directPath: '/fixture.enc', mediaKey: mediaKey.toString('base64') });
  const result = await withRecoveryFetch(() => recoverOpenwaMedia('direct', ['DIRECT01']));
  assert.ok(result, 'directPath-only protos must recover');
  assert.deepEqual(result.bytes, plain);
});

test('a failed recovery in one session does not poison the same message ID in another', async () => {
  assert.equal(await recoverOpenwaMedia('missing-session', ['SHARED01']), null);
  saveStored('healthy-session', 'SHARED01', { url: 'https://mmg.whatsapp.net/fixture.enc' });
  const result = await withRecoveryFetch(() => recoverOpenwaMedia('healthy-session', ['SHARED01']));
  assert.ok(result, 'negative cache must include the session');
  assert.deepEqual(result.bytes, plain);
});

test('recovery refuses tampered media and sender-controlled non-CDN targets', async () => {
  saveStored('tampered', 'TAMPER01', { url: 'https://mmg.whatsapp.net/fixture.enc' });
  saveStored('ssrf', 'TARGET01', { url: 'http://127.0.0.1/private' });
  const original = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => {
    fetched += 1;
    const corrupt = Buffer.from(encrypted);
    corrupt[0] ^= 1;
    return new Response(corrupt);
  };
  try {
    assert.equal(await recoverOpenwaMedia('tampered', ['TAMPER01']), null);
    assert.equal(await recoverOpenwaMedia('ssrf', ['TARGET01']), null);
    assert.equal(fetched, 1, 'non-CDN URL must be rejected before fetching');
  } finally { globalThis.fetch = original; }
});

test('concurrent readers share one transfer and sniff the document bytes', async () => {
  const m = addMedia('DEDUP01');
  handlers.set('DEDUP01', async (_req, res) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    sendBytes(res);
  });
  const results = await Promise.all(Array.from({ length: 6 }, () => service.getMessageMedia(m.id)));
  assert.ok(results.every((r) => r.status === 200 && r.contentType === 'application/zip'));
  assert.ok(results.every((r) => Buffer.from(r.bytes).equals(plain)));
  assert.equal(hits.filter((h) => h.id === 'DEDUP01').length, 1, 'one uncached row must trigger one transfer');
});

test('one unfinished transfer does not block a different visible message', async () => {
  const slow = addMedia('SLOW01');
  const fast = addMedia('FAST01');
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  handlers.set('SLOW01', (_req, res) => { release = () => sendBytes(res); entered(); });
  handlers.set('FAST01', (_req, res) => sendBytes(res));
  const slowRead = service.getMessageMedia(slow.id);
  await started;
  const fastRead = service.getMessageMedia(fast.id);
  let timer;
  try {
    const result = await Promise.race([fastRead, new Promise((resolve) => { timer = setTimeout(() => resolve(null), 700); })]);
    assert.ok(result, 'other media must finish while the first transfer is still open');
    assert.equal(result.status, 200);
  } finally {
    clearTimeout(timer);
    release();
    await Promise.all([slowRead, fastRead]);
  }
});

test('LID and group misses never probe invented phone or LID identities', async () => {
  for (const [id, chat] of [['LIDMISS01', '777777777@lid'], ['GROUPMISS01', '12345-6789@g.us']]) {
    const m = addMedia(id, account, chat);
    assert.equal((await service.getMessageMedia(m.id)).status, 404);
    assert.deepEqual(hits.filter((h) => h.id === id).map((h) => h.chat), [chat]);
  }
});

test('authentication failures stop candidate probing', async () => {
  const m = addMedia('AUTHMISS01');
  handlers.set('AUTHMISS01', (_req, res) => { res.writeHead(401); res.end('unauthorized'); });
  assert.equal((await service.getMessageMedia(m.id)).status, 401);
  assert.equal(hits.filter((h) => h.id === 'AUTHMISS01').length, 1);
});

test('local archived media works without a gateway ID or live session', async () => {
  const archived = createAccount('archived-session');
  const m = addMedia('ARCHIVE01', archived);
  const mediaDir = path.join(process.env.DATA_DIR, 'media-cache');
  mkdirSync(mediaDir, { recursive: true });
  writeFileSync(path.join(mediaDir, `${m.id}.bin`), plain);
  writeFileSync(path.join(mediaDir, `${m.id}.json`), JSON.stringify({ contentType: 'audio/ogg' }));
  db.prepare("UPDATE accounts SET archived = 1, config_json = '{}' WHERE id = ?").run(archived.id);
  db.prepare('UPDATE messages SET wa_message_id = NULL WHERE id = ?').run(m.id);
  const result = await service.getMessageMedia(m.id);
  assert.equal(result.status, 200);
  assert.equal(result.contentType, 'application/zip');
  assert.deepEqual(Buffer.from(result.bytes), plain);
});

test('a revoked message cannot serve a previously cached attachment', async () => {
  const m = addMedia('REVOKED01');
  handlers.set('REVOKED01', (_req, res) => sendBytes(res));
  assert.equal((await service.getMessageMedia(m.id)).status, 200);
  db.prepare("UPDATE messages SET type = 'revoked' WHERE id = ?").run(m.id);
  assert.equal((await service.getMessageMedia(m.id)).status, 404);
});

test('revocation during a transfer prevents serving or caching its late response', async () => {
  const m = addMedia('LATEREVOKE01');
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  handlers.set('LATEREVOKE01', (_req, res) => { release = () => sendBytes(res); entered(); });
  const download = service.getMessageMedia(m.id);
  await started;
  db.prepare("UPDATE messages SET type = 'revoked' WHERE id = ?").run(m.id);
  release();
  assert.equal((await download).status, 404);
  assert.equal(existsSync(path.join(process.env.DATA_DIR, 'media-cache', `${m.id}.bin`)), false);
});

test('archived backups never fetch missing attachments from a live session', async () => {
  const archived = createAccount('immutable-archive');
  const m = addMedia('ARCHIVEMISS01', archived);
  db.prepare('UPDATE accounts SET archived = 1 WHERE id = ?').run(archived.id);
  assert.equal((await service.getMessageMedia(m.id)).status, 404);
  assert.equal(hits.filter((h) => h.id === 'ARCHIVEMISS01').length, 0);
});

test('identical gateway message IDs in two accounts have independent disk caches', async () => {
  const a = createAccount('isolated-a');
  const b = createAccount('isolated-b');
  const ma = addMedia('ISOLATED01', a);
  const mb = addMedia('ISOLATED01', b);
  handlers.set('ISOLATED01', (_req, res, hit) => sendBytes(res, Buffer.from(`PK\x03\x04account=${hit.session}`)));
  const [ra, rb] = await Promise.all([service.getMessageMedia(ma.id), service.getMessageMedia(mb.id)]);
  assert.equal(Buffer.from(ra.bytes).toString(), 'PK\x03\x04account=isolated-a');
  assert.equal(Buffer.from(rb.bytes).toString(), 'PK\x03\x04account=isolated-b');
  assert.equal(Buffer.from((await service.getMessageMedia(ma.id)).bytes).toString(), 'PK\x03\x04account=isolated-a');
  assert.equal(hits.filter((h) => h.id === 'ISOLATED01').length, 2);
});

for (const status of [429, 503]) {
  test(`media ${status} retry respects Retry-After and keeps one chat identity`, async () => {
    const id = `RETRY${status}01`;
    const m = addMedia(id);
    const started = [];
    handlers.set(id, (_req, res) => {
      started.push(Date.now());
      if (started.length === 1) {
        res.writeHead(status, { 'Retry-After': '0.2' });
        res.end('slow down');
      } else sendBytes(res);
    });
    assert.equal((await service.getMessageMedia(m.id)).status, 200);
    assert.equal(started.length, 2);
    assert.ok(started[1] - started[0] >= 190);
    assert.equal(new Set(hits.filter((h) => h.id === id).map((h) => h.chat)).size, 1);
  });
}

test('a media 429 cooldown delays other queued transfers to the same gateway', async () => {
  const firstId = 'SHARED42901';
  const nextId = 'SHARED42902';
  const firstMessage = addMedia(firstId);
  const nextMessage = addMedia(nextId);
  const rejected = deferred();
  const starts = [];
  handlers.set(firstId, (_req, res) => {
    starts.push({ id: firstId, at: Date.now() });
    if (starts.filter((item) => item.id === firstId).length === 1) {
      res.writeHead(429, { 'Retry-After': '0.5' });
      res.end('slow down');
      rejected.resolve();
    } else sendBytes(res);
  });
  handlers.set(nextId, (_req, res) => {
    starts.push({ id: nextId, at: Date.now() });
    sendBytes(res);
  });

  const first = service.getMessageMedia(firstMessage.id);
  await rejected.promise;
  // Let the HTTP client observe the 429 and publish the shared cooldown.
  await new Promise((resolve) => setTimeout(resolve, 40));
  const next = service.getMessageMedia(nextMessage.id);
  const [firstResult, nextResult] = await Promise.all([first, next]);
  assert.equal(firstResult.status, 200);
  assert.equal(nextResult.status, 200);
  const initial = starts.find((item) => item.id === firstId);
  const subsequent = starts.find((item) => item.id === nextId);
  assert.ok(initial && subsequent);
  assert.ok(subsequent.at - initial.at >= 450, `other media bypassed Retry-After: ${JSON.stringify(starts)}`);
});

test('the provider times out a stalled transfer within the interactive media budget', async () => {
  const originalTimeout = AbortSignal.timeout;
  const requested = [];
  AbortSignal.timeout = (ms) => { requested.push(ms); return originalTimeout(25); };
  handlers.set('TIMEOUT01', () => {});
  try {
    const result = await openWaProvider.getMedia(service.toProviderAccount(service.accountRow(account.id)), '15550001234@c.us', 'TIMEOUT01');
    assert.equal(result.status, 504);
    assert.ok(requested.every((ms) => ms <= 30000), `interactive timeout must not be ${requested}`);
  } finally { AbortSignal.timeout = originalTimeout; }
});

after(async () => {
  gateway.closeAllConnections();
  await new Promise((resolve) => gateway.close(resolve));
  stored.close();
  db.close();
});

// Exercise the actual frontend loader with fetch doubles; React is not mounted.
// This verifies queue behavior independently of browser timing/layout.
test('abandoned inline media cannot keep the next chat behind two hung transfers', async () => {
  const { register } = await import('../server/node_modules/tsx/dist/esm/api/index.mjs');
  register();
  const originalStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => '', setItem() {}, removeItem() {} };
  const media = await import('../web/src/components/MediaInline.tsx');
  const originalFetch = globalThis.fetch;
  const started = [];
  const release = [];
  globalThis.fetch = async (url, options) => {
    started.push(String(url));
    if (String(url).includes('NEXTCHAT01')) return new Response(plain);
    return new Promise((resolve, reject) => {
      release.push(() => resolve(new Response(plain)));
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    });
  };
  const controllers = Array.from({ length: 5 }, () => new AbortController());
  const old = controllers.map((c, i) => media.fetchMediaBlob(`OLDCHAT0${i}`, { signal: c.signal }).catch(() => null));
  await new Promise((resolve) => setImmediate(resolve));
  controllers.forEach((c) => c.abort());
  const next = media.fetchMediaBlob('NEXTCHAT01');
  let timer;
  try {
    const result = await Promise.race([next, new Promise((resolve) => { timer = setTimeout(() => resolve(null), 500); })]);
    assert.ok(result, 'a new chat must not wait for abandoned requests');
    assert.equal(await result.blob.text(), plain.toString());
    assert.equal(started.filter((url) => /OLDCHAT0[234]/.test(url)).length, 0, 'aborted queued requests must not start');
  } finally {
    clearTimeout(timer);
    for (let i = 0; i < 8; i += 1) {
      release.splice(0).forEach((fn) => fn());
      await new Promise((resolve) => setImmediate(resolve));
    }
    await Promise.all([...old, next]);
    media.clearMediaCache();
    globalThis.fetch = originalFetch;
    globalThis.localStorage = originalStorage;
  }
});

test('a manual click runs ahead of queued automatic downloads', async () => {
  const media = await import('../web/src/components/MediaInline.tsx');
  const original = globalThis.fetch;
  const started = [];
  const releases = [];
  globalThis.fetch = async (url, options) => {
    started.push(String(url));
    if (String(url).includes('QUEUEBLOCK')) return new Promise((resolve, reject) => {
      releases.push(() => resolve(new Response(plain)));
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    });
    return new Response(plain);
  };
  const controllers = Array.from({ length: 4 }, () => new AbortController());
  const reads = ['QUEUEBLOCK1', 'QUEUEBLOCK2', 'AUTONEXT01', 'CLICKQUEUED01'].map((id, i) =>
    media.fetchMediaBlob(id, { signal: controllers[i].signal }).catch(() => null));
  const click = media.fetchMediaBlob('CLICKQUEUED01');
  let timer;
  try {
    const clicked = await Promise.race([click, new Promise((resolve) => { timer = setTimeout(() => resolve(null), 500); })]);
    assert.ok(clicked, 'a capped automatic queue must leave a slot for a manual click');
    assert.match(started[0], /CLICKQUEUED01/, 'the click runs ahead of unrelated queued automatic loads');
    assert.equal(started.filter((url) => url.includes('CLICKQUEUED01')).length, 1);
  } finally {
    clearTimeout(timer);
    controllers.forEach((c) => c.abort());
    releases.forEach((fn) => fn());
    await Promise.all([...reads, click]);
    media.clearMediaCache();
    globalThis.fetch = original;
  }
});

test('cancelling one inline reader preserves a download still needed by the viewer', async () => {
  const media = await import('../web/src/components/MediaInline.tsx');
  const original = globalThis.fetch;
  let finish;
  let signal;
  let count = 0;
  globalThis.fetch = async (_url, options) => {
    count += 1;
    signal = options.signal;
    return new Promise((resolve) => { finish = () => resolve(new Response(plain)); });
  };
  const controller = new AbortController();
  const inline = media.fetchMediaBlob('SHAREDVIEW01', { signal: controller.signal }).catch(() => null);
  const viewer = media.fetchMediaBlob('SHAREDVIEW01');
  try {
    controller.abort();
    assert.equal(signal.aborted, false);
    finish();
    assert.equal(await (await viewer).blob.text(), plain.toString());
    assert.equal(count, 1);
    assert.equal(await inline, null);
  } finally {
    finish();
    await Promise.all([inline, viewer]);
    media.clearMediaCache();
    globalThis.fetch = original;
  }
});

test('maintenance bounds the media cache by total size, evicting the oldest files', () => {
  const dir = path.join(process.env.DATA_DIR, 'media-cache');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const written = ['oldest', 'middle', 'newest'].map((name, i) => {
    const full = path.join(dir, `${name}.bin`);
    writeFileSync(full, Buffer.alloc(1000, i + 1));
    writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ contentType: 'image/png' }));
    // Recent mtimes: the 7-day orphan sweep must leave them to the size cap.
    utimesSync(full, new Date(now - (3 - i) * 1000), new Date(now - (3 - i) * 1000));
    return full;
  });
  process.env.MEDIA_CACHE_MAX_BYTES = '2500';
  try {
    service.runMaintenance();
  } finally {
    delete process.env.MEDIA_CACHE_MAX_BYTES;
  }
  assert.equal(existsSync(written[0]), false, 'the oldest file is evicted first');
  assert.equal(existsSync(path.join(dir, 'oldest.json')), false, 'its metadata goes with it');
  assert.equal(existsSync(written[1]), true);
  assert.equal(existsSync(written[2]), true);
});

test('media cache keeps the most recent chats, protecting outbound copies', () => {
  const account = createAccount('window-session');
  const recent = service.ensureConversation(account.id, '15550007001@c.us', 'Recent chat');
  const old = service.ensureConversation(account.id, '15550007002@c.us', 'Old chat');
  db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ?').run(Date.now() + 100_000, recent.id);
  db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ?').run(1000, old.id);
  const dir = path.join(process.env.DATA_DIR, 'media-cache');
  mkdirSync(dir, { recursive: true });
  const put = (id, conversation, direction = 'in') => {
    db.prepare(
      'INSERT INTO messages (id, conversation_id, account_id, direction, text, status, created_at) VALUES (?,?,?,?,?,?,?)',
    ).run(id, conversation.id, account.id, direction, 'x', 'read', Date.now());
    writeFileSync(path.join(dir, `${id}.bin`), Buffer.alloc(10, 1));
    writeFileSync(path.join(dir, `${id}.json`), '{}');
  };
  put('WINDOWRECENT', recent);
  put('WINDOWOLD', old);
  put('WINDOWOUT', old, 'out');
  process.env.RECENT_CHAT_CACHE_LIMIT = '1';
  try {
    service.runMaintenance();
  } finally {
    delete process.env.RECENT_CHAT_CACHE_LIMIT;
  }
  assert.equal(existsSync(path.join(dir, 'WINDOWRECENT.bin')), true, 'the most recent chat stays cached');
  assert.equal(existsSync(path.join(dir, 'WINDOWOLD.bin')), false, 'an older chat is evicted');
  assert.equal(existsSync(path.join(dir, 'WINDOWOLD.json')), false);
  assert.equal(existsSync(path.join(dir, 'WINDOWOUT.bin')), true, 'outbound media is the only copy of what we sent');
});

test('avatar cache keeps only pictures a contact still references', () => {
  const account = createAccount('avatar-prune');
  const conv = service.ensureConversation(account.id, '15550008001@c.us', 'Avatar chat');
  db.prepare('UPDATE contacts SET avatar = ? WHERE id = (SELECT contact_id FROM conversations WHERE id = ?)').run(
    'https://pps.whatsapp.net/v/t61/live.jpg?oe=rotating',
    conv.id,
  );
  const dir = path.join(process.env.DATA_DIR, 'avatar-cache');
  mkdirSync(dir, { recursive: true });
  const key = (url) => {
    const u = new URL(url);
    return createHash('sha256').update(`${u.hostname}${u.pathname}`).digest('hex');
  };
  const live = key('https://pps.whatsapp.net/v/t61/live.jpg?oe=rotating');
  const dead = key('https://pps.whatsapp.net/v/t61/dead.jpg');
  for (const k of [live, dead]) {
    writeFileSync(path.join(dir, `${k}.bin`), 'x');
    writeFileSync(path.join(dir, `${k}.json`), '{}');
  }
  service.runMaintenance();
  assert.equal(existsSync(path.join(dir, `${live}.bin`)), true, 'a referenced avatar stays');
  assert.equal(existsSync(path.join(dir, `${dead}.bin`)), false, 'an unreferenced avatar is removed');
  assert.equal(existsSync(path.join(dir, `${dead}.json`)), false);
});
