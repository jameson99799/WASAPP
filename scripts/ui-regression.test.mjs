// Build web first. Point PUPPETEER_MODULE at an existing puppeteer-core installation.
// All API traffic is handled by a disposable local fixture; no WhatsApp sends occur.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const puppeteer = require(process.env.PUPPETEER_MODULE || 'puppeteer-core');
const serverRequire = createRequire(new URL('../server/package.json', import.meta.url));
const { WebSocketServer } = serverRequire('ws');
const dist = fileURLToPath(new URL('../web/dist/', import.meta.url));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const account = (id, status) => ({ id, name: id, provider: 'openwa', status, config: {
  baseUrl: 'http://gateway.invalid', sessionId: id, phoneNumberId: '', apiVersion: '',
  hasApiKey: false, hasAccessToken: false, hasWebhookSecret: false,
} });
const accounts = [account('account-a', 'disconnected'), account('account-b', 'connected')];
const contact = (id, accountId, name, waId) => ({ id, accountId, name, waId, language: 'en', avatar: null,
  note: null, verifiedName: null, isBusiness: false, pushName: null, username: null, about: null,
  isMyContact: true, lid: null, isGroup: false, conversationId: null, lastMessageAt: 1000, unread: 0 });
const conversations = ['a', 'b'].map((id, i) => ({ id: `chat-${id}`, accountId: 'account-a',
  targetLang: 'zh', draftLang: null, unread: 0, pinned: false, isGroup: false, muted: false,
  archived: false, syncStatus: null, syncTotal: 0, syncFetched: 0, lastSyncedAt: null, lastMessageAt: 1000,
  contact: contact(`contact-${id}`, 'account-a', `Customer ${id.toUpperCase()}`, `1555000000${i}`),
  lastMessage: { text: `History ${id.toUpperCase()}`, translation: null, direction: 'in', createdAt: 1000 },
}));
const message = (conversationId, text, id = `${conversationId}-message`) => ({ id, conversationId,
  waMessageId: id, direction: 'in', type: 'text', text, translation: null, translatedLang: null,
  senderName: null, senderId: null, senderPhone: null, mentions: [], reaction: null, transcript: null,
  transcriptTranslation: null, starred: false, status: 'read', createdAt: 1001,
});
let scenario;
let browser;
let base;
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith('/api/')) {
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const file = path.resolve(dist, rel);
      if (!file.startsWith(dist)) { res.writeHead(404).end(); return; }
      const bytes = await readFile(file);
      res.setHeader('Content-Type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' })[path.extname(file)] || 'application/octet-stream');
      res.end(bytes);
      return;
    }
    const state = scenario;
    const endpoint = url.pathname.slice(4);
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = body && req.headers['content-type']?.includes('application/json') ? JSON.parse(body) : {};
    let result = {};
    let status = 200;
    if (endpoint === '/accounts') result = accounts;
    else if (endpoint === '/ws-ticket') result = { ticket: 'fixture' };
    else if (endpoint === '/conversations') result = conversations
      .filter((c) => !url.searchParams.get('accountId') || c.accountId === url.searchParams.get('accountId'))
      .map((c) => ({ ...c, contact: { ...c.contact,
        ...(state.sameNames ? { name: 'Shared display name' } : {}),
        ...(state.avatars?.[c.id] ? { avatar: state.avatars[c.id] } : {}),
      } }));
    else if (endpoint === '/avatar') {
      state.avatarRequests = (state.avatarRequests ?? 0) + 1;
      res.writeHead(404).end('expired');
      return;
    }
    else if (endpoint === '/ai-configs') result = [];
    else if (endpoint === '/templates') result = [{ id: 'template', title: '中文话术', body: 'English only', bodyZh: '中文只作对照', category: '问候', lang: 'en', sort: 0 }];
    else if (endpoint === '/settings') {
      if (req.method === 'GET' && state.holdSettings) {
        state.holdSettings.started.resolve();
        await state.holdSettings.release.promise;
      }
      result = { defaultLang: 'zh', autoTranslateInbound: false,
      autoLoadImages: false, autoLoadVideos: false, autoLoadAudio: false, draftLangs: ['en', 'zh'],
      translateHotkey: 'F4', hotkeyRepeatSeconds: 5, timeColor: '#667781', chatSyncLimit: 500,
      accessKey: '', serverAddress: '', publicBaseUrl: '', asrConfigId: '', asrModel: 'whisper-1' };
    }
    else if (endpoint === '/version') result = { version: '0.9.36', apkUrl: '' };
    else if (endpoint.endsWith('/webhook-url')) result = { url: 'http://fixture.invalid/webhook' };
    else if (endpoint.endsWith('/connect')) result = { status: 'qr', qrCode: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kuUAAAAASUVORK5CYII=' };
    else if (endpoint.endsWith('/qr')) { state.qrPolls++; result = { status: 'disconnected' }; }
    else if (endpoint === '/status') result = [];
    else if (endpoint === '/bulk/config') {
      if (state.holdBulk && state.holdBulk.accountId === url.searchParams.get('accountId')) {
        state.holdBulk.started.resolve();
        await state.holdBulk.release.promise;
      }
      result = { contents: [state.contents?.[url.searchParams.get('accountId')] ?? { id: `content-${url.searchParams.get('accountId')}`, body: `Content ${url.searchParams.get('accountId')}`, enabled: true }],
        variables: { lettersLen: 6, digitsLen: 6, alnumLen: 8, emojiCount: 1, emojis: [] } };
    } else if (endpoint === '/bulk/active') result = state.active ?? null;
    else if (endpoint === '/bulk/records') result = state.records ?? [];
    else if (endpoint === '/contacts/check') result = { onWhatsApp: true, waId: '15556666666@c.us', name: `Checked ${url.searchParams.get('accountId')}` };
    else if (endpoint === '/contacts/blocked') { status = 502; result = { error: 'Fixture blocked list unavailable' }; }
    else if (endpoint === '/contacts') result = [contact(`person-${url.searchParams.get('accountId')}`, url.searchParams.get('accountId'), `Friend ${url.searchParams.get('accountId')}`, url.searchParams.get('accountId') === 'account-a' ? '15551111111' : '15552222222')];
    else if (endpoint === '/bulk/contents') {
      if (state.holdSave) {
        state.holdSave.started.resolve();
        await state.holdSave.release.promise;
      }
      status = state.failSave ? 502 : 200;
      result = state.failSave ? { error: 'Fixture save failed' } : {};
      if (!state.failSave) (state.contents ??= {})[input.accountId] = input;
    }
    else if (endpoint.endsWith('/media')) {
      state.holdMedia.started.resolve();
      await state.holdMedia.release.promise;
      const id = endpoint.split('/')[2];
      result = { ...message(id, 'media-a.txt', 'sent-media-a'), type: 'document', filename: 'media-a.txt', direction: 'out' };
      state.messages[id].push(result);
    } else if (endpoint.endsWith('/messages/page')) {
      state.holdPage.started.resolve();
      await state.holdPage.release.promise;
      result = { messages: [{ ...message('chat-a', 'Earlier from A', 'earlier-a'), createdAt: 1 }], hasMore: false };
    } else if (/\/messages$/.test(endpoint)) {
      const id = endpoint.split('/')[2];
      if (req.method === 'DELETE') {
        state.messages[id] = [];
        result = { ok: true };
      } else if (req.method === 'POST') {
        state.holdSend.started.resolve();
        await state.holdSend.release.promise;
        if (state.holdSend.fail) { status = 502; result = { error: 'Fixture send failed' }; }
        else {
          result = { ...message(id, input.text, 'sent-a'), direction: 'out' };
          state.messages[id].push(result);
        }
      } else {
        if (state.holdPoll?.conversationId === id && url.searchParams.get('limit') === '120') {
          const snapshot = structuredClone(state.messages[id]);
          state.holdPoll.started.resolve();
          await state.holdPoll.release.promise;
          result = snapshot;
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
          return;
        }
        if (state.holdMessages?.conversationId === id && url.searchParams.get('limit') === '200') {
          state.holdMessages.started.resolve();
          await state.holdMessages.release.promise;
        }
        result = state.messages[id] || [];
      }
    } else if (endpoint.endsWith('/presence')) result = { state: 'unavailable', lastSeen: null, groupOnlineCount: null };
    else if (endpoint.endsWith('/details')) result = { participants: [], senderPhones: {}, senderAvatars: {} };
    else if (endpoint === '/labels' || endpoint.endsWith('/labels') || endpoint.endsWith('/pinned')) result = [];
    else if (endpoint.endsWith('/read') || endpoint.endsWith('/typing')) result = { ok: true };
    else { status = 404; result = { error: `Fixture route missing: ${endpoint}` }; }
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: String(error) }));
  }
});
const ws = new WebSocketServer({ server });
ws.on('connection', (socket) => socket.send(JSON.stringify({ type: 'hello', ts: Date.now() })));
before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await puppeteer.launch({ executablePath: process.env.BROWSER_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    headless: true, args: ['--no-sandbox'], defaultViewport: { width: 1280, height: 860 } });
});
after(async () => {
  await browser?.close();
  for (const socket of ws.clients) socket.terminate();
  ws.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function pageFor(t, { noClipboard = false, sameNames = false } = {}) {
  scenario = { messages: { 'chat-a': [message('chat-a', 'History A')], 'chat-b': [message('chat-b', 'History B')] }, qrPolls: 0, sameNames };
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, [], 'uncaught browser errors'); });
  await page.evaluateOnNewDocument((disableClipboard) => {
    localStorage.clear();
    localStorage.setItem('wa_token', 'fixture-token');
    localStorage.setItem('wa_bulk_custom:account-a', JSON.stringify({ enabled: true, text: '15553333333' }));
    localStorage.setItem('wa_bulk_custom:account-b', JSON.stringify({ enabled: true, text: '15554444444' }));
    if (disableClipboard) Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
  }, noClipboard);
  await page.goto(base, { waitUntil: 'networkidle0' });
  await page.waitForSelector('.conv');
  return page;
}
const clickText = (page, selector, text) => page.evaluate((sel, label) => {
  const el = [...document.querySelectorAll(sel)].find((node) => node.textContent.trim() === label);
  if (!el) throw new Error(`Missing button ${label} in ${sel}`);
  el.click();
}, selector, text);
const rail = (page, index) => page.evaluate((i) => document.querySelectorAll('.rail-btn')[i].click(), index);
const openBulk = async (page) => { await rail(page, 4); await page.waitForSelector('.features-tabs'); await clickText(page, '.features-tabs button', '群发'); await page.waitForSelector('.bulk-content textarea'); };
const openChat = async (page, letter) => {
  await clickText(page, '.conv .conv-name-text', `Customer ${letter}`);
  await page.waitForFunction((name) => document.querySelector('.chat-identity')?.textContent.includes(name), {}, `Customer ${letter}`);
  await page.waitForFunction((value) => document.querySelector('.messages')?.textContent.includes(value), {}, `History ${letter}`);
};

