import { getDb, uid } from './db.js';
import { providerFor, type ProviderAccount } from './providers/index.js';
import { translateText } from './translation.js';
import { broadcast } from './ws.js';
import { config } from './config.js';
import type { AccountRow, ContactRow, ConversationRow, IncomingEvent, MessageRow } from './types.js';

export function getSetting(key: string, fallback = ''): string {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? fallback;
}

export function accountRow(id: string): AccountRow | null {
  return (getDb().prepare('SELECT * FROM accounts WHERE id = ?').get(id) as unknown as AccountRow) ?? null;
}

export function toProviderAccount(row: AccountRow): ProviderAccount {
  let config: Record<string, any> = {};
  try {
    config = JSON.parse(row.config_json || '{}');
  } catch {
    config = {};
  }
  return { id: row.id, name: row.name, provider: row.provider, config, status: row.status };
}

export function maskConfig(provider: string, config: Record<string, any>) {
  return {
    baseUrl: config.baseUrl ?? '',
    sessionId: config.sessionId ?? '',
    phoneNumberId: config.phoneNumberId ?? '',
    apiVersion: config.apiVersion ?? '',
    hasApiKey: Boolean(config.apiKey),
    hasAccessToken: Boolean(config.accessToken),
    hasWebhookSecret: Boolean(config.webhookSecret),
    provider,
  };
}

export function listAccounts() {
  const rows = getDb().prepare('SELECT * FROM accounts ORDER BY created_at ASC').all() as unknown as AccountRow[];
  return rows.map((row) => {
    const pa = toProviderAccount(row);
    return {
      id: row.id,
      name: row.name,
      provider: row.provider,
      status: row.status,
      config: maskConfig(row.provider, pa.config),
    };
  });
}

export function createAccount(input: { name: string; provider: string; config?: Record<string, any> }) {
  const id = uid('acc');
  const now = Date.now();
  const status = input.provider === 'mock' ? 'connected' : 'disconnected';
  getDb()
    .prepare('INSERT INTO accounts (id, name, provider, config_json, status, created_at) VALUES (?,?,?,?,?,?)')
    .run(id, input.name, input.provider, JSON.stringify(input.config ?? {}), status, now);
  return accountRow(id);
}

export function updateAccountConfig(id: string, config: Record<string, any>, status?: string) {
  const row = accountRow(id);
  if (!row) return null;
  const merged = { ...JSON.parse(row.config_json || '{}'), ...config };
  getDb()
    .prepare('UPDATE accounts SET config_json = ?, status = COALESCE(?, status) WHERE id = ?')
    .run(JSON.stringify(merged), status ?? null, id);
  return accountRow(id);
}

export function deleteAccount(id: string) {
  const db = getDb();
  const convs = db.prepare('SELECT id FROM conversations WHERE account_id = ?').all(id) as { id: string }[];
  for (const c of convs) db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(c.id);
  db.prepare('DELETE FROM conversations WHERE account_id = ?').run(id);
  db.prepare('DELETE FROM contacts WHERE account_id = ?').run(id);
  db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
}

export function connectAccount(id: string) {
  const row = accountRow(id);
  if (!row) throw new Error('账号不存在');
  return (async () => {
    const pa = toProviderAccount(row);
    const provider = await providerFor(pa);
    const result = await provider.connect(pa);
    if (result.sessionId) {
      updateAccountConfig(id, { sessionId: result.sessionId }, result.status);
    } else {
      updateAccountConfig(id, {}, result.status);
    }
    if (row.provider === 'openwa' && result.sessionId && config.publicBaseUrl) {
      const { registerWebhook } = await import('./providers/openwa.js');
      const url = `${config.publicBaseUrl}/api/webhooks/openwa/${id}${config.webhookSecret ? `?secret=${encodeURIComponent(config.webhookSecret)}` : ''}`;
      const reg = await registerWebhook(pa, result.sessionId, url);
      if (!reg.ok) {
        // Not fatal: the user can add the webhook manually in the OpenWA dashboard.
        console.warn(`[openwa] webhook auto-registration failed: ${reg.error}`);
      }
    }
    return result;
  })();
}

