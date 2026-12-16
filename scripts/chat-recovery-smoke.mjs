// Isolated SQLite + local HTTP/WS/AI fixtures. Never use customer accounts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const temp = path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode');
const output = mkdtempSync(path.join(temp, 'wa-chat-0940-'));
const dataDir = path.join(output, 'data');
mkdirSync(dataDir);
let aiCalls = 0;
const gatewayCalls = [];
const groupId = '1203630000939@g.us';
const phone = '15550009390@c.us';
const privacy = '123456789012349@lid';
const gateway = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture');
  const parts = url.pathname.split('/').map(decodeURIComponent);
  gatewayCalls.push(url.pathname);
  if (url.pathname.endsWith('/chat/completions')) {
    let body = ''; for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    assert.doesNotMatch(input.messages[1].content, /\[语音\]|\[文件\]/);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: `本地译文 ${++aiCalls}` } }] }));
    return;
  }
  if (url.pathname.endsWith('/audio/transcriptions')) {
    for await (const chunk of req) { /* local fixture audio */ }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"text":"Please confirm the voice order"}');
    return;
  }
  const id = parts[5];
  let result = {};
  if (parts[4] === 'messages') result = { messages: [], total: 0 };
  else if (parts[4] === 'contacts' && id === 'profile-pictures') result = { pictures: {} };
  else if (parts[4] === 'contacts' && parts[6] === 'profile-picture') result = { url: null };
  else if (parts[4] === 'contacts' && !id) result = [];
  else if (parts[4] === 'contacts') result = { id };
  else if (parts[4] === 'chats') result = [];
  else if (parts[4] === 'groups' && parts[6] === 'picture') result = { url: null };
  else if (parts[4] === 'groups') result = { id, name: 'Recovery fixture group', participants: [{ id: phone, name: 'Known member' }, { id: privacy, name: 'Private member' }] };
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
});
await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
const gatewayBase = `http://127.0.0.1:${gateway.address().port}/api`;
Object.assign(process.env, { DATA_DIR: dataDir, SEED_DEMO: '0', OPENWA_DB_PATH: '', OPENWA_READ_INTERVAL_MS: '750' });
const service = await import(pathToFileURL(path.join(root, 'server/dist/service.js')));
const { getDb } = await import(pathToFileURL(path.join(root, 'server/dist/db.js')));
const db = getDb();
const account = service.createAccount({ name: 'Recovery fixture', provider: 'openwa', config: { baseUrl: gatewayBase, sessionId: 'recovery-fixture', apiKey: 'local-only' } });
service.updateAccountConfig(account.id, {}, 'connected');
service.setSetting(`dirSyncAt:${account.id}`, String(Date.now()));
const conv = service.ensureConversation(account.id, groupId, 'Recovery fixture group', true);
const second = service.ensureConversation(account.id, '15550009391@c.us', 'Second fixture');
// One row of history so the cursor check below has a predecessor to look after.
service.ingest(account.id, { waChatId: '15550009391@c.us', timestamp: Date.now() - 60_000, type: 'text', text: 'Second chat history', waMessageId: 'recovery-second-history' }, { silent: true, translate: false });
const source = (event) => service.ingest(account.id, { waChatId: groupId, isGroup: true, timestamp: Date.now(), senderId: phone, ...event }, { silent: true, translate: false });
const text = source({ type: 'text', text: 'Confirm the delivery address', waMessageId: 'recovery-text' });
const voice = source({ type: 'ptt', text: '[语音]', waMessageId: 'recovery-voice' });
const zip = source({ type: 'text', text: '[文件]', waMessageId: 'recovery-zip' });
db.prepare('INSERT INTO contacts (id,account_id,wa_id,name,avatar) VALUES (?,?,?,?,?)').run('recovery-known', account.id, phone.split('@')[0], 'Known member', 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="40" height="40"%3E%3Crect width="40" height="40" fill="%2300a884"/%3E%3C/svg%3E');
const cacheDir = path.join(dataDir, 'media-cache');
mkdirSync(cacheDir);
writeFileSync(path.join(cacheDir, `${voice.id}.bin`), Buffer.from('OggSfixture'));
writeFileSync(path.join(cacheDir, `${voice.id}.json`), JSON.stringify({ contentType: 'audio/ogg' }));
const zipBytes = Buffer.alloc(22); zipBytes.set([0x50, 0x4b, 5, 6]); // valid empty ZIP end-of-directory
writeFileSync(path.join(cacheDir, `${zip.id}.bin`), zipBytes);
writeFileSync(path.join(cacheDir, `${zip.id}.json`), JSON.stringify({ contentType: 'audio/ogg' }));
db.prepare('INSERT INTO ai_configs (id,name,url,api_key,model,temperature,system_prompt,is_default,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
  .run('recovery-ai', 'Local fixture AI', `${gatewayBase}/v1`, 'local-only', 'fixture-model', 0.2, 'Translate to ${to}', 1, 1);
db.close();
const listener = createServer();
await new Promise((r) => listener.listen(0, '127.0.0.1', r));
const port = listener.address().port;
await new Promise((r) => listener.close(r));
const child = spawn(process.execPath, ['dist/index.js'], { cwd: path.join(root, 'server'), env: { ...process.env,
  HOST: '127.0.0.1', PORT: String(port), PUBLIC_BASE_URL: '', ACCESS_KEY: 'recovery-key', TOKEN_SECRET: 'recovery-token-secret', WEBHOOK_SECRET: 'recovery-webhook-secret' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
child.stdout.on('data', (b) => { log += b; }); child.stderr.on('data', (b) => { log += b; });
let browser;
try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server startup timeout')), 10000);
    child.once('error', reject);
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Server exited ${code}`)); });
    child.stdout.on('data', (b) => { if (/Server listening/.test(String(b))) { clearTimeout(timer); resolve(); } });
  });
  const base = `http://127.0.0.1:${port}`;
  // The microphone recorder lives on this origin: microphone=() in the policy
  // silently denied getUserMedia without ever prompting.
  const home = await fetch(base);
// CORS is an explicit allow-list: the WebView origin is allowed, arbitrary
// websites are not reflected any more.
const evilCors = await fetch(`${base}/api/version`, { headers: { Origin: 'https://evil.example' } });
assert.equal(evilCors.headers.get('access-control-allow-origin'), null, 'unknown origins are not reflected');
const appCors = await fetch(`${base}/api/version`, { headers: { Origin: 'https://localhost' } });
assert.equal(appCors.headers.get('access-control-allow-origin'), 'https://localhost');
// Hashed assets may be cached forever (one fewer RTT per asset on every
// visit); index.html must never be cached or a deploy would pin old bundles.
const indexHtml = await (await fetch(base)).text();
const assetPath = (indexHtml.match(/\/assets\/[^"']+\.js/) ?? [])[0];
assert.ok(assetPath, 'index.html references a hashed asset');
const asset = await fetch(base + assetPath, { headers: { 'Accept-Encoding': 'br' } });
assert.match(String(asset.headers.get('cache-control') ?? ''), /immutable/, 'hashed assets are immutable');
assert.equal(asset.headers.get('content-encoding'), 'br', 'precompressed brotli is served');
const indexRes = await fetch(base);
assert.match(String(indexRes.headers.get('cache-control') ?? ''), /no-store/, 'index.html is never cached');
  assert.match(String(home.headers.get('permissions-policy') ?? ''), /microphone=\(self\)/);
  assert.match(String(home.headers.get('content-security-policy') ?? ''), /script-src 'self' 'wasm-unsafe-eval'/, 'opus-recorder needs WebAssembly under CSP');
  assert.equal((await fetch(`${base}/api/conversations`)).status, 401);
  const login = await (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"key":"recovery-key"}' })).json();
  const headers = { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' };
  const json = async (route, init = {}) => {
    const res = await fetch(`${base}/api${route}`, { headers, ...init });
    const result = await res.json();
    assert.ok(res.ok, JSON.stringify(result));
    return result;
  };
  // The client cannot see protocol-level pings, so the server answers an
  // application ping. Without a pong a half-open socket looks healthy and every
  // update silently waits for the HTTP poll.
  const wsLib = createRequire(path.join(root, 'server/package.json'))('ws');
  const ticket = await json('/ws-ticket', { method: 'POST', body: '{}' });
  const realtime = new wsLib.WebSocket(`${base.replace(/^http/, 'ws')}/ws?ticket=${encodeURIComponent(ticket.ticket)}`);
  const frames = [];
  realtime.on('message', (data) => { try { frames.push(JSON.parse(String(data))); } catch { /* ignore */ } });
  await once(realtime, 'open');
  realtime.send(JSON.stringify({ type: 'ping' }));
  const pongDeadline = Date.now() + 4000;
  while (!frames.some((frame) => frame.type === 'pong') && Date.now() < pongDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(frames.some((frame) => frame.type === 'pong'), 'the realtime socket answers ping with pong');
  realtime.close();
  assert.match((await json('/version')).version, /^0\.9\.\d+$/);
  const first = await json(`/messages/${text.id}/translate`, { method: 'POST', body: '{}' });
  const count = aiCalls;
  assert.equal((await json(`/messages/${text.id}/translate`, { method: 'POST', body: '{}' })).translation, first.translation);
  assert.equal(aiCalls, count);
  assert.notEqual((await json(`/messages/${text.id}/translate`, { method: 'POST', body: '{"noCache":true}' })).translation, first.translation);
  const transcript = await json(`/messages/${voice.id}/transcribe`, { method: 'POST' });
  assert.equal(transcript.transcript, 'Please confirm the voice order');
  assert.equal(transcript.transcriptTranslation, null);
  assert.ok((await json(`/messages/${voice.id}/translate`, { method: 'POST', body: '{"noCache":true}' })).transcriptTranslation);
  const body = JSON.stringify({ event: 'message.received', data: { id: 'recovery-zip', chatId: groupId, type: 'file', fileName: 'photo.zip', mimetype: 'audio/ogg' } });
  const webhook = await fetch(`${base}/api/webhooks/openwa/${account.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-OpenWA-Signature': `sha256=${createHmac('sha256', 'recovery-webhook-secret').update(body).digest('hex')}` }, body });
  assert.equal(webhook.status, 200);
  const rows = await json(`/conversations/${conv.id}/messages?limit=200`);
  assert.equal(rows.find((m) => m.id === zip.id).filename, 'photo.zip');
  assert.equal(rows.find((m) => m.id === zip.id).type, 'document');
  // The open chat polls with an (created_at, id) cursor: it must return the
  // rows that arrived after the newest bubble, never the whole page every tick.
  // The extra message goes to the second chat so the group-chat UI steps below
  // see exactly the messages they always did.
  // The HTTP activity fallback establishes a cursor before the next message;
  // the poll after it must hand that message to the phone even without a socket.
  const activityBaseline = await json('/activity');
  assert.ok(Number.isInteger(activityBaseline.cursor?.row), 'activity poll starts with a cursor baseline');
  const cursorBody = JSON.stringify({ event: 'message.received', data: { id: 'recovery-cursor', chatId: '15550009391@c.us', type: 'text', text: 'Cursor new message', timestamp: Date.now() - 30_000 } });
  const cursorHook = await fetch(`${base}/api/webhooks/openwa/${account.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-OpenWA-Signature': `sha256=${createHmac('sha256', 'recovery-webhook-secret').update(cursorBody).digest('hex')}` }, body: cursorBody });
  assert.equal(cursorHook.status, 200);
  let all = [];
  for (let i = 0; i < 20; i += 1) {
    all = await json(`/conversations/${second.id}/messages?limit=200`);
    if (all.some((m) => m.waMessageId === 'recovery-cursor')) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const cursorIndex = all.findIndex((m) => m.waMessageId === 'recovery-cursor');
  assert.ok(cursorIndex > 0, 'the webhook row is ingested');
  const previous = all[cursorIndex - 1];
  const added = await json(`/conversations/${second.id}/messages?after=${previous.createdAt}&afterId=${encodeURIComponent(previous.id)}&limit=200`);
  assert.ok(added.some((m) => m.waMessageId === 'recovery-cursor'), 'the cursor returns the new row');
  assert.ok(added.length < all.length, 'the cursor returns a delta, not the whole page');
  const activityRows = await json(`/activity?after=${activityBaseline.cursor.row}&afterId=${encodeURIComponent(activityBaseline.cursor.id)}`);
  assert.ok(activityRows.messages.some((item) => item.message?.waMessageId === 'recovery-cursor'), 'the activity poll delivers the new inbound message');
  const downloaded = await fetch(`${base}/api/messages/${zip.id}/media`, { headers });
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers.get('content-type'), /application\/zip/);
  const started = performance.now();
  const details = await json(`/conversations/${conv.id}/details`);
  const firstDetailsMs = Math.round(performance.now() - started);
  assert.ok(firstDetailsMs < 1000);
  assert.equal(details.participants[0].name, 'Known member');
  const require = createRequire(import.meta.url);
  browser = await require(process.env.PUPPETEER_MODULE || 'puppeteer-core').launch({ executablePath: process.env.BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true, args: ['--no-sandbox'], defaultViewport: { width: 1280, height: 860 } });
  const page = await browser.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message)); page.setDefaultTimeout(10000);
  await page.evaluateOnNewDocument((token) => { localStorage.clear(); localStorage.setItem('wa_token', token); }, login.token);
  await page.goto(base, { waitUntil: 'networkidle0' });
  await page.click('.conv');
  await page.waitForSelector(`[data-mid="${zip.id}"] .file-card`);
  await page.waitForFunction(() => document.querySelector('.sender-line')?.textContent.includes('Known member'));
  await page.click(`[data-mid="${text.id}"] .msg-trans`);
  await page.waitForSelector(`[data-mid="${text.id}"] .bubble-trans`);
  await page.click(`[data-mid="${text.id}"] .msg-trans`);
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('重新翻译'));
  await page.click(`[data-mid="${voice.id}"] .msg-trans`);
  await page.waitForSelector(`[data-mid="${voice.id}"] .bubble-trans`);
  await page.click(`[data-mid="${zip.id}"] .file-card`);
  // The viewer opens immediately (spinner), then swaps in the file card once
  // the bytes are read; wait for the name instead of the container.
  await page.waitForFunction(() => /photo\.zip/.test(document.querySelector('.media-viewer-file')?.textContent ?? ''));
  assert.match(await page.$eval('.media-viewer-file', (el) => el.textContent), /photo\.zip/);
  assert.equal(await page.$('.media-viewer audio'), null);
  await page.screenshot({ path: path.join(output, 'desktop-zip-viewer.png') });
  await page.click('.media-viewer-close');
  await page.evaluate(() => [...document.querySelectorAll('.conv')].find((el) => el.textContent.replace(/\D/g, '').includes('15550009391')).click());
  await page.waitForFunction(() => document.querySelector('.chat-title')?.textContent.replace(/\D/g, '').includes('15550009391'));
  await page.evaluate(() => [...document.querySelectorAll('.conv')].find((el) => el.textContent.includes('Recovery fixture group')).click());
  await page.waitForSelector(`[data-mid="${zip.id}"] .file-card`);
  assert.equal(await page.$(`[data-mid="${zip.id}"] audio`), null);
  assert.equal(await page.$('.bubble-trans'), null);
  await page.click(`[data-mid="${text.id}"] .msg-trans`);
  await page.waitForSelector(`[data-mid="${text.id}"] .bubble-trans`);
  await page.click(`[data-mid="${voice.id}"] .msg-trans`);
  await page.waitForSelector(`[data-mid="${voice.id}"] .bubble-trans`);
  await page.screenshot({ path: path.join(output, 'desktop-chat.png') });
  await page.setViewport({ width: 390, height: 780, isMobile: true, hasTouch: true });
  // Puppeteer reloads the page when switching mobile emulation; reopen the chat.
  await page.waitForSelector('.conv');
  await page.click('.conv');
  await page.waitForSelector('.chat-head');
  await page.waitForSelector(`[data-mid="${zip.id}"] .file-card`);
  // 模拟切换会重载页面；等群发送者行渲染完再点击，避免测量与点击之间布局位移。
  await page.waitForFunction((mid) => !!document.querySelector(`[data-mid="${mid}"] .sender-line`), {}, text.id);
  await page.$eval(`[data-mid="${text.id}"] .msg-trans`, (el) => el.click());
  await page.waitForSelector(`[data-mid="${text.id}"] .bubble-trans`);
  await page.$eval(`[data-mid="${voice.id}"] .msg-trans`, (el) => el.click());
  await page.waitForSelector(`[data-mid="${voice.id}"] .bubble-trans`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: path.join(output, 'mobile-chat.png') });
  await page.click('.chat-identity');
  await page.waitForSelector('.sheet');
  await page.waitForFunction(() => document.querySelector('.sheet')?.textContent.includes('Private member'));
  await page.screenshot({ path: path.join(output, 'mobile-group.png') });
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, firstDetailsMs, aiCalls, defaultReadIntervalMs: 750,
    checks: ['HTTP authentication', 'text cache bypass', 'voice transcription and translation', 'signed attachment metadata repair', 'ZIP download type and viewer', 'file remains a document after chat switch', 'translations hidden on reentry', 'immediate known group member', 'background roster', 'desktop/mobile translations and file card', 'mobile group details', 'no overflow or browser errors'], screenshots: output }, null, 2));
} catch (e) {
  const pages = await browser?.pages();
  await pages?.at(-1)?.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
  console.error(`Smoke artifacts: ${output}`);
  console.error(e); console.error(log.slice(-2500)); process.exitCode = 1;
} finally {
  await browser?.close();
  if (child.exitCode === null) { const closed = once(child, 'close'); child.kill(); await closed; }
  gateway.closeAllConnections(); await new Promise((r) => gateway.close(r));
}