test('disconnected account does not offer device logout', async (t) => {
  const page = await pageFor(t);
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '账号');
  assert.equal(await page.$$eval('[title="解绑设备，保留本机聊天记录"]', (els) => els.length), 1);
});

test('disconnected account has an offline indicator in the conversation list', async (t) => {
  const page = await pageFor(t);
  const chip = await page.$eval('.list-wrap .chips [title="account-a · disconnected"]', (el) => el.innerHTML);
  assert.match(chip, /dot-off/);
});

test('disconnected QR polls keep the scan dialog open', async (t) => {
  const page = await pageFor(t);
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '账号');
  await clickText(page, '.card-actions button', '连接');
  await page.waitForSelector('.sheet');
  await page.waitForResponse((res) => res.url().endsWith('/account-a/qr'));
  await page.waitForNetworkIdle();
  assert.ok(await page.$('.sheet'), 'offline QR polling must not announce a connection');
});

test('bulk custom numbers load before automatic persistence and stay isolated by account', async (t) => {
  const page = await pageFor(t);
  await openBulk(page);
  await clickText(page, '.bulk-tabs button', '发送');
  assert.equal(await page.$eval('.bulk-custom-numbers', (el) => el.value), '15553333333');
  await page.select('.features-account', 'account-b');
  await clickText(page, '.bulk-tabs button', '发送');
  await page.waitForNetworkIdle();
  assert.equal(await page.$eval('.bulk-custom-numbers', (el) => el.value), '15554444444');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('wa_bulk_custom:account-a')).text), '15553333333');
});