export function accountQr(id: string) {
  const row = accountRow(id);
  if (!row) throw new Error('账号不存在');
  return (async () => {
    const pa = toProviderAccount(row);
    const provider = await providerFor(pa);
    const result = await provider.connect(pa);
    if (result.sessionId) updateAccountConfig(id, { sessionId: result.sessionId }, result.status);
    else updateAccountConfig(id, {}, result.status);
    return result;
  })();
}

export function refreshAccountStatus(id: string) {
  const row = accountRow(id);
  if (!row) throw new Error('账号不存在');
  return (async () => {
    const pa = toProviderAccount(row);
    const provider = await providerFor(pa);
    const status = await provider.status(pa);
    updateAccountConfig(id, {}, status);
    return { status };
  })();
}

export function accountPairingCode(id: string, phoneNumber: string) {
  const row = accountRow(id);
  if (!row) throw new Error('账号不存在');
  return (async () => {
    const pa = toProviderAccount(row);
    const provider = await providerFor(pa);
    if (!provider.requestPairingCode) throw new Error('该账号类型不支持配对码登录');
    return provider.requestPairingCode(pa, phoneNumber);
  })();
}

export function ensureConversation(accountId: string, waChatId: string, contactName?: string) {
  const db = getDb();
  const existing = db
    .prepare('SELECT * FROM conversations WHERE account_id = ? AND wa_chat_id = ?')
    .get(accountId, waChatId) as unknown as ConversationRow | undefined;
  if (existing) return existing;

  const waId = waChatId.replace(/@.*$/, '');
  const contactId = uid('ct');
  const now = Date.now();
  db.prepare('INSERT INTO contacts (id, account_id, wa_id, name, language, avatar) VALUES (?,?,?,?,?,NULL)').run(
    contactId,
    accountId,
    waId,
    contactName || waId,
    'en',
  );
  const convId = uid('conv');
  db.prepare(
    'INSERT INTO conversations (id, account_id, contact_id, wa_chat_id, target_lang, unread, pinned, last_message_at) VALUES (?,?,?,?,?,0,0,?)',
  ).run(convId, accountId, contactId, waChatId, getSetting('default_lang', 'zh'), now);
  return db.prepare('SELECT * FROM conversations WHERE id = ?').get(convId) as unknown as ConversationRow;
}

export function conversationDto(id: string) {
  const conv = getDb().prepare('SELECT * FROM conversations WHERE id = ?').get(id) as unknown as ConversationRow | undefined;
  if (!conv) return null;
  const contact = getDb().prepare('SELECT * FROM contacts WHERE id = ?').get(conv.contact_id) as unknown as ContactRow;
  const last = getDb()
    .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(id) as unknown as MessageRow | undefined;
  return {
    id: conv.id,
    accountId: conv.account_id,
    targetLang: conv.target_lang,
    unread: conv.unread,
    pinned: Boolean(conv.pinned),
    lastMessageAt: conv.last_message_at,
    contact: {
      id: contact.id,
      name: contact.name,
      waId: contact.wa_id,
      language: contact.language,
      avatar: contact.avatar,
    },
    lastMessage: last
      ? {
          text: last.text,
          translation: last.translation,
          direction: last.direction,
          createdAt: last.created_at,
        }
      : null,
  };
}

export function listConversations(accountId?: string) {
  const rows = getDb()
    .prepare(
      `SELECT * FROM conversations
       WHERE (? IS NULL OR account_id = ?)
       ORDER BY pinned DESC, last_message_at DESC`,
    )
    .all(accountId ?? null, accountId ?? null) as unknown as ConversationRow[];
  return rows.map((r) => conversationDto(r.id)).filter(Boolean);
}

export function messageDto(row: MessageRow) {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    direction: row.direction,
    type: row.type,
    text: row.text,
    translation: row.translation,
    translatedLang: row.translated_lang,
    status: row.status,
    createdAt: row.created_at,
  };
}

