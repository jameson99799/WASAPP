import type { ConnectResult, IncomingEvent } from '../types.js';
import type { ProviderAccount, WhatsAppProvider } from './index.js';

function base(account: ProviderAccount): string {
  return String(account.config.baseUrl || 'http://localhost:2785/api').replace(/\/+$/, '');
}

function headers(account: ProviderAccount): Record<string, string> {
  return {
    'X-API-Key': String(account.config.apiKey ?? ''),
    'Content-Type': 'application/json',
  };
}

function sanitizeName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  const padded = (cleaned || 'session').slice(0, 50);
  return padded.length >= 3 ? padded : `${padded}-wa`;
}

async function readJson(res: Response): Promise<any> {
  const raw = await res.text();
  try {
    return JSON.parse(raw);
  } catch {
    return { raw };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** GET with retry/backoff for OpenWA's rate limiter (429) and transient errors. */
async function apiGet(account: ProviderAccount, path: string, timeoutMs = 30_000, retries = 5): Promise<any> {
  let lastError: any = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let res: Response;
    try {
      res = await fetch(`${base(account)}${path}`, {
        headers: headers(account),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      lastError = e;
      await sleep(400 * (attempt + 1));
      continue;
    }
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 700 * (attempt + 1);
      lastError = new Error('OpenWA 限流（429）');
      await sleep(Math.min(Math.max(wait, 500), 8000));
      continue;
    }
    if (!res.ok) throw new Error(`${path.split('?')[0]} 返回 ${res.status}`);
    return readJson(res);
  }
  throw lastError ?? new Error('OpenWA 请求失败');
}

/** Reads the session's current status from OpenWA. */
export async function readSessionStatus(account: ProviderAccount, sessionId: string): Promise<string> {
  const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}`, {
    headers: headers(account),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return res.status === 404 ? 'disconnected' : 'error';
  const data = await readJson(res);
  return String(data.status ?? data.state ?? 'unknown');
}

/** Registers our webhook endpoint on the OpenWA session (best effort). */
export async function registerWebhook(
  account: ProviderAccount,
  sessionId: string,
  url: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/webhooks`, {
      method: 'POST',
      headers: headers(account),
      body: JSON.stringify({ url, events: ['message.received'] }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const data = await readJson(res);
      return { ok: false, error: `${res.status}: ${JSON.stringify(data).slice(0, 160)}` };
    }
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

function isOnline(status: string): boolean {
  return /connected|ready|authenticated|online|open/i.test(status || '');
}

/** Normalizes WhatsApp timestamps (seconds or milliseconds) to milliseconds. */
function toMillis(value: unknown): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n < 1e12 ? n * 1000 : n;
}

/** Starts a session; OpenWA may already have started it, so 400/409 is tolerated. */
export async function startSession(account: ProviderAccount, sessionId: string): Promise<void> {
  try {
    await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/start`, {
      method: 'POST',
      headers: headers(account),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    /* tolerate: the status/QR call below reports the real state */
  }
}

/** Requests an 8-character pairing code for phone-number linking. */
export async function fetchPairingCode(
  account: ProviderAccount,
  sessionId: string,
  phoneNumber: string,
): Promise<{ pairingCode: string; status: string }> {
  const digits = phoneNumber.replace(/\D/g, '');
  if (!digits) throw new Error('请填写国际格式手机号（国家码+号码，纯数字）');
  const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/pairing-code`, {
    method: 'POST',
    headers: headers(account),
    body: JSON.stringify({ phoneNumber: digits }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(`获取配对码失败 ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return { pairingCode: String(data.pairingCode ?? ''), status: String(data.status ?? 'qr_ready') };
}

function asArray(data: any, ...keys: string[]): any[] {
  if (Array.isArray(data)) return data;
  for (const key of keys) {
    if (Array.isArray(data?.[key])) return data[key];
  }
  if (Array.isArray(data?.data)) return data.data;
  return [];
}

/** Lists chats held by the gateway (most recent first). */
export async function listChats(account: ProviderAccount, sessionId: string, limit = 200): Promise<any[]> {
  const qs = new URLSearchParams({ limit: String(Math.min(Math.max(limit, 1), 1000)) });
  const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/chats?${qs}`);
  return asArray(data, 'chats');
}

/** Reads persisted message history for one chat from the gateway DB. */
export async function listMessagesForChat(
  account: ProviderAccount,
  sessionId: string,
  chatId: string,
  limit = 50,
): Promise<any[]> {
  const qs = new URLSearchParams({
    chatId,
    limit: String(Math.min(Math.max(limit, 1), 100)),
    inlineMedia: 'false',
  });
  const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/messages?${qs}`);
  return asArray(data, 'messages');
}

/** Address-book contacts (names + profile picture URLs). */
export async function listContacts(account: ProviderAccount, sessionId: string, limit = 1000): Promise<any[]> {
  const data = await apiGet(
    account,
    `/sessions/${encodeURIComponent(sessionId)}/contacts?limit=${Math.min(Math.max(limit, 1), 1000)}`,
  );
  return asArray(data, 'contacts');
}

/** Batch profile pictures (max 50 per request). */
export async function getProfilePictures(
  account: ProviderAccount,
  sessionId: string,
  ids: string[],
): Promise<Record<string, string | null>> {
  if (ids.length === 0) return {};
  const qs = new URLSearchParams({ ids: ids.slice(0, 50).join(',') });
  const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/contacts/profile-pictures?${qs}`);
  return data?.pictures ?? {};
}

/** Normalizes a WhatsApp/WWeb id to <number>@c.us form for our own storage. */
export function normalizeChatId(input: string): string {
  let id = String(input ?? '').trim();
  if (!id) return id;
  id = id.replace(/@s\.whatsapp\.net$/, '@c.us');
  if (!id.includes('@')) id = `${id}@c.us`;
  return id;
}

export const openWaProvider: WhatsAppProvider = {
  name: 'openwa',

  async connect(account: ProviderAccount): Promise<ConnectResult> {
    let sessionId = String(account.config.sessionId ?? '');
    if (!sessionId) {
      const res = await fetch(`${base(account)}/sessions`, {
        method: 'POST',
        headers: headers(account),
        body: JSON.stringify({ name: sanitizeName(account.name) }),
        signal: AbortSignal.timeout(20_000),
      });
      const data = await readJson(res);
      if (!res.ok) {
        throw new Error(`OpenWA 建会话失败 ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
      }
      sessionId = String(data.id ?? data.sessionId ?? data.session?.id ?? '');
      if (!sessionId) throw new Error('OpenWA 未返回 sessionId');
    }

    await startSession(account, sessionId);

    const current = await readSessionStatus(account, sessionId);
    if (isOnline(current)) {
      return { status: current, sessionId };
    }

    const qrRes = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/qr`, {
      headers: headers(account),
      signal: AbortSignal.timeout(20_000),
    });
    if (qrRes.ok) {
      const qr = await readJson(qrRes);
      return { status: String(qr.status ?? 'qr_ready'), qrCode: qr.qrCode, sessionId };
    }

    // No QR means either "not ready yet" or "already authenticated" (HTTP 400).
    // Poll briefly so a transient "starting" settles into the real state.
    let status = await readSessionStatus(account, sessionId);
    for (let i = 0; i < 4 && !isOnline(status) && /start|connect|init|pending|qr/i.test(status); i++) {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      status = await readSessionStatus(account, sessionId);
    }
    return { status, sessionId };
  },

  async status(account: ProviderAccount): Promise<string> {
    const sessionId = String(account.config.sessionId ?? '');
    if (!sessionId) return 'disconnected';
    return readSessionStatus(account, sessionId);
  },

  async sendText(account: ProviderAccount, chatId: string, text: string): Promise<{ id?: string }> {
    const sessionId = String(account.config.sessionId ?? '');
    if (!sessionId) throw new Error('账号尚未连接（缺少 sessionId）');
    const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/messages/send-text`, {
      method: 'POST',
      headers: headers(account),
      body: JSON.stringify({ chatId, text }),
      signal: AbortSignal.timeout(30_000),
    });
    const data = await readJson(res);
    if (!res.ok) {
      throw new Error(`OpenWA 发送失败 ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
    }
    return { id: String(data.id ?? data.messageId ?? data.key?.id ?? '') || undefined };
  },

  async requestPairingCode(account: ProviderAccount, phoneNumber: string) {
    const sessionId = String(account.config.sessionId ?? '');
    if (!sessionId) throw new Error('账号尚未连接（缺少 sessionId）');
    await startSession(account, sessionId);
    return fetchPairingCode(account, sessionId, phoneNumber);
  },

  parseWebhook(_account: ProviderAccount, payload: any): IncomingEvent | null {
    const event = String(payload?.event ?? payload?.type ?? '');
    if (event && !/message/i.test(event)) return null;

    const data = payload?.data ?? payload ?? {};
    const message = data.message ?? data.msg ?? data ?? {};
    const textCandidates: unknown[] = [
      message?.text?.body,
      typeof message?.text === 'string' ? message.text : undefined,
      message?.body,
      data?.body,
      data?.text,
    ];
    const text = textCandidates.find((v): v is string => typeof v === 'string' && v.trim().length > 0) ?? '';
    if (!text) return null;

    const rawChat =
      message?.chatId ?? data?.chatId ?? message?.from ?? data?.from ?? message?.remoteJid ?? '';
    if (!rawChat) return null;

    const isGroup = Boolean(message?.isGroup ?? data?.isGroup ?? /@g\.us$/i.test(String(rawChat)));

    return {
      waMessageId: String(message?.id?._serialized ?? message?.id ?? data?.id ?? '') || undefined,
      waChatId: normalizeChatId(String(rawChat)),
      contactName:
        data?.contactName ??
        data?.contact?.name ??
        data?.contact?.pushName ??
        message?.pushName ??
        data?.pushName,
      text: String(text),
      fromMe: Boolean(message?.fromMe ?? data?.fromMe ?? false),
      timestamp: toMillis(message?.timestamp ?? data?.timestamp),
      isGroup,
      senderName: isGroup ? data?.chatName ?? message?.chatName ?? undefined : undefined,
      senderId: isGroup ? data?.author ?? message?.author ?? undefined : undefined,
    };
  },
};
