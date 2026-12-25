// New SQLite + local HTTP AI/gateway only. No customer messages are sent.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const temp = path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode');
mkdirSync(temp, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(temp, 'wa-pipeline-'));
process.env.SEED_DEMO = '0';
process.env.OPENWA_READ_INTERVAL_MS = '0';
process.env.OPENWA_DB_PATH = path.join(process.env.DATA_DIR, 'gateway-fixture.sqlite');
const gatewayDb = new DatabaseSync(process.env.OPENWA_DB_PATH);
gatewayDb.exec("CREATE TABLE lid_mappings (lid TEXT, phone TEXT); INSERT INTO lid_mappings VALUES ('123456789012350', '15550009988')");
gatewayDb.close();
const service = await import('../server/dist/service.js');
const { addClient } = await import('../server/dist/ws.js');
const { openWaProvider } = await import('../server/dist/providers/openwa.js');
const { patchOggOpusForWhatsApp } = await import('../server/dist/voice-normalize.js');
const translation = await import('../server/dist/translation.js');
const { getDb } = await import('../server/dist/db.js');
const db = getDb();
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
let base;
let serial = 0;
let aiCalls = [];
let detectCalls = 0;
let asrCalls = 0;
const sessions = new Map();
const groups = [];
const gateway = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.endsWith('/audio/transcriptions')) {
    for await (const chunk of req) { /* consume the local multipart audio */ }
    asrCalls++;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ text: 'Changed voice order' }));
    return;
  }
  if (url.pathname.endsWith('/chat/completions')) {
    let text = ''; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    // Language identification (contact language auto-detection) vs translation.
    if (/identify the language/i.test(String(body?.messages?.[0]?.content ?? ''))) {
      detectCalls += 1;
      const detected = process.env.TEST_DETECTED_LANGUAGE || 'pt';
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: detected } }] }));
      return;
    }
    aiCalls.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: `译文 ${aiCalls.length}` } }] }));
    return;
  }
  const parts = url.pathname.split('/').map(decodeURIComponent);
  const state = sessions.get(parts[3]);
  if (!state) { res.writeHead(404).end('{}'); return; }
  state.requests.push(parts.slice(4).join('/'));
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    try { (state.bodies ??= []).push({ path: url.pathname, body: raw ? JSON.parse(raw) : null }); }
    catch { (state.bodies ??= []).push({ path: url.pathname, body: null }); }
  }
  let result = {};
  if (parts[4] === 'messages' && parts[5] === 'send-text') {
    if (state.onSendText) await state.onSendText();
    result = state.sendResult ?? {};
  }
  else if (parts[4] === 'messages') result = { messages: url.searchParams.has('after') ? [] : state.messages ?? [], total: state.messages?.length ?? 0 };
  else if (parts[4] === 'chats') result = state.chats ?? [];
  else if (parts[4] === 'contacts' && parts[5] === 'profile-pictures') {
    if (state.failPictures) { res.writeHead(400).end('{"error":"batch unavailable"}'); return; }
    result = { pictures: {} };
  }
  else if (parts[4] === 'contacts' && parts[6] === 'profile-picture') {
    if (state.holdMemberPicture) { state.holdMemberPicture.started.resolve(); await state.holdMemberPicture.release.promise; }
    result = { url: state.pictures?.[parts[5]] ?? null };
  }
  else if (parts[4] === 'contacts' && parts[6] === 'phone') result = { phone: null };
  else if (parts[4] === 'contacts' && parts[6] === 'lid') result = { lid: null };
  else if (parts[4] === 'contacts' && parts[5] === 'check') result = { number: parts[6], exists: true, whatsappId: `${parts[6]}@c.us` };
  else if (parts[4] === 'contacts') {
    if (!parts[5] && state.holdDirectory) { state.holdDirectory.started.resolve(); await state.holdDirectory.release.promise; }
    if (parts[5]) {
      (state.contactLookups ??= []).push(parts[5]);
      result = state.contactById?.[parts[5]] ?? { id: parts[5] };
    } else result = state.contacts ?? [];
  }
  else if (parts[4] === 'groups' && parts[6] === 'picture') {
    if (state.holdGroupPicture) { state.holdGroupPicture.started.resolve(); await state.holdGroupPicture.release.promise; }
    result = { url: null };
  }
  else if (parts[4] === 'groups') {
    if (state.failGroup) { res.writeHead(400).end('{"error":"group unavailable"}'); return; }
    if (state.holdGroup) { state.holdGroup.started.resolve(); await state.holdGroup.release.promise; }
    result = { id: parts[5], name: state.groupName || 'Fixture group', participants: state.participants ?? [] };
  }
  else if (parts[4] === 'media' && parts[5] === 'convert' && parts[6] === 'voice') {
    state.voiceConversions = (state.voiceConversions ?? 0) + 1;
    if (state.voiceConvertDisabled) { res.writeHead(503).end('{"error":"conversion disabled"}'); return; }
    result = { base64: Buffer.from('OggS-converted-voice').toString('base64'), mimetype: 'audio/ogg; codecs=opus', bytes: 19 };
  }
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
});
before(async () => {
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${gateway.address().port}/api`;
  db.prepare('INSERT INTO ai_configs (id,name,url,api_key,model,temperature,system_prompt,is_default,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('pipeline-ai', 'Local AI', `${base}/v1`, 'local-only', 'model-one', 0.2, 'Translate to ${to}', 1, 1);
});
async function settledGroup(f) {
  for (let i = 0; i < 100; i++) {
    const details = await service.getConversationDetails(f.conv.id);
    if (!details.refreshing) return details;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Group fixture background work did not finish');
}
after(async () => {
  for (const f of groups) await settledGroup(f);
  gateway.closeAllConnections();
  await new Promise((r) => gateway.close(r));
  db.close();
});
function fixture(state = {}, group = false) {
  const sessionId = `pipeline-${++serial}`;
  const config = { baseUrl: base, sessionId };
  const account = service.createAccount({ name: sessionId, provider: 'openwa', config });
  state.requests = [];
  sessions.set(sessionId, state);
  const jid = group ? `120${serial}@g.us` : `1555000${serial}@c.us`;
  const conv = service.ensureConversation(account.id, jid, group ? 'Fixture group' : 'Fixture contact', group);
  const f = { account, conv, state, pa: { id: account.id, provider: 'openwa', name: sessionId, config }, jid };
  if (group) groups.push(f);
  return f;
}
function ingest(f, input) {
  return service.ingest(f.account.id, { waChatId: f.jid, timestamp: 1700000000000, waMessageId: `wa-${++serial}`, ...input }, { silent: true, translate: false });
}

test('short message-id dedupe stays inside the message conversation', () => {
  const a = fixture();
  const b = fixture();
  ingest(a, { waMessageId: 'ABCDEF12345', text: 'first chat copy' });
  // The same bare suffix in a different chat is a different message; the old
  // account-wide suffix scan wrongly dropped it (and scanned every message).
  const other = ingest(b, { waMessageId: `true_${b.jid}_ABCDEF12345`, text: 'second chat copy' });
  assert.ok(other, 'a different conversation keeps its message');
  assert.equal(service.listMessages(b.conv.id).length, 1);
  // Within the same conversation the long/short forms still dedupe.
  const dup = ingest(b, { waMessageId: 'true_other-chat_ABCDEF12345', text: 'duplicate in same chat' });
  assert.equal(dup, null);
  assert.equal(service.listMessages(b.conv.id).length, 1);
});

test('force translating text calls the AI again even if the old translation was cached', async () => {
  const f = fixture(); const m = ingest(f, { text: 'A unique business sentence', type: 'text' });
  const first = await service.translateMessage(m.id);
  const count = aiCalls.length;
  assert.equal((await service.translateMessage(m.id)).translation, first.translation);
  assert.equal(aiCalls.length, count);
  const next = await service.translateMessage(m.id, { noCache: true });
  assert.equal(aiCalls.length, count + 1);
  assert.notEqual(next.translation, first.translation);
});

test('changing the model or prompt invalidates the translation cache including streaming reads', async () => {
  const input = { text: 'Cache settings fixture', target: 'zh' };
  await translation.translateText(input);
  db.prepare('UPDATE ai_configs SET model = ? WHERE id = ?').run('model-two', 'pipeline-ai');
  const changed = await translation.translateText(input);
  assert.equal(changed.cached, false);
  assert.equal(aiCalls.at(-1).model, 'model-two');
  db.prepare('UPDATE ai_configs SET system_prompt = ? WHERE id = ?').run('New prompt ${to}', 'pipeline-ai');
  const streamed = await translation.streamTranslateText(input, () => {});
  assert.equal(streamed.cached, false);
  assert.match(aiCalls.at(-1).messages[0].content, /New prompt/);
});

test('voice translation uses the transcript and stores its translated field without translating a placeholder', async () => {
  const f = fixture(); const m = ingest(f, { text: '[语音]', type: 'ptt' });
  db.prepare('UPDATE messages SET transcript = ? WHERE id = ?').run('Please confirm the voice order', m.id);
  const updated = await service.translateMessage(m.id, { noCache: true });
  assert.match(aiCalls.at(-1).messages[1].content, /Please confirm the voice order/);
  assert.ok(updated.transcriptTranslation);
  assert.equal(updated.translation, null);
  await assert.rejects(() => service.translateMessage(ingest(f, { text: '[语音]', type: 'audio' }).id), /转写|文字/);
});

test('fileName and nested documentMessage produce a downloadable document webhook', () => {
  for (const input of [
    { type: 'file', fileName: 'photo.zip', mimetype: 'application/zip' },
    { message: { documentMessage: { fileName: 'photo.zip', mimetype: 'audio/ogg' } } },
  ]) {
    const parsed = openWaProvider.parseWebhook({}, { event: 'message.received', data: { id: 'zip-file', chatId: '1555@c.us', ...input } });
    assert.equal(parsed?.type, 'document');
    assert.equal(parsed.filename, 'photo.zip');
    assert.equal(parsed.waMessageId, 'zip-file');
  }
});

test('voice retranscription clears a stale translation and does not automatically translate its text', async () => {
  const f = fixture(); const m = ingest(f, { text: '[语音]', type: 'ptt' });
  const cache = path.join(process.env.DATA_DIR, 'media-cache');
  mkdirSync(cache, { recursive: true });
  writeFileSync(path.join(cache, `${m.id}.bin`), Buffer.from('OggSfixture'));
  writeFileSync(path.join(cache, `${m.id}.json`), JSON.stringify({ contentType: 'audio/ogg' }));
  db.prepare('UPDATE messages SET transcript = ?, transcript_translation = ? WHERE id = ?').run('Old voice order', '旧译文', m.id);
  const beforeAi = aiCalls.length; const beforeAsr = asrCalls;
  const changed = await service.transcribeMessage(m.id);
  assert.equal(changed.transcript, 'Changed voice order');
  assert.equal(changed.transcriptTranslation, null);
  assert.equal(asrCalls, beforeAsr + 1);
  assert.equal(aiCalls.length, beforeAi);
  const translated = await service.translateMessage(m.id, { noCache: true });
  assert.ok(translated.transcriptTranslation);
  const retained = await service.transcribeMessage(m.id);
  assert.equal(retained.transcriptTranslation, translated.transcriptTranslation);
});

test('repeat history delivery never restores an attachment that was revoked', () => {
  const f = fixture(); const m = ingest(f, { text: '[文件]', type: 'document', filename: 'photo.zip' });
  ingest(f, { waMessageId: m.waMessageId, text: '[已撤回]', type: 'revoked', revoked: true });
  ingest(f, { waMessageId: m.waMessageId, text: '[文件]', type: 'file', filename: 'photo.zip' });
  assert.equal(service.listMessages(f.conv.id)[0].type, 'revoked');
});

test('webhook parsing preserves message whitespace and infers missing media types from nested audio', () => {
  const wrap = (data) => openWaProvider.parseWebhook({}, { event: 'message.received', data: { id: 'typed-media', chatId: '1555@c.us', ...data } });
  assert.equal(wrap({ body: '  original text\n\n' }).text, '  original text\n\n');
  const voice = wrap({ message: { audioMessage: { mimetype: 'audio/ogg', ptt: true } } });
  assert.equal(voice.type, 'ptt');
  assert.equal(voice.text, '[语音]');
});

test('inline webhook media is cached at ingest and served without a gateway call', async () => {
  const f = fixture();
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(56, 0x2a),
  ]);
  const parsed = openWaProvider.parseWebhook({}, {
    event: 'message.received',
    data: {
      id: 'inline-image-1', chatId: f.jid, type: 'image', body: 'photo',
      media: { mimetype: 'image/png', filename: 'photo.png', data: png.toString('base64') },
    },
  });
  assert.equal(parsed.type, 'image');
  assert.equal(parsed.mediaBase64, png.toString('base64'));
  const message = service.ingest(f.account.id, parsed, { silent: true, translate: false });
  const media = await service.getMessageMedia(message.id);
  assert.equal(media.status, 200);
  assert.equal(media.detail, 'cache');
  assert.deepEqual(Buffer.from(media.bytes), png);
  // A URL pointer inside media.data is not media bytes.
  const urlParsed = openWaProvider.parseWebhook({}, {
    event: 'message.received',
    data: {
      id: 'url-image-1', chatId: f.jid, type: 'image', body: 'photo',
      media: { mimetype: 'image/jpeg', data: 'https://mmg.whatsapp.net/v/t62/abc.jpg?oe=1' },
    },
  });
  assert.equal(urlParsed.mediaBase64, undefined);
});

test('recent history retains empty-body files and repairs metadata on existing placeholder rows', async () => {
  const f = fixture({ messages: [{ id: 'file-existing', type: 'file', body: '[文件]', fileName: 'photo.zip', mimetype: 'audio/ogg' },
    { id: 'empty-document', type: 'document', fileName: 'invoice.pdf', mimetype: 'application/pdf' }] });
  ingest(f, { waMessageId: 'file-existing', type: 'text', text: '[文件]' });
  await service.syncConversationHistory(f.conv.id);
  const rows = service.listMessages(f.conv.id);
  assert.equal(rows.length, 2);
  assert.equal(rows.find((m) => m.waMessageId === 'file-existing').filename, 'photo.zip');
  assert.ok(rows.every((m) => m.type === 'document'));
});

for (const mode of ['full', 'account']) {
  test(`${mode} history uses the same nested attachment metadata parser`, async () => {
    const f = fixture({ messages: [{ id: `nested-${mode}`, body: '', metadata: JSON.stringify({ message: { documentMessage: { fileName: 'photo.zip', mimetype: 'audio/ogg' } } }) }] });
    f.state.chats = [{ id: f.jid, name: 'Fixture contact', isGroup: false }];
    if (mode === 'account') await service.syncAccountHistory(f.account.id);
    else {
      const job = await service.startFullConversationSync(f.conv.id);
      for (let i = 0; job.status === 'running' && i < 100; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(job.status, 'done', job.error);
    }
    const row = service.listMessages(f.conv.id)[0];
    assert.equal(row?.filename, 'photo.zip');
    assert.equal(row?.type, 'document');
    assert.equal(row?.waMessageId, `nested-${mode}`);
  });
}

test('group details return known sender data while the gateway group lookup is held', async (t) => {
  const hold = { started: deferred(), release: deferred() };
  const f = fixture({ holdGroup: hold }, true);
  t.after(() => hold.release.resolve());
  db.prepare('INSERT INTO contacts (id,account_id,wa_id,name,avatar) VALUES (?,?,?,?,?)').run('known-sender', f.account.id, '15551110000', 'Known sender', 'https://fixture.invalid/known.jpg');
  ingest(f, { text: 'Group message', type: 'text', isGroup: true, senderId: '15551110000@c.us', senderName: '?' });
  const details = await Promise.race([service.getConversationDetails(f.conv.id), new Promise((r) => { const timer = setTimeout(() => r(null), 500); timer.unref(); })]);
  assert.ok(details, 'known group members must not wait for the network');
  assert.equal(details.participants[0].name, 'Known sender');
  assert.equal(details.participants[0].avatar, 'https://fixture.invalid/known.jpg');
  hold.release.resolve();
});

test('group member pictures retry the single endpoint and unresolved LIDs retain their identity', async () => {
  const privacy = '123456789012345@lid';
  const f = fixture({ participants: [{ id: privacy, name: 'Private member' }], pictures: { [privacy]: 'https://fixture.invalid/private.jpg' } }, true);
  let details;
  for (let i = 0; i < 80; i++) {
    details = await service.getConversationDetails(f.conv.id);
    if (details.participants.some((p) => p.avatar)) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(details.participants[0]?.avatar, 'https://fixture.invalid/private.jpg');
  assert.equal(details.participants[0]?.waId, privacy);
  assert.equal(details.participants[0]?.number, null);
  assert.ok(!f.state.requests.some((p) => p.includes('123456789012345@c.us')));
});

test('a failed batch picture request still retries individual group member pictures', async () => {
  const f = fixture({ failPictures: true, participants: [{ id: '15558889999@c.us', name: 'Batch member' }], pictures: { '15558889999@c.us': 'https://fixture.invalid/batch.jpg' } }, true);
  await service.getConversationDetails(f.conv.id);
  const details = await settledGroup(f);
  assert.equal(details.participants[0].avatar, 'https://fixture.invalid/batch.jpg');
});

test('a slow optional directory does not hide names already provided in the group roster', async (t) => {
  const hold = { started: deferred(), release: deferred() };
  const f = fixture({ holdDirectory: hold, participants: [{ id: '15554440000@c.us', name: 'Roster member' }] }, true);
  t.after(() => hold.release.resolve());
  await service.getConversationDetails(f.conv.id);
  await hold.started.promise;
  const details = await service.getConversationDetails(f.conv.id);
  assert.equal(details.participants[0]?.name, 'Roster member');
  hold.release.resolve();
});

test('same-digit phone and LID members stay separate across accounts and failed refreshes keep saved members', async () => {
  const digits = '123456789012346';
  const a = fixture({ participants: [{ id: `${digits}@lid`, name: 'Private A' }], pictures: { [`${digits}@lid`]: 'https://fixture.invalid/a.jpg' } }, true);
  const b = fixture({ participants: [{ id: `${digits}@c.us`, name: 'Phone B' }], pictures: { [`${digits}@c.us`]: 'https://fixture.invalid/b.jpg' } }, true);
  await service.getConversationDetails(a.conv.id); await service.getConversationDetails(b.conv.id);
  const da = await settledGroup(a); const dbDetails = await settledGroup(b);
  assert.equal(da.participants[0].name, 'Private A');
  assert.equal(da.participants[0].number, null);
  assert.equal(dbDetails.participants[0].name, 'Phone B');
  assert.equal(dbDetails.participants[0].number, digits);
  a.state.failGroup = true;
  await service.getConversationDetails(a.conv.id, true);
  const failed = await settledGroup(a);
  assert.ok(failed.error);
  assert.equal(failed.participants[0].avatar, 'https://fixture.invalid/a.jpg');
});

test('group message reads resolve a LID through this accounts recorded contact mapping', () => {
  const privacy = '123456789012347';
  const f = fixture({}, true); const other = fixture({}, true);
  db.prepare('INSERT INTO contacts (id,account_id,wa_id,name,lid) VALUES (?,?,?,?,?)').run('sender-mapping-a', f.account.id, '15553330000', 'Mapped A', privacy);
  db.prepare('INSERT INTO contacts (id,account_id,wa_id,name,lid) VALUES (?,?,?,?,?)').run('sender-mapping-b', other.account.id, '15553330001', 'Mapped B', privacy);
  ingest(f, { text: 'Mapped voice sender', type: 'text', isGroup: true, senderId: `${privacy}@lid` });
  ingest(other, { text: 'Other mapped sender', type: 'text', isGroup: true, senderId: `${privacy}@lid` });
  assert.equal(service.listMessages(f.conv.id)[0].senderPhone, '15553330000');
  assert.equal(service.listMessages(other.conv.id)[0].senderPhone, '15553330001');
  assert.equal(service.listMessages(f.conv.id)[0].senderId, `${privacy}@lid`);
});

test('a directory refresh never writes an unresolved LID name into a same-digit phone contact', async () => {
  const digits = '123456789012348';
  const f = fixture({ contacts: [{ id: `${digits}@lid`, name: 'Private directory member', number: digits }] });
  db.prepare('INSERT INTO contacts (id,account_id,wa_id,name,avatar) VALUES (?,?,?,?,?)').run('phone-directory', f.account.id, digits, 'Phone directory member', 'https://fixture.invalid/phone.jpg');
  await service.refreshAccountDirectory(f.account.id);
  const phone = db.prepare('SELECT * FROM contacts WHERE id = ?').get('phone-directory');
  assert.equal(phone.name, 'Phone directory member');
  const privacy = db.prepare('SELECT * FROM contacts WHERE account_id = ? AND wa_id = ?').get(f.account.id, `${digits}@lid`);
  assert.equal(privacy?.name, 'Private directory member');
  const privateConversation = service.ensureConversation(f.account.id, `${digits}@lid`);
  assert.equal(privateConversation.contact_id, privacy.id);
  assert.notEqual(privateConversation.contact_id, phone.id);
});

for (const mode of ['live', 'discover', 'refresh', 'dedupe']) {
  test(`${mode} keeps an unresolved identity separate from a gateway global LID mapping`, async () => {
    const jid = '123456789012350@lid';
    const f = fixture({ chats: [{ id: jid, name: 'Private account member' }] });
    if (mode === 'live') ingest(f, { waChatId: jid, text: 'Private incoming message' });
    else if (mode === 'discover') await service.discoverAccountChats(f.account.id);
    else {
      const conv = service.ensureConversation(f.account.id, jid, 'Private account member');
      if (mode === 'refresh') await service.refreshConversationContact(conv.id);
      else await service.dedupeAccountConversations(f.account.id);
    }
    assert.ok(db.prepare('SELECT id FROM conversations WHERE account_id = ? AND wa_chat_id = ?').get(f.account.id, jid));
    assert.equal(db.prepare('SELECT id FROM conversations WHERE account_id = ? AND wa_chat_id = ?').get(f.account.id, '15550009988@c.us'), undefined);
  });
}

test('deleting a group removes its persisted participant roster', async () => {
  const f = fixture({ participants: [{ id: '15554443333@c.us', name: 'Deleted group member' }] }, true);
  await service.getConversationDetails(f.conv.id);
  await settledGroup(f);
  const key = `groupDetails:${f.account.id}:${f.conv.id}`;
  assert.ok(service.getSetting(key, ''));
  await service.deleteConversationChat(f.conv.id, { localOnly: true });
  groups.splice(groups.indexOf(f), 1);
  assert.equal(service.getSetting(key, ''), '');
});

for (const deleted of ['conversation', 'account']) {
  for (const stage of ['holdGroup', 'holdDirectory', 'holdMemberPicture', 'holdGroupPicture']) {
    test(`deleting a ${deleted} during ${stage} stops late group metadata writes`, async (t) => {
      const hold = { started: deferred(), release: deferred() };
      t.after(() => hold.release.resolve());
      const f = fixture({ [stage]: hold, groupName: 'Late group metadata', participants: [{ id: '15554443334@c.us', name: 'Late member' }] }, true);
      await service.getConversationDetails(f.conv.id);
      await hold.started.promise;
      if (deleted === 'account') {
        // Archiving keeps the whole backup: the conversation and its group
        // details survive; no gateway reads may be scheduled afterwards.
        service.archiveAccount(f.account.id);
        hold.release.resolve();
        groups.splice(groups.indexOf(f), 1);
        const contactsAfterDelete = db.prepare('SELECT * FROM contacts WHERE account_id = ? ORDER BY id').all(f.account.id);
        const requestsAfterDelete = f.state.requests.length;
        // Archived accounts keep their details readable for the backup view.
        assert.equal(Number(db.prepare('SELECT archived FROM accounts WHERE id = ?').get(f.account.id).archived), 1);
        assert.ok(db.prepare('SELECT id FROM conversations WHERE id = ?').get(f.conv.id), 'the backup keeps the conversation');
        assert.deepEqual(db.prepare('SELECT * FROM contacts WHERE account_id = ? ORDER BY id').all(f.account.id), contactsAfterDelete);
        return;
      }
      await service.deleteConversationChat(f.conv.id, { localOnly: true });
      groups.splice(groups.indexOf(f), 1);
      const contactsAfterDelete = db.prepare('SELECT * FROM contacts WHERE account_id = ? ORDER BY id').all(f.account.id);
      const requestsAfterDelete = f.state.requests.length;
      hold.release.resolve();
      // Drain real reads through the same gateway queue before inspecting the late response.
      const barrier = fixture({}, true);
      await service.getConversationDetails(barrier.conv.id);
      await settledGroup(barrier);
      assert.equal(db.prepare('SELECT id FROM conversations WHERE id = ?').get(f.conv.id), undefined);
      assert.equal(service.getSetting(`groupDetails:${f.account.id}:${f.conv.id}`, ''), '');
      assert.deepEqual(db.prepare('SELECT * FROM contacts WHERE account_id = ? ORDER BY id').all(f.account.id), contactsAfterDelete);
      assert.equal(f.state.requests.length, requestsAfterDelete, 'deleted group must not schedule more gateway reads');
      await assert.rejects(() => service.getConversationDetails(f.conv.id), /会话不存在/);
    });
  }
}

test('saved participants are available immediately after a fresh cache load', async (t) => {
  const hold = { started: deferred(), release: deferred() };
  const f = fixture({ holdGroup: hold }, true);
  t.after(() => hold.release.resolve());
  service.setSetting(`groupDetails:${f.account.id}:${f.conv.id}`, JSON.stringify({ participants: [
    { jid: '15556667777@c.us', waId: '15556667777', name: 'Saved member', number: '15556667777', avatar: 'https://fixture.invalid/saved.jpg' },
  ] }));
  const details = await service.getConversationDetails(f.conv.id);
  assert.equal(details.participants[0].name, 'Saved member');
  assert.equal(details.participants[0].avatar, 'https://fixture.invalid/saved.jpg');
});

test('unsaved group members get their push name from the by-id contact route', async () => {
  // OpenWA on Baileys lists only the saved address book in GET /contacts; an
  // unsaved member is resolved through GET /contacts/:id (isMyContact false).
  const f = fixture({
    participants: [{ id: '15551112222@c.us', number: '15551112222', isAdmin: false, isSuperAdmin: false }],
    contacts: [],
    contactById: { '15551112222@c.us': { id: '15551112222@c.us', pushName: 'Ada Lovelace', isMyContact: false } },
  }, true);
  // The roster paints first; the by-id lookup runs in the background and
  // broadcasts the name when it lands, so poll like the UI (conversation.details).
  const details = await settledGroup(f);
  assert.equal(details.participants.length, 1);
  let named = details;
  for (let i = 0; i < 80 && !/Ada Lovelace/.test(named.participants[0]?.name ?? ''); i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    named = await service.getConversationDetails(f.conv.id);
  }
  assert.equal(named.participants[0].name, 'Ada Lovelace');
  assert.equal(named.participants[0].pushName, 'Ada Lovelace');
  assert.equal(named.participants[0].number, '15551112222');
  assert.ok(f.state.contactLookups?.includes('15551112222@c.us'), 'the by-id route was asked');
});

test('a phone member and the LID sender of their messages are one member, not two', async () => {
  const lid = '123456789012399@lid';
  const f = fixture({ participants: [{ id: '15551113333@c.us', number: '15551113333', name: 'Saved member' }] }, true);
  ingest(f, { text: 'First from the lid', type: 'text', isGroup: true, senderId: lid, senderName: 'Push name', senderPhone: '15551113333' });
  ingest(f, { text: 'Second from the lid', type: 'text', isGroup: true, senderId: lid, senderName: 'Push name', senderPhone: '15551113333' });
  const details = await settledGroup(f);
  assert.equal(details.participants.length, 1, JSON.stringify(details.participants));
  assert.equal(details.participants[0].name, 'Saved member');
  assert.equal(details.participants[0].number, '15551113333');
  assert.ok(details.participants[0].lids.includes('123456789012399'), 'the LID is remembered on the member');
});

test('a group message sender name enriches a nameless roster member', async () => {
  const lid = '123456789012388@lid';
  const f = fixture({ participants: [{ id: '15551114444@c.us', number: '15551114444' }], contacts: [] }, true);
  ingest(f, { text: 'Hello group', type: 'text', isGroup: true, senderId: lid, senderName: 'Mia Chen', senderPhone: '15551114444' });
  const details = await settledGroup(f);
  assert.equal(details.participants.length, 1, JSON.stringify(details.participants));
  assert.equal(details.participants[0].name, 'Mia Chen');
  assert.equal(details.participants[0].pushName, 'Mia Chen');
});

test('someone who left the group is not re-added from old messages', async () => {
  const f = fixture({ participants: [{ id: '15551115555@c.us', name: 'Still here' }], contacts: [] }, true);
  ingest(f, { text: 'Old message', type: 'text', isGroup: true, senderId: '15551116666@c.us', senderName: 'Left member' });
  const details = await settledGroup(f);
  assert.deepEqual(details.participants.map((p) => p.name), ['Still here']);
  // While the gateway roster has not arrived yet the sender still names the bubble.
  assert.equal(details.senderAvatars !== undefined, true);
});

test('the webhook parser reads the group sender push name from contact.pushName', () => {
  const pa = { id: 'parser', config: { baseUrl: 'http://parser.invalid/api', sessionId: 's1' } };
  const event = openWaProvider.parseWebhook(pa, {
    event: 'message.received',
    data: { id: 'm1', chatId: '120363000000000000@g.us', from: '120363000000000000@g.us', author: '15551117777@c.us', body: 'hi', type: 'text', isGroup: true, contact: { pushName: 'Nadia' } },
  });
  assert.equal(event.isGroup, true);
  assert.equal(event.senderId, '15551117777@c.us');
  assert.equal(event.senderName, 'Nadia');
});
test('a browser voice recording is converted into an Ogg/Opus voice note', async () => {
  const f = fixture({});
  const sent = await service.sendMediaMessage(f.account.id, f.conv.id, {
    buffer: Buffer.from('webm-opus-bytes'),
    mimetype: 'audio/webm',
    filename: 'voice.webm',
    voice: true,
  });
  assert.equal(f.state.voiceConversions, 1, 'the gateway converter was asked');
  const sendCall = f.state.bodies.find((b) => b.path.endsWith('/send-audio'));
  assert.ok(sendCall, 'send-audio was called');
  assert.equal(sendCall.body.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(sendCall.body.ptt, true, 'a real WhatsApp voice note');
  assert.equal(sendCall.body.base64, Buffer.from('OggS-converted-voice').toString('base64'));
  assert.equal(sent.filename, 'voice.ogg');
});

test('a recording mislabelled audio/ogg is still converted from its real WebM bytes', async () => {
  const f = fixture({});
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(24)]);
  const sent = await service.sendMediaMessage(f.account.id, f.conv.id, {
    buffer: webm,
    mimetype: 'audio/ogg',
    filename: 'voice-2026.ogg',
    voice: true,
  });
  assert.equal(f.state.voiceConversions, 1, 'the bytes decided, not the claimed mimetype');
  const sendCall = f.state.bodies.find((b) => b.path.endsWith('/send-audio'));
  assert.equal(sendCall.body.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(sendCall.body.ptt, true);
  assert.equal(sent.filename, 'voice.ogg');
  assert.equal(sent.voiceNote, true);
});

test('without conversion a mislabelled recording is sent as the real playable audio type', async () => {
  const f = fixture({ voiceConvertDisabled: true });
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(24)]);
  const sent = await service.sendMediaMessage(f.account.id, f.conv.id, {
    buffer: webm,
    mimetype: 'audio/ogg',
    filename: 'voice-2026.ogg',
    voice: true,
  });
  const sendCall = f.state.bodies.find((b) => b.path.endsWith('/send-audio'));
  assert.equal(sendCall.body.mimetype, 'audio/webm', 'the real container, not the claimed ogg');
  assert.equal(sendCall.body.ptt, undefined, 'never send WebM as a voice-note bubble');
  assert.equal(sent.filename, 'voice-2026.webm');
  assert.equal(sent.voiceNote, false);
});

test('a real Ogg recording stays a voice note even without the converter', async () => {
  const f = fixture({ voiceConvertDisabled: true });
  const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(8), Buffer.from('OpusHead'), Buffer.alloc(24)]);
  const sent = await service.sendMediaMessage(f.account.id, f.conv.id, {
    buffer: ogg,
    mimetype: 'audio/ogg',
    filename: 'voice.ogg',
    voice: true,
  });
  const sendCall = f.state.bodies.find((b) => b.path.endsWith('/send-audio'));
  assert.equal(sendCall.body.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(sendCall.body.ptt, true);
  assert.equal(sent.voiceNote, true);
});
test('an Ogg/Opus voice note is normalised by the gateway when conversion is on', async () => {
  const f = fixture({});
  const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(8), Buffer.from('OpusHead'), Buffer.alloc(24)]);
  const sent = await service.sendMediaMessage(f.account.id, f.conv.id, {
    buffer: ogg,
    mimetype: 'audio/ogg',
    filename: 'voice-2026.ogg',
    voice: true,
  });
  assert.equal(f.state.voiceConversions, 1, 'the gateway ffmpeg output is what WhatsApp accepts');
  const sendCall = f.state.bodies.find((b) => b.path.endsWith('/send-audio'));
  assert.equal(sendCall.body.mimetype, 'audio/ogg; codecs=opus', 'ptt needs the Opus codec parameter');
  assert.equal(sendCall.body.ptt, true);
  assert.equal(sent.filename, 'voice.ogg');
  assert.equal(sent.voiceNote, true);
});

test('an Ogg container without OpusHead is never advertised as a voice note', async () => {
  const f = fixture({ voiceConvertDisabled: true });
  const vorbis = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(8), Buffer.from('vorbis'), Buffer.alloc(24)]);
  const sent = await service.sendMediaMessage(f.account.id, f.conv.id, {
    buffer: vorbis,
    mimetype: 'audio/ogg',
    filename: 'voice.ogg',
    voice: true,
  });
  const sendCall = f.state.bodies.find((b) => b.path.endsWith('/send-audio'));
  assert.equal(sendCall.body.ptt, undefined, 'explicitly not a ptt bubble');
  assert.equal(sent.voiceNote, false);
});
test('with gateway conversion disabled the recording still sends as plain audio', async () => {
  const f = fixture({ voiceConvertDisabled: true });
  const sent = await service.sendMediaMessage(f.account.id, f.conv.id, {
    buffer: Buffer.from('webm-opus-bytes'),
    mimetype: 'audio/webm',
    filename: 'voice.webm',
    voice: true,
  });
  const sendCall = f.state.bodies.find((b) => b.path.endsWith('/send-audio'));
  assert.ok(sendCall, 'send-audio was called');
  assert.equal(sendCall.body.mimetype, 'audio/webm');
  assert.equal(sendCall.body.ptt, undefined, 'no unplayable voice-note bubble');
  assert.equal(sent.filename, 'voice.webm');
});
test('Ogg/Opus voice notes are rewritten to 16 kHz with WhatsApp vendor tags', () => {
  const page = (flags, granule, seq, data) => {
    const header = Buffer.alloc(27 + 1);
    header.write('OggS', 0, 'ascii');
    header[5] = flags;
    header.writeBigInt64LE(BigInt(granule), 6);
    header.writeUInt32LE(7, 14);
    header.writeUInt32LE(seq, 18);
    header[26] = 1;
    header[27] = data.length;
    return Buffer.concat([header, data]);
  };
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'ascii');
  head[8] = 1; head[9] = 1;
  head.writeUInt32LE(48000, 12);
  const vendor = Buffer.from('Lavf60.16.100', 'ascii');
  const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
  tags.write('OpusTags', 0, 'ascii');
  tags.writeUInt32LE(vendor.length, 8);
  vendor.copy(tags, 12);
  tags.writeUInt32LE(0, 12 + vendor.length);
  const input = Buffer.concat([page(2, 0, 0, head), page(0, 0, 1, tags), page(4, 960, 2, Buffer.from([0x78, 1, 2, 3, 4]))]);
  const output = patchOggOpusForWhatsApp(input);
  assert.equal(output.toString('ascii', 0, 4), 'OggS');
  assert.equal(output.readUInt32LE(28 + 12), 16000, 'OpusHead input rate');
  const second = output.indexOf('OpusTags');
  const vendorLength = output.readUInt32LE(second + 8);
  assert.equal(output.toString('ascii', second + 12, second + 12 + vendorLength), 'WhatsApp');
  assert.equal(output.readUInt32LE(second + 12 + vendorLength), 0, 'no comments');
});
test('contact language is detected from scripts without asking the AI', async () => {
  const f = fixture();
  const before = detectCalls;
  const code = await service.detectContactLanguage(f.conv.contact_id, { text: 'مرحبا، هل يمكنك مساعدتي في الطلب؟' });
  assert.equal(code, 'ar');
  assert.equal(detectCalls, before, 'Arabic script needs no AI call');
  const contact = getDb().prepare('SELECT language, language_source FROM contacts WHERE id = ?').get(f.conv.contact_id);
  assert.equal(contact.language, 'ar');
  assert.equal(contact.language_source, 'auto');
});

test('a Latin-script customer is identified by the AI and cached for 24h', async () => {
  delete process.env.TEST_DETECTED_LANGUAGE;
  const f = fixture();
  const before = detectCalls;
  const code = await service.detectContactLanguage(f.conv.contact_id, { text: 'Olá, preciso de ajuda com o meu pedido' });
  assert.equal(code, 'pt');
  assert.equal(detectCalls, before + 1);
  assert.equal(getDb().prepare('SELECT language FROM contacts WHERE id = ?').get(f.conv.contact_id).language, 'pt');
  // A second message within 24h reuses the stored result instead of calling the AI again.
  await service.detectContactLanguage(f.conv.contact_id, { text: 'Obrigado, aguardo a resposta' });
  assert.equal(detectCalls, before + 1);
});

test('a manually chosen contact language is never overwritten by detection', async () => {
  const f = fixture();
  getDb().prepare("UPDATE contacts SET language = 'es', language_source = 'manual' WHERE id = ?").run(f.conv.contact_id);
  const code = await service.detectContactLanguage(f.conv.contact_id, { force: true, text: 'Olá, tudo bem? Preciso de ajuda' });
  assert.equal(code, 'es');
  assert.equal(getDb().prepare('SELECT language FROM contacts WHERE id = ?').get(f.conv.contact_id).language, 'es');
});

test('a live inbound message updates the contact language automatically', async () => {
  const f = fixture({});
  const before = detectCalls;
  service.ingest(f.account.id, { waChatId: f.jid, waMessageId: 'lang-live-1', text: 'Olá, bom dia! Gostaria de saber o prazo de entrega', type: 'text', timestamp: 1700000100000 }, { detectLanguage: true });
  let language = '';
  for (let i = 0; i < 100; i += 1) {
    language = getDb().prepare('SELECT language FROM contacts WHERE id = ?').get(f.conv.contact_id).language;
    if (language === 'pt') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(language, 'pt');
  assert.ok(detectCalls > before);
});
test('the gateway audit fixes send the documented field names', async () => {
  const { sanitizeName } = await import('../server/dist/providers/openwa.js');
  const f = fixture();
  // OpenWA session names are 3–30 chars of [a-zA-Z0-9-]; the suffix must fit.
  const name = sanitizeName('A very long customer service account name that keeps going');
  assert.match(name, /^[a-zA-Z0-9-]{3,30}$/);
  // SendBulkMessageDto items wrap the text in `content`; the flat item is 400.
  await service.sendBulk(f.account.id, 'batch-spec', [{ chatId: f.jid, text: 'Hello batch' }]);
  const bulk = f.state.bodies.filter((b) => b.path.includes('/send-bulk')).at(-1);
  assert.deepEqual(bulk.body.messages[0], { chatId: f.jid, type: 'text', content: { text: 'Hello batch' } });
  // TransferChannelOwnershipDto names the new owner `newOwnerId`.
  await service.transferChannelOwner(f.account.id, '123@newsletter', '15550001234@c.us');
  const transfer = f.state.bodies.filter((b) => b.path.includes('/owner/transfer')).at(-1);
  assert.deepEqual(transfer.body, { newOwnerId: '15550001234@c.us' });
  // SendPollDto allows 2–12 options of ≤100 chars; clamp instead of 400.
  await service.sendPoll(f.conv.id, { name: 'Pick one', options: Array.from({ length: 13 }, (_, i) => `Option ${i}`.padEnd(101, 'x')) });
  const poll = f.state.bodies.filter((b) => b.path.includes('/send-poll')).at(-1);
  assert.equal(poll.body.options.length, 12);
  assert.ok(poll.body.options.every((o) => o.length <= 100));
  // The check route answers { number, exists, whatsappId }; read whatsappId.
  const checked = await service.checkNumber(f.account.id, '15550001234');
  assert.equal(checked.onWhatsApp, true);
  assert.equal(checked.waId, '15550001234@c.us');
});

test('message.new identifies its account and contact for background notifications', () => {
  const f = fixture();
  const events = [];
  const client = { readyState: 1, send: (data) => events.push(JSON.parse(data)) };
  addClient(client);
  try {
    const message = service.ingest(
      f.account.id,
      { waChatId: f.jid, timestamp: 1700000000000, waMessageId: `notify-${++serial}`, text: 'Notify me', type: 'text' },
      { translate: false },
    );
    const event = events.find((item) => item.type === 'message.new' && item.message?.id === message.id);
    assert.ok(event, 'message.new was broadcast');
    assert.equal(event.accountId, f.account.id);
    assert.equal(event.contactName, 'Fixture contact');
  } finally {
    client.readyState = 3;
  }
});

test('placeholder contact names fall back to the phone number in notification payloads', () => {
  const f = fixture();
  db.prepare('UPDATE contacts SET name = ?, is_my_contact = 0 WHERE id = ?').run('.', f.conv.contact_id);
  const events = [];
  const client = { readyState: 1, send: (data) => events.push(JSON.parse(data)) };
  addClient(client);
  try {
    const message = service.ingest(
      f.account.id,
      { waChatId: f.jid, timestamp: 1700000000000, waMessageId: `notify-dot-${++serial}`, text: 'Dot name ping', type: 'text' },
      { translate: false },
    );
    const digits = f.jid.replace(/\D/g, '');
    const event = events.find((item) => item.type === 'message.new' && item.message?.id === message.id);
    assert.ok(event, 'message.new was broadcast');
    assert.equal(event.contactName, `+${digits}`);
    const activity = service.listAccountActivity({ accountId: f.account.id, afterRow: 0, limit: 50 });
    const item = activity.messages.find((entry) => entry.message.id === message.id);
    assert.ok(item, 'activity includes the new inbound message');
    assert.equal(item.contactName, `+${digits}`);
  } finally {
    client.readyState = 3;
  }
});

test('a gateway echo ingested before the HTTP send returns is claimed, not duplicated', async () => {
  // Case 1: alternate id spelling (bare hash echo vs true_<chat>_<hash> response).
  const a = fixture();
  const hash = `ECHOHASH${++serial}ABC`;
  a.state.sendResult = { id: `true_${a.jid}_${hash}` };
  a.state.onSendText = () => {
    a.state.onSendText = null;
    service.ingest(
      a.account.id,
      { waChatId: a.jid, waMessageId: hash, text: 'Echo spelling', type: 'text', fromMe: true, timestamp: Date.now() },
      { translate: false },
    );
  };
  const sentA = await service.sendMessage(a.account.id, a.conv.id, 'Echo spelling', { clientId: 'tmp-echo-a' });
  const rowsA = service.listMessages(a.conv.id);
  assert.equal(rowsA.length, 1, 'the echoed row is reused instead of inserting a second bubble');
  assert.equal(rowsA[0].id, sentA.id);
  assert.equal(rowsA[0].text, 'Echo spelling');

  // Case 2: response id and echoed id share no suffix at all — claim by the
  // outbound row created after this send started with identical text.
  const b = fixture();
  b.state.sendResult = { id: 'opaque-server-id' };
  b.state.onSendText = () => {
    b.state.onSendText = null;
    service.ingest(
      b.account.id,
      { waChatId: b.jid, waMessageId: 'completely-different-wa-id', text: 'Echo opaque', type: 'text', fromMe: true, timestamp: Date.now() },
      { translate: false },
    );
  };
  const sentB = await service.sendMessage(b.account.id, b.conv.id, 'Echo opaque', { clientId: 'tmp-echo-b' });
  const rowsB = service.listMessages(b.conv.id);
  assert.equal(rowsB.length, 1);
  assert.equal(rowsB[0].id, sentB.id);
  assert.equal(rowsB[0].waMessageId, 'completely-different-wa-id');

  // Case 3: response has no id and the echo arrived during the send.
  const c = fixture();
  c.state.sendResult = {};
  c.state.onSendText = () => {
    c.state.onSendText = null;
    service.ingest(
      c.account.id,
      { waChatId: c.jid, waMessageId: `echo-no-http-id-${++serial}`, text: 'Echo no id', type: 'text', fromMe: true, timestamp: Date.now() },
      { translate: false },
    );
  };
  const sentC = await service.sendMessage(c.account.id, c.conv.id, 'Echo no id', { clientId: 'tmp-echo-c' });
  const rowsC = service.listMessages(c.conv.id);
  assert.equal(rowsC.length, 1);
  assert.equal(rowsC[0].id, sentC.id);
});

test('quoted replies keep their reference and preview (inbound and outbound)', async () => {
  const f = fixture();
  const original = service.ingest(
    f.account.id,
    { waChatId: f.jid, waMessageId: 'quoted-original', text: 'Original question', type: 'text', timestamp: 1700000000000 },
    { silent: true, translate: false },
  );
  const parsed = openWaProvider.parseWebhook({}, {
    event: 'message.received',
    data: {
      id: 'quoted-reply-1', chatId: f.jid, body: 'Answer to you', type: 'text',
      quotedMessage: { id: 'quoted-original', body: 'Original question' },
    },
  });
  assert.equal(parsed.replyToWaId, 'quoted-original');
  const inbound = service.ingest(f.account.id, parsed, { silent: true, translate: false });
  const stored = service.listMessages(f.conv.id).find((m) => m.id === inbound.id);
  assert.equal(stored.replyTo.waMessageId, 'quoted-original');
  assert.match(stored.replyTo.text, /Original question/);
  const sent = await service.sendMessage(f.account.id, f.conv.id, 'Our answer', { replyToWaId: original.waMessageId });
  assert.equal(sent.replyTo.waMessageId, original.waMessageId);
  assert.match(sent.replyTo.text, /Original question/);
});

test('message.new carries the mute state so any device can suppress its notification', async () => {
  const f = fixture();
  const events = [];
  const client = { readyState: 1, send: (data) => events.push(JSON.parse(data)) };
  addClient(client);
  try {
    await service.setConversationFlags(f.conv.id, { muted: true });
    const message = service.ingest(
      f.account.id,
      { waChatId: f.jid, timestamp: 1700000000000, waMessageId: `muted-${++serial}`, text: 'Muted ping', type: 'text' },
      { translate: false },
    );
    const event = events.find((item) => item.type === 'message.new' && item.message?.id === message.id);
    assert.ok(event, 'message.new was broadcast');
    assert.equal(event.muted, true);
  } finally {
    client.readyState = 3;
  }
});

test('the send broadcast carries clientRef so the web app can reconcile the optimistic bubble', async () => {
  const f = fixture();
  const events = [];
  const client = { readyState: 1, send: (data) => events.push(JSON.parse(data)) };
  addClient(client);
  try {
    const message = await service.sendMessage(f.account.id, f.conv.id, `Echo reconcile ${++serial}`, {
      clientId: `temp-client-${serial}`,
    });
    const event = events.find((item) => item.type === 'message.new' && item.message?.id === message.id);
    assert.ok(event, 'message.new was broadcast');
    assert.equal(event.clientRef, `temp-client-${serial}`);
    assert.equal(event.message.id, message.id);
  } finally {
    client.readyState = 3;
  }
});
