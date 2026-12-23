import { randomUUID } from 'node:crypto';
import { parseInlineMedia, parseMessageContent, parseQuotedMessage } from '../message-content.js';
function base(account) {
    return String(account.config.baseUrl || 'http://localhost:2785/api').replace(/\/+$/, '');
}
function headers(account) {
    return {
        'X-API-Key': String(account.config.apiKey ?? ''),
        'Content-Type': 'application/json',
    };
}
/**
 * OpenWA requires a session name of 3-50 chars from [a-zA-Z0-9-] that is unique
 * per gateway (a duplicate answers 409). A Chinese account name — the normal
 * case here — cleans down to nothing, so every account used to collide on the
 * literal name "session" and the second one could never connect. Keep a short
 * random suffix so create always succeeds.
 */
/** Exported for the regression suite: OpenWA refuses names outside 3–30 chars. */
export function sanitizeName(name) {
    const cleaned = name.replace(/[^a-zA-Z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    // OpenWA accepts 3–30 chars of [a-zA-Z0-9-]; a longer name fails create with
    // 400, so the suffix (6) and its separator must fit inside the cap.
    const base = (cleaned || 'wa').slice(0, 23);
    const suffix = randomUUID().replace(/-/g, '').slice(0, 6);
    const padded = base.length >= 3 ? base : `${base}-wa`;
    return `${padded}-${suffix}`.slice(0, 30);
}
async function readJson(res) {
    const raw = await res.text();
    try {
        return JSON.parse(raw);
    }
    catch {
        return { raw };
    }
}
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
async function postJson(account, path, body, timeoutMs = 30_000, extraHeaders = {}) {
    const res = await fetch(`${base(account)}${path}`, {
        method: 'POST',
        headers: { ...headers(account), ...extraHeaders },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await readJson(res);
    if (!res.ok)
        throw new Error(`${path.split('?')[0]} 返回 ${res.status}: ${JSON.stringify(data).slice(0, 160)}`);
    return data;
}
/**
 * `Idempotency-Key` for a single-recipient send. OpenWA keeps the key for 24h
 * and replays the first response instead of sending twice, which is what stops
 * a retry after a timeout (weak mobile network, proxy hiccup) from duplicating
 * the message in the customer's chat.
 */
function idempotent(key) {
    return { 'Idempotency-Key': key && key.length <= 255 ? key : randomUUID() };
}
/** POST that sets an Idempotency-Key, used by every single-recipient send. */
async function postSend(account, path, body, timeoutMs = 30_000, key) {
    return postJson(account, path, body, timeoutMs, idempotent(key));
}
async function putJson(account, path, body, timeoutMs = 30_000) {
    const res = await fetch(`${base(account)}${path}`, {
        method: 'PUT',
        headers: headers(account),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await readJson(res);
    if (!res.ok)
        throw new Error(`${path.split('?')[0]} 返回 ${res.status}: ${JSON.stringify(data).slice(0, 160)}`);
    return data;
}
async function patchJson(account, path, body, timeoutMs = 30_000) {
    const res = await fetch(`${base(account)}${path}`, {
        method: 'PATCH',
        headers: headers(account),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await readJson(res);
    if (!res.ok)
        throw new Error(`${path.split('?')[0]} 返回 ${res.status}: ${JSON.stringify(data).slice(0, 160)}`);
    return data;
}
/** Transient HTTP statuses OpenWA documents as retryable. */
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
/**
 * Sessions whose engine answered 501 for the receipts endpoint (Baileys does:
 * per-recipient receipts only arrive live via message.receipt). The answer is
 * cached so every click does not pay another gateway round-trip.
 */
const receiptsUnsupportedUntil = new Map();
// All sessions on a gateway share its read allowance (interval + 429 cooldown).
// Two lanes keep that allowance identical for every read while removing one
// failure mode: a long history sync queues hundreds of pages, and anything the
// user is actively waiting for (status, channels, catalog, search, QR polling)
// used to be parked behind all of them — the "正在读取动态…" spinner that never
// finished during a sync. Interactive reads use the fast lane; both lanes still
// share `nextAt` and `blockedUntil`, so request starts honor the configured
// interval and a 429 cooldown blocks every lane as before.
const gatewayReads = new Map();
function retryDelay(res, fallback) {
    const value = res.headers.get('retry-after');
    if (!value)
        return fallback;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0)
        return seconds * 1000;
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : fallback;
}
function gatewayError(status, path, retryAfterSeconds) {
    const channelList = /\/channels(?:\?|$)/.test(path);
    const code = status === 429 ? 'GATEWAY_RATE_LIMITED' : status === 501 ? 'GATEWAY_UNSUPPORTED' : 'GATEWAY_HTTP_ERROR';
    const message = status === 429 ? 'WhatsApp 网关限流（429），已等待重试，请稍后继续同步'
        : status === 501 ? (channelList ? '当前 WhatsApp 连接不支持读取频道列表，请在手机 WhatsApp 查看频道。' : '当前 WhatsApp 连接不支持此操作。')
            : `${path.split('?')[0]} 返回 ${status}`;
    return Object.assign(new Error(message), { code, status, retryAfterSeconds });
}
function scheduledRead(account, path, timeoutMs, attempt, lane = 'sync') {
    const key = new URL(base(account)).origin;
    let state = gatewayReads.get(key);
    if (!state) {
        state = { syncTail: Promise.resolve(), fastTail: Promise.resolve(), probeTail: Promise.resolve(), nextAt: 0, blockedUntil: 0 };
        gatewayReads.set(key, state);
    }
    const queue = state;
    const previous = lane === 'fast' ? queue.fastTail : lane === 'probe' ? queue.probeTail : queue.syncTail;
    const run = previous.catch(() => { }).then(async () => {
        const configured = Number(process.env.OPENWA_READ_INTERVAL_MS ?? 750);
        const interval = Number.isFinite(configured) && configured >= 0 ? configured : 750;
        // Each lane has its own tail. If several lanes sleep until the same
        // nextAt/cooldown deadline, they must recheck after waking: otherwise all
        // of them start together and bypass the shared gateway pacing.
        // A timer that resolves without the clock advancing (fake timers in tests,
        // a throttled background tab) would otherwise spin this loop and allocate
        // until the cooldown expired — 4 GB of promises in 30 s. Real timers always
        // advance, so the escape hatch is never taken in production.
        let fruitless = 0;
        while (true) {
            const target = Math.max(queue.nextAt, queue.blockedUntil);
            const wait = target - Date.now();
            if (wait > 0) {
                await sleep(wait);
                if (Date.now() < target && ++fruitless > 5)
                    break;
                continue;
            }
            const now = Date.now();
            if (Math.max(queue.nextAt, queue.blockedUntil) > now)
                continue;
            queue.nextAt = now + interval;
            break;
        }
        const res = await fetch(`${base(account)}${path}`, { headers: headers(account), signal: AbortSignal.timeout(timeoutMs) });
        const delay = retryDelay(res, Math.min(1000 * 2 ** attempt, 30_000));
        if (res.status === 429)
            queue.blockedUntil = Math.max(queue.blockedUntil, Date.now() + delay);
        const data = await readJson(res);
        return { res, data, delay };
    });
    if (lane === 'fast')
        queue.fastTail = run.catch(() => { });
    else if (lane === 'probe')
        queue.probeTail = run.catch(() => { });
    else
        queue.syncTail = run.catch(() => { });
    return run;
}
/**
 * GET with retry/backoff. Covers the rate limiter (429), the retryable upstream
 * failures (502/503/504) and — briefly — `409 Conflict`, which OpenWA uses for
 * "engine not ready yet" while a session is still starting, so a sync that
 * begins right after a reconnect no longer fails outright.
 */
async function apiGet(account, path, timeoutMs = 30_000, retries = 5, lane = 'sync') {
    let lastError = null;
    const maxConflictRetries = Math.min(retries, 2);
    let conflictAttempts = 0;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        let result;
        try {
            result = await scheduledRead(account, path, timeoutMs, attempt, lane);
        }
        catch (e) {
            lastError = e;
            if (attempt < retries)
                await sleep(400 * (attempt + 1));
            continue;
        }
        const { res, data, delay } = result;
        const retryable = RETRYABLE_STATUS.has(res.status) || (res.status === 409 && conflictAttempts < maxConflictRetries);
        if (retryable && attempt < retries) {
            if (res.status === 409)
                conflictAttempts += 1;
            lastError = gatewayError(res.status, path, Math.ceil(delay / 1000));
            // 429 is waited by the shared queue, including other sessions. Do not
            // shorten Retry-After (seconds or HTTP date) or sleep a second time here.
            if (res.status !== 429)
                await sleep(retryDelay(res, res.status === 409 ? 600 * conflictAttempts : 700 * (attempt + 1)));
            continue;
        }
        if (!res.ok)
            throw gatewayError(res.status, path, res.status === 429 ? Math.ceil(delay / 1000) : undefined);
        return data;
    }
    throw lastError ?? new Error('OpenWA 请求失败');
}
/** Reads the session's current status from OpenWA. */
export async function readSessionStatus(account, sessionId) {
    const { res, data } = await scheduledRead(account, `/sessions/${encodeURIComponent(sessionId)}`, 15_000, 0, 'probe');
    // A 404 means the gateway no longer has the session. Anything else that is
    // not a success (429 while the gateway is busy, 5xx while the engine
    // restarts, a timeout) is TRANSIENT: it must throw instead of returning a
    // fake status, otherwise callers persisted "error"/"unknown" and the UI
    // showed the account as offline while it was actually linked.
    if (res.status === 404)
        return 'disconnected';
    if (!res.ok)
        throw Object.assign(new Error(`读取网关会话状态失败（${res.status}）`), { status: res.status });
    const status = String(data?.status ?? data?.state ?? '').trim();
    if (!status)
        throw new Error('网关没有返回会话状态');
    return status;
}
/**
 * Registers our webhook endpoint on the OpenWA session (best effort).
 *
 * `secret` makes OpenWA sign every delivery with `X-OpenWA-Signature`
 * (HMAC-SHA256 over the raw body). The route accepts either that signature or
 * the legacy `?secret=` query parameter, so an old registration keeps working.
 */
export async function registerWebhook(account, sessionId, url, secret) {
    try {
        const events = [
            'message.received',
            'message.sent',
            'message.ack',
            'message.failed',
            'message.revoked',
            'message.edited',
            'message.reaction',
            // Per-recipient receipts (groups + played voice notes); not in "*".
            'message.receipt',
            // Mute/archive changed on the phone or another client.
            'chat.update',
            'presence.update',
            'group.join',
            'group.leave',
            'group.update',
            'group.join_request',
            'poll.vote',
            'session.status',
            'session.authenticated',
            'session.disconnected',
            'session.qr',
            'session.restriction',
            'session.reconnect_loop',
            'call.received',
            'call.accepted',
            'call.rejected',
            'call.missed',
            // Opt-in: contact story posts (hasMedia only, media fetched separately).
            'status.received',
        ];
        // Reuse the existing webhook instead of stacking duplicates; older versions registered
        // only message.received, so the event list must be updated in place.
        let existingId = '';
        try {
            const { res: listRes, data } = await scheduledRead(account, `/sessions/${encodeURIComponent(sessionId)}/webhooks`, 15_000, 0, 'fast');
            if (listRes.ok) {
                const list = Array.isArray(data) ? data : Array.isArray(data?.webhooks) ? data.webhooks : [];
                // Compare origin+path only: our URL carries the (rotating) secret in the
                // query string, and a strict match would register a second webhook —
                // i.e. every message delivered twice — whenever the secret changes.
                const samePath = (a, b) => {
                    try {
                        const ua = new URL(a);
                        const ub = new URL(b);
                        return `${ua.origin}${ua.pathname}` === `${ub.origin}${ub.pathname}`;
                    }
                    catch {
                        return a === b;
                    }
                };
                const found = list.find((item) => samePath(String(item?.url ?? ''), url));
                existingId = String(found?.id ?? '');
            }
        }
        catch {
            /* creation below still works */
        }
        const body = { url, events };
        // OpenWA requires >= 16 chars when a secret is supplied.
        if (secret && secret.length >= 16)
            body.secret = secret;
        const res = await fetch(existingId
            ? `${base(account)}/sessions/${encodeURIComponent(sessionId)}/webhooks/${encodeURIComponent(existingId)}`
            : `${base(account)}/sessions/${encodeURIComponent(sessionId)}/webhooks`, {
            method: existingId ? 'PUT' : 'POST',
            headers: headers(account),
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
            const data = await readJson(res);
            return { ok: false, error: `${res.status}: ${JSON.stringify(data).slice(0, 160)}` };
        }
        const data = await readJson(res);
        return { ok: true, webhookId: String(data?.id ?? existingId ?? '') };
    }
    catch (e) {
        return { ok: false, error: e?.message ?? String(e) };
    }
}
function mediaPlaceholder(type) {
    const t = type.toLowerCase();
    if (t === 'image')
        return '[图片]';
    if (t === 'video')
        return '[视频]';
    if (t === 'audio' || t === 'voice')
        return '[语音]';
    if (t === 'document')
        return '[文件]';
    if (t === 'sticker')
        return '[贴纸]';
    if (t === 'location')
        return '[位置]';
    if (t === 'contact')
        return '[联系人]';
    if (t === 'poll')
        return '[投票]';
    if (t === 'revoked')
        return '[已撤回]';
    return `[${type}]`;
}
/** Reads the current QR without starting or restarting the session. */
export async function readSessionQr(account, sessionId) {
    if (!sessionId)
        return null;
    try {
        const { res, data } = await scheduledRead(account, `/sessions/${encodeURIComponent(sessionId)}/qr`, 15_000, 0, 'fast');
        if (!res.ok)
            return null;
        return {
            status: String(data?.status ?? '').trim(),
            qrCode: typeof data?.qrCode === 'string' ? data.qrCode : '',
        };
    }
    catch {
        return null;
    }
}
/** Read-only gateway view used by the account diagnostics endpoint. */
export async function inspectSession(account, sessionId) {
    if (!sessionId)
        return { ok: false, status: 0, error: '账号还没有会话（从未点过连接）' };
    try {
        const { res, data } = await scheduledRead(account, `/sessions/${encodeURIComponent(sessionId)}`, 15_000, 1, 'fast');
        return { ok: res.ok, status: res.status, session: res.ok ? data : null, error: res.ok ? '' : JSON.stringify(data ?? {}).slice(0, 200) };
    }
    catch (e) {
        return { ok: false, status: 0, error: e?.message ?? String(e) };
    }
}
/** Gateway process health (uptime, engine counts, datastore) for diagnostics. */
export async function getGatewayHealth(account) {
    return (await apiGet(account, '/health', 10_000, 1, 'fast')) ?? {};
}
/** Aggregate session counters shown next to the per-session diagnostics. */
export async function getGatewayStatsOverview(account) {
    return (await apiGet(account, '/sessions/stats/overview', 15_000, 1, 'fast')) ?? {};
}
/** Runtime knobs of one session: auto-reject calls, link previews, reconnect limits. */
export async function getSessionConfig(account, sessionId) {
    if (!sessionId)
        throw new Error('账号还没有会话（从未点过连接）');
    return (await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/config`, 15_000, 1, 'fast')) ?? {};
}
/** Updates the session config the gateway documents as writable (partial body). */
export async function updateSessionConfig(account, sessionId, patch) {
    if (!sessionId)
        throw new Error('账号还没有会话（从未点过连接）');
    return (await patchJson(account, `/sessions/${encodeURIComponent(sessionId)}/config`, patch)) ?? {};
}
/** Webhooks currently registered on one gateway session. */ export async function listSessionWebhooks(account, sessionId) {
    if (!sessionId)
        return [];
    const { res, data } = await scheduledRead(account, `/sessions/${encodeURIComponent(sessionId)}/webhooks`, 15_000, 1, 'fast');
    if (!res.ok)
        throw new Error(`读取 webhook 失败（${res.status}）`);
    const list = Array.isArray(data) ? data : Array.isArray(data?.webhooks) ? data.webhooks : [];
    return list.map((item) => ({
        id: String(item?.id ?? ''),
        url: String(item?.url ?? ''),
        events: Array.isArray(item?.events) ? item.events.map(String) : [],
    }));
}
/** Every session stored on the gateway, for orphan detection in diagnostics. */
export async function listGatewaySessions(account) {
    const data = await apiGet(account, '/sessions', 20_000, 1, 'fast');
    const list = Array.isArray(data) ? data : Array.isArray(data?.sessions) ? data.sessions : [];
    return list
        .map((s) => ({
        id: String(s?.id ?? ''),
        name: String(s?.name ?? ''),
        status: String(s?.status ?? ''),
        phone: s?.phone ? String(s.phone) : null,
        engineLoaded: typeof s?.engineLoaded === 'boolean' ? s.engineLoaded : null,
        lastActive: s?.lastActive ? String(s.lastActive) : null,
    }))
        .filter((s) => s.id);
}
/** Deletes one session (and its stored messages) from the gateway. */
export async function deleteGatewaySession(account, sessionId) {
    if (!sessionId)
        throw new Error('缺少会话 ID');
    const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
        headers: headers(account),
        signal: AbortSignal.timeout(30_000),
    });
    const data = await readJson(res);
    if (!res.ok)
        throw new Error(`删除网关会话失败（${res.status}）：${JSON.stringify(data).slice(0, 160)}`);
}
/**
 * Stops the engine but keeps the WhatsApp pairing: a later start reconnects
 * without a new QR scan, unlike logout which unlinks the device.
 */
export async function stopGatewaySession(account, sessionId) {
    const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/stop`, {
        method: 'POST',
        headers: headers(account),
        signal: AbortSignal.timeout(30_000),
    });
    const data = await readJson(res);
    if (!res.ok)
        throw new Error(`暂停会话失败（${res.status}）：${JSON.stringify(data).slice(0, 160)}`);
}
/** Sends a synthetic test payload to one registered webhook. */
export async function testSessionWebhook(account, sessionId, webhookId) {
    const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/webhooks/${encodeURIComponent(webhookId)}/test`, { method: 'POST', headers: headers(account), signal: AbortSignal.timeout(30_000) });
    const data = await readJson(res);
    if (!res.ok)
        throw new Error(`测试 Webhook 失败（${res.status}）：${JSON.stringify(data).slice(0, 160)}`);
    return {
        success: Boolean(data?.success),
        ...(Number.isFinite(Number(data?.statusCode)) ? { statusCode: Number(data.statusCode) } : {}),
    };
}
/** Removes one webhook registration from a session. */
export async function deleteSessionWebhook(account, sessionId, webhookId) {
    const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/webhooks/${encodeURIComponent(webhookId)}`, { method: 'DELETE', headers: headers(account), signal: AbortSignal.timeout(20_000) });
    const data = await readJson(res);
    if (!res.ok)
        throw new Error(`删除 Webhook 失败（${res.status}）：${JSON.stringify(data).slice(0, 160)}`);
}
/** Whether the gateway transcoder is switched on AND ffmpeg is runnable. */
export async function getMediaConversionStatus(account, sessionId) {
    const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/media/convert`, 15_000, 1, 'fast');
    return { available: Boolean(data?.available) };
}
/** Dead-letter webhook deliveries (needs an ADMIN gateway key). */
export async function listWebhookDeliveryFailures(account, sessionId) {
    const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    const data = await apiGet(account, `/webhooks/delivery-failures${qs}`, 20_000, 1, 'fast');
    const list = Array.isArray(data) ? data : Array.isArray(data?.failures) ? data.failures : [];
    return list.slice(0, 100).map((f) => ({
        id: String(f?.id ?? ''),
        webhookId: String(f?.webhookId ?? ''),
        sessionId: String(f?.sessionId ?? ''),
        event: String(f?.event ?? ''),
        url: String(f?.url ?? ''),
        attempts: Number(f?.attempts ?? 0) || 0,
        lastStatusCode: f?.lastStatusCode ?? null,
        lastError: String(f?.lastError ?? ''),
        createdAt: f?.createdAt ?? null,
        replayable: Boolean(f?.replayable),
    }));
}
/** Replays retained dead-letter deliveries in one bounded batch. */
export async function redriveWebhookDeliveryFailures(account, sessionId) {
    return postJson(account, '/webhooks/delivery-failures/redrive', sessionId ? { sessionId } : {}, 60_000);
}
function isOnline(status) {
    // Exact match only: `qr_ready` contains "ready" but means the opposite (the
    // session is waiting for a scan). A substring test here made connect()
    // return early and the UI only showed "状态：qr_ready" with no QR sheet.
    return ['connected', 'ready', 'authenticated', 'online', 'open'].includes((status || '').trim().toLowerCase());
}
/** Normalizes WhatsApp timestamps (seconds or milliseconds) to milliseconds. */
function toMillis(value) {
    if (typeof value === 'string') {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed) && parsed > 0)
            return parsed;
    }
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0)
        return undefined;
    return n < 1e12 ? n * 1000 : n;
}
/** Starts a session; OpenWA may already have started it, so 400/409 is tolerated. */
export async function startSession(account, sessionId) {
    try {
        await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/start`, {
            method: 'POST',
            headers: headers(account),
            signal: AbortSignal.timeout(20_000),
        });
    }
    catch {
        /* tolerate: the status/QR call below reports the real state */
    }
}
/**
 * Unlinks the WhatsApp device on the gateway. Without this, deleting an account
 * here left the real session connected in OpenWA forever — a zombie device in
 * the phone's "linked devices" list, burning memory on the server.
 */
export async function logoutSession(account, sessionId) {
    if (!sessionId)
        return;
    // Only logout confirms an unlink. Stopping the engine leaves the device linked.
    const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/logout`, {
        method: 'POST',
        headers: headers(account),
        signal: AbortSignal.timeout(25_000),
    });
    const result = await readJson(res);
    if (!res.ok || result?.success === false) {
        throw new Error(`退出 WhatsApp 登录失败（${res.status}）：${JSON.stringify(result).slice(0, 160)}`);
    }
}
export async function fetchPairingCode(account, sessionId, phoneNumber) {
    const digits = phoneNumber.replace(/\D/g, '');
    if (!digits)
        throw new Error('请填写国际格式手机号（国家码+号码，纯数字）');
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
function asArray(data, ...keys) {
    if (Array.isArray(data))
        return data;
    for (const key of keys) {
        if (Array.isArray(data?.[key]))
            return data[key];
    }
    if (Array.isArray(data?.data))
        return data.data;
    return [];
}
/** Lists chats held by the gateway (most recent first). */
export async function listChats(account, sessionId, limit = 200) {
    const qs = new URLSearchParams({ limit: String(Math.min(Math.max(limit, 1), 1000)) });
    const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/chats?${qs}`);
    return asArray(data, 'chats');
}
/** Reads persisted message history for one chat from the gateway DB. */
export async function listMessagesForChat(account, sessionId, chatId, limit = 50) {
    const page = await listMessagesPage(account, sessionId, chatId, limit, 0);
    return page.messages;
}
/** Reads one page of persisted history plus the total row count. */
export async function listMessagesPage(account, sessionId, chatId, limit = 100, offset = 0, after = '', opts = {}) {
    const qs = new URLSearchParams({
        chatId,
        limit: String(Math.min(Math.max(limit, 1), 100)),
        offset: String(Math.max(offset, 0)),
        inlineMedia: 'false',
    });
    // Keyset paging: `after` anchors the window to a row instead of a count, so a
    // message arriving mid-sync cannot shift the walk and make it skip or repeat
    // rows the way `offset` does.
    if (after)
        qs.set('after', after);
    const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/messages?${qs}`, opts.timeoutMs ?? 30_000, opts.retries ?? 5, opts.fast ? 'fast' : 'sync');
    return {
        messages: asArray(data, 'messages'),
        total: Number(data?.total ?? 0) || 0,
    };
}
/** Address-book contacts (names + profile picture URLs). */
export async function listContacts(account, sessionId, limit = 1000, offset = 0) {
    const query = new URLSearchParams({ limit: String(Math.min(Math.max(limit, 1), 1000)) });
    if (offset > 0)
        query.set('offset', String(offset));
    const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/contacts?${query.toString()}`);
    return asArray(data, 'contacts');
}
/** Batch pictures. A timeout can omit later ids; those need a smaller retry. */
export async function getProfilePictures(account, sessionId, ids) {
    const unique = Array.from(new Set(ids.filter(Boolean)));
    const pictures = {};
    const read = async (batch) => {
        const qs = new URLSearchParams({ ids: batch.join(',') });
        // Batch picture fills happen for whole directories and history syncs; they
        // belong on the bulk lane so they cannot hold up an operator's interactive
        // read. Single-picture lookups (chat open) use getProfilePicture below.
        const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/contacts/profile-pictures?${qs}`, 30_000, 2);
        for (const id of batch) {
            if (!Object.prototype.hasOwnProperty.call(data?.pictures ?? {}, id))
                continue;
            const url = data.pictures[id];
            pictures[id] = typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
        }
    };
    for (let i = 0; i < unique.length; i += 50) {
        const batch = unique.slice(i, i + 50);
        // A failed chunk must not discard photos already obtained for other ids.
        await read(batch).catch(() => { });
        const missing = batch.filter((id) => !(id in pictures));
        // One bounded retry in chunks of five matches the gateway's concurrency.
        for (let j = 0; j < missing.length; j += 5) {
            await read(missing.slice(j, j + 5)).catch(() => { });
        }
    }
    return pictures;
}
/** Unlike contact metadata, this endpoint asks WhatsApp for the current photo. */
export async function getProfilePicture(account, sessionId, id) {
    const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/contacts/${encodeURIComponent(id)}/profile-picture`, 20_000, 1, 'fast');
    return typeof data?.url === 'string' && /^https?:\/\//i.test(data.url) ? data.url : null;
}
/** Single contact lookup (name, pushName, verifiedName, avatar). */
export async function getContactById(account, sessionId, contactId) {
    try {
        return await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/contacts/${encodeURIComponent(contactId)}`, 20_000, 2, 'fast');
    }
    catch {
        return null;
    }
}
/** Normalizes a WhatsApp/WWeb id to <number>@c.us form for our own storage. */
export function normalizeChatId(input) {
    let id = String(input ?? '').trim();
    if (!id)
        return id;
    // Strip a multi-device suffix (`628123:12@s.whatsapp.net`) — our own storage
    // keys never carry it, so a receipt or presence payload that has one would
    // otherwise never match a conversation.
    id = id.replace(/^([^@]*):\d+@/, '$1@');
    id = id.replace(/@s\.whatsapp\.net$/i, '@c.us');
    if (!id.includes('@'))
        id = `${id}@c.us`;
    return id;
}
/** Ids allowed as status (story) recipients: phone JIDs and privacy ids only. */
const STATUS_RECIPIENT_RE = /^((?!10)[1-9]\d{4,19}@c\.us|\d+@lid)$/;
const statusRecipientCache = new Map();
/**
 * One raw id → a gateway-valid status recipient, or ''. Gateway ids arrive as
 * `<n>@c.us`, `<n>@s.whatsapp.net` (Baileys device-suffixed `<n>:<d>@…` too),
 * `<n>@lid`, or bare digits; only the first and third forms pass the DTO's
 * regex, so everything is normalised the same way chat ids are. Group,
 * broadcast and newsletter ids are dropped by the regex.
 */
function statusRecipientId(raw) {
    const id = normalizeChatId(String(raw ?? ''));
    return STATUS_RECIPIENT_RE.test(id) ? id : '';
}
/**
 * OpenWA refuses a status post on the Baileys engine unless `recipients` (the
 * `statusJidList`) is supplied (absent/empty → 400 "recipients is required to
 * post a status on the Baileys engine"). Build it from the session's contacts
 * UNION its chats — on Baileys the contacts route is only the saved address
 * book, so chat partners known by pushName/LID would otherwise be missing —
 * then cache briefly: posting a story should not cost a 1000-row read on
 * every attempt. For a contact known by BOTH forms only the phone form is
 * kept (the spec marks LID recipients best-effort); ids are otherwise
 * deduplicated exactly — `@c.us` and `@lid` are different namespaces, so
 * equal digits do NOT mean the same person. Capped at the DTO's 256 limit.
 */
async function statusRecipients(account, sessionId) {
    const cached = statusRecipientCache.get(sessionId);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000)
        return cached.ids;
    // Exact-id dedupe only: `<digits>@c.us` is a phone number while
    // `<digits>@lid` is a privacy id from another namespace, so collapsing them
    // by digits could drop a real recipient.
    const seen = new Set();
    const ids = [];
    const offer = (raw) => {
        const id = statusRecipientId(raw);
        if (!id || seen.has(id) || ids.length >= 256)
            return;
        seen.add(id);
        ids.push(id);
    };
    try {
        const contacts = await listContacts(account, sessionId, 1000);
        for (const c of contacts) {
            const number = String(c?.number ?? '').replace(/\D/g, '');
            const contactId = statusRecipientId(c?.id ?? c?.jid ?? c?.waId);
            const isLid = contactId.endsWith('@lid');
            // whatsapp-web.js reports a @lid contact's `number` as the LID digits
            // themselves when no phone is known. A number equal to the LID local part
            // is not a phone (keep the @lid); a different number is a resolved phone.
            const lidDigits = isLid ? contactId.replace(/@lid$/i, '').replace(/\D/g, '') : '';
            const hasPhone = Boolean(number) && (!isLid || number !== lidDigits);
            if (hasPhone)
                offer(`${number}@c.us`);
            if (!hasPhone) {
                offer(contactId);
                if (isLid && String(c?.lid ?? '').includes('@lid'))
                    offer(c.lid);
            }
        }
    }
    catch {
        /* chats below still give us an audience */
    }
    if (ids.length < 256) {
        // Some Baileys accounts return an empty address book (contacts sync is
        // opt-in). The chat list union covers those partners — without any
        // recipient the status post fails outright on Baileys.
        try {
            const chats = await listChats(account, sessionId, 500);
            for (const chat of chats)
                offer(chat?.id ?? chat?.jid);
        }
        catch {
            /* leave whatever we have and let the gateway answer */
        }
    }
    if (ids.length > 0)
        statusRecipientCache.set(sessionId, { at: Date.now(), ids });
    return ids;
}
export const openWaProvider = {
    name: 'openwa',
    async connect(account) {
        let sessionId = String(account.config.sessionId ?? '');
        if (sessionId) {
            // A session that was logged out (unlink device) no longer exists on the
            // gateway: its DELETE removed the credentials. Recreate it under the
            // same account name so scanning the QR again merges straight back into
            // this CRM account (all local chats/messages are untouched).
            let probe = null;
            try {
                probe = await scheduledRead(account, `/sessions/${encodeURIComponent(sessionId)}`, 15_000, 0, 'fast');
            }
            catch {
                // The gateway timed out / the connection dropped. A failed read says
                // nothing about the session itself: restarting the engine here is what
                // made a healthy account look like it was "掉线/在线" every minute.
                throw Object.assign(new Error('网关暂时无法访问，未重启引擎；请稍后重试或检查 OpenWA'), { code: 'GATEWAY_UNREACHABLE' });
            }
            if (probe.res.status === 404) {
                // Positively gone (logged out / deleted): recreate it.
                sessionId = '';
            }
            else if (probe.res.ok) {
                const live = String(probe.data?.status ?? '').trim();
                if (isOnline(live)) {
                    // Already linked. Starting the engine again restarts the session and
                    // the phone shows a re-link — repeated "connect" presses (or QR
                    // polling) used to make a healthy account look unstable.
                    return { status: live, sessionId };
                }
            }
            else {
                // 429 / 5xx / 401: we could not *observe* the session. Starting it
                // blind would kill a working engine, so report instead of guessing.
                throw gatewayError(probe.res.status, `/sessions/${sessionId}`, Number(probe.data?.retryAfter ?? 0) || undefined);
            }
        }
        if (!sessionId) {
            // A 409 here means the name is taken (another account, or a leftover
            // session on the gateway). Retry with a fresh suffix instead of failing
            // the whole connect with an unreadable error.
            let lastError = '';
            for (let attempt = 0; attempt < 3 && !sessionId; attempt += 1) {
                const res = await fetch(`${base(account)}/sessions`, {
                    method: 'POST',
                    headers: headers(account),
                    body: JSON.stringify({ name: sanitizeName(account.name) }),
                    signal: AbortSignal.timeout(20_000),
                });
                const data = await readJson(res);
                if (res.ok) {
                    sessionId = String(data.id ?? data.sessionId ?? data.session?.id ?? '');
                    if (!sessionId)
                        lastError = 'OpenWA 未返回 sessionId';
                    break;
                }
                lastError = `OpenWA 建会话失败 ${res.status}: ${JSON.stringify(data).slice(0, 200)}`;
                if (res.status !== 409)
                    break;
                await sleep(200);
            }
            if (!sessionId)
                throw new Error(lastError || 'OpenWA 建会话失败');
        }
        await startSession(account, sessionId);
        // A failed read is transient and must not abort the connect attempt.
        let status = await readSessionStatus(account, sessionId).catch(() => '');
        if (isOnline(status)) {
            return { status, sessionId };
        }
        // `qr_ready` can be reported a moment before the engine actually has a code
        // (GET /qr answers 400 until then). Retry both calls for a few seconds:
        // returning qr_ready without a code used to leave the UI with just a toast
        // and no scan sheet.
        const qrPath = `/sessions/${encodeURIComponent(sessionId)}/qr`;
        for (let attempt = 0; attempt < 6; attempt += 1) {
            const { res, data } = await scheduledRead(account, qrPath, 20_000, 0, 'fast');
            const qrCode = typeof data?.qrCode === 'string' ? data.qrCode : '';
            if (res.ok && qrCode) {
                return { status: String(data.status ?? status ?? 'qr_ready'), qrCode, sessionId };
            }
            if (isOnline(status))
                return { status, sessionId };
            if (!/start|connect|init|pending|qr/i.test(status))
                break;
            await new Promise((resolve) => setTimeout(resolve, 1500));
            status = await readSessionStatus(account, sessionId).catch(() => '');
            if (isOnline(status))
                return { status, sessionId };
        }
        return { status, sessionId };
    },
    async status(account) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return 'disconnected';
        return readSessionStatus(account, sessionId);
    },
    async logout(account) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return;
        await logoutSession(account, sessionId);
    },
    async forceKill(account, sessionId) {
        if (!sessionId)
            throw new Error('账号尚未连接（缺少 sessionId）');
        const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/force-kill`, {
            method: 'POST',
            headers: headers(account),
            signal: AbortSignal.timeout(30_000),
        });
        const data = await readJson(res);
        if (!res.ok)
            throw new Error(`强制结束引擎失败 ${res.status}：${JSON.stringify(data).slice(0, 160)}`);
    },
    async sendText(account, chatId, text, mentions, clientId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接（缺少 sessionId）');
        const data = await postSend(account, `/sessions/${encodeURIComponent(sessionId)}/messages/send-text`, { chatId, text, ...(mentions && mentions.length > 0 ? { mentions } : {}) }, 30_000, clientId);
        return { id: String(data?.id ?? data?.messageId ?? data?.key?.id ?? '') || undefined };
    },
    async requestPairingCode(account, phoneNumber) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接（缺少 sessionId）');
        await startSession(account, sessionId);
        return fetchPairingCode(account, sessionId, phoneNumber);
    },
    async sendReply(account, chatId, quotedMessageId, text, mentions, clientId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接（缺少 sessionId）');
        const data = await postSend(account, `/sessions/${encodeURIComponent(sessionId)}/messages/reply`, {
            chatId,
            quotedMessageId,
            text,
            ...(mentions && mentions.length > 0 ? { mentions } : {}),
        }, 30_000, clientId);
        return { id: String(data?.id ?? data?.messageId ?? data?.key?.id ?? '') || undefined };
    },
    async react(account, chatId, messageId, emoji) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接（缺少 sessionId）');
        const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/messages/react`, {
            method: 'POST',
            headers: headers(account),
            body: JSON.stringify({ chatId, messageId, emoji }),
            signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
            const data = await readJson(res);
            throw new Error(`OpenWA 表情回应失败 ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
        }
    },
    /**
     * Marks a chat read. On the Baileys engine OpenWA acknowledges single messages
     * rather than the chat, so without `messageIds` only the newest received
     * message gets a receipt and everything older stays unread on the phone.
     */
    async markRead(account, chatId, messageIds) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return;
        const ids = (messageIds ?? []).filter(Boolean).slice(0, 100);
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/chats/read`, ids.length > 0 ? { chatId, messageIds: ids } : { chatId }, 20_000).catch(() => { });
    },
    async sendMedia(account, chatId, media, clientId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接（缺少 sessionId）');
        const endpoint = media.kind === 'image' ? 'send-image' : media.kind === 'audio' ? 'send-audio' : media.kind === 'video' ? 'send-video' : 'send-document';
        // `ptt: true` turns the upload into a real voice note (microphone bubble with
        // waveform). WhatsApp only plays those reliably as OGG/Opus, and OpenWA does
        // not transcode, so only set it for that container.
        const voiceNote = media.ptt !== undefined
            ? media.ptt
            : media.kind === 'audio' && /^audio\/(ogg|opus)\b/i.test(String(media.mimetype ?? ''));
        const data = await postSend(account, `/sessions/${encodeURIComponent(sessionId)}/messages/${endpoint}`, {
            chatId,
            base64: media.base64,
            mimetype: media.mimetype,
            ...(media.filename ? { filename: media.filename } : {}),
            ...(media.caption ? { caption: media.caption } : {}),
            ...(media.mentions && media.mentions.length > 0 ? { mentions: media.mentions } : {}),
            ...(media.quotedMessageId ? { quotedMessageId: media.quotedMessageId } : {}),
            ...(voiceNote ? { ptt: true } : {}),
        }, 120_000, clientId);
        return { id: String(data?.id ?? data?.messageId ?? '') || undefined };
    },
    async getMedia(account, chatId, messageId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接（缺少 sessionId）');
        try {
            const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(chatId)}/${encodeURIComponent(messageId)}/media`, { headers: { 'X-API-Key': String(account.config.apiKey ?? '') }, signal: AbortSignal.timeout(30_000) });
            const bytes = await res.arrayBuffer();
            return {
                status: res.status,
                contentType: res.headers.get('content-type') ?? 'application/octet-stream',
                bytes,
                retryAfterMs: res.status === 429 || res.status === 503 ? retryDelay(res, 1500) : undefined,
            };
        }
        catch (error) {
            const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
            const bytes = Buffer.from(timeout ? 'WhatsApp 媒体下载超时，请重试' : 'WhatsApp 媒体下载连接失败，请重试');
            return {
                status: timeout ? 504 : 502,
                contentType: 'text/plain; charset=utf-8',
                bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
            };
        }
    },
    async getContact(account, contactId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return null;
        return getContactById(account, sessionId, contactId);
    },
    async getContactPhone(account, contactId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return null;
        try {
            const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/contacts/${encodeURIComponent(contactId)}/phone`, 20_000, 2, 'fast');
            const phone = String(data?.phone ?? '').replace(/\D/g, '');
            return phone || null;
        }
        catch {
            return null;
        }
    },
    async getContactLid(account, phone) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return null;
        try {
            const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/contacts/${encodeURIComponent(phone)}/lid`, 20_000, 2);
            const raw = String(data?.lid ?? data?.contactId ?? data?.id ?? '').replace(/@.*$/, '').replace(/\D/g, '');
            return raw || null;
        }
        catch {
            return null;
        }
    },
    async getGroupInfo(account, groupId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return null;
        try {
            return await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}`, 30_000, 2, 'fast');
        }
        catch {
            return null;
        }
    },
    async getGroupPicture(account, groupId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return null;
        try {
            const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/picture`, 30_000, 2);
            const url = String(data?.url ?? '');
            return /^https?:\/\//i.test(url) ? url : null;
        }
        catch {
            return null;
        }
    },
    async subscribePresence(account, chatId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return;
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/presence/subscribe`, { chatId }).catch(() => { });
    },
    async getPresence(account, chatId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return null;
        try {
            return await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/presence/${encodeURIComponent(chatId)}`, 15_000, 1, 'fast');
        }
        catch {
            return null;
        }
    },
    async getReceipts(account, chatId, messageId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return null;
        if (Date.now() < (receiptsUnsupportedUntil.get(sessionId) ?? 0))
            return null;
        try {
            return await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(chatId)}/${encodeURIComponent(messageId)}/receipts`, 20_000, 1, 'fast');
        }
        catch (e) {
            if (/501/.test(String(e?.message ?? e)))
                receiptsUnsupportedUntil.set(sessionId, Date.now() + 10 * 60_000);
            return null;
        }
    },
    async createGroup(account, name, participants) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/groups`, { name, participants });
    },
    async groupParticipants(account, groupId, action, participants) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const endpoint = `${base(account)}/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/participants`;
        if (action === 'remove') {
            const res = await fetch(endpoint, {
                method: 'DELETE',
                headers: headers(account),
                body: JSON.stringify({ participants }),
                signal: AbortSignal.timeout(20_000),
            });
            const data = await readJson(res);
            if (!res.ok)
                throw new Error(`移除群成员失败 ${res.status}: ${JSON.stringify(data).slice(0, 160)}`);
            return data;
        }
        if (action === 'add') {
            return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/participants`, {
                participants,
            });
        }
        return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/participants/${action}`, { participants });
    },
    async updateGroupInfo(account, groupId, input) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        if (input.subject) {
            await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/subject`, {
                method: 'PUT',
                headers: headers(account),
                body: JSON.stringify({ subject: input.subject }),
                signal: AbortSignal.timeout(20_000),
            }).then(async (res) => {
                if (!res.ok)
                    throw new Error(`修改群名称失败 ${res.status}`);
            });
        }
        if (typeof input.description === 'string') {
            await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/description`, {
                method: 'PUT',
                headers: headers(account),
                body: JSON.stringify({ description: input.description }),
                signal: AbortSignal.timeout(20_000),
            }).then(async (res) => {
                if (!res.ok)
                    throw new Error(`修改群描述失败 ${res.status}`);
            });
        }
    },
    async leaveGroup(account, groupId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/leave`, {});
    },
    async getGroupInvite(account, groupId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/invite-code`, 20_000, 1, 'fast');
    },
    async getGroupSettings(account, groupId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return null;
        try {
            return await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/settings`, 20_000, 1);
        }
        catch {
            return null;
        }
    },
    async getGroupRequests(account, groupId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return [];
        try {
            const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/membership-requests`, 20_000, 1);
            return Array.isArray(data) ? data : Array.isArray(data?.requests) ? data.requests : [];
        }
        catch {
            return [];
        }
    },
    async groupRequestAction(account, groupId, participantId, approve) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        // OpenWA expects { participants: [participantJid] }; omitting it approves all.
        return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/membership-requests/${approve ? 'approve' : 'reject'}`, participantId ? { participants: [participantId] } : {});
    },
    async updateGroupSettings(account, groupId, settings) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/settings`, {
            method: 'PUT',
            headers: headers(account),
            body: JSON.stringify(settings),
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok)
            throw new Error(`修改群设置失败 ${res.status}`);
    },
    async sendLocation(account, chatId, input) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const data = await postSend(account, `/sessions/${encodeURIComponent(sessionId)}/messages/send-location`, { chatId, ...input });
        return { id: String(data?.messageId ?? data?.id ?? '') || undefined };
    },
    async sendContact(account, chatId, input) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const data = await postSend(account, `/sessions/${encodeURIComponent(sessionId)}/messages/send-contact`, {
            chatId,
            contactName: input.name,
            contactNumber: input.number,
        });
        return { id: String(data?.messageId ?? data?.id ?? '') || undefined };
    },
    async sendPoll(account, chatId, input) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        // OpenWA validates 2–12 options of ≤100 chars each; clamp instead of 400.
        const options = (input.options ?? []).map((o) => String(o ?? '').slice(0, 100)).filter(Boolean).slice(0, 12);
        const data = await postSend(account, `/sessions/${encodeURIComponent(sessionId)}/messages/send-poll`, {
            chatId,
            ...input,
            options,
        });
        return { id: String(data?.messageId ?? data?.id ?? '') || undefined };
    },
    async sendSticker(account, chatId, media) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const data = await postSend(account, `/sessions/${encodeURIComponent(sessionId)}/messages/send-sticker`, {
            chatId,
            ...media,
        });
        return { id: String(data?.messageId ?? data?.id ?? '') || undefined };
    },
    async sendAlbum(account, chatId, items, clientId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        // OpenWA accepts 2–30 photos; validating here fails fast instead of after
        // uploading everything to the gateway.
        if (!Array.isArray(items) || items.length < 2 || items.length > 30) {
            throw new Error('相册需要 2–30 张图片');
        }
        // An album is N uploads and regularly passes 30 s. The spec warns that a
        // client timeout followed by a retry sends the whole album twice, so use a
        // long timeout AND the Idempotency-Key postSend adds.
        return postSend(account, `/sessions/${encodeURIComponent(sessionId)}/messages/send-album`, { chatId, items }, 180_000, clientId);
    },
    async pinMessage(account, chatId, messageId, durationSeconds) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/messages/pin`, { chatId, messageId, durationSeconds });
    },
    async unpinMessage(account, chatId, messageId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/messages/unpin`, { chatId, messageId });
    },
    async getReactions(account, chatId, messageId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return [];
        try {
            const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(chatId)}/${encodeURIComponent(messageId)}/reactions`, 15_000, 1, 'fast');
            return Array.isArray(data) ? data : [];
        }
        catch {
            return [];
        }
    },
    async clearChat(account, chatId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/chats/${encodeURIComponent(chatId)}/messages`, {
            method: 'DELETE',
            headers: headers(account),
            signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok)
            throw new Error(`清空会话失败 ${res.status}`);
    },
    async deleteChat(account, chatId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/chats/delete`, { chatId });
    },
    async listLabels(account) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return [];
        const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/labels`, 15_000, 1, 'fast');
        return Array.isArray(data) ? data : [];
    },
    async getChatLabels(account, chatId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return [];
        const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/labels/chat/${encodeURIComponent(chatId)}`, 15_000, 1);
        return Array.isArray(data) ? data : [];
    },
    async addChatLabel(account, chatId, labelId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/labels/chat/${encodeURIComponent(chatId)}`, { labelId });
    },
    async removeChatLabel(account, chatId, labelId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/labels/chat/${encodeURIComponent(chatId)}/${encodeURIComponent(labelId)}`, { method: 'DELETE', headers: headers(account), signal: AbortSignal.timeout(20_000) });
        if (!res.ok)
            throw new Error(`移除标签失败 ${res.status}`);
    },
    async getStatuses(account) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return [];
        const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/status`, 30_000, 1, 'fast');
        return Array.isArray(data?.statuses) ? data.statuses : Array.isArray(data) ? data : [];
    },
    async sendStatusText(account, text) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const bodyText = String(text ?? '').trim().slice(0, 4096); // SendTextStatusDto @MaxLength(4096)
        if (!bodyText)
            throw new Error('动态文字不能为空');
        // `recipients` is mandatory on the Baileys engine; whatsapp-web.js ignores it.
        const recipients = await statusRecipients(account, sessionId);
        const enc = encodeURIComponent(sessionId);
        // Only the documented route exists: POST …/status/send-text. (An older
        // plain POST …/status attempt answered 404 and only buried the real
        // gateway error.) The no-recipients retry covers whatsapp-web.js gateways
        // that reject a recipients list the Baileys engine would have required.
        const attempts = [
            { path: `/sessions/${enc}/status/send-text`, body: { text: bodyText, ...(recipients.length > 0 ? { recipients } : {}) } },
        ];
        if (recipients.length > 0)
            attempts.push({ path: `/sessions/${enc}/status/send-text`, body: { text: bodyText } });
        const errors = [];
        for (const attempt of attempts) {
            try {
                const data = await postJson(account, attempt.path, attempt.body, 30_000);
                if (data && typeof data === 'object' && data.success === false) {
                    errors.push(`${attempt.path}: ${data.message ?? 'success=false'}`);
                    continue;
                }
                return data;
            }
            catch (e) {
                errors.push(`${attempt.path}: ${e?.message ?? '请求失败'}`);
            }
        }
        const clean = (s) => s.split(enc).join('…');
        throw new Error(`发送文字动态失败：${clean(errors[0] ?? '请求失败')}${errors.length > 1 ? `（还有 ${errors.length - 1} 次尝试也失败）` : ''}`);
    },
    async sendStatusMedia(account, kind, media) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        if (!media.base64)
            throw new Error('动态媒体不能为空');
        // OpenWA SendImageStatusDto / SendVideoStatusDto / SendVoiceStatusDto wrap the
        // media in a nested object; send-voice does not accept a caption. Caption
        // is capped at 1024 chars by the DTOs, and an empty mimetype must be
        // omitted so the gateway applies its per-kind default instead of
        // validating ''.
        const wrapper = kind === 'voice' ? 'audio' : kind;
        const enc = encodeURIComponent(sessionId);
        let { base64, mimetype } = media;
        if (kind === 'voice') {
            // A status voice note only plays as Ogg/Opus and neither engine
            // transcodes — the spec says to convert first via media/convert/voice.
            // Sniff the head bytes (never trust the claimed mimetype, same rule as
            // chat voice notes) and convert anything that is not already Ogg/Opus;
            // if the transcoder is off, fall back to the original bytes.
            const head = Buffer.from(base64.slice(0, 800), 'base64');
            const isOggOpus = head.toString('ascii', 0, 4) === 'OggS' && head.includes('OpusHead');
            if (!isOggOpus) {
                const converted = await postJson(account, `/sessions/${enc}/media/convert/voice`, { base64 }, 90_000).catch((e) => {
                    // Still fall back to the original bytes, but leave a trace: a
                    // silent null made "voice status will not play" impossible to explain.
                    console.warn(`[openwa] status voice conversion failed: ${String(e?.message ?? e).split(enc).join('…')}`);
                    return null;
                });
                if (converted?.base64) {
                    base64 = String(converted.base64);
                    mimetype = String(converted.mimetype ?? 'audio/ogg; codecs=opus');
                }
            }
        }
        const mediaInput = { base64, ...(mimetype ? { mimetype } : {}) };
        const caption = kind !== 'voice' && media.caption ? String(media.caption).slice(0, 1024) : undefined;
        const recipients = await statusRecipients(account, sessionId);
        const withRecipients = {
            [wrapper]: mediaInput,
            ...(caption ? { caption } : {}),
            ...(recipients.length > 0 ? { recipients } : {}),
        };
        const attempts = [
            { path: `/sessions/${enc}/status/send-${kind}`, body: withRecipients },
        ];
        if (recipients.length > 0) {
            attempts.push({
                path: `/sessions/${enc}/status/send-${kind}`,
                body: { [wrapper]: mediaInput, ...(caption ? { caption } : {}) },
            });
        }
        const errors = [];
        for (const attempt of attempts) {
            try {
                const data = await postJson(account, attempt.path, attempt.body, 60_000);
                if (data && typeof data === 'object' && data.success === false) {
                    errors.push(`${attempt.path}: ${data.message ?? 'success=false'}`);
                    continue;
                }
                return data;
            }
            catch (e) {
                errors.push(`${attempt.path}: ${e?.message ?? '请求失败'}`);
            }
        }
        const clean = (s) => s.split(enc).join('…');
        throw new Error(`发送${kind === 'image' ? '图片' : kind === 'video' ? '视频' : '语音'}动态失败：${clean(errors[0] ?? '请求失败')}${errors.length > 1 ? `（还有 ${errors.length - 1} 次尝试也失败）` : ''}`);
    },
    async deleteStatus(account, statusId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/status/${encodeURIComponent(statusId)}`, {
            method: 'DELETE',
            headers: headers(account),
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok)
            throw new Error(`删除动态失败 ${res.status}`);
    },
    async getStatusMedia(account, statusId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/status/${encodeURIComponent(statusId)}/media`, { headers: headers(account), signal: AbortSignal.timeout(60_000) });
        return {
            status: res.status,
            contentType: res.headers.get('content-type') ?? 'application/octet-stream',
            bytes: await res.arrayBuffer(),
        };
    },
    async blockContact(account, contactId, blocked) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const endpoint = `${base(account)}/sessions/${encodeURIComponent(sessionId)}/contacts/${encodeURIComponent(contactId)}/block`;
        const res = await fetch(endpoint, {
            method: blocked ? 'POST' : 'DELETE',
            headers: headers(account),
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok)
            throw new Error(`${blocked ? '拉黑' : '取消拉黑'}失败 ${res.status}`);
    },
    async checkNumber(account, number) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/contacts/check/${encodeURIComponent(number.replace(/\D/g, ''))}`, 20_000, 1, 'fast');
    },
    async getChannels(account) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return [];
        const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/channels`, 30_000, 1, 'fast');
        return Array.isArray(data) ? data : Array.isArray(data?.channels) ? data.channels : [];
    },
    async createChannel(account, name, description) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/channels`, { name, description });
    },
    async deleteChannel(account, channelId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/channels/${encodeURIComponent(channelId)}/delete`, {});
    },
    async muteChannel(account, channelId, mute) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/channels/${encodeURIComponent(channelId)}/mute`, { mute });
    },
    async sendProduct(account, chatId, productId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const data = await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/messages/send-product`, { chatId, productId });
        return { id: String(data?.messageId ?? data?.id ?? '') || undefined };
    },
    async getChannelMessages(account, channelId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return [];
        const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/channels/${encodeURIComponent(channelId)}/messages?limit=50`, 30_000, 1, 'fast');
        return Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : [];
    },
    async subscribeChannel(account, inviteCode) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/channels/subscribe`, { inviteCode });
    },
    async getCatalog(account, chatId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        // OpenWA only exposes the session's OWN business catalog (GET /catalog).
        // There is no endpoint for another merchant's catalog, so a chatId cannot
        // be honoured; say so instead of guessing non-existent paths.
        if (chatId)
            throw new Error('OpenWA 只支持查看本账号的商品目录，无法查看其他商家的目录');
        const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/catalog`, 30_000, 1, 'fast');
        // A business without collections answers 200 with an empty body.
        return data && typeof data === 'object' ? data : {};
    },
    async getCatalogProducts(account, chatId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        if (chatId)
            throw new Error('OpenWA 只支持查看本账号的商品目录，无法查看其他商家的目录');
        const enc = encodeURIComponent(sessionId);
        const all = [];
        const limit = 100;
        // GET /catalog/products is paginated (default 20 per page): reading only
        // page 1 silently lost every product after the first page.
        for (let page = 1; page <= 50; page += 1) {
            const data = await apiGet(account, `/sessions/${enc}/catalog/products?page=${page}&limit=${limit}`, 30_000, 1, 'fast');
            const list = Array.isArray(data?.products) ? data.products : Array.isArray(data) ? data : [];
            all.push(...list);
            const totalPages = Number(data?.pagination?.totalPages ?? 0);
            if (!Array.isArray(data?.products) || list.length === 0)
                break;
            if (totalPages > 0 ? page >= totalPages : list.length < limit)
                break;
        }
        return all;
    },
    async updateProfileName(account, name) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/profile/name`, {
            method: 'PUT',
            headers: headers(account),
            body: JSON.stringify({ name }),
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok)
            throw new Error(`修改昵称失败 ${res.status}`);
    },
    async updateProfileStatus(account, status) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/profile/status`, {
            method: 'PUT',
            headers: headers(account),
            body: JSON.stringify({ status }),
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok)
            throw new Error(`修改签名失败 ${res.status}`);
    },
    async createCallLink(account, type, startTime) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/calls/link`, { type, startTime });
    },
    async deleteMessage(account, chatId, messageId, forEveryone) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/messages/delete`, { chatId, messageId, forEveryone });
    },
    async editMessage(account, chatId, messageId, body) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/messages/edit`, { chatId, messageId, body });
    },
    async forwardMessage(account, fromChatId, toChatId, messageId, clientId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const data = await postSend(account, `/sessions/${encodeURIComponent(sessionId)}/messages/forward`, { fromChatId, toChatId, messageId }, 30_000, clientId);
        return { id: String(data?.messageId ?? data?.id ?? '') || undefined };
    },
    async setTyping(account, chatId, state) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return;
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/chats/typing`, { chatId, state }).catch(() => { });
    },
    async archiveChat(account, chatId, archive) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/chats/archive`, { chatId, archive });
    },
    async muteChat(account, chatId, muteUntil) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/chats/mute`, { chatId, muteUntil });
    },
    async markUnread(account, chatId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return;
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/chats/unread`, { chatId }).catch(() => { });
    },
    async starMessage(account, chatId, messageId, star) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/messages/star`, { chatId, messageId, star });
    },
    async getCatalogProduct(account, productId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return null;
        return apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/catalog/products/${encodeURIComponent(productId)}`, 20_000, 1);
    },
    async updateProfilePicture(account, media) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await putJson(account, `/sessions/${encodeURIComponent(sessionId)}/profile/picture`, media);
    },
    async deleteProfilePicture(account) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/profile/picture`, {
            method: 'DELETE',
            headers: headers(account),
            signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok)
            throw new Error(`删除头像失败 ${res.status}`);
    },
    async rejectCall(account, callId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/calls/${encodeURIComponent(callId)}/reject`, {});
    },
    async votePoll(account, chatId, pollMessageId, options) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/messages/vote-poll`, {
            chatId,
            pollMessageId,
            options,
        });
    },
    async clickButton(account, chatId, messageId, buttonId, text) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/messages/click-button`, {
            chatId,
            messageId,
            buttonId,
            text,
        });
    },
    async sendBulk(account, batchId, messages) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        // SendBulkMessageDto items are `{ chatId, type, content: {...} }`; the flat
        // `{ chatId, text }` item is refused with 400 by the strict DTO whitelist.
        const items = messages.map((m) => {
            const legacy = m;
            return legacy.type && legacy.content ? legacy : { chatId: m.chatId, type: 'text', content: { text: m.text } };
        });
        return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/messages/send-bulk`, {
            ...(batchId ? { batchId } : {}),
            messages: items,
            // Pace inside the batch. Cold-blasting a hundred recipients as fast as the
            // socket allows is the most reliable way to get a number restricted; the
            // gateway spaces them out when asked.
            options: { delayBetweenMessages: 3000 },
        });
    },
    async getBulkStatus(account, batchId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/messages/batch/${encodeURIComponent(batchId)}`, 20_000, 1);
    },
    async cancelBulk(account, batchId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/messages/batch/${encodeURIComponent(batchId)}/cancel`, {});
    },
    async getBlockedContacts(account) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return [];
        const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/contacts/blocked`, 20_000, 1, 'fast');
        return Array.isArray(data) ? data : [];
    },
    async updateContact(account, contactId, firstName, lastName) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await putJson(account, `/sessions/${encodeURIComponent(sessionId)}/contacts/${encodeURIComponent(contactId)}`, {
            firstName,
            ...(lastName ? { lastName } : {}),
        });
    },
    async deleteContact(account, contactId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/contacts/${encodeURIComponent(contactId)}`, { method: 'DELETE', headers: headers(account), signal: AbortSignal.timeout(20_000) });
        if (!res.ok)
            throw new Error(`删除联系人失败 ${res.status}`);
    },
    async setGroupPicture(account, groupId, media) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await putJson(account, `/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/picture`, media);
    },
    async deleteGroupPicture(account, groupId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/picture`, { method: 'DELETE', headers: headers(account), signal: AbortSignal.timeout(20_000) });
        if (!res.ok)
            throw new Error(`删除群头像失败 ${res.status}`);
    },
    async setMemberLabel(account, groupId, label) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await putJson(account, `/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/member-label`, { label });
    },
    async revokeGroupInvite(account, groupId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/invite-code/revoke`, {});
    },
    async getGroupJoinInfo(account, code) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/groups/join-info?code=${encodeURIComponent(code)}`, 20_000, 1, 'fast');
    },
    async joinGroup(account, inviteCode) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/groups/join`, { inviteCode });
    },
    async getChannel(account, channelId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return null;
        return apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/channels/${encodeURIComponent(channelId)}`, 20_000, 1);
    },
    async demoteChannelAdmin(account, channelId, userId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/channels/${encodeURIComponent(channelId)}/admins/demote`, { userId });
    },
    async transferChannelOwner(account, channelId, userId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        // OpenWA's TransferChannelOwnershipDto names the field `newOwnerId`.
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/channels/${encodeURIComponent(channelId)}/owner/transfer`, { newOwnerId: userId });
    },
    async deleteChannelById(account, channelId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/channels/${encodeURIComponent(channelId)}`, { method: 'DELETE', headers: headers(account), signal: AbortSignal.timeout(20_000) });
        if (!res.ok)
            throw new Error(`删除频道失败 ${res.status}`);
    },
    async getLabel(account, labelId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return null;
        return apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/labels/${encodeURIComponent(labelId)}`, 15_000, 1);
    },
    async upsertLabel(account, labelId, input) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return putJson(account, `/sessions/${encodeURIComponent(sessionId)}/labels/${encodeURIComponent(labelId)}`, input);
    },
    async deleteLabel(account, labelId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        const res = await fetch(`${base(account)}/sessions/${encodeURIComponent(sessionId)}/labels/${encodeURIComponent(labelId)}`, { method: 'DELETE', headers: headers(account), signal: AbortSignal.timeout(20_000) });
        if (!res.ok)
            throw new Error(`删除标签失败 ${res.status}`);
    },
    async getLabelChats(account, labelId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return [];
        const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/labels/${encodeURIComponent(labelId)}/chats`, 20_000, 1, 'fast');
        return Array.isArray(data) ? data : [];
    },
    async listProviderTemplates(account) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return [];
        const data = await apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/templates`, 20_000, 1, 'fast');
        return Array.isArray(data) ? data : Array.isArray(data?.templates) ? data.templates : [];
    },
    async sendProviderTemplate(account, chatId, input) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/messages/send-template`, {
            chatId,
            ...input,
        });
    },
    async getStatus(account, statusId) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return null;
        return apiGet(account, `/sessions/${encodeURIComponent(sessionId)}/status/${encodeURIComponent(statusId)}`, 20_000, 1, 'fast');
    },
    async setPresence(account, available) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        await putJson(account, `/sessions/${encodeURIComponent(sessionId)}/presence`, { available });
    },
    async convertVoice(account, base64) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/media/convert/voice`, { base64 }, 90_000);
    },
    async convertVideo(account, base64) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        return postJson(account, `/sessions/${encodeURIComponent(sessionId)}/media/convert/video`, { base64 });
    },
    async pinChat(account, chatId, pinned) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            throw new Error('账号尚未连接');
        // OpenWA PinChatDto: the field is `pin` (boolean), not `pinned`.
        await postJson(account, `/sessions/${encodeURIComponent(sessionId)}/chats/pin`, { chatId, pin: pinned });
    },
    /**
     * Cross-session full-text search. Uses the gateway's own search route: the
     * message-list route has no `search` parameter, so the old call answered an
     * unfiltered page that the UI then showed as "search results".
     */
    async searchGlobal(account, query, limit = 50) {
        const sessionId = String(account.config.sessionId ?? '');
        if (!sessionId)
            return [];
        const qs = new URLSearchParams({
            q: query,
            sessionId,
            limit: String(Math.min(Math.max(limit, 1), 100)),
        });
        const data = await apiGet(account, `/search?${qs}`, 25_000, 1, 'fast');
        const hits = Array.isArray(data?.hits) ? data.hits : Array.isArray(data) ? data : [];
        // Map OpenWA's SearchHit onto the stored-message shape the UI reads.
        return hits.map((hit) => ({
            id: String(hit?.messageId ?? hit?.id ?? ''),
            waMessageId: String(hit?.waMessageId ?? ''),
            chatId: String(hit?.chatId ?? ''),
            body: String(hit?.body ?? ''),
            snippet: String(hit?.snippet ?? ''),
            type: String(hit?.type ?? 'text'),
            direction: String(hit?.direction ?? ''),
            from: String(hit?.from ?? ''),
            timestamp: Number(hit?.timestamp ?? 0),
            score: Number(hit?.score ?? 0),
        }));
    },
    parseWebhook(_account, payload) {
        const event = String(payload?.event ?? payload?.type ?? '');
        if (event && !/message/i.test(event))
            return null;
        // Edits and reactions carry no new message — the webhook route applies them
        // with a targeted UPDATE. Letting them through here inserted an edited
        // message as a brand-new duplicate bubble and dropped reactions entirely.
        if (/^message\.(edited|reaction|receipt)$/i.test(event))
            return null;
        const data = payload?.data ?? payload ?? {};
        const message = data.message ?? data.msg ?? data ?? {};
        const waMessageId = String(message?.id?._serialized ??
            message?.key?.id ??
            (typeof message?.id === 'string' ? message.id : undefined) ??
            data?.key?.id ??
            data?.id?._serialized ??
            (typeof data?.id === 'string' ? data.id : undefined) ??
            '') || undefined;
        // Deletion notices: OpenWA surfaces them as message.revoked (or a revoked
        // flag on a re-delivered payload). There is no text to show — just mark it.
        // Reconcile on `revokedId` (the original message). On whatsapp-web.js `id`
        // is the revocation NOTICE, a distinct message whose id matches no stored
        // row, so using it made every delete silently do nothing.
        const revoked = /revoked/i.test(event) ||
            Boolean(message?.revoked ?? message?.isRevoked ?? data?.revoked ?? data?.isRevoked);
        if (revoked) {
            const revokedId = String(data?.revokedId ?? message?.revokedId ?? message?.key?.id ?? '') || waMessageId;
            if (!revokedId)
                return null;
            return {
                waMessageId: revokedId,
                waChatId: normalizeChatId(String(message?.chatId ?? data?.chatId ?? message?.from ?? data?.from ?? '')),
                text: '[已撤回]',
                type: 'revoked',
                revoked: true,
            };
        }
        const content = parseMessageContent(data);
        let { type } = content;
        const { text, filename, mimetype } = content;
        if (!text)
            return null;
        if (/BEGIN:VCARD/i.test(String(text)))
            type = 'contact';
        // The gateway inlines the media bytes (up to its inline cap) into the
        // webhook; carry them through so ingest can cache them immediately.
        const inlineMedia = parseInlineMedia(data) ?? parseInlineMedia(message);
        // Quoted reply reference (WhatsApp "reply to").
        const quoted = parseQuotedMessage(data) ?? parseQuotedMessage(message);
        const rawChat = message?.chatId ??
            message?.key?.remoteJid ??
            data?.chatId ??
            data?.key?.remoteJid ??
            message?.from ??
            data?.from ??
            message?.remoteJid ??
            '';
        if (!rawChat)
            return null;
        const isGroup = Boolean(message?.isGroup ?? data?.isGroup ?? /@g\.us$/i.test(String(rawChat ?? message?.key?.remoteJid ?? '')));
        return {
            waMessageId,
            waChatId: normalizeChatId(String(rawChat)),
            contactName: data?.contactName ??
                data?.contact?.name ??
                data?.contact?.pushName ??
                message?.pushName ??
                data?.pushName,
            text: String(text),
            type,
            filename,
            mimetype,
            mediaBase64: inlineMedia?.data,
            mediaMime: inlineMedia?.mimetype ?? mimetype,
            mediaName: inlineMedia?.filename ?? filename,
            replyToWaId: quoted?.waMessageId,
            replyToText: quoted?.text,
            fromMe: Boolean(message?.fromMe ?? message?.key?.fromMe ?? data?.fromMe ?? data?.key?.fromMe ?? false),
            timestamp: toMillis(message?.timestamp ?? data?.timestamp),
            isGroup,
            senderName: isGroup
                ? data?.contact?.pushName ??
                    message?.contact?.pushName ??
                    data?.contact?.name ??
                    message?.contact?.name ??
                    message?.pushName ??
                    data?.pushName ??
                    data?.chatName ??
                    message?.chatName ??
                    undefined
                : undefined,
            senderId: isGroup
                ? message?.key?.participant ?? data?.author ?? message?.author ?? data?.participant ?? message?.participant ?? undefined
                : undefined,
            senderPhone: String(data?.senderPhone ?? message?.senderPhone ?? data?.contact?.number ?? '').replace(/\D/g, '') || undefined,
            mentions: Array.isArray(data?.mentionedIds)
                ? data.mentionedIds.map((id) => String(id))
                : Array.isArray(message?.mentionedIds)
                    ? message.mentionedIds.map((id) => String(id))
                    : undefined,
            forwarded: Boolean(message?.isForwarded ??
                data?.isForwarded ??
                Number(message?.forwardingScore ?? data?.forwardingScore ?? 0) > 0),
        };
    },
};