export function listMessages(conversationId: string, limit = 200) {
  const rows = getDb()
    .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC LIMIT ?')
    .all(conversationId, limit) as unknown as MessageRow[];
  return rows.map(messageDto);
}

export function ingest(accountId: string, event: IncomingEvent) {
  const db = getDb();
  if (event.waMessageId) {
    const dup = db
      .prepare('SELECT id FROM messages WHERE account_id = ? AND wa_message_id = ?')
      .get(accountId, event.waMessageId) as { id: string } | undefined;
    if (dup) return null;
  }

  const conv = ensureConversation(accountId, event.waChatId, event.contactName);
  const rawAt = event.timestamp && event.timestamp > 0 ? event.timestamp : Date.now();
  // WhatsApp/OpenWA timestamps can be seconds; normalize to milliseconds.
  const at = rawAt < 1e12 ? rawAt * 1000 : rawAt;
  const id = uid('m');
  const direction = event.fromMe ? 'out' : 'in';
  db.prepare(
    'INSERT INTO messages (id, conversation_id, account_id, wa_message_id, direction, type, text, translation, translated_lang, status, created_at, raw) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(id, conv.id, accountId, event.waMessageId ?? null, direction, 'text', event.text, null, null, 'delivered', at, null);

  if (direction === 'in') {
    db.prepare('UPDATE conversations SET unread = unread + 1, last_message_at = ? WHERE id = ?').run(at, conv.id);
  } else {
    db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ?').run(at, conv.id);
  }

  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as unknown as MessageRow;
  broadcast({ type: 'message.new', conversationId: conv.id, message: messageDto(row) });
  broadcast({ type: 'conversation.updated', conversation: conversationDto(conv.id) });

  if (direction === 'in' && getSetting('auto_translate_inbound', '1') === '1' && conv.target_lang) {
    void translateText({ text: event.text, target: conv.target_lang })
      .then((result) => {
        db.prepare('UPDATE messages SET translation = ?, translated_lang = ? WHERE id = ?').run(
          result.text,
          result.target,
          id,
        );
        const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as unknown as MessageRow;
        broadcast({ type: 'message.updated', conversationId: conv.id, message: messageDto(updated) });
        broadcast({ type: 'conversation.updated', conversation: conversationDto(conv.id) });
      })
      .catch((error) => {
        broadcast({ type: 'translate.error', conversationId: conv.id, messageId: id, error: error?.message ?? String(error) });
      });
  }

  return messageDto(row);
}

export async function sendMessage(
  accountId: string,
  conversationId: string,
  text: string,
  opts: { translate?: boolean; targetLang?: string } = {},
) {
  const db = getDb();
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ? AND account_id = ?').get(conversationId, accountId) as unknown as
    | ConversationRow
    | undefined;
  if (!conv) throw new Error('会话不存在');
  const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(conv.contact_id) as unknown as ContactRow;
  const account = accountRow(accountId);
  if (!account) throw new Error('账号不存在');

  let sentText = text;
  let original: string | null = null;
  let translatedLang: string | null = null;

  if (opts.translate) {
    const target = opts.targetLang || contact.language || 'en';
    const result = await translateText({ text, target });
    sentText = result.text;
    original = text;
    translatedLang = target;
  }

  const provider = await providerFor(toProviderAccount(account));
  const sent = await provider.sendText(toProviderAccount(account), conv.wa_chat_id, sentText);

  const id = uid('m');
  const at = Date.now();
  db.prepare(
    'INSERT INTO messages (id, conversation_id, account_id, wa_message_id, direction, type, text, translation, translated_lang, status, created_at, raw) VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL)',
  ).run(id, conv.id, accountId, sent.id ?? null, 'out', 'text', sentText, original, translatedLang, 'sent', at);
  db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ?').run(at, conv.id);

  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as unknown as MessageRow;
  broadcast({ type: 'message.new', conversationId: conv.id, message: messageDto(row) });
  broadcast({ type: 'conversation.updated', conversation: conversationDto(conv.id) });
  return messageDto(row);
}
