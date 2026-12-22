// Run directly with node: tsx loads source without touching the shared dist.
// All data is temporary and every AI request is intercepted in this process.
import assert from 'node:assert/strict';
import { test, after, afterEach } from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { register } from '../server/node_modules/tsx/dist/esm/api/index.mjs';

const tempRoot = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Temp', 'opencode');
mkdirSync(tempRoot, { recursive: true });
const dataDir = mkdtempSync(path.join(tempRoot, 'wa-translation-'));
process.env.DATA_DIR = dataDir;
process.env.SEED_DEMO = '0';
process.env.AI_CONCURRENCY = '2';
register();
const translation = await import('../server/src/translation.ts');
const service = await import('../server/src/service.ts');
const { addClient } = await import('../server/src/ws.ts');
const { getDb } = await import('../server/src/db.ts');
const db = getDb();
const originalFetch = globalThis.fetch;
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await tick();
  }
  assert.ok(check(), 'Expected asynchronous work to reach the requested state');
}
const response = (text) => Response.json({ choices: [{ message: { content: text } }] });
let requests = [];
let respond = async (_request, index) => response(`Translation ${index}`);
globalThis.fetch = async (url, options) => {
  assert.match(String(url), /^https:\/\/translation-fixture\.invalid\//, 'No external AI access is permitted');
  const request = { url: String(url), options, body: typeof options.body === 'string' ? JSON.parse(options.body) : options.body };
  requests.push(request);
  return respond(request, requests.length);
};
db.prepare('INSERT INTO ai_configs (id,name,url,api_key,model,system_prompt,temperature,is_default,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
  .run('test-ai', 'Fixture', 'https://translation-fixture.invalid/v1', 'never-a-real-key', 'model-one', 'Translate into ${to}', 0.2, 1, 1);
let serial = 0;
function fixture(texts) {
  const id = `translation-${++serial}`;
  db.prepare('INSERT INTO accounts (id,name,provider,created_at) VALUES (?,?,?,?)').run(id, id, 'mock', 1);
  const conv = service.ensureConversation(id, `1555000${serial}@c.us`, 'Fixture');
  for (const [i, text] of texts.entries()) {
    db.prepare('INSERT INTO messages (id,conversation_id,account_id,wa_message_id,direction,type,text,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(`${id}-${i}`, conv.id, id, `${id}-wa-${i}`, 'in', 'text', text, i + 1);
  }
  return { id, conv, messageId: `${id}-0` };
}
afterEach(() => {
  requests = [];
  respond = async (_request, index) => response(`Translation ${index}`);
  db.exec('DELETE FROM translate_cache');
});
after(() => {
  globalThis.fetch = originalFetch;
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test('a released permit is reserved for its waiter before a new arrival can take it', async () => {
  const gates = Array.from({ length: 4 }, deferred);
  let active = 0;
  let peak = 0;
  const jobs = [];
  const start = (i) => translation.withAiSlot(() => {
    active++;
    peak = Math.max(peak, active);
    gates[i].promise.then(() => { active--; });
    return gates[i].promise;
  });
  jobs.push(start(0), start(1));
  await tick();
  jobs.push(start(2));
  // Both reactions run in the same microtask turn: release, new arrival,
  // then the old waiter's acquire continuation. A non-atomic handoff overshoots.
  gates[0].promise.then(() => { jobs.push(start(3)); });
  gates[0].resolve();
  await tick();
  gates.forEach((gate) => gate.resolve());
  await Promise.all(jobs);
  assert.equal(peak, 2);
});

test('interactive work takes the next free permit ahead of queued background work', async () => {
  const release = deferred();
  const blockers = [translation.withAiSlot(() => release.promise), translation.withAiSlot(() => release.promise)];
  await tick();
  const order = [];
  const background = Array.from({ length: 6 }, (_, i) => translation.withAiSlot(async () => { order.push(`background-${i}`); }, { priority: 'background' }));
  const interactive = translation.withAiSlot(async () => { order.push('interactive'); });
  release.resolve();
  await Promise.all([...blockers, ...background, interactive]);
  assert.equal(order[0], 'interactive');
});

test('concurrent equivalent translations share one provider request and persist the result', async () => {
  const release = deferred();
  respond = async () => { await release.promise; return response('Shared result'); };
  const input = { text: 'Same incoming message', target: 'zh' };
  const jobs = Array.from({ length: 12 }, () => translation.translateText(input));
  await tick();
  const callsWhilePending = requests.length;
  release.resolve();
  const results = await Promise.all(jobs);
  assert.equal(callsWhilePending, 1);
  assert.equal(requests.length, 1);
  assert.ok(results.every((r) => r.text === 'Shared result'));
  assert.equal((await translation.translateText(input)).cached, true);
});

test('forced translation bypasses both the cache and an older in-flight request', async () => {
  const old = deferred();
  respond = async (_request, index) => {
    if (index === 1) { await old.promise; return response('Older result'); }
    return response('Forced result');
  };
  const input = { text: 'Force this again', target: 'zh' };
  const pending = translation.translateText(input);
  await until(() => requests.length === 1);
  const forced = await translation.translateText({ ...input, noCache: true });
  old.resolve();
  await pending;
  assert.equal(forced.text, 'Forced result');
  assert.equal(requests.length, 2);
  assert.equal((await translation.translateText(input)).text, 'Forced result', 'A stale request must not replace a newer forced result');
  await translation.translateText({ ...input, noCache: true });
  assert.equal(requests.length, 3);
});

test('ordinary callers can join a forced translation already in flight without superseding its cache write', async () => {
  const release = deferred();
  respond = async (_request, index) => {
    if (index === 1) { await release.promise; return response('Forced first result'); }
    return response('Later ordinary result');
  };
  const input = { text: 'Force before ordinary', target: 'en' };
  const forced = translation.translateText({ ...input, noCache: true });
  await until(() => requests.length === 1);
  const ordinary = translation.translateText(input);
  await tick();
  const callsWhilePending = requests.length;
  release.resolve();
  await Promise.all([forced, ordinary]);
  assert.equal(callsWhilePending, 1);
  assert.equal((await translation.translateText(input)).text, 'Forced first result');
});

for (const voice of [false, true]) {
  test(`a late single-message response cannot replace the newer forced ${voice ? 'voice' : 'text'} translation`, async () => {
    const release = deferred();
    respond = async (_request, index) => {
      if (index === 1) { await release.promise; return response('Older message translation'); }
      return response('Forced message translation');
    };
    const f = fixture(['Single message race']);
    if (voice) db.prepare('UPDATE messages SET type = ?, text = ?, transcript = ? WHERE id = ?').run('ptt', '[语音]', 'Voice message race', f.messageId);
    const events = [];
    const client = { readyState: 1, send: (data) => events.push(JSON.parse(data)) };
    addClient(client);
    const older = service.translateMessage(f.messageId);
    await until(() => requests.length === 1);
    await service.translateMessage(f.messageId, { noCache: true });
    release.resolve();
    await older;
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(f.messageId);
    client.readyState = 3;
    assert.equal(row[voice ? 'transcript_translation' : 'translation'], 'Forced message translation');
    const updates = events.filter((event) => event.type === 'message.updated' && event.message.id === f.messageId);
    assert.ok(updates.length > 0);
    assert.ok(updates.every((event) => event.message[voice ? 'transcriptTranslation' : 'translation'] === 'Forced message translation'));
  });
}

test('an older conversation batch cannot replace a newer forced message translation', async () => {
  const release = deferred();
  respond = async (_request, index) => {
    if (index === 1) { await release.promise; return response('Older batch translation'); }
    return response('Forced message translation');
  };
  const f = fixture(['Batch force race']);
  const batch = service.translateConversationMessages(f.conv.id);
  await until(() => requests.length === 1);
  await service.translateMessage(f.messageId, { noCache: true });
  release.resolve();
  await batch;
  assert.equal(db.prepare('SELECT translation FROM messages WHERE id = ?').get(f.messageId).translation, 'Forced message translation');
});

test('a batch started during forced retranslation cannot supersede it with an older cached result', async () => {
  const f = fixture(['Batch during force']);
  await translation.translateText({ text: 'Batch during force', target: 'zh' });
  const release = deferred();
  respond = async () => { await release.promise; return response('Forced during batch'); };
  const forced = service.translateMessage(f.messageId, { noCache: true });
  await until(() => requests.length === 2);
  const batch = service.translateConversationMessages(f.conv.id);
  await tick();
  release.resolve();
  await Promise.all([forced, batch]);
  assert.equal(db.prepare('SELECT translation FROM messages WHERE id = ?').get(f.messageId).translation, 'Forced during batch');
});

test('automatic translation cannot overwrite a later forced message translation', async () => {
  const release = deferred();
  respond = async (_request, index) => {
    if (index === 1) { await release.promise; return response('Older automatic translation'); }
    return response('Forced automatic translation');
  };
  const f = fixture([]);
  const inbound = service.ingest(f.id, { waChatId: f.conv.wa_chat_id, waMessageId: `auto-race-${serial}`, direction: 'in', text: 'Automatic force race', type: 'text', timestamp: 1700000000000 });
  await until(() => requests.length === 1);
  await service.translateMessage(inbound.id, { noCache: true });
  release.resolve();
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(db.prepare('SELECT translation FROM messages WHERE id = ?').get(inbound.id).translation, 'Forced automatic translation');
});

test('translation does not write an old result after its source text is edited', async () => {
  const release = deferred();
  respond = async () => { await release.promise; return response('Translation of old source'); };
  const f = fixture(['Original source text']);
  const pending = service.translateMessage(f.messageId);
  await until(() => requests.length === 1);
  db.prepare('UPDATE messages SET text = ? WHERE id = ?').run('Edited source text', f.messageId);
  release.resolve();
  await pending;
  assert.equal(db.prepare('SELECT translation FROM messages WHERE id = ?').get(f.messageId).translation, null);
});

for (const noCache of [false, true]) {
  test(`an edited source can save its batch translation while an older ${noCache ? 'forced' : 'interactive'} translation is pending`, async () => {
    const release = deferred();
    respond = async (_request, index) => {
      if (index === 1) { await release.promise; return response('Translation of original text'); }
      return response('Translation of edited text');
    };
    const f = fixture(['Original editable text']);
    db.prepare("UPDATE messages SET direction = 'out' WHERE id = ?").run(f.messageId);
    const pending = service.translateMessage(f.messageId, { noCache });
    await until(() => requests.length === 1);
    await service.editMessageById(f.messageId, 'Edited text while translation is pending');
    let result;
    let savedBeforeOldFinished;
    try {
      result = await service.translateConversationMessages(f.conv.id);
      savedBeforeOldFinished = db.prepare('SELECT translation FROM messages WHERE id = ?').get(f.messageId).translation;
    } finally {
      release.resolve();
      await pending;
    }
    assert.equal(result.translated, 1);
    assert.equal(result.failed, 0);
    assert.equal(savedBeforeOldFinished, 'Translation of edited text');
    assert.equal(db.prepare('SELECT translation FROM messages WHERE id = ?').get(f.messageId).translation, 'Translation of edited text');
  });
}

test('a queued stale batch snapshot cannot displace a forced translation of edited text', async () => {
  const firstBatch = deferred();
  const editedRequest = deferred();
  let editedStarted = false;
  respond = async (request) => {
    const source = request.body.messages[1].content;
    if (source.includes('Queued snapshot')) await firstBatch.promise;
    if (source.includes('Edited queued message')) {
      editedStarted = true;
      await editedRequest.promise;
      return response('Fresh edited translation');
    }
    return response('Original batch translation');
  };
  const f = fixture(Array.from({ length: 9 }, (_, i) => `Queued snapshot ${i}`));
  db.prepare("UPDATE messages SET direction = 'out' WHERE id = ?").run(f.messageId);
  const batch = service.translateConversationMessages(f.conv.id);
  await until(() => requests.length >= 2);
  await service.editMessageById(f.messageId, 'Edited queued message');
  const forced = service.translateMessage(f.messageId, { noCache: true });
  let result;
  try {
    firstBatch.resolve();
    await until(() => editedStarted);
    for (let i = 0; i < 40; i++) await tick();
    editedRequest.resolve();
    await forced;
  } finally {
    firstBatch.resolve();
    editedRequest.resolve();
    result = await batch;
    await forced;
  }
  assert.equal(db.prepare('SELECT translation FROM messages WHERE id = ?').get(f.messageId).translation, 'Fresh edited translation');
  assert.equal(result.translated, 8, 'An obsolete queued snapshot must not count as a successful translation');
});

test('a queued old-language batch cannot displace a forced translation after the target language changes', async () => {
  const initialBatch = deferred();
  const freshTranslation = deferred();
  let freshEnglishStarted = false;
  respond = async (request) => {
    const prompt = request.body.messages[0].content;
    const source = request.body.messages[1].content;
    if (prompt.includes('English') && source.includes('Queued target message 0')) {
      freshEnglishStarted = true;
      await freshTranslation.promise;
      return response('Fresh English translation');
    }
    if (prompt.includes('Chinese') && source.includes('Queued target message')) {
      await initialBatch.promise;
      return response('Stale Chinese translation');
    }
    return response('Chinese batch translation');
  };
  const f = fixture(Array.from({ length: 9 }, (_, i) => `Queued target message ${i}`));
  db.prepare("UPDATE conversations SET target_lang = 'zh' WHERE id = ?").run(f.conv.id);
  const batch = service.translateConversationMessages(f.conv.id);
  await until(() => requests.length >= 2);
  db.prepare("UPDATE conversations SET target_lang = 'en' WHERE id = ?").run(f.conv.id);
  const forced = service.translateMessage(f.messageId, { noCache: true });
  let result;
  try {
    initialBatch.resolve();
    await until(() => freshEnglishStarted);
    result = await batch;
    assert.equal(db.prepare('SELECT translation FROM messages WHERE id = ?').get(f.messageId).translation, null,
      'An old-language batch must not write while the current-language request is pending');
  } finally {
    initialBatch.resolve();
    freshTranslation.resolve();
    result ??= await batch;
    await forced;
  }
  const row = db.prepare('SELECT translation, translated_lang FROM messages WHERE id = ?').get(f.messageId);
  assert.equal(row.translation, 'Fresh English translation');
  assert.equal(row.translated_lang, 'en');
  assert.equal(result.translated, 0, 'A batch captured for the previous target language must not count any rows as translated');
});

test('a target-language change while a batch translation is in flight discards its stale result', async () => {
  const release = deferred();
  respond = async () => {
    await release.promise;
    return response('Stale in-flight Chinese translation');
  };
  const f = fixture(['In-flight target language change']);
  db.prepare("UPDATE conversations SET target_lang = 'zh' WHERE id = ?").run(f.conv.id);
  const batch = service.translateConversationMessages(f.conv.id);
  await until(() => requests.length === 1);
  db.prepare("UPDATE conversations SET target_lang = 'en' WHERE id = ?").run(f.conv.id);
  release.resolve();
  const result = await batch;
  const row = db.prepare('SELECT translation, translated_lang FROM messages WHERE id = ?').get(f.messageId);
  assert.equal(row.translation, null);
  assert.equal(row.translated_lang, null);
  assert.equal(result.translated, 0, 'A result for the previous target language must not count as saved');
});

test('useCache false also requests a separate fresh translation', async () => {
  const input = { text: 'No cache input', target: 'en', useCache: false };
  await Promise.all([translation.translateText(input), translation.translateText(input)]);
  assert.equal(requests.length, 2);
});

test('shared failures are removed so a later attempt can recover', async () => {
  respond = async () => new Response('bad model', { status: 400 });
  const input = { text: 'Recover after failure', target: 'zh' };
  const failures = await Promise.allSettled(Array.from({ length: 5 }, () => translation.translateText(input)));
  assert.ok(failures.every((r) => r.status === 'rejected' && r.reason.code === 'AI_HTTP'));
  assert.equal(requests.length, 1);
  respond = async () => response('Recovered');
  assert.equal((await translation.translateText(input)).text, 'Recovered');
  assert.equal(requests.length, 2);
});

for (const streamingFirst of [false, true]) {
  test(`stream and ordinary callers use separate provider requests (${streamingFirst ? 'stream' : 'ordinary'} first)`, async () => {
    const release = deferred();
    respond = async () => { await release.promise; return response('Shared draft'); };
    const input = { text: `Draft fixture ${streamingFirst}`, target: 'en' };
    const partials = [];
    const normal = () => translation.translateText(input);
    const stream = () => translation.streamTranslateText(input, (partial) => partials.push(partial));
    const first = streamingFirst ? stream() : normal();
    await until(() => requests.length === 1);
    const second = streamingFirst ? normal() : stream();
    await tick();
    const callsWhilePending = requests.length;
    release.resolve();
    const results = await Promise.all([first, second]);
    assert.equal(callsWhilePending, 2);
    assert.equal(requests.length, 2);
    assert.ok(results.every((r) => r.text === 'Shared draft'));
    assert.equal(partials.at(-1), 'Shared draft');
  });
}

test('plain fallback completes independently while an upstream draft stream remains stalled', async () => {
  const release = deferred();
  respond = async (request) => {
    if (request.body.stream) {
      await release.promise;
      return new Response('Streaming unavailable', { status: 400 });
    }
    return response('Recovered through plain translation');
  };
  const input = { text: 'Stalled upstream stream fallback', target: 'en' };
  const stream = translation.streamTranslateText(input, () => {});
  const streamSettled = Promise.allSettled([stream]);
  await until(() => requests.length === 1);
  let recoveredBeforeStreamFinished;
  const plain = translation.translateText(input);
  void plain.then((result) => { recoveredBeforeStreamFinished = result.text; }, () => {});
  try {
    for (let i = 0; i < 20 && !recoveredBeforeStreamFinished; i++) await tick();
    assert.equal(recoveredBeforeStreamFinished, 'Recovered through plain translation');
  } finally {
    release.resolve();
    await Promise.allSettled([plain, streamSettled]);
  }
  assert.equal((await translation.translateText(input)).text, 'Recovered through plain translation');
});

test('stream subscribers receive live deltas and a late subscriber receives the current partial', async () => {
  const release = deferred();
  const encoder = new TextEncoder();
  const event = (content) => encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  respond = async () => new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(event('Hello'));
      await release.promise;
      controller.enqueue(event(' world'));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
  const input = { text: 'Live stream fixture', target: 'en' };
  const firstPartials = [];
  const latePartials = [];
  const first = translation.streamTranslateText(input, (partial) => firstPartials.push(partial));
  await until(() => firstPartials.length > 0);
  const late = translation.streamTranslateText(input, (partial) => latePartials.push(partial));
  const partialBeforeCompletion = latePartials[0];
  release.resolve();
  await Promise.all([first, late]);
  assert.equal(requests.length, 1);
  assert.equal(partialBeforeCompletion, 'Hello');
  assert.equal(firstPartials.at(-1), 'Hello world');
  assert.equal(latePartials.at(-1), 'Hello world');
});

test('stream noCache makes a separate request and refreshes the shared cache', async () => {
  const input = { text: 'Forced draft fixture', target: 'en' };
  const first = await translation.translateText(input);
  const fresh = await translation.streamTranslateText({ ...input, noCache: true }, () => {});
  assert.equal(requests.length, 2);
  assert.equal(fresh.cached, false);
  assert.notEqual(fresh.text, first.text);
  assert.equal((await translation.translateText(input)).text, fresh.text);
});

test('a changed configuration does not join an in-flight result from the old model', async () => {
  const release = deferred();
  respond = async (request) => {
    if (request.body.model === 'model-one') await release.promise;
    return response(`From ${request.body.model}`);
  };
  const input = { text: 'Model switch in flight', target: 'en' };
  const old = translation.translateText(input);
  await until(() => requests.length === 1);
  db.prepare('UPDATE ai_configs SET model = ? WHERE id = ?').run('model-two', 'test-ai');
  const current = await translation.streamTranslateText(input, () => {});
  release.resolve();
  await old;
  assert.equal(current.text, 'From model-two');
  assert.equal(requests.length, 2);
  assert.equal((await translation.translateText(input)).text, 'From model-two');
  db.prepare('UPDATE ai_configs SET model = ? WHERE id = ?').run('model-one', 'test-ai');
});

test('mixed streaming, ordinary translation and ASR hold the shared limit until bodies finish', async () => {
  const release = deferred();
  let active = 0;
  let peak = 0;
  respond = async (request) => {
    active++;
    peak = Math.max(peak, active);
    const stream = request.body.stream === true;
    const text = request.body instanceof FormData
      ? JSON.stringify({ text: 'Mixed voice' })
      : stream ? 'data: {"choices":[{"delta":{"content":"Mixed draft"}}]}\n\n'
        : JSON.stringify({ choices: [{ message: { content: 'Mixed text' } }] });
    return new Response(new ReadableStream({
      async start(controller) {
        await release.promise;
        controller.enqueue(new TextEncoder().encode(text));
        active--;
        controller.close();
      },
    }), { headers: { 'Content-Type': stream ? 'text/event-stream' : 'application/json' } });
  };
  const jobs = [];
  for (let i = 0; i < 4; i++) {
    jobs.push(translation.translateText({ text: `Mixed text ${i}`, target: 'zh' }));
    jobs.push(translation.streamTranslateText({ text: `Mixed draft ${i}`, target: 'en' }, () => {}));
    jobs.push(translation.transcribeAudio({ buffer: Buffer.from('OggSfixture'), mimetype: 'audio/ogg', model: 'whisper-1' }));
  }
  await tick();
  const callsBeforeBodiesFinish = requests.length;
  release.resolve();
  await Promise.all(jobs);
  assert.equal(callsBeforeBodiesFinish, 2);
  assert.equal(peak, 2);
  assert.equal(active, 0);
  assert.equal(requests.length, 12);
});

test('an interactive caller promotes the identical background request already in the queue', async () => {
  const release = deferred();
  const blockers = [translation.withAiSlot(() => release.promise), translation.withAiSlot(() => release.promise)];
  await tick();
  const background = Array.from({ length: 6 }, (_, i) => translation.translateText({ text: `Queued ${i}`, target: 'zh', priority: 'background' }));
  const promoted = translation.translateText({ text: 'Queued 5', target: 'zh' });
  await tick();
  release.resolve();
  await Promise.all([...blockers, ...background, promoted]);
  assert.match(requests[0].body.messages[1].content, /Queued 5/);
  assert.equal(requests.length, 6);
});

test('cache keys follow effective URL, model, temperature and expanded prompts in both paths', async () => {
  const input = { text: 'Configuration fixture', target: 'zh' };
  await translation.translateText(input);
  for (const [column, value] of [
    ['model', 'model-two'], ['temperature', 0.7], ['url', 'https://translation-fixture.invalid/other/v1'],
    ['system_prompt', 'Custom {langName} {lang} ${to} {to}'],
  ]) {
    db.prepare(`UPDATE ai_configs SET ${column} = ? WHERE id = ?`).run(value, 'test-ai');
    const result = await translation.streamTranslateText(input, () => {});
    assert.equal(result.cached, false, column);
    assert.equal((await translation.translateText(input)).cached, true, column);
  }
  assert.equal(requests.at(-1).body.model, 'model-two');
  assert.equal(requests.at(-1).body.temperature, 0.7);
  assert.match(requests.at(-1).body.messages[0].content, /^Custom (中文|Chinese)/);
  assert.doesNotMatch(requests.at(-1).body.messages[0].content, /\{(?:langName|lang|to)\}/);
  assert.match(requests.at(-1).body.messages[1].content, /```\nConfiguration fixture\n```/);
  assert.ok(requests.at(-1).body.max_tokens > 0);
  db.prepare('UPDATE ai_configs SET model = ?, temperature = ?, url = ?, system_prompt = ? WHERE id = ?')
    .run('model-one', 0.2, 'https://translation-fixture.invalid/v1', 'Translate into ${to}', 'test-ai');
});

test('conversation translation refills free workers while one slow message is still pending', async () => {
  const release = deferred();
  respond = async (request) => {
    if (request.body.messages[1].content.includes('Batch 9')) await release.promise;
    return response('Batch result');
  };
  const f = fixture(Array.from({ length: 10 }, (_, i) => `Batch ${i}`));
  const batch = service.translateConversationMessages(f.conv.id);
  for (let i = 0; i < 30; i++) await tick();
  const startedBeforeSlowFinished = requests.length;
  release.resolve();
  const result = await batch;
  assert.equal(startedBeforeSlowFinished, 10, 'A slow member of the first group must not stall later messages');
  assert.equal(result.translated, 10);
  assert.match(requests[0].body.messages[1].content, /Batch 9/);
});

test('batch backlog yields to a single-message translation and a streaming draft', async () => {
  const release = deferred();
  const blockers = [translation.withAiSlot(() => release.promise), translation.withAiSlot(() => release.promise)];
  await tick();
  const batchFixture = fixture(Array.from({ length: 10 }, (_, i) => `History ${i}`));
  const batch = service.translateConversationMessages(batchFixture.conv.id);
  const singleFixture = fixture(['Operator single message']);
  const single = service.translateMessage(singleFixture.messageId);
  const draft = translation.streamTranslateText({ text: 'Operator draft', target: 'en' }, () => {});
  await tick();
  release.resolve();
  await Promise.all([...blockers, batch, single, draft]);
  assert.match(requests[0].body.messages[1].content, /Operator single message/);
  assert.match(requests[1].body.messages[1].content, /Operator draft/);
});

test('automatic inbound translation yields to a later operator translation', async () => {
  const release = deferred();
  const blockers = [translation.withAiSlot(() => release.promise), translation.withAiSlot(() => release.promise)];
  await tick();
  const f = fixture([]);
  const inbound = service.ingest(f.id, { waChatId: f.conv.wa_chat_id, waMessageId: `auto-${serial}`, direction: 'in', text: 'Automatic inbound fixture', type: 'text', timestamp: 1700000000000 });
  const draft = translation.translateText({ text: 'Operator urgent translation', target: 'en' });
  await tick();
  release.resolve();
  await Promise.all([...blockers, draft]);
  await until(() => Boolean(db.prepare('SELECT translation FROM messages WHERE id = ?').get(inbound.id)?.translation));
  assert.match(requests[0].body.messages[1].content, /Operator urgent translation/);
});

test('background ASR shares the same ceiling and yields to an interactive draft', async () => {
  const release = deferred();
  const blockers = [translation.withAiSlot(() => release.promise), translation.withAiSlot(() => release.promise)];
  await tick();
  respond = async (request) => request.body instanceof FormData ? Response.json({ text: 'Voice transcript' }) : response('Draft result');
  const asr = Array.from({ length: 4 }, () => translation.transcribeAudio({ buffer: Buffer.from('OggSfixture'), mimetype: 'audio/ogg', model: 'whisper-1', priority: 'background' }));
  const draft = translation.streamTranslateText({ text: 'Priority over automatic voice', target: 'en' }, () => {});
  await tick();
  release.resolve();
  const results = await Promise.all([...blockers, ...asr, draft]);
  assert.ok(results.slice(2, 6).every((r) => r.text === 'Voice transcript'));
  assert.match(requests[0].url, /chat\/completions$/);
});

test('a long draft is translated in complete chunks instead of being cut at the token cap', async () => {
  const paragraphs = Array.from({ length: 6 }, (_, i) => `第${i + 1}段：` + '这是一段需要完整翻译的长文字。'.repeat(28));
  const source = paragraphs.join('\n\n');
  assert.ok(source.length > 2500);
  respond = async (_request, index) => response(`【译文${index}】`);
  const result = await translation.translateText({ text: source, target: 'en' });
  assert.ok(requests.length >= 2, `expected chunked requests, got ${requests.length}`);
  const sourceChunks = requests.map((r) => {
    const content = r.body.messages[1].content;
    return content.slice(content.indexOf('```\n') + 4, content.lastIndexOf('\n```'));
  });
  assert.ok(sourceChunks.every((chunk) => chunk.length <= 1200), JSON.stringify(sourceChunks.map((c) => c.length)));
  assert.equal(sourceChunks.join('').replace(/\s+/g, ''), source.replace(/\s+/g, ''), 'chunks cover the source without loss');
  assert.ok(requests.every((r) => r.body.max_tokens > 0 && r.body.max_tokens <= 4096));
  for (let i = 1; i <= requests.length; i += 1) assert.ok(result.text.includes(`【译文${i}】`));
  assert.ok(result.text.includes('\n\n'), 'paragraph separators survive chunk translation');
});

test('streaming a long draft emits every chunk and the final text matches the complete translation', async () => {
  const source = Array.from({ length: 5 }, (_, i) => `Paragraph ${i} ` + 'long sentence '.repeat(40)).join('\n\n');
  respond = async (_request, index) => new Response(
    new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: `[[${index}]]` } }] })}\n\ndata: [DONE]\n\n`),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
  const partials = [];
  const result = await translation.streamTranslateText({ text: source, target: 'zh' }, (p) => partials.push(p));
  assert.ok(requests.length >= 2, `expected chunked stream requests, got ${requests.length}`);
  assert.ok(partials.at(-1)?.includes('[[1]]') && partials.at(-1)?.includes(`[[${requests.length}]]`));
  assert.equal(result.text, partials.at(-1));
  assert.ok(result.text.includes('\n\n'));
});

test('a provider length cutoff is reported instead of sending a half translation', async () => {
  respond = async () => Response.json({ choices: [{ message: { content: '被截断的译文' }, finish_reason: 'length' }] });
  await assert.rejects(
    () => translation.translateText({ text: 'A message that the model truncates', target: 'zh' }),
    (error) => error.code === 'AI_TRUNCATED',
  );
});

test('interactive language detection uses the overflow permit instead of waiting behind a full background queue', async () => {
  const f = fixture(['Bonjour tout le monde']);
  const gates = [deferred(), deferred()];
  const held = gates.map((gate) =>
    translation.withAiSlot(() => gate.promise, { priority: 'background' }),
  );
  respond = async () => response('fr');
  try {
    const started = Date.now();
    const language = await service.detectContactLanguage(f.conv.contact_id, { force: true, priority: 'interactive' });
    assert.equal(language, 'fr');
    assert.ok(Date.now() - started < 1000, 'interactive detection must not wait for the blocked background slots');
    assert.equal(requests.length, 1);
    assert.match(requests[0].body.messages[0].content, /identify the language/i);
    const contact = db.prepare('SELECT language FROM contacts WHERE id = ?').get(f.conv.contact_id);
    assert.equal(contact.language, 'fr');
  } finally {
    gates.forEach((gate) => gate.resolve());
    await Promise.all(held);
  }
});

test('an interactive language probe promotes the identical queued background probe', async () => {
  const f = fixture(['Bonjour tout le monde']);
  const gates = [deferred(), deferred()];
  const held = gates.map((gate) =>
    translation.withAiSlot(() => gate.promise, { priority: 'background' }),
  );
  respond = async () => response('fr');
  try {
    // A webhook-triggered probe queues behind the two blocked background slots.
    const background = service.detectContactLanguage(f.conv.contact_id, { force: true });
    await tick();
    assert.equal(requests.length, 0, 'background probe is queued behind the blocked slots');
    // Opening the chat / clicking translate joins the same probe as interactive.
    const interactive = service.detectContactLanguage(f.conv.contact_id, { force: true, priority: 'interactive' });
    gates[0].resolve();
    const language = await interactive;
    assert.equal(language, 'fr');
    await background;
    assert.equal(requests.length, 1, 'the promoted probe is still shared, not duplicated');
    assert.match(requests[0].body.messages[0].content, /identify the language/i);
    assert.equal(db.prepare('SELECT language FROM contacts WHERE id = ?').get(f.conv.contact_id).language, 'fr');
  } finally {
    gates.forEach((gate) => gate.resolve());
    await Promise.all(held);
  }
});

test('conversation translation broadcasts each finished message as soon as it lands', async () => {
  const f = fixture(['Batch push 1', 'Batch push 2', 'Batch push 3']);
  const events = [];
  const client = { readyState: 1, send: (data) => events.push(JSON.parse(data)) };
  addClient(client);
  let result;
  try {
    result = await service.translateConversationMessages(f.conv.id);
  } finally {
    client.readyState = 3;
  }
  assert.equal(result.translated, 3);
  const updates = events.filter((event) => event.type === 'message.updated' && event.conversationId === f.conv.id);
  assert.equal(updates.length, 3, 'one message.updated per finished message, not only one batch event');
  assert.deepEqual(new Set(updates.map((event) => event.message.id)), new Set([`${f.id}-0`, `${f.id}-1`, `${f.id}-2`]));
  assert.ok(updates.every((event) => Boolean(event.message.translation)));
  assert.ok(events.some((event) => event.type === 'messages.translated' && event.translated === 3));
});

test('single message translation streams partials and returns the saved translated row', async () => {
  const release = deferred();
  const encoder = new TextEncoder();
  respond = async () => new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '流式' } }] })}\n\n`));
      await release.promise;
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '消息译文' } }] })}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
  const f = fixture(['Stream message translation']);
  const events = [];
  const client = { readyState: 1, send: (data) => events.push(JSON.parse(data)) };
  addClient(client);
  const partials = [];
  const pending = service.translateMessage(f.messageId, { onPartial: (partial) => partials.push(partial) });
  try {
    await until(() => partials.length > 0);
    assert.equal(partials[0], '流式');
    assert.equal(
      db.prepare('SELECT translation FROM messages WHERE id = ?').get(f.messageId).translation,
      null,
      'the row is not saved before the stream completes',
    );
    release.resolve();
    const saved = await pending;
    assert.equal(saved.translation, '流式消息译文');
    assert.equal(partials.at(-1), '流式消息译文');
  } finally {
    release.resolve();
    client.readyState = 3;
  }
  assert.ok(events.some((event) => event.type === 'message.updated' && event.message.id === f.messageId && event.message.translation === '流式消息译文'));
});