test('cached bulk tab restores contacts after switching accounts', async (t) => {
  const page = await pageFor(t);
  await openBulk(page);
  await page.select('.features-account', 'account-b');
  await page.waitForNetworkIdle();
  await page.select('.features-account', 'account-a');
  await clickText(page, '.bulk-tabs button', '发送');
  await page.waitForNetworkIdle();
  const text = await page.$eval('.features-body', (el) => el.textContent);
  assert.match(text, /Friend account-a/);
  assert.doesNotMatch(text, /Friend account-b/);
});

test('delayed bulk response from a previous account cannot replace current content', async (t) => {
  const page = await pageFor(t);
  scenario.holdBulk = { accountId: 'account-a', started: deferred(), release: deferred() };
  t.after(() => scenario.holdBulk?.release.resolve());
  await rail(page, 4);
  await clickText(page, '.features-tabs button', '群发');
  await scenario.holdBulk.started.promise;
  await page.select('.features-account', 'account-b');
  await page.waitForFunction(() => document.querySelector('.bulk-content textarea')?.value === 'Content account-b');
  scenario.holdBulk.release.resolve();
  await page.waitForNetworkIdle();
  assert.equal(await page.$eval('.bulk-content textarea', (el) => el.value), 'Content account-b');
});

test('refreshing bulk content preserves unsaved edits', async (t) => {
  const page = await pageFor(t);
  await openBulk(page);
  await page.$eval('.bulk-content textarea', (el) => { el.focus(); el.select(); });
  await page.keyboard.type('Unsaved edit');
  await page.click('.features-head [aria-label="刷新"]');
  await page.waitForNetworkIdle();
  assert.equal(await page.$eval('.bulk-content textarea', (el) => el.value), 'Unsaved edit');
});

