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

export function ensureConversation(
  accountId: string,
  waChatId: string,
  contactName?: string,
  isGroup = false,
) {
  const db = getDb();
  const existing = db
    .prepare('SELECT * FROM conversations WHERE account_id = ? AND wa_chat_id = ?')
    .get(accountId, waChatId) as unknown as ConversationRow | undefined;
  if (existing) {
    if (isGroup && !existing.is_group) {
      db.prepare('UPDATE conversations SET is_group = 1 WHERE id = ?').run(existing.id);
      existing.is_group = 1;
    }
    return existing;
  }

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
    'INSERT INTO conversations (id, account_id, contact_id, wa_chat_id, target_lang, unread, pinned, is_group, last_message_at) VALUES (?,?,?,?,?,0,0,?,?)',
  ).run(convId, accountId, contactId, waChatId, getSetting('default_lang', 'zh'), isGroup ? 1 : 0, now);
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
    isGroup: Boolean(conv.is_group),
    lastMessageAt: conv.last_message_at,
    contact: {
      id: contact.id,
      name: contact.name,
      waId: contact.wa_id,
      language: contact.language,
      avatar: contact.avatar,
      note: contact.note ?? null,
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
    senderName: row.sender_name,
    senderId: row.sender_id,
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

const autoSyncing = new Set<string>();

/** For a brand-new chat, pull its history and contact info in the background. */
function scheduleAutoSync(conversationId: string): void {
  if (autoSyncing.has(conversationId)) return;
  autoSyncing.add(conversationId);
  setTimeout(() => {
    void syncConversationHistory(conversationId, 60)
      .catch(() => {})
      .finally(() => autoSyncing.delete(conversationId));
  }, 1200);
}

export function ingest(
  accountId: string,
  event: IncomingEvent,
  opts: { silent?: boolean; translate?: boolean } = {},
) {
  const db = getDb();
  if (event.waMessageId) {
    const dup = db
      .prepare('SELECT id FROM messages WHERE account_id = ? AND wa_message_id = ?')
      .get(accountId, event.waMessageId) as { id: string } | undefined;
    if (dup) return null;
  }

  const existed = Boolean(
    db
      .prepare('SELECT id FROM conversations WHERE account_id = ? AND wa_chat_id = ?')
      .get(accountId, event.waChatId),
  );
  const conv = ensureConversation(accountId, event.waChatId, event.contactName, event.isGroup);
  const rawAt = event.timestamp && event.timestamp > 0 ? event.timestamp : Date.now();
  // WhatsApp/OpenWA timestamps can be seconds; normalize to milliseconds.
  const at = rawAt < 1e12 ? rawAt * 1000 : rawAt;

  // History rows may arrive without an id; dedupe by conversation + text + time.
  if (!event.waMessageId) {
    const dup = db
      .prepare('SELECT id FROM messages WHERE conversation_id = ? AND text = ? AND created_at = ?')
      .get(conv.id, event.text, at) as { id: string } | undefined;
    if (dup) return null;
  }

  const id = uid('m');
  const direction = event.fromMe ? 'out' : 'in';
  db.prepare(
    'INSERT INTO messages (id, conversation_id, account_id, wa_message_id, direction, type, text, translation, translated_lang, sender_name, sender_id, status, created_at, raw) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    id,
    conv.id,
    accountId,
    event.waMessageId ?? null,
    direction,
    'text',
    event.text,
    null,
    null,
    event.senderName ?? null,
    event.senderId ?? null,
    'delivered',
    at,
    null,
  );

  if (direction === 'in') {
    db.prepare('UPDATE conversations SET unread = unread + 1, last_message_at = MAX(last_message_at, ?) WHERE id = ?').run(at, conv.id);
  } else {
    db.prepare('UPDATE conversations SET last_message_at = MAX(last_message_at, ?) WHERE id = ?').run(at, conv.id);
  }

  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as unknown as MessageRow;

  if (!opts.silent) {
    broadcast({ type: 'message.new', conversationId: conv.id, message: messageDto(row) });
    broadcast({ type: 'conversation.updated', conversation: conversationDto(conv.id) });
  }

  if (
    !opts.silent &&
    direction === 'in' &&
    opts.translate !== false &&
    getSetting('auto_translate_inbound', '1') === '1' &&
    conv.target_lang
  ) {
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

  if (!opts.silent && !existed && accountRow(accountId)?.provider === 'openwa') {
    scheduleAutoSync(conv.id);
  }

  return messageDto(row);
}

function toMillis(value: unknown): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n < 1e12 ? n * 1000 : n;
}

function extractMessageText(m: any): string {
  const candidates = [m?.body, m?.text, m?.text?.body, m?.caption, m?.content?.text];
  const found = candidates.find((v) => typeof v === 'string' && v.trim().length > 0);
  return found ? String(found) : '';
}

/** Pulls chats + recent messages from the OpenWA gateway into our DB (no translation). */
export async function syncAccountHistory(
  accountId: string,
  opts: { chatLimit?: number; messagesPerChat?: number } = {},
) {
  const row = accountRow(accountId);
  if (!row) throw new Error('账号不存在');
  if (row.provider !== 'openwa') throw new Error('仅 OpenWA 账号支持同步历史');
  const pa = toProviderAccount(row);
  const sessionId = String(pa.config.sessionId ?? '');
  if (!sessionId) throw new Error('账号尚未连接（缺少 sessionId）');

  const { listChats, listMessagesForChat, listContacts, getProfilePictures, normalizeChatId } = await import(
    './providers/openwa.js'
  );
  const chatLimit = Math.min(Math.max(opts.chatLimit ?? 60, 1), 500);
  const perChat = Math.min(Math.max(opts.messagesPerChat ?? 30, 1), 100);

  const chats = await listChats(pa, sessionId, chatLimit);
  const contacts = await listContacts(pa, sessionId, 1000).catch(() => []);
  const byId = new Map<string, any>();
  const byNumber = new Map<string, any>();
  for (const c of contacts) {
    if (c?.id) byId.set(String(c.id), c);
    if (c?.number) byNumber.set(String(c.number), c);
  }

  const db = getDb();
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const relevant = chats.filter((c: any) => !/status|broadcast|channel/i.test(String(c?.kind ?? '')));
  let conversations = 0;
  let inserted = 0;
  let failed = 0;
  const avatarIds: string[] = [];

  // Sequential on purpose: OpenWA's default limiter is 10 req/s and 100 req/min.
  for (const chat of relevant) {
    const chatId = String(chat?.id ?? '');
    if (!chatId) continue;
    const waChatId = normalizeChatId(chatId);
    const digits = waChatId.replace(/@.*$/, '');
    const contact =
      byId.get(chatId) ??
      byId.get(waChatId) ??
      byNumber.get(digits) ??
      byNumber.get(String(chat?.phone ?? '')) ??
      null;

    const rawName = String(chat?.name || contact?.name || contact?.pushName || chat?.phone || '').trim();
    const name = rawName || digits;
    const avatar = contact?.profilePicUrl ?? null;

    const conv = ensureConversation(accountId, waChatId, name, Boolean(chat?.isGroup));
    conversations += 1;
    db.prepare('UPDATE contacts SET avatar = COALESCE(?, avatar) WHERE id = ?').run(avatar, conv.contact_id);
    if (rawName && !/^\d+$/.test(rawName)) {
      db.prepare('UPDATE contacts SET name = ? WHERE id = ?').run(rawName, conv.contact_id);
    }
    if (!avatar) avatarIds.push(chatId);

    let maxAt = 0;
    try {
      const rows = await listMessagesForChat(pa, sessionId, chatId, perChat);
      for (const m of rows) {
        const text = extractMessageText(m);
        if (!text) continue;
        const ts = toMillis(m?.timestamp ?? m?.createdAt ?? m?.time);
        if (ts && ts > maxAt) maxAt = ts;
        const result = ingest(
          accountId,
          {
            waChatId,
            contactName: name,
            text,
            fromMe: Boolean(m?.fromMe ?? m?.direction === 'outgoing'),
            timestamp: ts,
            waMessageId: m?.waMessageId ? String(m.waMessageId) : m?.id ? String(m.id) : undefined,
            isGroup: Boolean(chat?.isGroup ?? /@g\.us$/i.test(waChatId)),
            senderName: m?.chatName ?? undefined,
            senderId: m?.author ?? undefined,
          },
          { silent: true, translate: false },
        );
        if (result) inserted += 1;
      }
    } catch {
      failed += 1;
    }

    const unread = Number(chat?.unreadCount ?? 0) || 0;
    const lastAt = maxAt || toMillis(chat?.timestamp) || Date.now();
    const pinned = chat?.pinned ? 1 : 0;
    db.prepare('UPDATE conversations SET unread = ?, pinned = ?, last_message_at = ? WHERE id = ?').run(
      unread,
      pinned,
      lastAt,
      conv.id,
    );
    await sleep(160);
  }

  // Avatars for chats that were not in the address book (max 50 per request).
  for (let i = 0; i < avatarIds.length; i += 50) {
    try {
      const pics = await getProfilePictures(pa, sessionId, avatarIds.slice(i, i + 50));
      for (const [id, url] of Object.entries(pics)) {
        if (!url) continue;
        const waChatId = normalizeChatId(id);
        const found = db
          .prepare('SELECT contact_id FROM conversations WHERE account_id = ? AND wa_chat_id = ?')
          .get(accountId, waChatId) as { contact_id: string } | undefined;
        if (found) db.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run(url, found.contact_id);
      }
    } catch {
      /* avatars are best-effort */
    }
    await sleep(400);
  }

  broadcast({ type: 'history.synced', accountId, conversations, messages: inserted });
  return { conversations, messages: inserted, failed };
}

/** Pulls recent messages for one conversation from OpenWA. */
export async function syncConversationHistory(conversationId: string, limit = 100) {
  const db = getDb();
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId) as unknown as
    | ConversationRow
    | undefined;
  if (!conv) throw new Error('会话不存在');
  const row = accountRow(conv.account_id);
  if (!row || row.provider !== 'openwa') throw new Error('仅 OpenWA 账号支持同步历史');
  const pa = toProviderAccount(row);
  const sessionId = String(pa.config.sessionId ?? '');
  if (!sessionId) throw new Error('账号尚未连接（缺少 sessionId）');

  const { listMessagesForChat, listContacts, normalizeChatId } = await import('./providers/openwa.js');
  const rows = await listMessagesForChat(pa, sessionId, conv.wa_chat_id, Math.min(Math.max(limit, 1), 100));

  // Refresh this contact's name/avatar from the address book (best effort).
  try {
    const contacts = await listContacts(pa, sessionId, 1000);
    const digits = conv.wa_chat_id.replace(/@.*$/, '');
    const contact = contacts.find(
      (c: any) =>
        String(c?.id ?? '') === conv.wa_chat_id ||
        normalizeChatId(String(c?.id ?? '')) === conv.wa_chat_id ||
        String(c?.number ?? '') === digits,
    );
    if (contact) {
      const rawName = String(contact.name || contact.pushName || '').trim();
      const db2 = getDb();
      if (rawName && !/^\d+$/.test(rawName)) db2.prepare('UPDATE contacts SET name = ? WHERE id = ?').run(rawName, conv.contact_id);
      if (contact.profilePicUrl) db2.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run(contact.profilePicUrl, conv.contact_id);
    }
  } catch {
    /* best effort */
  }

  let inserted = 0;
  for (const m of rows) {
    const text = extractMessageText(m);
    if (!text) continue;
    const fromMe = Boolean(m?.fromMe ?? m?.direction === 'outgoing');
    const result = ingest(
      conv.account_id,
      {
        waChatId: conv.wa_chat_id,
        text,
        fromMe,
        timestamp: toMillis(m?.timestamp ?? m?.createdAt ?? m?.time),
        waMessageId: m?.waMessageId ? String(m.waMessageId) : m?.id ? String(m.id) : undefined,
        isGroup: Boolean(conv.is_group),
        senderName: m?.chatName ?? undefined,
        senderId: m?.author ?? undefined,
      },
      { silent: true, translate: false },
    );
    if (result) inserted += 1;
  }
  broadcast({ type: 'history.synced', accountId: conv.account_id, conversationId, messages: inserted });
  return { messages: inserted };
}

