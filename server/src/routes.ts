import type { FastifyInstance, FastifyReply } from 'fastify';
import { getDb, uid } from './db.js';
import { checkAccessKey, issueToken } from './auth.js';
import {
  accountPairingCode,
  accountQr,
  accountRow,
  connectAccount,
  conversationDto,
  createAccount,
  deleteAccount,
  getMessageMedia,
  getSetting,
  getSyncJob,
  ingest,
  listAccounts,
  listConversations,
  listMessages,
  listSyncJobs,
  markConversationRead,
  reactToMessage,
  refreshAccountStatus,
  sendMediaMessage,
  sendMessage,
  startFullConversationSync,
  syncAccountHistory,
  syncConversationHistory,
  toProviderAccount,
  translateConversationMessages,
  translateMessage,
  updateAccountConfig,
} from './service.js';
import { providerFor } from './providers/index.js';
import { listConfigs, listModels, testConfig, translateText } from './translation.js';
import type { AiConfigRow, TemplateRow } from './types.js';
import { config } from './config.js';

function fail(reply: FastifyReply, error: any) {
  return reply.code(error?.code === 'NO_AI_CONFIG' ? 409 : 400).send({
    error: error?.message ?? String(error),
    code: error?.code,
  });
}

function aiDto(row: AiConfigRow) {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    model: row.model,
    systemPrompt: row.system_prompt,
    temperature: row.temperature,
    isDefault: Boolean(row.is_default),
    hasKey: Boolean(row.api_key),
    keyHint: row.api_key ? `鈥⑩€⑩€⑩€?{row.api_key.slice(-4)}` : '',
  };
}

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  // ---------- auth ----------
  app.post('/api/auth/login', async (req, reply) => {
    const body = (req.body ?? {}) as any;
    if (!checkAccessKey(String(body.key ?? ''))) {
      return reply.code(401).send({ error: '璁块棶瀵嗛挜涓嶆纭? });
    }
    return { token: issueToken() };
  });

  app.get('/api/me', async () => ({ ok: true }));

  app.get('/api/overview', async () => {
    const db = getDb();
    const accounts = (db.prepare('SELECT COUNT(*) AS n FROM accounts').get() as any).n;
    const conversations = (db.prepare('SELECT COUNT(*) AS n FROM conversations').get() as any).n;
    const unread = (db.prepare('SELECT COALESCE(SUM(unread),0) AS n FROM conversations').get() as any).n;
    return { accounts, conversations, unread };
  });

  // ---------- accounts ----------
  app.get('/api/accounts', async () => listAccounts());

  app.post('/api/accounts', async (req, reply) => {
    try {
      const body = (req.body ?? {}) as any;
      if (!body.name) return reply.code(400).send({ error: '缂哄皯璐﹀彿鍚嶇О' });
      const provider = ['mock', 'openwa', 'cloud'].includes(body.provider) ? body.provider : 'mock';
      const row = createAccount({ name: String(body.name), provider, config: body.config ?? {} });
      return aiSafeAccount(row);
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post('/api/accounts/:id/connect', async (req, reply) => {
    try {
      const { id } = req.params as any;
      const result = await connectAccount(id);
      return result;
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.get('/api/accounts/:id/qr', async (req, reply) => {
    try {
      const { id } = req.params as any;
      return await accountQr(id);
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post('/api/accounts/:id/pairing-code', async (req, reply) => {
    try {
      const { id } = req.params as any;
      const body = (req.body ?? {}) as any;
      if (!body.phoneNumber) return reply.code(400).send({ error: '缂哄皯 phoneNumber' });
      return await accountPairingCode(id, String(body.phoneNumber));
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post('/api/accounts/:id/status', async (req, reply) => {
    try {
      const { id } = req.params as any;
      return await refreshAccountStatus(id);
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post('/api/accounts/:id/sync-history', async (req, reply) => {
    try {
      const { id } = req.params as any;
      const body = (req.body ?? {}) as any;
      return await syncAccountHistory(id, {
        chatLimit: Number(body.chatLimit) || undefined,
        messagesPerChat: Number(body.messagesPerChat) || undefined,
      });
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.delete('/api/accounts/:id', async (req) => {
    const { id } = req.params as any;
    deleteAccount(id);
    return { ok: true };
  });

  app.patch('/api/accounts/:id', async (req, reply) => {
    try {
      const { id } = req.params as any;
      const body = (req.body ?? {}) as any;
      if (body.name) getDb().prepare('UPDATE accounts SET name = ? WHERE id = ?').run(String(body.name), id);
      if (body.config) updateAccountConfig(id, body.config);
      return aiSafeAccount(accountRow(id));
    } catch (e) {
      return fail(reply, e);
    }
  });

  // ---------- conversations ----------
  app.get('/api/conversations', async (req) => {
    const { accountId } = req.query as any;
    return listConversations(accountId || undefined);
  });

  app.get('/api/conversations/:id', async (req, reply) => {
    const { id } = req.params as any;
    const dto = conversationDto(id);
    if (!dto) return reply.code(404).send({ error: '浼氳瘽涓嶅瓨鍦? });
    return dto;
  });

  app.get('/api/conversations/:id/messages', async (req) => {
    const { id } = req.params as any;
    const { limit } = req.query as any;
    return listMessages(id, Math.min(Number(limit) || 1000, 2000));
  });

  app.post('/api/conversations/:id/sync-history', async (req, reply) => {
    try {
      const { id } = req.params as any;
      const body = (req.body ?? {}) as any;
      return await syncConversationHistory(id, Number(body.limit) || 100);
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post('/api/conversations/:id/translate-messages', async (req, reply) => {
    try {
      const { id } = req.params as any;
      const body = (req.body ?? {}) as any;
      return await translateConversationMessages(id, Number(body.limit) || 200);
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post('/api/messages/:id/translate', async (req, reply) => {
    try {
      const { id } = req.params as any;
      return await translateMessage(id);
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post('/api/conversations/:id/messages', async (req, reply) => {
    try {
      const { id } = req.params as any;
      const dto = conversationDto(id);
      if (!dto) return reply.code(404).send({ error: '浼氳瘽涓嶅瓨鍦? });
      const body = (req.body ?? {}) as any;
      if (!body.text?.trim()) return reply.code(400).send({ error: '娑堟伅涓嶈兘涓虹┖' });
      const message = await sendMessage(dto.accountId, id, String(body.text), {
        translate: Boolean(body.translate),
        targetLang: body.targetLang,
        replyToWaId: body.replyToWaId ? String(body.replyToWaId) : undefined,
      });
      return message;
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post('/api/conversations/:id/read', async (req, reply) => {
    try {
      return await markConversationRead((req.params as any).id);
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post('/api/conversations/:id/sync-full', async (req, reply) => {
    try {
      return await startFullConversationSync((req.params as any).id);
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.get('/api/conversations/:id/sync-status', async (req, reply) => {
    const { id } = req.params as any;
    const job = getSyncJob(id);
    if (job) return job;
    const conv = conversationDto(id);
    if (!conv) return reply.code(404).send({ error: '浼氳瘽涓嶅瓨鍦? });
    return {
      conversationId: id,
      status: conv.syncStatus ?? 'idle',
      total: conv.syncTotal,
      fetched: conv.syncFetched,
      inserted: 0,
    };
  });

  app.get('/api/sync-jobs', async () => listSyncJobs());

  app.post('/api/conversations/:id/media', async (req, reply) => {
    try {
      const { id } = req.params as any;
      const dto = conversationDto(id);
      if (!dto) return reply.code(404).send({ error: '浼氳瘽涓嶅瓨鍦? });
      const body = (req.body ?? {}) as any;
      if (!body.base64 || !body.mimetype) return reply.code(400).send({ error: '缂哄皯鏂囦欢鏁版嵁' });
      const raw = String(body.base64).replace(/^data:[^;]+;base64,/, '');
      const buffer = Buffer.from(raw, 'base64');
      if (buffer.length === 0) return reply.code(400).send({ error: '鏂囦欢涓虹┖' });
      if (buffer.length > 25 * 1024 * 1024) return reply.code(413).send({ error: '鏂囦欢瓒呰繃 25MB' });
      return await sendMediaMessage(dto.accountId, id, {
        buffer,
        mimetype: String(body.mimetype),
        filename: body.filename ? String(body.filename) : undefined,
        caption: body.caption ? String(body.caption) : undefined,
      });
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.get('/api/messages/:id/media', async (req, reply) => {
    try {
      const result = await getMessageMedia((req.params as any).id);
      if (result.status !== 200) return reply.code(result.status === 404 ? 404 : 502).send({ error: '濯掍綋涓嶅彲鐢? });
      return reply.type(result.contentType).send(Buffer.from(result.bytes));
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post('/api/messages/:id/react', async (req, reply) => {
    try {
      const { id } = req.params as any;
      const body = (req.body ?? {}) as any;
      return await reactToMessage(id, String(body.emoji ?? ''));
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.patch('/api/conversations/:id', async (req, reply) => {
    const { id } = req.params as any;
    const conv = getDb().prepare('SELECT * FROM conversations WHERE id = ?').get(id) as any;
    if (!conv) return reply.code(404).send({ error: '浼氳瘽涓嶅瓨鍦? });
    const body = (req.body ?? {}) as any;
    if (typeof body.pinned === 'boolean') {
      getDb().prepare('UPDATE conversations SET pinned = ? WHERE id = ?').run(body.pinned ? 1 : 0, id);
    }
    if (typeof body.unread === 'number') {
      getDb().prepare('UPDATE conversations SET unread = ? WHERE id = ?').run(Math.max(0, body.unread), id);
    }
    if (typeof body.targetLang === 'string' && body.targetLang) {
      getDb().prepare('UPDATE conversations SET target_lang = ? WHERE id = ?').run(body.targetLang, id);
    }
    if (typeof body.language === 'string' && body.language) {
      getDb().prepare('UPDATE contacts SET language = ? WHERE id = ?').run(body.language, conv.contact_id);
    }
    if (typeof body.name === 'string' && body.name.trim()) {
      getDb().prepare('UPDATE contacts SET name = ? WHERE id = ?').run(body.name.trim(), conv.contact_id);
    }
    if (typeof body.note === 'string') {
      getDb().prepare('UPDATE contacts SET note = ? WHERE id = ?').run(body.note, conv.contact_id);
    }
    return conversationDto(id);
  });

  // ---------- translate ----------
  app.post('/api/translate', async (req, reply) => {
    try {
      const body = (req.body ?? {}) as any;
      if (!body.text?.trim()) return reply.code(400).send({ error: '鏂囨湰涓嶈兘涓虹┖' });
      if (!body.target) return reply.code(400).send({ error: '缂哄皯鐩爣璇█' });
      return await translateText({ text: String(body.text), target: String(body.target), configId: body.configId });
    } catch (e) {
      return fail(reply, e);
    }
  });

  // ---------- AI configs ----------
  app.get('/api/ai-configs', async () => listConfigs().map(aiDto));

  app.post('/api/ai-configs', async (req, reply) => {
    const body = (req.body ?? {}) as any;
    if (!body.name) return reply.code(400).send({ error: '缂哄皯閰嶇疆鍚嶇О' });
    const id = uid('ai');
    const db = getDb();
    if (body.isDefault) db.prepare('UPDATE ai_configs SET is_default = 0').run();
    db.prepare(
      'INSERT INTO ai_configs (id, name, url, api_key, model, system_prompt, temperature, is_default, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    ).run(
      id,
      String(body.name),
      String(body.url ?? ''),
      String(body.apiKey ?? ''),
      String(body.model ?? ''),
      String(body.systemPrompt ?? ''),
      Number(body.temperature ?? 0.2),
      body.isDefault ? 1 : 0,
      Date.now(),
    );
    return aiDto(getDb().prepare('SELECT * FROM ai_configs WHERE id = ?').get(id) as unknown as AiConfigRow);
  });

  app.patch('/api/ai-configs/:id', async (req, reply) => {
    const { id } = req.params as any;
    const row = getDb().prepare('SELECT * FROM ai_configs WHERE id = ?').get(id) as unknown as AiConfigRow | undefined;
    if (!row) return reply.code(404).send({ error: '閰嶇疆涓嶅瓨鍦? });
    const body = (req.body ?? {}) as any;
    const db = getDb();
    if (body.isDefault) db.prepare('UPDATE ai_configs SET is_default = 0').run();
    // Empty key means "keep the saved one" (the form shows a masked placeholder).
    const apiKey =
      typeof body.apiKey === 'string' && body.apiKey.trim() && !body.apiKey.startsWith('鈥⑩€⑩€⑩€?)
        ? body.apiKey.trim()
        : row.api_key;
    db.prepare(
      'UPDATE ai_configs SET name = ?, url = ?, api_key = ?, model = ?, system_prompt = ?, temperature = ?, is_default = ? WHERE id = ?',
    ).run(
      body.name ?? row.name,
      body.url ?? row.url,
      apiKey,
      body.model ?? row.model,
      body.systemPrompt ?? row.system_prompt,
      body.temperature ?? row.temperature,
      body.isDefault === undefined ? row.is_default : body.isDefault ? 1 : 0,
      id,
    );
    return aiDto(getDb().prepare('SELECT * FROM ai_configs WHERE id = ?').get(id) as unknown as AiConfigRow);
  });

  app.delete('/api/ai-configs/:id', async (req) => {
    const { id } = req.params as any;
    getDb().prepare('DELETE FROM ai_configs WHERE id = ?').run(id);
    return { ok: true };
  });

  app.post('/api/ai-configs/:id/test', async (req, reply) => {
    const { id } = req.params as any;
    const row = getDb().prepare('SELECT * FROM ai_configs WHERE id = ?').get(id) as unknown as AiConfigRow | undefined;
    if (!row) return reply.code(404).send({ error: '閰嶇疆涓嶅瓨鍦? });
    return testConfig(row);
  });

  app.get('/api/ai-configs/:id/models', async (req, reply) => {
    const { id } = req.params as any;
    const row = getDb().prepare('SELECT * FROM ai_configs WHERE id = ?').get(id) as unknown as AiConfigRow | undefined;
    if (!row) return reply.code(404).send({ error: '閰嶇疆涓嶅瓨鍦? });
    try {
      return { models: await listModels({ url: row.url, api_key: row.api_key }) };
    } catch (e) {
      return fail(reply, e);
    }
  });

  // Fetch models for config values that are not saved yet (used by the config form).
  app.post('/api/ai/models', async (req, reply) => {
    const body = (req.body ?? {}) as any;
    let url = String(body.url ?? '');
    let apiKey = String(body.apiKey ?? '');
    if (body.configId) {
      const row = getDb().prepare('SELECT * FROM ai_configs WHERE id = ?').get(String(body.configId)) as unknown as AiConfigRow | undefined;
      if (row) {
        url = url || row.url;
        apiKey = apiKey || row.api_key;
      }
    }
    if (!url) return reply.code(400).send({ error: '璇峰厛濉啓鎺ュ彛鍦板潃' });
    try {
      return { models: await listModels({ url, api_key: apiKey }) };
    } catch (e) {
      return fail(reply, e);
    }
  });

  // ---------- templates ----------
  app.get('/api/templates', async () => {
    return getDb().prepare('SELECT * FROM templates ORDER BY sort ASC, title ASC').all() as unknown as TemplateRow[];
  });

  app.post('/api/templates', async (req, reply) => {
    const body = (req.body ?? {}) as any;
    if (!body.title || !body.body) return reply.code(400).send({ error: '鏍囬鍜屽唴瀹逛笉鑳戒负绌? });
    const id = uid('tpl');
    getDb()
      .prepare('INSERT INTO templates (id, title, body, category, lang, sort) VALUES (?,?,?,?,?,?)')
      .run(id, String(body.title), String(body.body), String(body.category ?? '閫氱敤'), String(body.lang ?? 'zh'), Number(body.sort ?? 100));
    return getDb().prepare('SELECT * FROM templates WHERE id = ?').get(id);
  });

  app.patch('/api/templates/:id', async (req, reply) => {
    const { id } = req.params as any;
    const row = getDb().prepare('SELECT * FROM templates WHERE id = ?').get(id) as any;
    if (!row) return reply.code(404).send({ error: '璇濇湳涓嶅瓨鍦? });
    const body = (req.body ?? {}) as any;
    getDb()
      .prepare('UPDATE templates SET title = ?, body = ?, category = ?, lang = ?, sort = ? WHERE id = ?')
      .run(
        body.title ?? row.title,
        body.body ?? row.body,
        body.category ?? row.category,
        body.lang ?? row.lang,
        body.sort ?? row.sort,
        id,
      );
    return getDb().prepare('SELECT * FROM templates WHERE id = ?').get(id);
  });

  app.delete('/api/templates/:id', async (req) => {
    const { id } = req.params as any;
    getDb().prepare('DELETE FROM templates WHERE id = ?').run(id);
    return { ok: true };
  });

  // ---------- settings ----------
  app.get('/api/settings', async () => ({
    defaultLang: getSetting('default_lang', 'zh'),
    autoTranslateInbound: getSetting('auto_translate_inbound', '1') === '1',
    publicBaseUrl: config.publicBaseUrl,
  }));

  app.put('/api/settings', async (req) => {
    const body = (req.body ?? {}) as any;
    const db = getDb();
    if (typeof body.defaultLang === 'string' && body.defaultLang) {
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)').run('default_lang', body.defaultLang);
    }
    if (typeof body.autoTranslateInbound === 'boolean') {
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)').run(
        'auto_translate_inbound',
        body.autoTranslateInbound ? '1' : '0',
      );
    }
    return {
      defaultLang: getSetting('default_lang', 'zh'),
      autoTranslateInbound: getSetting('auto_translate_inbound', '1') === '1',
      publicBaseUrl: config.publicBaseUrl,
    };
  });

  app.get('/api/accounts/:id/webhook-url', async (req) => {
    const { id } = req.params as any;
    const base = config.publicBaseUrl || 'https://<浣犵殑鍩熷悕>';
    const secret = config.webhookSecret ? `?secret=${encodeURIComponent(config.webhookSecret)}` : '';
    return { url: `${base}/api/webhooks/openwa/${id}${secret}` };
  });

  // ---------- webhooks (public) ----------
  app.post('/api/webhooks/:provider/:accountId', async (req, reply) => {
    const { provider, accountId } = req.params as any;
    const account = accountRow(accountId);
    if (!account) return reply.code(404).send({ error: 'account not found' });
    const pa = toProviderAccount(account);
    if (config.webhookSecret) {
      const got = String((req.query as any)?.secret ?? req.headers['x-webhook-secret'] ?? '');
      if (got !== config.webhookSecret) return reply.code(401).send({ error: 'invalid webhook secret' });
    }
    try {
      const impl = await providerFor(pa);
      const event = impl.parseWebhook(pa, req.body);
      if (!event) return { ok: true, ignored: true };
      const message = ingest(accountId, event);
      return { ok: true, messageId: message?.id ?? null };
    } catch (e) {
      return fail(reply, e);
    }
  });

  // ---------- dev / demo ----------
  app.post('/api/dev/simulate', async (req, reply) => {
    const body = (req.body ?? {}) as any;
    const accounts = listAccounts();
    const accountId =
      body.accountId || accounts.find((a) => a.provider === 'mock')?.id || accounts[0]?.id;
    if (!accountId) return reply.code(400).send({ error: '娌℃湁鍙敤璐﹀彿' });
    const message = ingest(accountId, {
      waMessageId: `sim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      waChatId: String(body.waChatId ?? '5511987654321@c.us'),
      contactName: body.contactName ?? 'Ana Souza',
      text: String(body.text ?? 'Ol谩! Qual o pre莽o do produto?'),
      fromMe: false,
      timestamp: Date.now(),
    });
    return { ok: true, messageId: message?.id ?? null };
  });

  // ---------- health ----------
  app.get('/health', async () => ({ ok: true, ts: Date.now() }));

  app.get('/api/version', async () => ({
    version: '0.3.0',
    apkUrl: 'https://github.com/jameson99799/WASAPP/raw/main/wa-crm-debug.apk',
    repoUrl: 'https://github.com/jameson99799/WASAPP',
  }));
}

function aiSafeAccount(row: any) {
  if (!row) return null;
  const pa = toProviderAccount(row);
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    status: row.status,
    config: {
      baseUrl: pa.config.baseUrl ?? '',
      sessionId: pa.config.sessionId ?? '',
      phoneNumberId: pa.config.phoneNumberId ?? '',
      apiVersion: pa.config.apiVersion ?? '',
      hasApiKey: Boolean(pa.config.apiKey),
      hasAccessToken: Boolean(pa.config.accessToken),
      hasWebhookSecret: Boolean(pa.config.webhookSecret),
    },
  };
}