test('a delayed send reconciles in its own conversation after the operator switches chats', async (t) => {
  const page = await pageFor(t);
  scenario.holdSend = { started: deferred(), release: deferred(), fail: false };
  t.after(() => scenario.holdSend?.release.resolve());
  await openChat(page, 'A');
  await page.type('.composer textarea', 'Sent from A');
  await page.keyboard.press('Enter');
  await scenario.holdSend.started.promise;
  await openChat(page, 'B');
  scenario.holdSend.release.resolve();
  await page.waitForNetworkIdle();
  const text = await page.$eval('.messages', (el) => el.textContent);
  assert.match(text, /History B/);
  assert.doesNotMatch(text, /Sent from A|History A/);
});

test('a failed send restores the original draft without overwriting the new chat draft', async (t) => {
  const page = await pageFor(t);
  scenario.holdSend = { started: deferred(), release: deferred(), fail: true };
  t.after(() => scenario.holdSend?.release.resolve());
  await openChat(page, 'A');
  await page.type('.composer textarea', 'Retry A');
  await page.keyboard.press('Enter');
  await scenario.holdSend.started.promise;
  await openChat(page, 'B');
  await page.type('.composer textarea', 'Draft B');
  scenario.holdSend.release.resolve();
  await page.waitForNetworkIdle();
  assert.equal(await page.$eval('.composer textarea', (el) => el.value), 'Draft B');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('wa_draft:chat-a')).text), 'Retry A');
});

test('copy English template works when the Clipboard API is unavailable on HTTP', async (t) => {
  const page = await pageFor(t, { noClipboard: true });
  await rail(page, 2);
  await page.evaluate(() => {
    const exec = document.execCommand.bind(document);
    document.execCommand = (command, ...args) => {
      if (command === 'copy') window.copiedText = document.activeElement?.value;
      return exec(command, ...args);
    };
  });
  await page.click('[title="复制英文（发送用）"]');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('已复制'));
  assert.equal(await page.evaluate(() => window.copiedText), 'English only');
});