/** Translates every untranslated message in a conversation (bounded, cached). */
export async function translateConversationMessages(conversationId: string, limit = 200) {
  const db = getDb();
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId) as unknown as
    | ConversationRow
    | undefined;
  if (!conv) throw new Error('会话不存在');
  const target = conv.target_lang || getSetting('default_lang', 'zh');
  const rows = db
    .prepare(
      "SELECT * FROM messages WHERE conversation_id = ? AND (translation IS NULL OR translation = '') ORDER BY created_at ASC LIMIT ?",
    )
    .all(conversationId, Math.min(Math.max(limit, 1), 500)) as unknown as MessageRow[];

  let translated = 0;
  let failed = 0;
  let firstError: any = null;

  for (let i = 0; i < rows.length; i += 5) {
    await Promise.all(
      rows.slice(i, i + 5).map(async (m) => {
        try {
          const r = await translateText({ text: m.text, target });
          db.prepare('UPDATE messages SET translation = ?, translated_lang = ? WHERE id = ?').run(r.text, r.target, m.id);
          translated += 1;
        } catch (e) {
          failed += 1;
          firstError ??= e;
        }
      }),
    );
  }

  if (rows.length > 0 && translated === 0 && firstError) {
    throw firstError;
  }
  broadcast({ type: 'messages.translated', conversationId, translated, failed });
  return { total: rows.length, translated, failed };
}

/** Translates one message on demand. */
export async function translateMessage(messageId: string) {
  const db = getDb();
  const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as unknown as MessageRow | undefined;
  if (!m) throw new Error('消息不存在');
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(m.conversation_id) as unknown as ConversationRow;
  const target = conv.target_lang || getSetting('default_lang', 'zh');
  const r = await translateText({ text: m.text, target });
  db.prepare('UPDATE messages SET translation = ?, translated_lang = ? WHERE id = ?').run(r.text, r.target, m.id);
  const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(m.id) as unknown as MessageRow;
  broadcast({ type: 'message.updated', conversationId: conv.id, message: messageDto(updated) });
  return messageDto(updated);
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