test('the default AI concurrency matches the browser extension limit of ten', async () => {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const tsxApi = pathToFileURL(path.resolve(scriptDir, '../server/node_modules/tsx/dist/esm/api/index.mjs')).href;
  const translationSrc = pathToFileURL(path.resolve(scriptDir, '../server/src/translation.ts')).href;
  const childData = mkdtempSync(path.join(tempRoot, 'wa-translation-default-'));
  const env = { ...process.env, DATA_DIR: childData, SEED_DEMO: '0' };
  delete env.AI_CONCURRENCY;
  const script = `
    import { register } from ${JSON.stringify(tsxApi)};
    register();
    const t = await import(${JSON.stringify(translationSrc)});
    let started = 0;
    const gates = [];
    const hold = () => new Promise((resolve) => gates.push(resolve));
    const flush = async () => { await new Promise((resolve) => setImmediate(resolve)); await new Promise((resolve) => setImmediate(resolve)); };
    const jobs = Array.from({ length: 10 }, () => t.withAiSlot(async () => { started += 1; await hold(); }));
    await flush();
    const atTen = started;
    const eleventh = t.withAiSlot(async () => { started += 1; });
    await flush();
    const whileFull = started;
    for (const release of gates) release();
    await Promise.all([...jobs, eleventh]);
    console.log(JSON.stringify({ atTen, whileFull, after: started }));
  `;
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
      env,
      timeout: 60_000,
      windowsHide: true,
    });
    const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    assert.deepEqual(result, { atTen: 10, whileFull: 10, after: 11 });
  } finally {
    rmSync(childData, { recursive: true, force: true });
  }
});