test('message polling applies edits even when message count and last ID stay the same', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.messages['chat-a'][0] = { ...scenario.messages['chat-a'][0], text: 'Edited message A' };
  await page.waitForResponse((res) => res.url().includes('/chat-a/messages?limit=120'), { timeout: 8000 });
  await page.waitForNetworkIdle();
  assert.match(await page.$eval('.messages', (el) => el.textContent), /Edited message A/);
});

test('finished bulk task releases the send button and refreshes saved records', async (t) => {
  const page = await pageFor(t);
  scenario.active = { id: 'run-a', total: 1, ok: 0, failed: 0, interval: [5, 5] };
  scenario.records = [{ id: 'run-a', status: 'running', started_at: 1000, targets_total: 1, ok: 0, failed: 0, interval_min: 5, interval_max: 5 }];
  await openBulk(page);
  await clickText(page, '.bulk-tabs button', '发送');
  scenario.active = null;
  scenario.records[0] = { ...scenario.records[0], status: 'done', ok: 1 };
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'bulk.progress', recordId: 'run-a', total: 1, done: 1, ok: 1, failed: 0, status: 'done' }));
  await page.waitForNetworkIdle();
  const sending = await page.$eval('.features-body .btn-primary.btn-block', (el) => ({ disabled: el.disabled, text: el.textContent }));
  assert.equal(sending.disabled, false);
  assert.match(sending.text, /开始群发/);
  await clickText(page, '.bulk-tabs button', '记录');
  assert.match(await page.$eval('.bulk-record-row', (el) => el.textContent), /已完成/);
});

test('contact number checks use the account currently selected by the operator', async (t) => {
  const page = await pageFor(t);
  await rail(page, 4);
  await page.waitForSelector('.features-account');
  await page.select('.features-account', 'account-b');
  await rail(page, 3);
  await page.click('[title="检查号码是否注册 WhatsApp"]');
  await page.type('.sheet input', '15556666666');
  await clickText(page, '.sheet button', '检查是否注册 WhatsApp');
  await page.waitForSelector('.check-result');
  assert.match(await page.$eval('.check-result', (el) => el.textContent), /Checked account-b/);
});

test('failed blocked-contact lookup displays the error in its own dialog', async (t) => {
  const page = await pageFor(t);
  await rail(page, 3);
  await clickText(page, '.contact-tools button', '黑名单');
  await page.waitForResponse((res) => res.url().includes('/contacts/blocked'));
  await page.waitForNetworkIdle();
  assert.match(await page.$eval('.sheet', (el) => el.textContent), /Fixture blocked list unavailable/);
});

test('failed bulk save keeps the edited text and checkbox during refresh', async (t) => {
  const page = await pageFor(t);
  await openBulk(page);
  await page.$eval('.bulk-content textarea', (el) => { el.focus(); el.select(); });
  await page.keyboard.type('Keep failed edit');
  await page.click('.bulk-content-check input');
  scenario.failSave = true;
  await clickText(page, '.bulk-content button', '保存');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('Fixture save failed'));
  await page.click('.features-head [aria-label="刷新"]');
  await page.waitForNetworkIdle();
  assert.equal(await page.$eval('.bulk-content textarea', (el) => el.value), 'Keep failed edit');
  assert.equal(await page.$eval('.bulk-content-check input', (el) => el.checked), false);
});

test('typing during a bulk save remains unsaved after that save finishes', async (t) => {
  const page = await pageFor(t);
  await openBulk(page);
  scenario.holdSave = { started: deferred(), release: deferred() };
  t.after(() => scenario.holdSave?.release.resolve());
  await page.$eval('.bulk-content textarea', (el) => { el.focus(); el.select(); });
  await page.keyboard.type('Submitted text');
  await clickText(page, '.bulk-content button', '保存');
  await scenario.holdSave.started.promise;
  await page.$eval('.bulk-content textarea', (el) => { el.focus(); el.select(); });
  await page.keyboard.type('Typed during save');
  scenario.holdSave.release.resolve();
  await page.waitForNetworkIdle();
  await page.click('.features-head [aria-label="刷新"]');
  await page.waitForNetworkIdle();
  assert.equal(await page.$eval('.bulk-content textarea', (el) => el.value), 'Typed during save');
});

