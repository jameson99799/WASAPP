// Uses a new SQLite database and a local HTTP gateway. No real WhatsApp traffic.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const tempRoot = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(tempRoot, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(tempRoot, 'wa-history-'));
process.env.SEED_DEMO = '0';
process.env.TOKEN_SECRET = 'local-history-regression-secret';
const service = await import('../server/dist/service.js');
const openwa = await import('../server/dist/providers/openwa.js');
const { getDb } = await import('../server/dist/db.js');
const db = getDb();
const require = createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
const { issueToken } = await import('../server/dist/auth.js');
const adminToken = issueToken();
app.addHook('onRequest', async (req) => { req.headers.authorization = `Bearer ${adminToken}`; });
await (await import('../server/dist/routes.js')).registerRoutes(app);
await app.ready();
let base;
let serial = 0;
const sessions = new Map();
const picture = 'https://pps.whatsapp.net/avatar-current.jpg';
const oldPicture = 'https://pps.whatsapp.net/avatar-expired.jpg';
const phone = '15550001111@c.us';
const peer = '15550002222@c.us';
const privacy = '123456789012345@lid';
const gateway = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').map(decodeURIComponent);
  const state = sessions.get(parts[3]);
  if (!state) { res.writeHead(404).end('{}'); return; }
  const endpoint = parts.slice(4).join('/');
  let result;
  let status = 200;
  if (endpoint === 'chats') result = state.chats ?? [];
  else if (endpoint === 'messages') {
    state.messageReads = (state.messageReads ?? 0) + 1;
    state.onMessages?.(url.searchParams.get('chatId'));
    const rows = state.messages?.[url.searchParams.get('chatId')] ?? [];
    result = { messages: url.searchParams.get('after') ? [] : rows, total: rows.length };
  } else if (endpoint === 'contacts') result = state.contacts ?? [];
  else if (endpoint === 'contacts/profile-pictures') {
    const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
    state.batches.push(ids);
    status = state.batchStatus?.(ids) ?? 200;
    result = { pictures: state.batch ? state.batch(ids) : Object.fromEntries(ids.map((id) => [id, state.pictures?.[id] ?? null])) };
  } else if (parts[4] === 'contacts' && parts[6] === 'profile-picture') {
    state.singles.push(parts[5]);
    status = state.singleStatus ?? 200;
    result = status === 200 ? { url: state.singlesPictures?.[parts[5]] ?? null } : { message: 'temporary lookup failure' };
  } else if (parts[4] === 'contacts' && parts[6] === 'phone') result = { phone: null };
  else if (parts[4] === 'contacts' && parts.length === 6) {
    result = state.contacts?.find((c) => c.id === parts[5]) ?? { id: parts[5], number: /@lid$/.test(parts[5]) ? '' : parts[5].split('@')[0], isMyContact: false };
  } else if (parts[4] === 'groups' && parts[6] === 'picture') result = { url: state.groupPicture ?? null };
  else if (parts[4] === 'groups') {
    status = state.groupDetailStatus ?? 200;
    result = status === 200 ? { id: parts[5], name: 'History group', participants: [] } : { message: 'Group detail unavailable' };
  }
  else { status = 404; result = { message: `Unknown fixture route ${endpoint}` }; }
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
});
before(async () => {
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${gateway.address().port}/api`;
});
after(async () => { await app.close(); gateway.closeAllConnections(); await new Promise((resolve) => gateway.close(resolve)); db.close(); });
function fixture(state = {}) {
  const sessionId = `history-${++serial}`;
  const config = { baseUrl: base, sessionId, apiKey: 'fixture-only' };
  const account = service.createAccount({ name: sessionId, provider: 'openwa', config });
  sessions.set(sessionId, Object.assign(state, { batches: [], singles: [] }));
  return { account, state, pa: { id: account.id, provider: 'openwa', name: sessionId, config }, sessionId };
}
function store(accountId, jid, timestamp, id) {
  return service.ingest(accountId, { waChatId: jid, text: id, timestamp, waMessageId: id }, { silent: true, translate: false });
}

test('discovered history conversations use real dates and put the latest date first', async () => {
  const { account } = fixture({ chats: [
    { id: phone, name: 'Old', timestamp: 1_700_000_000 },
    { id: peer, name: 'New', timestamp: 1_750_000_000 },
  ] });
  await service.discoverAccountChats(account.id);
  const list = (await app.inject({ method: 'GET', url: `/api/conversations?accountId=${account.id}` })).json();
  assert.deepEqual(list.map((c) => [c.contact.name, c.lastMessageAt]), [['New', 1_750_000_000_000], ['Old', 1_700_000_000_000]]);
});

test('previously synced conversations ignore fabricated sync dates in list and detail APIs', async () => {
  const { account } = fixture();
  const older = store(account.id, phone, 1_700_000_000_000, 'old-history');
  const newer = store(account.id, peer, 1_750_000_000_000, 'new-history');
  db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ?').run(1_800_000_000_000, older.conversationId);
  db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ?').run(1_790_000_000_000, newer.conversationId);
  assert.deepEqual(service.listConversations(account.id).map((c) => c.id), [newer.conversationId, older.conversationId]);
  assert.equal(service.conversationDto(older.conversationId).lastMessageAt, 1_700_000_000_000);
});

test('correcting an imported message timestamp also corrects the conversation date', () => {
  const { account } = fixture();
  const message = store(account.id, phone, 1_800_000_000_000, 'wrong-date');
  store(account.id, phone, 1_700_000_000_000, 'wrong-date');
  assert.equal(service.conversationDto(message.conversationId).lastMessageAt, 1_700_000_000_000);
});

test('contact list dates and ordering agree with the actual last message', () => {
  const { account } = fixture();
  const older = store(account.id, phone, 1_700_000_000_000, 'old-directory-date');
  const newer = store(account.id, peer, 1_750_000_000_000, 'new-directory-date');
  db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ?').run(1_800_000_000_000, older.conversationId);
  const list = service.listContacts(account.id);
  assert.deepEqual(list.map((c) => [c.conversationId, c.lastMessageAt]), [
    [newer.conversationId, 1_750_000_000_000], [older.conversationId, 1_700_000_000_000],
  ]);
});

test('history sync preserves a live message received during the gateway request', async () => {
  const { account, state } = fixture({ chats: [{ id: phone, timestamp: 1_700_000_000 }],
    messages: { [phone]: [{ id: 'old-during-sync', timestamp: 1_700_000_000, body: 'Older history' }] } });
  state.onMessages = () => { store(account.id, phone, 1_750_000_000_000, 'live-during-sync'); state.onMessages = null; };
  await service.syncAccountHistory(account.id);
  assert.equal(service.listConversations(account.id)[0].lastMessageAt, 1_750_000_000_000);
});

test('newest-page catch-up pulls missed and phone-sent messages silently and is throttled per chat', async () => {
  const { account, state } = fixture();
  const conv = service.ensureConversation(account.id, phone, 'Catch-up contact');
  store(account.id, phone, 1_700_000_000_000, 'catchup-local');
  state.messages = { [phone]: [
    { id: 'catchup-missed', timestamp: 1_750_000_000, body: 'Missed by webhook' },
    { id: 'catchup-phone-sent', timestamp: 1_760_000_000, body: 'Sent from WhatsApp Web', fromMe: true },
    { id: 'catchup-local', timestamp: 1_700_000_000, body: 'catchup-local' },
  ] };
  const first = await service.catchUpConversationLatest(conv.id);
  assert.equal(first.inserted, 2);
  assert.equal(state.messageReads, 1, 'one fast newest-page read');
  const rows = service.listMessages(conv.id);
  assert.deepEqual(rows.map((m) => m.text), ['catchup-local', 'Missed by webhook', 'Sent from WhatsApp Web']);
  assert.equal(rows.find((m) => m.text === 'Sent from WhatsApp Web').direction, 'out');
  const dto = service.conversationDto(conv.id);
  assert.equal(dto.unread, 0, 'catch-up is silent: never creates unread');
  assert.equal(dto.lastMessageAt, 1_760_000_000_000);
  const throttled = await service.catchUpConversationLatest(conv.id);
  assert.equal(throttled.skipped, true);
  assert.equal(throttled.inserted, 0);
  assert.equal(state.messageReads, 1, 'a throttled catch-up does not touch the gateway');
  state.messages[phone].push({ id: 'catchup-second', timestamp: 1_770_000_000, body: 'Second missed message' });
  const forced = await service.catchUpConversationLatest(conv.id, { force: true });
  assert.equal(forced.inserted, 1);
  assert.equal(state.messageReads, 2);
  assert.equal(service.listMessages(conv.id).at(-1).text, 'Second missed message');
});

test('the sync-latest route returns the catch-up result for its conversation', async () => {
  const { account, state } = fixture();
  const conv = service.ensureConversation(account.id, phone, 'Route contact');
  state.messages = { [phone]: [{ id: 'route-missed', timestamp: 1_750_000_000, body: 'Route catch-up' }] };
  const response = await app.inject({ method: 'POST', url: `/api/conversations/${conv.id}/sync-latest` });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().inserted, 1);
  assert.equal(service.listMessages(conv.id)[0].text, 'Route catch-up');
});

test('partial profile-picture batches retry omitted ids and keep completed pictures', async () => {
  let calls = 0;
  const { pa, sessionId } = fixture({ batch: (ids) => ++calls === 1 ? { [ids[0]]: picture } : Object.fromEntries(ids.map((id) => [id, picture])) });
  assert.deepEqual(await openwa.getProfilePictures(pa, sessionId, [phone, peer]), { [phone]: picture, [peer]: picture });
});

test('directory refresh recovers pictures missing from the batch and saves them per account', async () => {
  const { account } = fixture({ contacts: [{ id: phone, number: '15550001111', name: 'Directory contact', isMyContact: true }], singlesPictures: { [phone]: picture } });
  const conv = service.ensureConversation(account.id, phone);
  const { account: other } = fixture();
  const separate = service.ensureConversation(other.id, phone);
  await service.refreshAccountDirectory(account.id);
  assert.equal(service.conversationDto(conv.id).contact.avatar, picture);
  assert.equal(service.conversationDto(separate.id).contact.avatar, null);
});

test('refreshing a contact replaces an expired avatar through the single-picture API', async () => {
  const { account } = fixture({ singlesPictures: { [phone]: picture } });
  const conv = service.ensureConversation(account.id, phone);
  db.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run(oldPicture, conv.contact_id);
  await service.refreshConversationContact(conv.id);
  assert.equal(service.conversationDto(conv.id).contact.avatar, picture);
});

test('privacy ids retain their original identity when looking up missing avatars', async () => {
  const { account } = fixture({ singlesPictures: { [privacy]: picture } });
  const conv = service.ensureConversation(account.id, privacy);
  await service.refreshConversationContact(conv.id);
  assert.equal(service.conversationDto(conv.id).contact.avatar, picture);
});

test('single-conversation history sync resolves an unsaved contact avatar', async () => {
  const { account } = fixture({ messages: { [phone]: [{ id: 'single-history', timestamp: 1_700_000_000, body: 'History' }] }, singlesPictures: { [phone]: picture } });
  const conv = service.ensureConversation(account.id, phone);
  await service.syncConversationHistory(conv.id);
  assert.equal(service.conversationDto(conv.id).contact.avatar, picture);
});

test('account history sync resolves an unsaved contact avatar', async () => {
  const { account } = fixture({ chats: [{ id: phone, name: 'Unsaved history', timestamp: 1_700_000_000 }],
    messages: { [phone]: [{ id: 'account-history', timestamp: 1_700_000_000, body: 'History' }] }, singlesPictures: { [phone]: picture } });
  await service.syncAccountHistory(account.id);
  assert.equal(service.listConversations(account.id)[0].contact.avatar, picture);
});

test('temporary avatar lookup failures retain a previously synchronized picture', async () => {
  const { account } = fixture({ singleStatus: 404 });
  const conv = service.ensureConversation(account.id, phone);
  db.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run(oldPicture, conv.contact_id);
  await service.refreshConversationContact(conv.id);
  assert.equal(service.conversationDto(conv.id).contact.avatar, oldPicture);
});

test('more than fifty avatars are fetched without truncating the remaining contacts', async () => {
  const ids = Array.from({ length: 53 }, (_, i) => `${15550003000 + i}@c.us`);
  const { pa, sessionId } = fixture({ pictures: Object.fromEntries(ids.map((id) => [id, picture])) });
  const actual = await openwa.getProfilePictures(pa, sessionId, ids);
  assert.equal(Object.keys(actual).length, 53);
  assert.equal(actual['15550003052@c.us'], picture);
});

test('private contacts with no picture finish lookup without inventing a picture', async () => {
  const { account } = fixture();
  const conv = service.ensureConversation(account.id, privacy);
  await service.refreshConversationContact(conv.id);
  assert.equal(service.conversationDto(conv.id).contact.avatar, null);
});

test('history sync retrieves group pictures through the group picture API', async () => {
  const group = '120363123456789@g.us';
  const { account } = fixture({ chats: [{ id: group, name: 'History group', isGroup: true, timestamp: 1_700_000_000 }], groupPicture: picture });
  await service.syncAccountHistory(account.id);
  assert.equal(service.listConversations(account.id)[0].contact.avatar, picture);
});

test('a failed group detail lookup does not prevent retrieving its group picture', async () => {
  const group = '120363123456780@g.us';
  const { account } = fixture({ groupPicture: picture, groupDetailStatus: 404 });
  const conv = service.ensureConversation(account.id, group, 'Group', true);
  await service.refreshConversationContact(conv.id);
  assert.equal(service.conversationDto(conv.id).contact.avatar, picture);
});

test('full history sync updates real dates and fetches the current contact picture', async () => {
  const { account } = fixture({ messages: { [phone]: [
    { id: 'full-latest', timestamp: 1_750_000_000, body: 'Latest history' },
    { id: 'full-older', timestamp: 1_700_000_000, body: 'Older history' },
  ] }, singlesPictures: { [phone]: picture } });
  const conv = service.ensureConversation(account.id, phone);
  db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ?').run(1_800_000_000_000, conv.id);
  const job = await service.startFullConversationSync(conv.id);
  await new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (job.status !== 'running') { clearInterval(timer); clearTimeout(deadline); resolve(); }
    }, 10);
    const deadline = setTimeout(() => { clearInterval(timer); reject(new Error('Full sync did not finish')); }, 5000);
  });
  assert.equal(job.status, 'done');
  assert.equal(job.inserted, 2);
  const dto = service.conversationDto(conv.id);
  assert.equal(dto.lastMessageAt, 1_750_000_000_000);
  assert.equal(dto.contact.avatar, picture);
  assert.equal(service.listMessages(conv.id).length, 2);
});

test('a requested avatar is resolved through the single-picture endpoint when batch results are null', async () => {
  const { account } = fixture({ singlesPictures: { [phone]: picture } });
  const res = await app.inject({ method: 'GET', url: `/api/contacts/avatar?accountId=${account.id}&jid=${encodeURIComponent(phone)}` });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().url, picture);
});

test('directory refresh replaces an expired picture when the current batch URL changes', async () => {
  const { account } = fixture({ pictures: { [phone]: picture } });
  const conv = service.ensureConversation(account.id, phone);
  db.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run(oldPicture, conv.contact_id);
  await service.refreshAccountDirectory(account.id);
  assert.equal(service.conversationDto(conv.id).contact.avatar, picture);
});

test('deduplication keeps an unresolved privacy id available for later avatar refreshes', async () => {
  const { account } = fixture({ singlesPictures: { [privacy]: picture } });
  const conv = service.ensureConversation(account.id, privacy);
  await service.dedupeAccountConversations(account.id);
  assert.equal(db.prepare('SELECT wa_chat_id FROM conversations WHERE id = ?').get(conv.id).wa_chat_id, privacy);
  await service.refreshConversationContact(conv.id);
  assert.equal(service.conversationDto(conv.id).contact.avatar, picture);
});

test('a privacy avatar lookup does not reuse a phone avatar with the same digits', async () => {
  const digits = privacy.split('@')[0];
  const { account } = fixture({ singlesPictures: { [privacy]: picture } });
  const other = service.ensureConversation(account.id, `${digits}@c.us`);
  db.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run(oldPicture, other.contact_id);
  assert.equal(await service.getContactAvatar(account.id, privacy), picture);
});

test('a phone avatar lookup does not reuse an unresolved privacy avatar with the same digits', async () => {
  const digits = privacy.split('@')[0];
  const { account } = fixture({ singlesPictures: { [`${digits}@c.us`]: picture } });
  const other = service.ensureConversation(account.id, privacy);
  db.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run(oldPicture, other.contact_id);
  assert.equal(await service.getContactAvatar(account.id, `${digits}@c.us`), picture);
});

test('a failed later avatar batch preserves pictures already retrieved for earlier contacts', async () => {
  const ids = Array.from({ length: 51 }, (_, i) => `${15550004000 + i}@c.us`);
  const { pa, sessionId } = fixture({ pictures: { [ids[0]]: picture }, batchStatus: (batch) => batch.includes(ids[50]) ? 404 : 200 });
  const actual = await openwa.getProfilePictures(pa, sessionId, ids);
  assert.equal(actual[ids[0]], picture);
  assert.equal(Object.hasOwn(actual, ids[50]), false);
});

test('stale contact metadata does not replace an existing avatar when fresh lookup fails', async () => {
  const { account } = fixture({ singleStatus: 404, chats: [{ id: phone, timestamp: 1_700_000_000 }],
    contacts: [{ id: phone, number: '15550001111', profilePicUrl: oldPicture }] });
  const conv = service.ensureConversation(account.id, phone);
  db.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run(picture, conv.contact_id);
  await service.refreshConversationContact(conv.id);
  assert.equal(service.conversationDto(conv.id).contact.avatar, picture);
  await service.refreshAccountDirectory(account.id);
  assert.equal(service.conversationDto(conv.id).contact.avatar, picture);
  await service.syncAccountHistory(account.id);
  assert.equal(service.conversationDto(conv.id).contact.avatar, picture);
});

test('/api/avatar caches by image identity, so a rotated signed URL never redownloads', async () => {
  const originalFetch = globalThis.fetch;
  let upstream = 0;
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x46, 0x49, 0x58, 0x54, 0x55, 0x52, 0x45]);
  globalThis.fetch = async (url) => {
    assert.match(String(url), /^https:\/\/pps\.whatsapp\.net\//);
    upstream += 1;
    return new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
  };
  try {
    const url = 'https://pps.whatsapp.net/v/t61/pic.jpg?oe=111&oh=aaa';
    const first = await app.inject({ method: 'GET', url: `/api/avatar?url=${encodeURIComponent(url)}&token=${encodeURIComponent(adminToken)}` });
    assert.equal(first.statusCode, 200);
    assert.equal(first.rawPayload.length, jpeg.length);
    // The same picture, re-signed by the gateway (new oh/oe): the disk cache
    // must answer without a second upstream download.
    const rotated = 'https://pps.whatsapp.net/v/t61/pic.jpg?oe=222&oh=bbb';
    const second = await app.inject({ method: 'GET', url: `/api/avatar?url=${encodeURIComponent(rotated)}&token=${encodeURIComponent(adminToken)}` });
    assert.equal(second.statusCode, 200);
    assert.deepEqual(second.rawPayload, jpeg);
    assert.equal(upstream, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