test('clipboard failure shows an error instead of claiming it copied', async (t) => {
  const page = await pageFor(t, { noClipboard: true });
  await rail(page, 2);
  await page.evaluate(() => { document.execCommand = () => false; });
  await page.click('[title="复制英文（发送用）"]');
  await page.waitForSelector('.toast');
  assert.match(await page.$eval('.toast', (el) => el.textContent), /复制失败/);
});

test('unavailable geolocation gives a useful manual-entry message', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  await page.evaluate(() => Object.defineProperty(navigator, 'geolocation', { value: undefined, configurable: true }));
  await page.click('[aria-label="附件"]');
  await clickText(page, '.sheet button', '📍位置');
  await clickText(page, '.sheet button', '使用当前位置');
  await page.waitForSelector('.toast');
  assert.match(await page.$eval('.toast', (el) => el.textContent), /手动填写/);
});

test('a late refresh response cannot replace a newly opened conversation', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.holdMessages = { conversationId: 'chat-a', started: deferred(), release: deferred() };
  t.after(() => scenario.holdMessages?.release.resolve());
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'messages.translated', conversationId: 'chat-a' }));
  await scenario.holdMessages.started.promise;
  await openChat(page, 'B');
  scenario.holdMessages.release.resolve();
  await page.waitForNetworkIdle();
  const text = await page.$eval('.messages', (el) => el.textContent);
  assert.match(text, /History B/);
  assert.doesNotMatch(text, /History A/);
});

test('an old history page is merged only into the conversation that requested it', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.holdPage = { started: deferred(), release: deferred() };
  t.after(() => scenario.holdPage?.release.resolve());
  await page.$eval('.messages', (el) => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  await scenario.holdPage.started.promise;
  await openChat(page, 'B');
  scenario.holdPage.release.resolve();
  await page.waitForNetworkIdle();
  const text = await page.$eval('.messages', (el) => el.textContent);
  assert.match(text, /History B/);
  assert.doesNotMatch(text, /Earlier from A|History A/);
});

test('websocket edits update a cached conversation before its next fetch completes', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  await openChat(page, 'B');
  const updated = { ...scenario.messages['chat-a'][0], text: 'Edited while viewing B' };
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'message.updated', conversationId: 'chat-a', message: updated }));
  await page.waitForNetworkIdle();
  scenario.holdMessages = { conversationId: 'chat-a', started: deferred(), release: deferred() };
  t.after(() => scenario.holdMessages?.release.resolve());
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await scenario.holdMessages.started.promise;
  assert.match(await page.$eval('.messages', (el) => el.textContent), /Edited while viewing B/);
});

test('a delayed settings refresh preserves the newly selected account filter', async (t) => {
  const page = await pageFor(t);
  await rail(page, 0);
  await clickText(page, '.settings-page > .settings-tabs button', '偏好');
  scenario.holdSettings = { started: deferred(), release: deferred() };
  t.after(() => scenario.holdSettings?.release.resolve());
  await page.click('.settings-page [role="switch"]');
  await scenario.holdSettings.started.promise;
  await page.click('.settings-head [aria-label="返回"]');
  await clickText(page, '.list-wrap .chips button', 'account-b');
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 0);
  scenario.holdSettings.release.resolve();
  await page.waitForNetworkIdle();
  assert.equal(await page.$$eval('.conv', (els) => els.length), 0);
});

test('messages received during a refresh survive its older response', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.holdMessages = { conversationId: 'chat-a', started: deferred(), release: deferred() };
  t.after(() => scenario.holdMessages?.release.resolve());
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'messages.translated', conversationId: 'chat-a' }));
  await scenario.holdMessages.started.promise;
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'message.new', conversationId: 'chat-a', message: message('chat-a', 'New during refresh', 'new-a') }));
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('New during refresh'));
  scenario.holdMessages.release.resolve();
  await page.waitForNetworkIdle();
  assert.match(await page.$eval('.messages', (el) => el.textContent), /New during refresh/);
});

test('a delayed media send refreshes the conversation that sent it', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.holdMedia = { started: deferred(), release: deferred() };
  t.after(() => scenario.holdMedia?.release.resolve());
  await page.$eval('.composer input[type="file"]', (el) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['audit'], 'media-a.txt', { type: 'text/plain' }));
    el.files = transfer.files;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await scenario.holdMedia.started.promise;
  await openChat(page, 'B');
  scenario.holdMedia.release.resolve();
  await page.waitForNetworkIdle();
  assert.doesNotMatch(await page.$eval('.messages', (el) => el.textContent), /media-a.txt/);
  scenario.holdMessages = { conversationId: 'chat-a', started: deferred(), release: deferred() };
  t.after(() => scenario.holdMessages?.release.resolve());
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await scenario.holdMessages.started.promise;
  assert.match(await page.$eval('.messages', (el) => el.textContent), /media-a.txt/);
});

test('contacts sharing a display name never share websocket messages', async (t) => {
  const page = await pageFor(t, { sameNames: true });
  await page.click('.conv');
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('History A'));
  for (const socket of ws.clients) socket.send(JSON.stringify({
    type: 'message.new', conversationId: 'chat-b', message: message('chat-b', 'Another same-name customer', 'separate-b'),
  }));
  await page.waitForNetworkIdle();
  assert.doesNotMatch(await page.$eval('.messages', (el) => el.textContent), /Another same-name customer/);
});

test('a delayed message poll cannot restore cleared chat history', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.holdPoll = { conversationId: 'chat-a', started: deferred(), release: deferred() };
  t.after(() => scenario.holdPoll?.release.resolve());
  await scenario.holdPoll.started.promise;
  page.on('dialog', (dialog) => dialog.accept());
  await page.click('[aria-label="更多操作"]');
  await clickText(page, '.sheet button', '清空聊天记录');
  await page.waitForFunction(() => !document.querySelector('.messages')?.textContent.includes('History A'));
  scenario.holdPoll.release.resolve();
  await page.waitForNetworkIdle();
  assert.doesNotMatch(await page.$eval('.messages', (el) => el.textContent), /History A/);
});

test('refreshing recent messages preserves previously loaded older history', async (t) => {
  const page = await pageFor(t);
  scenario.messages['chat-a'] = Array.from({ length: 200 }, (_, i) => ({
    ...message('chat-a', i === 0 ? 'History A' : `Recent ${i}`, `recent-${i}`), createdAt: 1001 + i,
  }));
  await openChat(page, 'A');
  scenario.holdPage = { started: deferred(), release: deferred() };
  t.after(() => scenario.holdPage?.release.resolve());
  await page.$eval('.messages', (el) => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  await scenario.holdPage.started.promise;
  scenario.holdPage.release.resolve();
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('Earlier from A'));
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'messages.translated', conversationId: 'chat-a' }));
  await page.waitForNetworkIdle();
  assert.match(await page.$eval('.messages', (el) => el.textContent), /Earlier from A/);
});

test('a new avatar URL is loaded after the previous avatar failed', async (t) => {
  const page = await pageFor(t);
  scenario.avatars = { 'chat-a': 'https://pps.whatsapp.net/expired.jpg' };
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'conversation.updated' }));
  await page.waitForFunction(() => document.querySelector('.conv .avatar')?.tagName === 'SPAN');
  await page.waitForResponse((res) => res.url().includes('/api/avatar?'));
  await page.waitForNetworkIdle();
  assert.ok(scenario.avatarRequests > 0, 'the expired URL must actually fail first');
  scenario.avatars['chat-a'] = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kuUAAAAASUVORK5CYII=';
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'conversation.updated' }));
  await page.waitForNetworkIdle();
  assert.equal(await page.$eval('.conv .avatar', (el) => el.tagName), 'IMG');
  assert.equal(await page.$eval('.conv img.avatar', (el) => el.complete && el.naturalWidth > 0), true);
});
