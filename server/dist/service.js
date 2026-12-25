import { getDb, hasFts, uid } from './db.js';
import { providerFor } from './providers/index.js';
import { detectLanguageByAi, detectLanguageByScript, normalizeLanguageCode, streamTranslateText, transcribeAudio, translateText } from './translation.js';
import { broadcast, setConversationAccountResolver } from './ws.js';
import { config } from './config.js';
import { recoverOpenwaMedia, lookupStoredMessageId, lookupStoredSenders } from './openwa-media.js';
import { parseMessageContent, parseQuotedMessage } from './message-content.js';
import { normalizeVoiceForWhatsApp } from './voice-normalize.js';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, readdirSync, statSync, utimesSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { previewReady, writeImagePreview } from './media-preview.js';
export function getSetting(key, fallback = '') {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row?.value ?? fallback;
}
export function setSetting(key, value) {
    getDb()
        .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
        .run(key, value, Date.now());
}
/**
 * Base URL OpenWA should call back on. Prefers the address saved in the app
 * (设置 → 手机端连接) so a user who never set PUBLIC_BASE_URL still gets a
 * webhook, and ignores a loopback address saved on the server itself — a phone
 * cannot reach 127.0.0.1.
 */
export function publicWebhookBase() {
    const stored = getSetting('server_address', '').replace(/\/+$/, '');
    const loopback = /^https?:\/\/(127\.|localhost|\[::1\])/i.test(stored);
    const candidate = loopback && config.publicBaseUrl ? config.publicBaseUrl : stored || config.publicBaseUrl;
    return (candidate ?? '').replace(/\/+$/, '');
}
export function accountRow(id) {
    return getDb().prepare('SELECT * FROM accounts WHERE id = ?').get(id) ?? null;
}
export function toProviderAccount(row) {
    let config = {};
    try {
        config = JSON.parse(row.config_json || '{}');
    }
    catch {
        config = {};
    }
    return { id: row.id, name: row.name, provider: row.provider, config, status: row.status };
}
export function maskConfig(provider, config) {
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
    const rows = getDb().prepare('SELECT * FROM accounts WHERE COALESCE(archived, 0) = 0 ORDER BY created_at ASC').all();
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
export function createAccount(input) {
    const id = uid('acc');
    const now = Date.now();
    const status = input.provider === 'mock' ? 'connected' : 'disconnected';
    getDb()
        .prepare('INSERT INTO accounts (id, name, provider, config_json, status, created_at) VALUES (?,?,?,?,?,?)')
        .run(id, input.name, input.provider, JSON.stringify(input.config ?? {}), status, now);
    return accountRow(id);
}
/**
 * When a status observation was *started*. Two writers can overlap (a slow
 * probe and a fast webhook); the older observation must not overwrite the
 * newer one, otherwise an account that just linked flips back to "qr_ready"
 * for a few seconds — the exact "不稳定" symptom.
 */
const statusWrittenAt = new Map();
/** Only real wire states may be stored; a failed probe used to write "error". */
const KNOWN_ACCOUNT_STATUSES = new Set([
    'created', 'initializing', 'qr_ready', 'authenticating', 'ready', 'connected',
    'authenticated', 'online', 'open', 'disconnected', 'action_required', 'failed', 'archived',
]);
export function updateAccountConfig(id, config, status, startedAt = Date.now()) {
    const row = accountRow(id);
    if (!row)
        return null;
    if (status !== undefined) {
        const normalized = String(status).trim().toLowerCase();
        if (!KNOWN_ACCOUNT_STATUSES.has(normalized)) {
            // Never persist a transport failure ("error", "unknown", "") as the state.
            console.warn(`[account-status] ${id} ignored unexpected status "${status}"`);
            return row;
        }
        status = normalized;
        const newest = statusWrittenAt.get(id) ?? 0;
        if (startedAt < newest)
            return row;
        statusWrittenAt.set(id, startedAt);
    }
    const merged = { ...JSON.parse(row.config_json || '{}'), ...config };
    getDb()
        .prepare('UPDATE accounts SET config_json = ?, status = COALESCE(?, status) WHERE id = ?')
        .run(JSON.stringify(merged), status ?? null, id);
    const updated = accountRow(id);
    if (status && status !== row.status) {
        // journalctl -u wasapp-api | grep account-status  shows what flipped it.
        console.info(`[account-status] ${id} (${row.name}) ${row.status} -> ${status}`);
        broadcast({ type: 'account.updated', accountId: id, status, account: { id, name: row.name, provider: row.provider, status } });
    }
    return updated;
}
/**
 * Archiving replaces deletion: the admin keeps the whole chat history
 * (messages, conversations, contacts, media cache) and can re-read it from
 * Settings → 备份, restore the account, or purge the backup explicitly.
 * The gateway session is logged out so an archived account stops receiving.
 */
export function archiveAccount(id) {
    const db = getDb();
    const row = accountRow(id);
    if (!row)
        throw Object.assign(new Error('账号不存在'), { code: 'NOT_FOUND' });
    if (Number(row.archived) === 1)
        return;
    resetAccountStatusHistory(id);
    db.prepare('UPDATE accounts SET archived = 1, archived_at = ?, status = ?, backup_meta = NULL WHERE id = ?').run(Date.now(), 'archived', id);
    // An archived account must not keep a live WhatsApp device or receive
    // webhooks; ingest() also guards on the archived flag.
    void logoutAccount(id, true);
    // The account leaves the workspace: any staff bound to it becomes unbound
    // (their data view empties) instead of keeping a dead scope.
    getDb().prepare("UPDATE staff_users SET account_id = '' WHERE account_id = ?").run(id);
}
function normalizeBackupOptions(input) {
    const raw = input && typeof input === 'object' ? input : {};
    return {
        text: raw.text !== false,
        image: raw.image !== false,
        video: raw.video !== false,
        audio: raw.audio !== false,
        file: raw.file !== false,
    };
}
function parseBackupMeta(raw) {
    if (!raw)
        return null;
    try {
        const parsed = JSON.parse(raw);
        if (parsed?.kind !== 'manual')
            return null;
        return {
            kind: 'manual',
            createdAt: Number(parsed.createdAt) || Date.now(),
            sourceAccountId: String(parsed.sourceAccountId ?? ''),
            sourceName: String(parsed.sourceName ?? ''),
            options: normalizeBackupOptions(parsed.options),
            counts: {
                conversations: Number(parsed.counts?.conversations) || 0,
                messages: Number(parsed.counts?.messages) || 0,
                mediaFiles: Number(parsed.counts?.mediaFiles) || 0,
                mediaBytes: Number(parsed.counts?.mediaBytes) || 0,
                backfilledMedia: Number(parsed.counts?.backfilledMedia) || 0,
                missingMedia: Number(parsed.counts?.missingMedia) || 0,
                skippedByOption: Number(parsed.counts?.skippedByOption) || 0,
                ...(parsed.counts?.previewsGenerated !== undefined
                    ? { previewsGenerated: Number(parsed.counts.previewsGenerated) || 0 }
                    : {}),
                ...(parsed.counts?.previewsReused !== undefined
                    ? { previewsReused: Number(parsed.counts.previewsReused) || 0 }
                    : {}),
            },
            ...(parsed.failures && typeof parsed.failures === 'object'
                ? {
                    failures: Object.fromEntries(Object.entries(parsed.failures)
                        .map(([key, value]) => [key, Number(value) || 0])
                        .filter(([, value]) => value > 0)),
                }
                : {}),
        };
    }
    catch {
        return null;
    }
}
function backupMediaKey(messageId) {
    return String(messageId).replace(/[^A-Za-z0-9_-]/g, '_');
}
function backupCategoryForMessage(type, filename, mimetype) {
    const t = normalizedMediaType(type, filename, mimetype);
    if (t === 'image' || t === 'sticker' || t === 'gif')
        return 'image';
    if (t === 'video')
        return 'video';
    if (isAudioType(t))
        return 'audio';
    if (t === 'document' || t === 'file' || MEDIA_TYPES.has(t))
        return 'file';
    return 'text';
}
/** Inserts a row copying every column except the explicitly overridden keys. */
function insertCopiedRow(db, table, row, overrides) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    const keys = columns.filter((name) => !(name in overrides) && row[name] !== undefined);
    for (const name of Object.keys(overrides))
        if (!keys.includes(name))
            keys.push(name);
    const sql = `INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
    db.prepare(sql).run(...keys.map((key) => (key in overrides ? overrides[key] : row[key] ?? null)));
}
const backupJobs = new Map();
const activeBackupJobs = new Map();
const BACKUP_JOB_TTL_MS = 30 * 60 * 1000;
const BACKUP_JOB_KEEP = 40;
const BACKUP_JOB_BACKFILL_CONCURRENCY = 4;
const BACKUP_JOB_BACKFILL_SOFT_TIMEOUT_MS = 40_000;
const BACKUP_JOB_BACKFILL_MAX_BUDGET_MS = 300_000;
const BACKUP_JOB_BACKFILL_MIN_BUDGET_MS = 30_000;
function pruneBackupJobs(now = Date.now()) {
    for (const [id, state] of backupJobs) {
        const job = state.dto;
        if (job.status !== 'running' && job.finishedAt && now - job.finishedAt > BACKUP_JOB_TTL_MS) {
            backupJobs.delete(id);
            if (activeBackupJobs.get(job.accountId) === id)
                activeBackupJobs.delete(job.accountId);
        }
    }
    if (backupJobs.size > BACKUP_JOB_KEEP) {
        const finished = [...backupJobs.values()]
            .filter((state) => state.dto.status !== 'running')
            .sort((a, b) => Number(a.dto.finishedAt ?? 0) - Number(b.dto.finishedAt ?? 0));
        while (backupJobs.size > BACKUP_JOB_KEEP && finished.length > 0) {
            const state = finished.shift();
            backupJobs.delete(state.dto.id);
            if (activeBackupJobs.get(state.dto.accountId) === state.dto.id)
                activeBackupJobs.delete(state.dto.accountId);
        }
    }
}
function snapshotBackupJob(state) {
    const job = state.dto;
    return {
        ...job,
        options: { ...job.options },
        progress: { ...job.progress },
        counts: job.counts ? { ...job.counts } : null,
        failures: { ...job.failures },
        previews: { ...job.previews },
    };
}
function envMs(name) {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? value : 0;
}
function classifyMediaResult(result) {
    if (Number(result?.status) === 200)
        return null;
    const status = Number(result?.status) || 0;
    if (status === 404)
        return 'not_found';
    if (status === 429 || status === 503)
        return 'rate_limited';
    if (status === 504 || status === 408)
        return 'timeout';
    if (status >= 400)
        return 'gateway_error';
    return 'unknown';
}
function classifyMediaError(error) {
    const message = String(error?.message ?? error ?? '');
    if (/不支持媒体下载|账号类型不支持/.test(message))
        return 'not_supported';
    if (/账号尚未连接|缺少 sessionId|账号不存在/.test(message))
        return 'source_unavailable';
    if (/消息不存在/.test(message))
        return 'not_found';
    return 'unknown';
}
function backupSourceStillActive(accountId) {
    return () => {
        const row = accountRow(accountId);
        return Boolean(row) && Number(row.archived) !== 1;
    };
}
function assertBackupSourceActive(accountId) {
    const row = accountRow(accountId);
    if (!row)
        throw Object.assign(new Error('源账号在备份过程中被删除，备份已取消'), { code: 'NOT_FOUND' });
    if (Number(row.archived) === 1) {
        throw Object.assign(new Error('源账号在备份过程中被归档，备份已取消'), { code: 'ACCOUNT_ARCHIVED' });
    }
    return row;
}
/**
 * Pulls media that is not cached locally yet from the source gateway before
 * the snapshot copies files. Runs with a much longer budget than a foreground
 * request, records why each failure happened, and never lets abandoned gateway
 * transfers pile up without bound (`zombies` caps them).
 */
async function backfillBackupMediaForJob(state, missingIds, cacheDir, stillAllowed) {
    const dto = state.dto;
    const progress = dto.progress;
    const total = missingIds.length;
    if (total === 0)
        return;
    const configuredBudget = envMs('BACKUP_BACKFILL_BUDGET_MS');
    const budgetMs = configuredBudget || Math.min(BACKUP_JOB_BACKFILL_MAX_BUDGET_MS, Math.max(BACKUP_JOB_BACKFILL_MIN_BUDGET_MS, total * 900));
    const softTimeoutMs = envMs('BACKUP_BACKFILL_SOFT_TIMEOUT_MS') || BACKUP_JOB_BACKFILL_SOFT_TIMEOUT_MS;
    const deadline = Date.now() + budgetMs;
    const outcomes = new Map();
    let next = 0;
    let pulled = 0;
    let failed = 0;
    let zombies = 0;
    dto.phase = 'backfilling';
    progress.phaseDone = 0;
    progress.phaseTotal = total;
    progress.pulled = 0;
    progress.failed = 0;
    progress.percent = Math.max(progress.percent, 10);
    progress.label = `正在从网关补拉未缓存的媒体（0/${total}）…`;
    dto.updatedAt = Date.now();
    const record = (id, outcome) => {
        if (outcomes.has(id))
            return;
        outcomes.set(id, outcome);
        if (outcome === 'ok') {
            pulled += 1;
        }
        else {
            failed += 1;
            state.failureById.set(id, outcome);
            dto.failures[outcome] = (Number(dto.failures[outcome]) || 0) + 1;
        }
        progress.phaseDone = outcomes.size;
        progress.pulled = pulled;
        progress.failed = failed;
        progress.percent = 10 + Math.round(55 * (outcomes.size / total));
        progress.label = `正在从网关补拉未缓存的媒体（${outcomes.size}/${total}）…`;
        dto.updatedAt = Date.now();
    };
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
    const fetchOne = async (id) => {
        if (!stillAllowed()) {
            record(id, 'source_unavailable');
            return;
        }
        // Abandoned transfers still hold gateway slots: wait for them instead of
        // stacking more requests than the gateway's own concurrency allows.
        while (zombies >= BACKUP_JOB_BACKFILL_CONCURRENCY && Date.now() < deadline) {
            await wait(50);
            if (!stillAllowed()) {
                record(id, 'source_unavailable');
                return;
            }
        }
        const left = deadline - Date.now();
        if (left <= 0) {
            record(id, 'timeout');
            return;
        }
        let request;
        try {
            request = getMessageMedia(id, { recover: true });
        }
        catch (error) {
            record(id, classifyMediaError(error));
            return;
        }
        let timer = null;
        const timeout = new Promise((resolve) => {
            timer = setTimeout(() => resolve({ kind: 'timeout' }), Math.min(left, softTimeoutMs));
        });
        const outcome = await Promise.race([
            request.then((result) => ({ kind: 'result', result }), (error) => ({ kind: 'error', error })),
            timeout,
        ]);
        if (timer)
            clearTimeout(timer);
        if (outcome.kind === 'timeout') {
            zombies += 1;
            const release = () => {
                zombies -= 1;
            };
            void request.then(release, release);
            record(id, stillAllowed() ? 'timeout' : 'source_unavailable');
            return;
        }
        if (!stillAllowed()) {
            record(id, 'source_unavailable');
            return;
        }
        if (outcome.kind === 'error') {
            record(id, classifyMediaError(outcome.error));
            return;
        }
        record(id, classifyMediaResult(outcome.result) ?? 'ok');
    };
    const worker = async () => {
        while (true) {
            if (!stillAllowed() || Date.now() >= deadline)
                return;
            const index = next++;
            if (index >= total)
                return;
            await fetchOne(missingIds[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(BACKUP_JOB_BACKFILL_CONCURRENCY, total) }, () => worker()));
    const allowed = stillAllowed();
    for (const id of missingIds) {
        if (!outcomes.has(id))
            record(id, allowed ? 'timeout' : 'source_unavailable');
    }
    progress.label = `媒体补拉完成（取得 ${pulled} 个，未取得 ${failed} 个）`;
    progress.percent = 65;
    dto.updatedAt = Date.now();
}
/**
 * Pre-generates inline image thumbnails before the copy so opening a backup
 * does not run ffmpeg on every bubble as it scrolls into view. Existing valid
 * previews are reused; ffmpeg runs outside any DB transaction, at the module's
 * own concurrency limit, and a failed thumbnail never fails the backup.
 */
async function prepareBackupPreviewsForJob(state, previewItems, cacheDir, previewDir, stillAllowed) {
    const dto = state.dto;
    const progress = dto.progress;
    let reused = 0;
    const pending = [];
    for (const item of previewItems) {
        if (item.kind !== 'image' && item.kind !== 'sticker')
            continue;
        const key = backupMediaKey(item.id);
        const sourceBin = path.join(cacheDir, `${key}.bin`);
        if (!existsSync(sourceBin))
            continue;
        const sourcePreview = path.join(previewDir, `${key}.jpg`);
        if (previewReady(sourcePreview)) {
            reused += 1;
            continue;
        }
        pending.push({ id: item.id, key, sourceBin, sourcePreview });
    }
    dto.previews = { total: reused + pending.length, generated: 0, reused, failed: 0 };
    progress.previewsReused = reused;
    progress.previewsGenerated = 0;
    if (pending.length === 0) {
        progress.percent = Math.max(progress.percent, 90);
        return;
    }
    dto.phase = 'previews';
    progress.phaseDone = 0;
    progress.phaseTotal = pending.length;
    progress.percent = 65;
    progress.label = `正在预生成图片缩略图（0/${pending.length}）…`;
    dto.updatedAt = Date.now();
    let next = 0;
    let done = 0;
    let generated = 0;
    let failed = 0;
    let stopped = false;
    const worker = async () => {
        while (!stopped) {
            if (!stillAllowed()) {
                stopped = true;
                return;
            }
            const index = next++;
            if (index >= pending.length)
                return;
            const item = pending[index];
            let ok = previewReady(item.sourcePreview);
            if (!ok && existsSync(item.sourceBin)) {
                try {
                    if (!existsSync(previewDir))
                        mkdirSync(previewDir, { recursive: true });
                    const tmp = path.join(previewDir, `${item.key}.job-${dto.id}.tmp.jpg`);
                    ok = await writeImagePreview(item.sourceBin, tmp);
                    if (ok) {
                        try {
                            renameSync(tmp, item.sourcePreview);
                        }
                        catch {
                            /* a concurrent viewer may have published a preview already */
                        }
                        ok = previewReady(item.sourcePreview);
                    }
                    try {
                        if (existsSync(tmp))
                            unlinkSync(tmp);
                    }
                    catch {
                        /* best effort */
                    }
                }
                catch {
                    ok = false;
                }
            }
            if (ok)
                generated += 1;
            else
                failed += 1;
            done += 1;
            dto.previews.generated = generated;
            dto.previews.failed = failed;
            progress.phaseDone = done;
            progress.previewsGenerated = generated;
            progress.percent = 65 + Math.round(25 * (done / pending.length));
            progress.label = `正在预生成图片缩略图（${done}/${pending.length}）…`;
            dto.updatedAt = Date.now();
            // Keep the single-threaded server responsive between two ffmpeg runs.
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
    };
    await Promise.all(Array.from({ length: Math.min(3, pending.length) }, () => worker()));
    progress.percent = Math.max(progress.percent, 90);
    dto.updatedAt = Date.now();
}
export function startManualBackupJob(accountId, rawOptions) {
    pruneBackupJobs();
    const source = accountRow(accountId);
    if (!source)
        throw Object.assign(new Error('账号不存在'), { code: 'NOT_FOUND' });
    if (Number(source.archived) === 1) {
        throw Object.assign(new Error('备份账号为只读，不能再作为来源备份'), { code: 'ACCOUNT_ARCHIVED' });
    }
    const options = normalizeBackupOptions(rawOptions);
    if (!options.text && !options.image && !options.video && !options.audio && !options.file) {
        throw Object.assign(new Error('请至少选择一项要备份的内容'), { code: 'BAD_REQUEST' });
    }
    const activeId = activeBackupJobs.get(accountId);
    const existing = activeId ? backupJobs.get(activeId) : undefined;
    if (existing && existing.dto.status === 'running') {
        return { job: snapshotBackupJob(existing), reused: true };
    }
    const now = Date.now();
    const sourceName = String(source.name || '').trim() || '账号';
    const dto = {
        id: uid('bkj'),
        accountId,
        sourceName,
        status: 'running',
        phase: 'scanning',
        options: { ...options },
        progress: {
            percent: 2,
            label: '正在统计要备份的消息…',
            phaseDone: 0,
            phaseTotal: 0,
            pulled: 0,
            failed: 0,
            previewsGenerated: 0,
            previewsReused: 0,
        },
        counts: null,
        failures: {},
        previews: { total: 0, generated: 0, reused: 0, failed: 0 },
        createdAt: now,
        updatedAt: now,
        finishedAt: null,
        backupId: null,
        backup: null,
        error: '',
        errorCode: '',
    };
    const state = { dto, failureById: new Map(), done: Promise.resolve() };
    backupJobs.set(dto.id, state);
    activeBackupJobs.set(accountId, dto.id);
    state.done = runManualBackupJob(state).then(() => undefined, (error) => markBackupJobFailed(state, error));
    return { job: snapshotBackupJob(state), reused: false };
}
function markBackupJobFailed(state, error) {
    const dto = state.dto;
    if (dto.status !== 'running')
        return;
    const code = String(error?.code ?? '').trim() || 'BACKUP_FAILED';
    const message = String(error?.message ?? error ?? '').trim() || '备份失败';
    dto.status = 'failed';
    dto.phase = 'failed';
    dto.error = message;
    dto.errorCode = code;
    dto.finishedAt = Date.now();
    dto.updatedAt = dto.finishedAt;
    dto.progress.label = '备份失败';
    if (activeBackupJobs.get(dto.accountId) === dto.id)
        activeBackupJobs.delete(dto.accountId);
    recordAudit('account.backup.failed', {
        actor: '管理员',
        role: 'admin',
        accountId: dto.accountId,
        target: dto.id,
        detail: { error: message, code },
    });
}
export function getBackupJob(jobId) {
    pruneBackupJobs();
    const state = backupJobs.get(String(jobId ?? ''));
    return state ? snapshotBackupJob(state) : null;
}
export function listBackupJobs(accountId) {
    pruneBackupJobs();
    const filter = String(accountId ?? '').trim();
    return [...backupJobs.values()]
        .filter((state) => !filter || state.dto.accountId === filter)
        .sort((a, b) => b.dto.createdAt - a.dto.createdAt)
        .slice(0, 20)
        .map(snapshotBackupJob);
}
/** Compatibility wrapper: starts a background backup and waits for it to finish. */
export async function createManualBackup(accountId, rawOptions) {
    const { job } = startManualBackupJob(accountId, rawOptions);
    const state = backupJobs.get(job.id);
    if (state)
        await state.done;
    const final = backupJobs.get(job.id);
    if (!final)
        throw Object.assign(new Error('备份任务已过期'), { code: 'BACKUP_JOB_NOT_FOUND' });
    if (final.dto.status === 'failed') {
        throw Object.assign(new Error(final.dto.error || '备份失败'), { code: final.dto.errorCode || 'BACKUP_FAILED' });
    }
    return final.dto.backup ?? listArchivedAccounts().find((row) => row.id === final.dto.backupId) ?? null;
}
async function runManualBackupJob(state) {
    const db = getDb();
    const dto = state.dto;
    const accountId = dto.accountId;
    const options = { ...dto.options };
    const source = assertBackupSourceActive(accountId);
    const now = Date.now();
    const sourceName = String(source.name || '').trim() || '账号';
    const backupName = `${sourceName.slice(0, 97)}备份`;
    const newAccountId = uid('acc');
    const counts = {
        conversations: 0,
        messages: 0,
        mediaFiles: 0,
        mediaBytes: 0,
        backfilledMedia: 0,
        missingMedia: 0,
        skippedByOption: 0,
    };
    const finalFailures = {};
    let sourceConfig = {};
    try {
        sourceConfig = JSON.parse(source.config_json || '{}');
    }
    catch {
        sourceConfig = {};
    }
    const snapshotConfig = source.provider === 'openwa'
        ? { baseUrl: sourceConfig.baseUrl ?? '', apiKey: sourceConfig.apiKey ?? '', sessionId: '' }
        : { ...sourceConfig, sessionId: '' };
    const cacheDir = path.join(config.dataDir, 'media-cache');
    const previewDir = path.join(config.dataDir, 'media-preview');
    const stillAllowed = backupSourceStillActive(accountId);
    // ---- phase 1: scan what the selected options will copy ----
    dto.phase = 'scanning';
    dto.progress.percent = 3;
    dto.progress.label = '正在统计要备份的消息…';
    dto.updatedAt = Date.now();
    const scanConversations = db
        .prepare('SELECT * FROM conversations WHERE account_id = ? ORDER BY last_message_at DESC')
        .all(accountId);
    const scanMessagesStmt = db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC');
    const scanContactStmt = db.prepare('SELECT 1 AS ok FROM contacts WHERE id = ?');
    const missingIds = [];
    const previewItems = [];
    for (const conv of scanConversations) {
        const all = scanMessagesStmt.all(conv.id);
        const kept = [];
        for (const message of all) {
            const category = backupCategoryForMessage(String(message.type ?? 'text'), message.filename, message.mimetype);
            if (!options[category])
                continue;
            kept.push({ message, category });
        }
        if (kept.length === 0)
            continue;
        if (!scanContactStmt.get(conv.contact_id))
            continue;
        for (const { message, category } of kept) {
            if (category === 'text')
                continue;
            const id = String(message.id);
            const key = backupMediaKey(id);
            const kind = normalizedMediaType(String(message.type ?? ''), message.filename ?? null, message.mimetype ?? null, message.text ?? null);
            if (kind === 'image' || kind === 'sticker')
                previewItems.push({ id, kind });
            if (existsSync(path.join(cacheDir, `${key}.bin`)))
                continue;
            if (message.type === 'revoked' || !message.wa_message_id) {
                state.failureById.set(id, 'unavailable');
                continue;
            }
            missingIds.push(id);
        }
    }
    const missingAtScan = new Set(missingIds);
    // ---- phase 2: background backfill from the source gateway ----
    if (missingIds.length > 0) {
        await backfillBackupMediaForJob(state, missingIds, cacheDir, stillAllowed);
        assertBackupSourceActive(accountId);
    }
    // ---- phase 3: pre-generate inline thumbnails (ffmpeg outside any txn) ----
    await prepareBackupPreviewsForJob(state, previewItems, cacheDir, previewDir, stillAllowed);
    assertBackupSourceActive(accountId);
    // ---- phase 4: copy the snapshot atomically ----
    dto.phase = 'copying';
    dto.progress.percent = 95;
    dto.progress.label = '正在写入备份快照…';
    dto.updatedAt = Date.now();
    // Re-validate the source right before copying: it may have been archived or
    // deleted while the background backfill/thumbnail phases were running.
    assertBackupSourceActive(accountId);
    const conversations = db
        .prepare('SELECT * FROM conversations WHERE account_id = ? ORDER BY last_message_at DESC')
        .all(accountId);
    const messagesStmt = db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC');
    const receiptsStmt = db.prepare('SELECT * FROM message_receipts WHERE message_id = ?');
    db.exec('BEGIN');
    try {
        const contactMap = new Map();
        const labelMap = new Map();
        for (const label of db.prepare('SELECT * FROM local_labels WHERE account_id = ?').all(accountId)) {
            const nextId = uid('ll');
            labelMap.set(String(label.id), nextId);
            insertCopiedRow(db, 'local_labels', label, { id: nextId, account_id: newAccountId });
        }
        for (const conv of conversations) {
            const allMessages = messagesStmt.all(conv.id);
            const kept = [];
            for (const message of allMessages) {
                const category = backupCategoryForMessage(String(message.type ?? 'text'), message.filename, message.mimetype);
                if (!options[category]) {
                    counts.skippedByOption += 1;
                    continue;
                }
                kept.push(message);
            }
            if (kept.length === 0)
                continue;
            const oldContactId = String(conv.contact_id);
            let newContactId = contactMap.get(oldContactId);
            if (!newContactId) {
                const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(oldContactId);
                if (!contact)
                    continue;
                newContactId = uid('ct');
                contactMap.set(oldContactId, newContactId);
                insertCopiedRow(db, 'contacts', contact, { id: newContactId, account_id: newAccountId });
            }
            const newConvId = uid('conv');
            const lastKeptAt = kept.reduce((max, m) => Math.max(max, Number(m.created_at) || 0), 0);
            insertCopiedRow(db, 'conversations', conv, {
                id: newConvId,
                account_id: newAccountId,
                contact_id: newContactId,
                unread: 0,
                read_rowid: 0,
                sync_status: null,
                sync_total: 0,
                sync_fetched: 0,
                last_synced_at: null,
                last_message_at: lastKeptAt || Number(conv.last_message_at) || 0,
            });
            counts.conversations += 1;
            for (const [oldLabelId, labelId] of labelMap) {
                if (db.prepare('SELECT 1 FROM conversation_local_labels WHERE conversation_id = ? AND label_id = ?').get(conv.id, oldLabelId)) {
                    db.prepare('INSERT OR IGNORE INTO conversation_local_labels (conversation_id, label_id, created_at) VALUES (?,?,?)')
                        .run(newConvId, labelId, now);
                }
            }
            for (const message of kept) {
                const oldMessageId = String(message.id);
                const newMessageId = uid('m');
                insertCopiedRow(db, 'messages', message, {
                    id: newMessageId,
                    conversation_id: newConvId,
                    account_id: newAccountId,
                });
                counts.messages += 1;
                for (const receipt of receiptsStmt.all(oldMessageId)) {
                    insertCopiedRow(db, 'message_receipts', receipt, { message_id: newMessageId });
                }
                const category = backupCategoryForMessage(String(message.type ?? 'text'), message.filename, message.mimetype);
                if (category === 'text')
                    continue;
                const sourceKey = backupMediaKey(oldMessageId);
                const destKey = backupMediaKey(newMessageId);
                const sourceBin = path.join(cacheDir, `${sourceKey}.bin`);
                const sourceMeta = path.join(cacheDir, `${sourceKey}.json`);
                const sourcePreview = path.join(previewDir, `${sourceKey}.jpg`);
                let copied = false;
                if (existsSync(sourceBin)) {
                    try {
                        if (!existsSync(cacheDir))
                            mkdirSync(cacheDir, { recursive: true });
                        const bytes = readFileSync(sourceBin);
                        const destBin = path.join(cacheDir, `${destKey}.bin`);
                        writeFileSync(destBin, bytes);
                        let metaText;
                        if (existsSync(sourceMeta))
                            metaText = readFileSync(sourceMeta, 'utf8');
                        else
                            metaText = JSON.stringify({ contentType: message.mimetype || 'application/octet-stream', at: now });
                        writeFileSync(path.join(cacheDir, `${destKey}.json`), metaText);
                        counts.mediaFiles += 1;
                        counts.mediaBytes += bytes.length;
                        copied = true;
                        // Only copy complete thumbnails; a truncated preview would render
                        // as a broken bubble in the snapshot.
                        if (previewReady(sourcePreview)) {
                            try {
                                if (!existsSync(previewDir))
                                    mkdirSync(previewDir, { recursive: true });
                                const preview = readFileSync(sourcePreview);
                                writeFileSync(path.join(previewDir, `${destKey}.jpg`), preview);
                                counts.mediaBytes += preview.length;
                            }
                            catch {
                                /* the preview is best effort; the original media is already copied */
                            }
                        }
                    }
                    catch {
                        copied = false;
                    }
                }
                if (copied) {
                    if (missingAtScan.has(oldMessageId))
                        counts.backfilledMedia += 1;
                }
                else {
                    counts.missingMedia += 1;
                    const reason = state.failureById.get(oldMessageId) ?? 'unknown';
                    finalFailures[reason] = (Number(finalFailures[reason]) || 0) + 1;
                }
            }
        }
        counts.previewsGenerated = state.dto.previews.generated;
        counts.previewsReused = state.dto.previews.reused;
        const meta = {
            kind: 'manual',
            createdAt: now,
            sourceAccountId: accountId,
            sourceName,
            options,
            counts,
            ...(Object.keys(finalFailures).length > 0 ? { failures: finalFailures } : {}),
        };
        db.prepare('INSERT INTO accounts (id, name, provider, config_json, status, created_at, archived, archived_at, backup_meta) VALUES (?,?,?,?,?,?,?,?,?)').run(newAccountId, backupName, source.provider, JSON.stringify(snapshotConfig), 'archived', now, 1, now, JSON.stringify(meta));
        db.exec('COMMIT');
    }
    catch (error) {
        try {
            db.exec('ROLLBACK');
        }
        catch {
            /* ignore */
        }
        throw error;
    }
    const backup = listArchivedAccounts().find((row) => row.id === newAccountId) ?? null;
    dto.status = 'done';
    dto.phase = 'done';
    dto.finishedAt = Date.now();
    dto.updatedAt = dto.finishedAt;
    dto.backupId = newAccountId;
    dto.backup = backup;
    dto.counts = backup?.counts ?? { ...counts };
    dto.failures = { ...finalFailures };
    dto.progress.percent = 100;
    dto.progress.phaseDone = dto.progress.phaseTotal;
    dto.progress.pulled = counts.backfilledMedia;
    dto.progress.failed = counts.missingMedia;
    dto.progress.previewsGenerated = state.dto.previews.generated;
    dto.progress.previewsReused = state.dto.previews.reused;
    dto.progress.label = '备份完成';
    if (activeBackupJobs.get(accountId) === dto.id)
        activeBackupJobs.delete(accountId);
    recordAudit('account.backup', {
        actor: '管理员',
        role: 'admin',
        accountId,
        target: newAccountId,
        detail: { name: backupName, options, counts: dto.counts, failures: finalFailures, jobId: dto.id },
    });
    return backup;
}
/** Brings an archived account back (reconnect by scanning the QR again). */
export function restoreAccount(id) {
    const db = getDb();
    const row = db.prepare('SELECT * FROM accounts WHERE id = ? AND COALESCE(archived, 0) = 1').get(id);
    if (!row)
        throw Object.assign(new Error('归档账号不存在'), { code: 'NOT_FOUND' });
    resetAccountStatusHistory(id);
    const meta = parseBackupMeta(row.backup_meta);
    if (!meta) {
        db.prepare("UPDATE accounts SET archived = 0, archived_at = NULL, status = 'disconnected' WHERE id = ?").run(id);
        return;
    }
    // A manual snapshot becomes a normal account again: restore the source
    // remark name (with a suffix if an active account already uses it) and keep
    // only connection defaults so Connect creates a fresh gateway session.
    const baseName = (meta.sourceName || row.name.replace(/备份$/, '')).trim() || '账号';
    const clash = db
        .prepare('SELECT 1 FROM accounts WHERE COALESCE(archived, 0) = 0 AND name = ? AND id != ?')
        .get(baseName, id);
    const restoredName = (clash ? `${baseName}（恢复）` : baseName).slice(0, 100);
    let snapshotConfig = {};
    try {
        snapshotConfig = JSON.parse(row.config_json || '{}');
    }
    catch {
        snapshotConfig = {};
    }
    if (row.provider === 'openwa') {
        if (!snapshotConfig.baseUrl)
            snapshotConfig.baseUrl = getSetting('gateway_base_url', '');
        if (!snapshotConfig.apiKey)
            snapshotConfig.apiKey = getSetting('gateway_api_key', '');
    }
    snapshotConfig.sessionId = '';
    db.prepare("UPDATE accounts SET archived = 0, archived_at = NULL, backup_meta = NULL, name = ?, config_json = ?, status = 'disconnected' WHERE id = ?").run(restoredName, JSON.stringify(snapshotConfig), id);
}
export function listArchivedAccounts() {
    const db = getDb();
    const rows = db.prepare('SELECT id, name, provider, status, archived_at, backup_meta FROM accounts WHERE COALESCE(archived, 0) = 1 ORDER BY archived_at DESC').all();
    if (rows.length === 0)
        return [];
    // One grouped query per table instead of two COUNT queries per backup.
    const conversationsById = new Map();
    const messagesById = new Map();
    const conversationCounts = db
        .prepare(`SELECT account_id AS id, COUNT(*) AS n FROM conversations
       WHERE account_id IN (SELECT id FROM accounts WHERE COALESCE(archived, 0) = 1)
       GROUP BY account_id`)
        .all();
    for (const row of conversationCounts)
        conversationsById.set(row.id, Number(row.n) || 0);
    const messageCounts = db
        .prepare(`SELECT account_id AS id, COUNT(*) AS n FROM messages
       WHERE account_id IN (SELECT id FROM accounts WHERE COALESCE(archived, 0) = 1)
       GROUP BY account_id`)
        .all();
    for (const row of messageCounts)
        messagesById.set(row.id, Number(row.n) || 0);
    return rows.map((row) => {
        const meta = parseBackupMeta(row.backup_meta);
        const conversations = conversationsById.get(row.id) ?? 0;
        const messages = messagesById.get(row.id) ?? 0;
        return {
            id: row.id,
            name: row.name,
            provider: row.provider,
            archivedAt: row.archived_at,
            backupAt: meta?.createdAt ?? row.archived_at ?? null,
            kind: meta ? 'manual' : 'auto',
            sourceName: meta?.sourceName || row.name,
            options: meta?.options ?? { text: true, image: true, video: true, audio: true, file: true },
            counts: meta?.counts ?? {
                conversations,
                messages,
                mediaFiles: 0,
                mediaBytes: 0,
                backfilledMedia: 0,
                missingMedia: 0,
                skippedByOption: 0,
            },
            failures: meta?.failures ?? {},
            conversations,
            messages,
        };
    });
}
/** Hard-purge of one archived account: chat rows go away for good. */
export function purgeArchivedAccount(id) {
    const db = getDb();
    const row = db.prepare('SELECT * FROM accounts WHERE id = ? AND COALESCE(archived, 0) = 1').get(id);
    if (!row)
        throw Object.assign(new Error('归档账号不存在'), { code: 'NOT_FOUND' });
    // Media cache files are keyed by message id: drop this account's files too,
    // so a purged backup really frees everything.
    const messageIds = db.prepare('SELECT id FROM messages WHERE account_id = ?').all(id).map((m) => m.id.replace(/[^A-Za-z0-9_-]/g, '_'));
    const conversations = db.prepare('SELECT id FROM conversations WHERE account_id = ?').all(id);
    const bulkMedia = db.prepare("SELECT media_path FROM bulk_contents WHERE account_id = ? AND media_path IS NOT NULL").all(id).map((row) => row.media_path).filter(Boolean);
    db.exec('BEGIN');
    try {
        db.prepare('DELETE FROM message_receipts WHERE message_id IN (SELECT id FROM messages WHERE account_id = ?)').run(id);
        db.prepare('DELETE FROM messages WHERE account_id = ?').run(id);
        db.prepare('DELETE FROM conversation_local_labels WHERE conversation_id IN (SELECT id FROM conversations WHERE account_id = ?)').run(id);
        db.prepare('DELETE FROM local_labels WHERE account_id = ?').run(id);
        db.prepare('DELETE FROM sync_jobs WHERE conversation_id IN (SELECT id FROM conversations WHERE account_id = ?)').run(id);
        db.prepare('DELETE FROM deleted_conversations WHERE account_id = ?').run(id);
        db.prepare('DELETE FROM conversations WHERE account_id = ?').run(id);
        db.prepare('DELETE FROM contacts WHERE account_id = ?').run(id);
        // Group-send logs contain customer numbers and sent text, and the media
        // files are the only copies: a "purge" must remove them too.
        db.prepare('DELETE FROM bulk_contents WHERE account_id = ?').run(id);
        db.prepare('DELETE FROM bulk_variables WHERE account_id = ?').run(id);
        db.prepare('DELETE FROM bulk_record_items WHERE record_id IN (SELECT id FROM bulk_records WHERE account_id = ?)').run(id);
        db.prepare('DELETE FROM bulk_records WHERE account_id = ?').run(id);
        db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
        db.prepare("UPDATE staff_users SET account_id = '' WHERE account_id = ?").run(id);
        db.prepare('UPDATE auth_sessions SET revoked = 1 WHERE account_id = ?').run(id);
        db.prepare('DELETE FROM settings WHERE key = ? OR key LIKE ? OR key LIKE ?').run(`dirSyncAt:${id}`, `profile_name:${id}`, `groupDetails:${id}:%`);
        db.exec('COMMIT');
    }
    catch (e) {
        try {
            db.exec('ROLLBACK');
        }
        catch {
            /* ignore */
        }
        throw e;
    }
    for (const conv of conversations) {
        cancelDeletedSync(conv.id);
        forgetGroupDetails(id, conv.id);
    }
    const cacheDir = path.join(config.dataDir, 'media-cache');
    const previewDir = path.join(config.dataDir, 'media-preview');
    for (const key of messageIds) {
        for (const ext of ['bin', 'json']) {
            try {
                unlinkSync(path.join(cacheDir, `${key}.${ext}`));
            }
            catch {
                /* file may not exist */
            }
        }
        for (const suffix of ['.jpg', '.tmp.jpg']) {
            try {
                unlinkSync(path.join(previewDir, `${key}${suffix}`));
            }
            catch {
                /* file may not exist */
            }
        }
    }
    for (const mediaPath of bulkMedia) {
        try {
            unlinkSync(mediaPath);
        }
        catch {
            /* file may already be gone */
        }
    }
    // An archived account was logged out already; its gateway session is dead
    // weight. Best effort so a gateway outage never blocks the local purge.
    if (row.provider === 'openwa') {
        try {
            const gatewaySessionId = String(JSON.parse(row.config_json || '{}').sessionId ?? '');
            if (gatewaySessionId) {
                void import('./providers/openwa.js')
                    .then(({ deleteGatewaySession }) => deleteGatewaySession(toProviderAccount(row), gatewaySessionId))
                    .catch(() => { });
            }
        }
        catch {
            /* best effort */
        }
    }
    return { conversations: conversations.length, messages: messageIds.length };
}
/**
 * OpenWA 网关的管理密钥（data/.api-key）。网关首次启动时生成一次并长期有效，
 * CRM 与网关同机部署时可直接读取，免去 SSH 查看文件的步骤。
 * 查找顺序：OPENWA_API_KEY_PATH 环境变量 → OPENWA_DB_PATH 同目录 → 仓库相邻的 OpenWA 目录。
 */
export function getOpenwaApiKey() {
    const candidates = [];
    if (config.openwaApiKeyPath)
        candidates.push(path.resolve(config.openwaApiKeyPath));
    if (config.openwaDbPath)
        candidates.push(path.join(path.dirname(path.resolve(config.openwaDbPath)), '.api-key'));
    candidates.push(path.resolve(process.cwd(), '..', 'OpenWA', 'data', '.api-key'));
    candidates.push(path.resolve(process.cwd(), 'OpenWA', 'data', '.api-key'));
    for (const candidate of candidates) {
        try {
            if (!existsSync(candidate))
                continue;
            const key = readFileSync(candidate, 'utf8').trim();
            if (key)
                return key;
        }
        catch {
            /* try the next candidate */
        }
    }
    throw new Error('未找到 OpenWA 网关密钥文件（data/.api-key）。若网关在另一台服务器，请在网关机上执行 sudo cat <网关目录>/data/.api-key；或在网关 .env 设置 API_MASTER_KEY。');
}
/**
 * Unlinks the WhatsApp device before the local rows go away. Deleting an
 * account used to leave the session running inside OpenWA: the phone kept
 * showing a linked device, and the gateway kept a Baileys/Chromium engine alive
 * for a number nobody was watching any more.
 */
export async function logoutAccount(id, bestEffort = false) {
    const row = accountRow(id);
    if (!row) {
        if (bestEffort)
            return;
        throw new Error('账号不存在');
    }
    const pa = toProviderAccount(row);
    try {
        const provider = await providerFor(pa);
        await provider.logout?.(pa);
    }
    catch (error) {
        if (!bestEffort)
            throw error;
    }
}
export function connectAccount(id) {
    const row = accountRow(id);
    if (!row)
        throw new Error('账号不存在');
    return (async () => {
        const startedAt = Date.now();
        const pa = toProviderAccount(row);
        const provider = await providerFor(pa);
        const result = await provider.connect(pa);
        if (result.sessionId) {
            updateAccountConfig(id, { sessionId: result.sessionId }, result.status, startedAt);
        }
        else {
            updateAccountConfig(id, {}, result.status, startedAt);
        }
        if (row.provider === 'openwa' && result.sessionId) {
            const { registerWebhook } = await import('./providers/openwa.js');
            const { webhookSecret } = await import('./auth.js');
            const secret = webhookSecret();
            const url = `${publicWebhookBase()}/api/webhooks/openwa/${id}`;
            if (!publicWebhookBase()) {
                console.warn('[openwa] PUBLIC_BASE_URL / 服务器地址未配置，跳过 webhook 自动注册');
            }
            else {
                const reg = await registerWebhook(pa, result.sessionId, url, secret);
                if (!reg.ok) {
                    // Not fatal: the user can add the webhook manually in the OpenWA dashboard.
                    console.warn(`[openwa] webhook auto-registration failed: ${reg.error}`);
                }
            }
        }
        return result;
    })();
}
export function accountQr(id) {
    const row = accountRow(id);
    if (!row)
        throw new Error('账号不存在');
    return (async () => {
        const startedAt = Date.now();
        const pa = toProviderAccount(row);
        const provider = await providerFor(pa);
        const { readSessionQr } = await import('./providers/openwa.js');
        const sessionId = String(pa.config.sessionId ?? '');
        // The scan sheet polls this endpoint every 2.5 s. Restarting a session that
        // is already starting (qr_ready/authenticating) or linked rotates the QR
        // and drops the phone's link — a healthy account looked permanently
        // unstable. Only a session that has not been started yet is started here;
        // any other state only reads the QR and the live status.
        if (row.provider === 'openwa' && sessionId) {
            let live = '';
            let readFailed = false;
            try {
                live = await provider.status(pa);
            }
            catch {
                readFailed = true;
            }
            if (readFailed) {
                // Transient gateway error (busy/restarting): do NOT start or restart the
                // engine from a QR poll. Report "connecting" and keep showing the last
                // QR so the sheet can retry on its next tick.
                const qr = await readSessionQr(pa, sessionId).catch(() => null);
                return { status: 'connecting', qrCode: qr?.qrCode || undefined, sessionId };
            }
            const needsStart = !live || /^(created|disconnected|failed|closed)$/i.test(live);
            if (!needsStart) {
                const qr = await readSessionQr(pa, sessionId).catch(() => null);
                if (live)
                    updateAccountConfig(id, {}, live, startedAt);
                return { status: live || 'connecting', qrCode: qr?.qrCode || undefined, sessionId };
            }
        }
        const result = await provider.connect(pa);
        if (result.sessionId)
            updateAccountConfig(id, { sessionId: result.sessionId }, result.status, startedAt);
        else
            updateAccountConfig(id, {}, result.status, startedAt);
        return result;
    })();
}
/**
 * Self-heal stale connection states: a staff phone that scanned the QR right
 * before closing the app (or used a pairing code) can leave accounts.status
 * parked at "qr/等待扫码" even though the gateway session is live. Every
 * workspace list read probes one openwa account per 30s (throttled) and the
 * broadcast updates every open client — admin and staff see the real state
 * without pressing 连接.
 */
const statusHealAt = new Map();
const STATUS_HEAL_INTERVAL_MS = 30_000;
export function healStaleAccountStatuses(rows) {
    const now = Date.now();
    for (const a of rows) {
        if (a.provider !== 'openwa')
            continue;
        const last = statusHealAt.get(a.id) ?? 0;
        if (now - last < STATUS_HEAL_INTERVAL_MS)
            continue;
        statusHealAt.set(a.id, now);
        void refreshAccountStatus(a.id).catch(() => { });
    }
}
/**
 * Periodic status reconciliation, independent of any client opening the account
 * list. A gateway restart or a silent reconnect used to leave the stored status
 * at "disconnected" while the session was actually live (messages arrived but
 * the workspace showed offline until someone pressed 连接). Probes are
 * throttled and go through the probe lane.
 */
/**
 * Periodic status reconciliation + auto-recovery, independent of any client.
 *
 * A gateway/engine restart leaves a previously linked session at
 * `qr_ready`/`disconnected` until someone presses 连接 (which starts it and
 * reconnects the stored credentials — no new scan). The monitor therefore
 * probes each account and, when the session still carries a linked phone,
 * starts the engine again instead of waiting for an operator.
 */
const recoveryAt = new Map();
const RECOVERY_INTERVAL_MS = 120_000;
const ONLINE_STATES = new Set(['connected', 'ready', 'authenticated', 'online', 'open']);
// A session that is already coming up must be left alone: starting it again
// resets the engine and the account never finishes connecting.
const CONNECTING_STATES = new Set(['initializing', 'authenticating']);
// WhatsApp closes and re-opens the socket by itself (phone sleeping, network
// handover, gateway hiccup). Painting 在线 → 离线 → 在线 for every one of those
// blips is what made one linked account look like it "frequently drops" while
// the other two looked stable. A short drop is shown as 连接中; the real
// offline state only appears after it has persisted.
const lastOnlineAt = new Map();
const offlineSince = new Map();
const OFFLINE_STATES = new Set(['disconnected', 'qr_ready', 'action_required', 'failed']);
function offlineGraceMs() {
    const raw = Number(process.env.ACCOUNT_OFFLINE_GRACE_MS ?? 90_000);
    return Number.isFinite(raw) && raw >= 0 ? raw : 90_000;
}
/** How long this account has been continuously observed offline (0 if online). */
export function offlineForMs(id) {
    const since = offlineSince.get(id);
    return since ? Date.now() - since : 0;
}
/** Clears the "this account was online" memory (explicit unlink/archive). */
export function resetAccountStatusHistory(id) {
    lastOnlineAt.delete(id);
    offlineSince.delete(id);
    statusWrittenAt.delete(id);
}
export function isOnlineStatus(status) {
    return ONLINE_STATES.has(String(status ?? '').trim().toLowerCase());
}
/**
 * Single writer for statuses observed from the gateway (probes and webhooks).
 *
 * - online: applied immediately, clears the offline clock.
 * - offline-ish: if the account was linked/online, the first grace window
 *   (ACCOUNT_OFFLINE_GRACE_MS, default 90 s) is reported as "连接中" instead of
 *   离线, so a two-second reconnect never looks like a disconnect. After the
 *   grace it becomes the real state.
 * - a never-linked account (fresh scan) keeps its real state immediately.
 */
export function applyAccountStatus(id, status, startedAt = Date.now()) {
    const normalized = String(status ?? '').trim().toLowerCase();
    const row = accountRow(id);
    if (!row)
        return;
    if (ONLINE_STATES.has(normalized)) {
        offlineSince.delete(id);
        lastOnlineAt.set(id, Date.now());
        updateAccountConfig(id, {}, normalized, startedAt);
        return;
    }
    if (normalized === 'archived') {
        offlineSince.delete(id);
        updateAccountConfig(id, {}, normalized, startedAt);
        return;
    }
    const grace = offlineGraceMs();
    const linkedBefore = isOnlineStatus(row.status) || lastOnlineAt.has(id);
    if (!OFFLINE_STATES.has(normalized) || !linkedBefore || grace <= 0) {
        if (OFFLINE_STATES.has(normalized))
            offlineSince.delete(id);
        updateAccountConfig(id, {}, normalized, startedAt);
        return;
    }
    const since = offlineSince.get(id) ?? Date.now();
    offlineSince.set(id, since);
    if (Date.now() - since < grace) {
        updateAccountConfig(id, {}, 'initializing', startedAt);
        return;
    }
    updateAccountConfig(id, {}, normalized, startedAt);
}
export async function recoverOfflineAccount(id) {
    const row = accountRow(id);
    if (!row || row.provider !== 'openwa')
        return;
    const pa = toProviderAccount(row);
    const sessionId = String(pa.config.sessionId ?? '');
    if (!sessionId)
        return;
    const startedAt = Date.now();
    const { inspectSession, startSession } = await import('./providers/openwa.js');
    const live = await inspectSession(pa, sessionId);
    if (!live.ok)
        return; // gateway unreachable: nothing to record
    const status = String(live.session?.status ?? '').trim().toLowerCase();
    if (!status)
        return;
    if (ONLINE_STATES.has(status)) {
        applyAccountStatus(id, status, startedAt);
        return;
    }
    if (CONNECTING_STATES.has(status)) {
        // The engine is starting on its own; record it and let the next tick see
        // the result instead of restarting it.
        updateAccountConfig(id, {}, status, startedAt);
        return;
    }
    // A session that still knows its phone — or one that was online a moment ago
    // in our own store — was linked before: restarting the engine reconnects
    // those credentials. A session with no identity genuinely needs a scan.
    const linkedPhone = String(live.session?.phone ?? '').trim();
    const storedOnline = ONLINE_STATES.has(String(row.status ?? '').trim().toLowerCase());
    const wasLinked = Boolean(linkedPhone) || Boolean(live.session?.connectedAt) || storedOnline;
    if (!wasLinked) {
        // Nothing to recover from: this account really waits for a scan.
        applyAccountStatus(id, status, startedAt);
        return;
    }
    // While a linked session sits at qr_ready the gateway usually still has the
    // credentials; a start brings it back. Starting it too often is what made the
    // chip flap between 在线/等待扫码, so retry at most every 15 minutes. A plain
    // disconnect is usually Baileys reconnecting: give it a full minute before
    // intervening, and at most one restart every 5 minutes.
    const recoveryWindow = status === 'qr_ready' ? 15 * 60_000 : 5 * 60_000;
    const last = recoveryAt.get(id) ?? 0;
    // A plain disconnect is usually Baileys reconnecting; wait a minute before
    // touching the engine. qr_ready means the engine is up but unlinked, which
    // waiting cannot fix.
    const minOffline = status === 'qr_ready' ? 0 : Number(process.env.ACCOUNT_RECOVERY_MIN_OFFLINE_MS ?? 60_000);
    if (Date.now() - last < recoveryWindow || offlineForMs(id) < minOffline) {
        // Never paint "等待扫码" for a session that is linked: show "connecting".
        updateAccountConfig(id, {}, 'initializing', startedAt);
        return;
    }
    recoveryAt.set(id, Date.now());
    console.info(`[account-recover] ${id} (${row.name}) session ${sessionId} was ${status} with a linked phone; restarting the engine`);
    updateAccountConfig(id, {}, 'initializing', Date.now());
    try {
        await startSession(pa, sessionId);
    }
    catch {
        /* the follow-up probe reports the real state */
    }
    // Give the engine enough time to come up (Baileys start can take ~20-30 s)
    // instead of showing "connecting" until the next tick.
    let afterStatus = '';
    for (let attempt = 0; attempt < 10; attempt += 1) {
        const after = await inspectSession(pa, sessionId);
        afterStatus = String(after.session?.status ?? '').trim().toLowerCase();
        if (!after.ok)
            break;
        if (ONLINE_STATES.has(afterStatus)) {
            // Publish the moment it is ready instead of waiting for the loop to end.
            updateAccountConfig(id, {}, afterStatus, Date.now());
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    // A linked session must never be displayed as "等待扫码"; if it did not come
    // back it is a connection problem, not a pairing problem.
    if (afterStatus === 'qr_ready')
        afterStatus = 'initializing';
    if (afterStatus)
        applyAccountStatus(id, afterStatus, Date.now());
}
export function startAccountStatusMonitor(intervalMs = 20_000) {
    const tick = () => {
        try {
            // A sync job that never settles must not keep the workspace "同步中".
            reapStuckSyncJobs();
            const rows = getDb()
                .prepare("SELECT id, provider FROM accounts WHERE provider = 'openwa' AND COALESCE(archived, 0) = 0")
                .all();
            for (const a of rows) {
                // Probe-and-recover; the per-account backoff lives in recoverOfflineAccount.
                void recoverOfflineAccount(a.id).catch(() => { });
            }
        }
        catch {
            /* database not ready yet: the next tick retries */
        }
    };
    // After a restart the sessions may already have reconnected; catch up soon.
    const first = setTimeout(tick, 5_000);
    first.unref?.();
    const timer = setInterval(tick, intervalMs);
    timer.unref?.();
    return () => {
        clearTimeout(first);
        clearInterval(timer);
    };
}
export function refreshAccountStatus(id) {
    const row = accountRow(id);
    if (!row)
        throw new Error('账号不存在');
    return (async () => {
        // The read may sit in the gateway queue for a while; remember when the
        // observation started so a late answer cannot undo a newer webhook state.
        const startedAt = Date.now();
        const pa = toProviderAccount(row);
        const provider = await providerFor(pa);
        const status = await provider.status(pa);
        applyAccountStatus(id, status, startedAt);
        return { status };
    })();
}
/**
 * Force-kills a wedged OpenWA engine and starts it again with the stored
 * credentials (no new scan). Exposed in 设置 → 账号 as a last resort.
 */
export async function forceKillAccount(id) {
    const row = accountRow(id);
    if (!row)
        throw new Error('账号不存在');
    const pa = toProviderAccount(row);
    const sessionId = String(pa.config.sessionId ?? '');
    if (!sessionId)
        throw new Error('账号还没有会话（先点「连接」）');
    const provider = await providerFor(pa);
    if (!provider.forceKill)
        throw new Error('该账号类型不支持强制结束引擎');
    await provider.forceKill(pa, sessionId);
    updateAccountConfig(id, {}, 'initializing', Date.now());
    void (async () => {
        try {
            const { startSession } = await import('./providers/openwa.js');
            await startSession(pa, sessionId);
            await refreshAccountStatus(id);
        }
        catch {
            /* the status monitor retries within a minute */
        }
    })();
    return { ok: true };
}
export function accountPairingCode(id, phoneNumber) {
    const row = accountRow(id);
    if (!row)
        throw new Error('账号不存在');
    return (async () => {
        const pa = toProviderAccount(row);
        const provider = await providerFor(pa);
        if (!provider.requestPairingCode)
            throw new Error('该账号类型不支持配对码登录');
        return provider.requestPairingCode(pa, phoneNumber);
    })();
}
/**
 * Everything needed to explain "this account is unstable": the stored row, the
 * staff binding, the live gateway session and the webhooks registered on it.
 * Read-only; the API key is reported as present/absent, never echoed.
 */
export async function accountDiagnostics(id) {
    const row = accountRow(id);
    if (!row)
        throw new Error('账号不存在');
    const pa = toProviderAccount(row);
    const config = (() => {
        try {
            return JSON.parse(row.config_json || '{}');
        }
        catch {
            return {};
        }
    })();
    const sessionId = String(config.sessionId ?? '');
    const staff = getDb()
        .prepare('SELECT id, label, account_id FROM staff_users WHERE account_id = ?')
        .all(id);
    const result = {
        account: {
            id: row.id,
            name: row.name,
            provider: row.provider,
            status: row.status,
            archived: Number(row.archived) === 1,
            baseUrl: String(config.baseUrl ?? ''),
            sessionId,
            apiKeyPresent: Boolean(config.apiKey),
        },
        staff: staff.map((s) => ({ id: s.id, label: s.label })),
        // When the current status was observed (ms epoch) and by which read.
        statusObservedAt: statusWrittenAt.get(id) ?? null,
        now: Date.now(),
    };
    if (row.provider === 'openwa' && sessionId) {
        const { inspectSession, listSessionWebhooks, listGatewaySessions, getMediaConversionStatus, getGatewayHealth, getGatewayStatsOverview, getSessionConfig } = await import('./providers/openwa.js');
        const live = await inspectSession(pa, sessionId);
        result.gateway = {
            reachable: live.ok,
            httpStatus: live.status,
            liveStatus: live.session?.status ?? null,
            error: live.error ?? '',
            phone: live.session?.phone ?? null,
            engineLoaded: typeof live.session?.engineLoaded === 'boolean' ? live.session.engineLoaded : null,
            lastActive: live.session?.lastActive ?? null,
            lastError: live.session?.lastError ?? null,
            restriction: live.session?.restriction ?? null,
        };
        try {
            const hooks = await listSessionWebhooks(pa, sessionId);
            result.webhooks = hooks.map((hook) => {
                let safeUrl = String(hook.url ?? '');
                try {
                    const u = new URL(safeUrl);
                    safeUrl = `${u.origin}${u.pathname}`;
                }
                catch {
                    safeUrl = safeUrl.split('?')[0];
                }
                return {
                    id: hook.id,
                    url: safeUrl,
                    eventCount: hook.events.length,
                    events: hook.events,
                    messages: hook.events.includes('message.received'),
                    status: hook.events.includes('session.status') || hook.events.includes('session.disconnected'),
                };
            });
        }
        catch (e) {
            result.webhooksError = e?.message ?? String(e);
        }
        // Every session on the gateway: archived accounts are only logged out, so
        // leftovers pile up and nobody notices without this list.
        try {
            const sessions = await listGatewaySessions(pa);
            result.gatewaySessions = sessions.map((item) => ({ ...item, current: item.id === sessionId }));
        }
        catch (e) {
            result.gatewaySessionsError = e?.message ?? String(e);
        }
        // The transcoder is optional; the CRM now normalises voice locally, but a
        // pre-check tells the operator whether the gateway fallback can work.
        try {
            result.mediaConversion = await getMediaConversionStatus(pa, sessionId);
        }
        catch (e) {
            result.mediaConversionError = e?.message ?? String(e);
        }
        // Gateway process health and aggregate counters: distinguishes "this one
        // session is stuck" from "the whole gateway is out of memory / restarting".
        try {
            result.gatewayHealth = await getGatewayHealth(pa);
        }
        catch (e) {
            result.gatewayHealthError = e?.message ?? String(e);
        }
        try {
            result.gatewayStats = await getGatewayStatsOverview(pa);
        }
        catch (e) {
            result.gatewayStatsError = e?.message ?? String(e);
        }
        // Per-session knobs (auto-reject calls, link previews, reconnect limits).
        try {
            result.sessionConfig = await getSessionConfig(pa, sessionId);
        }
        catch (e) {
            result.sessionConfigError = e?.message ?? String(e);
        }
    }
    return result;
}
/**
 * Writes the documented session knobs. Only the three fields the CRM exposes
 * are forwarded, so a request cannot rewrite gateway-internal config.
 */
export async function updateAccountSessionConfig(id, input) {
    const { pa, sessionId } = await openwaGatewayContext(id);
    const patch = {};
    if (typeof input.autoRejectCalls === 'boolean')
        patch.autoRejectCalls = input.autoRejectCalls;
    if (typeof input.linkPreview === 'boolean')
        patch.linkPreview = input.linkPreview;
    if (input.maxReconnectAttempts !== undefined) {
        const attempts = Number(input.maxReconnectAttempts);
        if (!Number.isInteger(attempts) || attempts < 0 || attempts > 20)
            throw new Error('重连次数必须是 0–20 的整数');
        patch.maxReconnectAttempts = attempts;
    }
    if (Object.keys(patch).length === 0)
        throw new Error('没有可更新的配置项');
    const { updateSessionConfig } = await import('./providers/openwa.js');
    return updateSessionConfig(pa, sessionId, patch);
}
/** Resolves an OpenWA account that has a gateway session. */
async function openwaGatewayContext(id) {
    const row = accountRow(id);
    if (!row)
        throw new Error('账号不存在');
    if (row.provider !== 'openwa')
        throw new Error('只有 OpenWA 账号支持网关操作');
    const pa = toProviderAccount(row);
    const sessionId = String(pa.config.sessionId ?? '');
    if (!sessionId)
        throw new Error('账号还没有会话（先点「连接」）');
    return { row, pa, sessionId };
}
/**
 * Deletes a leftover gateway session. The account's own session is refused:
 * it is still in use, and removing it under a live account would leave the
 * stored sessionId pointing at nothing.
 */
export async function deleteGatewaySessionForAccount(id, targetSessionId) {
    const { pa, sessionId } = await openwaGatewayContext(id);
    if (!targetSessionId)
        throw new Error('缺少会话 ID');
    if (targetSessionId === sessionId)
        throw new Error('不能删除当前账号正在使用的会话');
    // Another CRM account on the same gateway may be using this session id.
    const inUse = getDb().prepare("SELECT id, config_json FROM accounts WHERE provider = 'openwa'").all()
        .some((row) => {
        try {
            return String(JSON.parse(row.config_json || '{}').sessionId ?? '') === targetSessionId;
        }
        catch {
            return false;
        }
    });
    if (inUse)
        throw new Error('该网关会话正被本系统中的其他账号使用，不能删除');
    const { deleteGatewaySession } = await import('./providers/openwa.js');
    await deleteGatewaySession(pa, targetSessionId);
    return { ok: true, deleted: targetSessionId };
}
/** Stops the engine while keeping the pairing (reconnect needs no QR scan). */
export async function stopAccountSession(id) {
    const { pa, sessionId } = await openwaGatewayContext(id);
    const { stopGatewaySession } = await import('./providers/openwa.js');
    await stopGatewaySession(pa, sessionId);
    updateAccountConfig(id, {}, 'disconnected', Date.now());
    return { ok: true, status: 'disconnected' };
}
/** Sends a synthetic event to one of the session's webhooks. */
export async function testAccountWebhook(id, webhookId) {
    const { pa, sessionId } = await openwaGatewayContext(id);
    if (!webhookId)
        throw new Error('缺少 Webhook ID');
    const { testSessionWebhook } = await import('./providers/openwa.js');
    return testSessionWebhook(pa, sessionId, webhookId);
}
/** Removes one webhook registration (the CRM stops receiving if it was ours). */
export async function deleteAccountWebhook(id, webhookId) {
    const { pa, sessionId } = await openwaGatewayContext(id);
    if (!webhookId)
        throw new Error('缺少 Webhook ID');
    const { deleteSessionWebhook } = await import('./providers/openwa.js');
    await deleteSessionWebhook(pa, sessionId, webhookId);
    return { ok: true, deleted: webhookId };
}
/** Dead-letter deliveries for this account's gateway session. */
export async function listAccountWebhookFailures(id) {
    const { pa, sessionId } = await openwaGatewayContext(id);
    const { listWebhookDeliveryFailures } = await import('./providers/openwa.js');
    return listWebhookDeliveryFailures(pa, sessionId);
}
/** Replays retained dead-letter deliveries; the gateway's retention setting decides what is kept. */
export async function redriveAccountWebhookFailures(id) {
    const { pa, sessionId } = await openwaGatewayContext(id);
    const { redriveWebhookDeliveryFailures } = await import('./providers/openwa.js');
    return redriveWebhookDeliveryFailures(pa, sessionId);
}
export function ensureConversation(accountId, waChatId, contactName, isGroup = false) {
    const db = getDb();
    const existing = db
        .prepare('SELECT * FROM conversations WHERE account_id = ? AND wa_chat_id = ?')
        .get(accountId, waChatId);
    if (existing) {
        if (isGroup && !existing.is_group) {
            db.prepare('UPDATE conversations SET is_group = 1 WHERE id = ?').run(existing.id);
            existing.is_group = 1;
        }
        return existing;
    }
    const digits = waChatId.replace(/@.*$/, '');
    const privacy = /@lid$/i.test(waChatId);
    // A directory sync can already have created this contact without a
    // conversation; reusing it avoids a UNIQUE(account_id, wa_id) violation
    // that used to drop the first inbound message.
    const typedContact = db.prepare('SELECT * FROM contacts WHERE account_id = ? AND wa_id = ?')
        .get(accountId, waChatId);
    const legacyContact = db.prepare('SELECT * FROM contacts WHERE account_id = ? AND wa_id = ?')
        .get(accountId, digits);
    const legacyPrivacy = legacyContact && (legacyContact.lid === digits || Boolean(db.prepare('SELECT 1 FROM conversations WHERE contact_id = ? AND wa_chat_id = ?').get(legacyContact.id, `${digits}@lid`)));
    const existingContact = typedContact || (legacyContact && (privacy ? legacyPrivacy : !legacyPrivacy) ? legacyContact : undefined);
    const waId = existingContact?.wa_id || (legacyContact ? waChatId : digits);
    let contactId;
    if (existingContact) {
        contactId = existingContact.id;
        if (contactName && (!existingContact.name || existingContact.name === waId)) {
            db.prepare('UPDATE contacts SET name = ? WHERE id = ?').run(contactName, contactId);
        }
    }
    else {
        contactId = uid('ct');
        db.prepare('INSERT OR IGNORE INTO contacts (id, account_id, wa_id, name, language, avatar, lid) VALUES (?,?,?,?,?,NULL,?)').run(contactId, accountId, waId, contactName || waId, 'en', privacy ? digits : null);
        const stored = db
            .prepare('SELECT id FROM contacts WHERE account_id = ? AND wa_id = ?')
            .get(accountId, waId);
        if (stored)
            contactId = stored.id;
    }
    const convId = uid('conv');
    db.prepare('INSERT INTO conversations (id, account_id, contact_id, wa_chat_id, target_lang, unread, pinned, is_group, last_message_at) VALUES (?,?,?,?,?,0,0,?,?)').run(convId, accountId, contactId, waChatId, getSetting('default_lang', 'zh'), isGroup ? 1 : 0, 0);
    return db.prepare('SELECT * FROM conversations WHERE id = ?').get(convId);
}
/** Same rule as the web app: empty/literal/punctuation-only names are not a
 *  usable identity and must never become a notification title. */
function usableContactName(raw) {
    const text = String(raw ?? '').trim();
    if (!text)
        return '';
    if (/^(null|undefined|none|nan|群成员|\?+)$/i.test(text))
        return '';
    return /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(text) ? text : '';
}
/**
 * Notification sender title for WS/HTTP fallbacks (native Android service and
 * the web notification rely on `contactName`). A contact saved as "." or
 * another placeholder falls back to the phone number, like WhatsApp Web.
 */
export function contactNotificationName(contact, isGroup = false) {
    const name = usableContactName(contact?.name);
    if (name)
        return name;
    if (isGroup)
        return '群组';
    const push = usableContactName(contact?.push_name ?? contact?.pushName);
    const digits = String(contact?.wa_id ?? contact?.waId ?? '').replace(/\D/g, '');
    if (digits)
        return `+${digits}`;
    if (push)
        return push;
    return null;
}
function dtoFrom(conv, contact, last) {
    return {
        id: conv.id,
        accountId: conv.account_id,
        targetLang: conv.target_lang,
        unread: conv.unread,
        pinned: Boolean(conv.pinned),
        isGroup: Boolean(conv.is_group),
        draftLang: conv.draft_lang ?? null,
        muted: Boolean(conv.muted) && !(Number(conv.mute_expiration ?? 0) > 0 && Number(conv.mute_expiration) <= Date.now()),
        archived: Boolean(conv.archived),
        syncStatus: conv.sync_status ?? null,
        syncTotal: conv.sync_total ?? 0,
        syncFetched: conv.sync_fetched ?? 0,
        lastSyncedAt: conv.last_synced_at ?? null,
        // Older builds stored the sync time here. Prefer the actual last message,
        // including when a re-sync has corrected that message's timestamp.
        lastMessageAt: last?.created_at ?? conv.last_message_at,
        contact: {
            id: contact.id,
            name: contact.name,
            waId: contact.wa_id,
            language: contact.language,
            avatar: contact.avatar,
            note: contact.note ?? null,
            verifiedName: contact.verified_name ?? null,
            isBusiness: Boolean(contact.is_business),
            pushName: contact.push_name ?? null,
            username: contact.username ?? null,
            about: contact.about ?? null,
            isMyContact: Boolean(contact.is_my_contact),
            lid: contact.lid ?? null,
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
export function conversationDto(id) {
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
    if (!conv)
        return null;
    const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(conv.contact_id);
    // A conversation whose contact row went missing (hand-edited DB, an old
    // merge that dropped the wrong row) used to throw on `contact.id` and turn
    // the whole list/GET into a 500.
    if (!contact)
        return null;
    const last = db
        .prepare('SELECT id, text, translation, direction, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(id);
    return dtoFrom(conv, contact, last);
}
// Realtime staff scoping: events that only carry a conversationId are resolved
// against this table so a staff socket never receives another account's chat.
setConversationAccountResolver((conversationId) => {
    try {
        const row = getDb().prepare('SELECT account_id FROM conversations WHERE id = ?').get(conversationId);
        return row?.account_id ?? null;
    }
    catch {
        return null;
    }
});
export function listConversations(accountId, opts = {}) {
    const db = getDb();
    // One JOIN query instead of 1 + 3N point lookups: contacts ride along and the
    // last message id comes from an index-backed correlated subquery.
    const rows = db
        .prepare(`SELECT c.*,
        ct.id AS _ct_id, ct.wa_id AS _ct_wa_id, ct.name AS _ct_name, ct.language AS _ct_language,
        ct.avatar AS _ct_avatar, ct.note AS _ct_note, ct.verified_name AS _ct_verified_name,
        ct.is_business AS _ct_is_business, ct.push_name AS _ct_push_name, ct.username AS _ct_username,
        ct.about AS _ct_about, ct.is_my_contact AS _ct_is_my_contact, ct.lid AS _ct_lid,
        (SELECT id FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS _last_msg_id
      FROM conversations c
      LEFT JOIN contacts ct ON ct.id = c.contact_id
      LEFT JOIN accounts a ON a.id = c.account_id
      WHERE (? IS NULL OR c.account_id = ?)
        AND (? = 1 OR COALESCE(a.archived, 0) = 0)
      ORDER BY c.pinned DESC, c.last_message_at DESC
      LIMIT 2000`)
        .all(accountId ?? null, accountId ?? null, opts.includeArchived ? 1 : 0);
    const lastIds = rows.map((r) => r._last_msg_id).filter((v) => Boolean(v));
    const lastById = new Map();
    for (let i = 0; i < lastIds.length; i += 500) {
        const chunk = lastIds.slice(i, i + 500);
        const placeholders = chunk.map(() => '?').join(',');
        const list = db
            .prepare(`SELECT id, text, translation, direction, created_at FROM messages WHERE id IN (${placeholders})`)
            .all(...chunk);
        for (const row of list)
            lastById.set(row.id, row);
    }
    return rows
        .filter((r) => r._ct_id)
        .map((r) => dtoFrom(r, {
        id: r._ct_id,
        wa_id: r._ct_wa_id ?? '',
        name: r._ct_name ?? '',
        language: r._ct_language ?? 'en',
        avatar: r._ct_avatar,
        note: r._ct_note,
        verified_name: r._ct_verified_name,
        is_business: r._ct_is_business,
        push_name: r._ct_push_name,
        username: r._ct_username,
        about: r._ct_about,
        is_my_contact: r._ct_is_my_contact,
        lid: r._ct_lid,
    }, r._last_msg_id ? lastById.get(r._last_msg_id) : undefined))
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastMessageAt - a.lastMessageAt || a.id.localeCompare(b.id));
}
const AUDIO_FILE_EXTENSION = /\.(ogg|oga|opus|mp3|m4a|aac|wav|amr|webm|flac|mpeg|mpga)$/i;
const ANY_FILE_EXTENSION = /\.[A-Za-z0-9]{1,8}$/;
function isAudioType(type) {
    return type === 'audio' || type === 'voice' || type === 'ptt';
}
/**
 * Decides whether an audio-typed message is really audio. The filename wins
 * over the MIME type: OpenWA reports `audio/ogg` for XLSX/ZIP documents, which
 * turned a file into a 0:00 voice note every time the chat was reloaded.
 */
function looksLikeAudioMedia(filename, mimetype, caption) {
    const name = String(filename ?? '').trim();
    if (name) {
        if (AUDIO_FILE_EXTENSION.test(name))
            return true;
        if (ANY_FILE_EXTENSION.test(name))
            return false;
    }
    // Some gateways only carry the original name in the caption text.
    const text = String(caption ?? '').trim();
    if (text && !/^\[[^\]]{1,12}\]$/.test(text)) {
        if (AUDIO_FILE_EXTENSION.test(text))
            return true;
        if (ANY_FILE_EXTENSION.test(text))
            return false;
    }
    if (mimetype)
        return /^audio\//i.test(String(mimetype));
    return true;
}
function normalizedMediaType(type, filename, mimetype, caption) {
    if (['file', 'documentmessage'].includes(type.toLowerCase()) || (type === 'text' && /^\[(文件|file|document)\]$/i.test(String(caption ?? '').trim())))
        return 'document';
    if (!isAudioType(type))
        return type;
    return looksLikeAudioMedia(filename, mimetype, caption) ? type : 'document';
}
export function messageDto(row) {
    return {
        id: row.id,
        conversationId: row.conversation_id,
        waMessageId: row.wa_message_id,
        direction: row.direction,
        type: normalizedMediaType(row.type, row.filename, row.mimetype, row.text),
        text: row.text,
        translation: row.translation,
        translatedLang: row.translated_lang,
        senderName: row.sender_name,
        senderId: row.sender_id,
        senderPhone: row.sender_phone ?? null,
        mentions: row.mentions_json
            ? (() => {
                try {
                    const parsed = JSON.parse(row.mentions_json);
                    return Array.isArray(parsed) ? parsed.map(String) : [];
                }
                catch {
                    return [];
                }
            })()
            : [],
        // Per-sender reactions. Legacy rows only have the single 'reaction' text.
        reactions: (() => {
            const list = [];
            const map = parseReactionsJson(row.reactions_json);
            for (const [senderId, emoji] of Object.entries(map)) {
                if (emoji)
                    list.push({ senderId, emoji });
            }
            if (list.length === 0 && row.reaction)
                list.push({ senderId: '', emoji: row.reaction });
            return list;
        })(),
        reaction: row.reaction,
        filename: row.filename ?? null,
        mimetype: row.mimetype ?? null,
        transcript: row.transcript,
        transcriptTranslation: row.transcript_translation,
        starred: Boolean(row.starred),
        pinned: Boolean(row.pinned),
        forwarded: Boolean(row.forwarded),
        replyTo: replyPreview(row),
        status: row.status,
        createdAt: row.created_at,
    };
}
/** The message a row quotes, resolved locally when possible. */
function replyPreview(row) {
    const waId = row.reply_to_wa_id;
    if (!waId)
        return null;
    let text = String(row.reply_to_text ?? '');
    let senderName = null;
    let direction = null;
    try {
        const quoted = getDb()
            .prepare('SELECT text, translation, sender_name, direction FROM messages WHERE conversation_id = ? AND wa_message_id = ? ORDER BY created_at DESC LIMIT 1')
            .get(row.conversation_id, waId);
        if (quoted) {
            text = String(quoted.translation || quoted.text || text);
            senderName = quoted.sender_name ?? null;
            direction = quoted.direction ?? null;
        }
    }
    catch {
        /* the stored reference is enough for a preview */
    }
    return { waMessageId: waId, text: text.slice(0, 200), senderName, direction };
}
export function listMessages(conversationId, limit = 2000) {
    const db = getDb();
    // SQLite reads a negative LIMIT as "no limit", so `?limit=-1` used to dump the
    // whole conversation — clamp instead of trusting the query string.
    const safeLimit = Math.min(Math.max(Math.trunc(Number(limit) || 2000), 1), 5000);
    const rows = db
        .prepare(`SELECT * FROM (SELECT id, conversation_id, wa_message_id, direction, type, text,
        translation, translated_lang, sender_name, sender_id, sender_phone, mentions_json,
        reaction, reactions_json, filename, mimetype, transcript, transcript_translation, starred, pinned,
        forwarded, reply_to_wa_id, reply_to_text, status, created_at
        FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT ?) ORDER BY created_at ASC`)
        .all(conversationId, safeLimit);
    const conv = db.prepare('SELECT account_id, is_group FROM conversations WHERE id = ?').get(conversationId);
    let sessionId = '';
    if (conv?.is_group) {
        const account = accountRow(conv.account_id);
        try {
            sessionId = String(JSON.parse(account?.config_json || '{}').sessionId ?? '');
        }
        catch {
            sessionId = '';
        }
    }
    const missing = rows
        .filter((row) => !row.sender_id || row.sender_name === '?')
        .map((row) => row.wa_message_id ?? '')
        .filter(Boolean)
        .slice(0, 120);
    const storedSenders = sessionId && missing.length > 0 ? lookupStoredSenders(sessionId, missing) : new Map();
    // Only the selected account's recorded mapping can resolve a group LID.
    const mapped = new Map();
    const updateSender = db.prepare("UPDATE messages SET sender_id = ?, sender_name = CASE WHEN sender_name IS NULL OR sender_name = '?' THEN ? ELSE sender_name END WHERE id = ?");
    // A GET used to write back the repaired sender name inline, which put write
    // locks on the read path. Queue them and flush after the response is built.
    const repairs = [];
    const result = rows.map((row) => {
        let senderId = row.sender_id;
        let senderName = row.sender_name && row.sender_name !== '?' ? row.sender_name : null;
        let senderPhone = row.sender_phone;
        const stored = row.wa_message_id ? storedSenders.get(row.wa_message_id) : undefined;
        if (stored) {
            const participant = String(stored.participant ?? '');
            const participantDigits = participant.replace(/@.*$/, '').replace(/\D/g, '');
            if (participantDigits && (!senderId || (!senderId.includes('@') && senderId === participantDigits)))
                senderId = memberJid(participant);
            if (!senderName && stored.pushName)
                senderName = stored.pushName;
            if (!senderPhone && participantDigits && !/@lid$/i.test(participant)) {
                senderPhone = participantDigits;
            }
            if ((senderId ?? row.sender_id) !== row.sender_id || senderName !== row.sender_name) {
                repairs.push([senderId ?? null, senderName ?? null, row.id]);
            }
        }
        if (conv?.is_group && (senderId || senderPhone)) {
            const key = `${senderId ?? ''}|${senderPhone ?? ''}`;
            if (!mapped.has(key))
                mapped.set(key, localGroupParticipant(conv.account_id, { id: senderId || senderPhone, number: senderPhone }).number);
            senderPhone = mapped.get(key) ?? null;
        }
        if (senderId === row.sender_id && senderPhone === row.sender_phone && senderName === row.sender_name) {
            return messageDto(row);
        }
        return messageDto({ ...row, sender_id: senderId ?? null, sender_phone: senderPhone ?? null, sender_name: senderName ?? null });
    });
    if (repairs.length > 0) {
        setImmediate(() => {
            for (const [senderId, senderName, id] of repairs) {
                try {
                    updateSender.run(senderId, senderName, id);
                }
                catch {
                    /* best effort */
                }
            }
        });
    }
    return result;
}
const autoSyncing = new Set();
/**
 * Background media warm-up. A live inbound media message is prefetched once
 * (two at a time) right after ingest, while its WhatsApp media URL is still
 * fresh — the chat then opens with the bytes already on disk. It never runs the
 * slow `recoverOpenwaMedia` CDN download; that stays user-initiated.
 */
const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'voice', 'ptt', 'sticker', 'document', 'file', 'gif']);
const mediaWarmQueue = [];
const mediaWarmQueued = new Set();
let mediaWarmActive = 0;
const MEDIA_WARM_CONCURRENCY = 2;
function pumpMediaWarm() {
    while (mediaWarmActive < MEDIA_WARM_CONCURRENCY && mediaWarmQueue.length > 0) {
        const job = mediaWarmQueue.shift();
        mediaWarmQueued.delete(job.messageId);
        mediaWarmActive += 1;
        void getMessageMedia(job.messageId, { recover: false })
            .catch(() => { })
            .finally(() => {
            mediaWarmActive -= 1;
            pumpMediaWarm();
        });
    }
}
function scheduleMediaWarm(messageId) {
    if (mediaWarmQueued.has(messageId))
        return;
    mediaWarmQueued.add(messageId);
    mediaWarmQueue.push({ messageId });
    // Yield first so the webhook response is not delayed by the warm request.
    setTimeout(pumpMediaWarm, 50);
}
/** For a brand-new chat, pull its history and contact info in the background.
 *  One at a time: several new contacts arriving together used to launch
 *  parallel full-history walks that competed for the shared gateway read lane
 *  (750ms pacing) and delayed live work. */
const autoSyncQueue = [];
let autoSyncRunning = false;
function scheduleAutoSync(conversationId) {
    if (autoSyncing.has(conversationId))
        return;
    autoSyncing.add(conversationId);
    autoSyncQueue.push(conversationId);
    if (!autoSyncRunning)
        setTimeout(pumpAutoSync, 1500);
}
function pumpAutoSync() {
    if (autoSyncRunning)
        return;
    const conversationId = autoSyncQueue.shift();
    if (!conversationId)
        return;
    autoSyncRunning = true;
    void (async () => {
        try {
            await startFullConversationSync(conversationId);
            const running = syncPromises.get(conversationId);
            if (running)
                await running;
        }
        catch {
            /* best effort; a later manual sync can retry */
        }
        finally {
            autoSyncing.delete(conversationId);
            autoSyncRunning = false;
            if (autoSyncQueue.length > 0)
                setTimeout(pumpAutoSync, 1500);
        }
    })();
}
function accountLidPhone(accountId, lid) {
    const digits = String(lid ?? '').split('@')[0].replace(/\D/g, '');
    if (!digits)
        return null;
    const rows = getDb().prepare('SELECT wa_id FROM contacts WHERE account_id = ? AND lid = ?').all(accountId, digits);
    for (const row of rows) {
        const phone = /@lid$/i.test(row.wa_id) ? '' : phoneDigits(row.wa_id);
        if (phone && phone !== digits)
            return phone;
    }
    return null;
}
function canonicalChatId(accountId, input) {
    let id = String(input ?? '').trim();
    if (!id)
        return id;
    id = id.replace(/@s\.whatsapp\.net$/i, '@c.us');
    if (/@g\.us$/i.test(id))
        return id;
    const digits = id.replace(/@.*$/, '').replace(/\D/g, '');
    if (!digits)
        return id;
    if (/@lid$/i.test(id) || (!id.includes('@') && digits.length >= 14)) {
        const phone = accountLidPhone(accountId, digits);
        if (phone)
            return `${phone}@c.us`;
    }
    return id;
}
function historyDeletion(accountId, chatId) {
    return getDb().prepare('SELECT deleted_at FROM deleted_conversations WHERE account_id = ? AND wa_chat_id IN (?, ?) LIMIT 1')
        .get(accountId, chatId.replace(/@s\.whatsapp\.net$/i, '@c.us'), canonicalChatId(accountId, chatId));
}
function restoreDeletedConversation(accountId, chatId) {
    getDb().prepare('DELETE FROM deleted_conversations WHERE account_id = ? AND wa_chat_id IN (?, ?)')
        .run(accountId, chatId.replace(/@s\.whatsapp\.net$/i, '@c.us'), canonicalChatId(accountId, chatId));
}
/** Picks the newest row for a WhatsApp id, tolerating the short/long id forms. */
function findMessageRow(accountId, waMessageId, conversationId = '') {
    const db = getDb();
    const exact = db
        .prepare('SELECT id, conversation_id, created_at, type FROM messages WHERE account_id = ? AND wa_message_id = ?')
        .get(accountId, waMessageId);
    if (exact)
        return exact;
    // OpenWA/WhatsApp deliver the same message under `true_<chat>_<hash>` on one
    // engine and bare `<hash>` on another (and older rows kept their original
    // form). Try the bare form through the unique index first.
    const short = String(waMessageId).split('_').pop() ?? '';
    if (short.length < 5)
        return undefined;
    const bare = db
        .prepare('SELECT id, conversation_id, created_at, type FROM messages WHERE account_id = ? AND wa_message_id = ?')
        .get(accountId, short);
    if (bare)
        return bare;
    // Only search the message's own conversation. The old account-wide
    // `LIKE '%hash' ORDER BY created_at DESC` scanned and sorted every message of
    // the account for every newly arriving message (it runs only after the exact
    // lookups miss), which turned large accounts into a CPU/event-loop stall.
    // A brand-new chat has no local rows to dedupe against, so there is nothing
    // to scan at all.
    if (!conversationId)
        return undefined;
    return db
        .prepare("SELECT id, conversation_id, created_at, type FROM messages WHERE conversation_id = ? AND wa_message_id LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT 1")
        .get(conversationId, `%${short.replace(/[\\%_]/g, (ch) => `\\${ch}`)}`);
}
/** Media rows hold a placeholder like `[图片]`; never send those to the AI. */
function isTranslatable(text, type) {
    const t = String(type ?? 'text').toLowerCase();
    const body = String(text ?? '').trim();
    if (!body)
        return false;
    return t === 'text' && !/^\[[^\]]{1,12}\]$/.test(body);
}
const messageTranslationRequests = new Map();
function beginMessageTranslation(messageId, source, opts = {}) {
    const token = { source, forced: Boolean(opts.noCache), priority: opts.priority ?? 'interactive' };
    const current = messageTranslationRequests.get(messageId);
    // A later cache read or automatic task must not displace a forced request
    // that is still fetching its fresh result. Two forced requests use the last.
    if (!current || current.source !== source || ((!current.forced || token.forced) && (current.priority === 'background' || token.priority === 'interactive'))) {
        messageTranslationRequests.set(messageId, token);
    }
    return token;
}
function finishMessageTranslation(messageId, token) {
    if (messageTranslationRequests.get(messageId) === token)
        messageTranslationRequests.delete(messageId);
}
/** OpenWA sometimes tags generic files as voice notes; trust filename/caption/MIME. */
function normalizedEventType(event) {
    let type = normalizedMediaType(event.type ?? 'text', event.filename, event.mimetype, event.text);
    if (type === 'text' && /BEGIN:VCARD/i.test(String(event.text ?? '')))
        type = 'contact';
    return type;
}
/** Per-contact AI detection dedupe: one in-flight request per contact. The
 *  slot options are shared so an interactive caller joining a background
 *  probe promotes it (otherwise opening a chat could wait behind a full batch). */
const languageDetectInFlight = new Map();
const LANGUAGE_RECHECK_MS = 24 * 60 * 60_000;
/**
 * Infers a 1:1 contact's language from what they actually write and stores it
 * on contacts.language (when language_source is 'auto'). Script-based detection
 * is free; Latin-script languages ask the AI model, at most once per contact
 * per 24 h unless forced (operator picked "跟随对方").
 */
export async function detectContactLanguage(contactId, opts = {}) {
    const db = getDb();
    const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(contactId);
    if (!contact)
        return null;
    const current = String(contact.language ?? '').trim().toLowerCase();
    if (contact.language_source === 'manual')
        return current || null;
    let sample = String(opts.text ?? '').trim();
    if (!sample) {
        const conv = db
            .prepare('SELECT id FROM conversations WHERE contact_id = ? AND is_group = 0 ORDER BY last_message_at DESC LIMIT 1')
            .get(contactId);
        if (conv?.id) {
            const rows = db
                .prepare("SELECT text FROM messages WHERE conversation_id = ? AND direction = 'in' AND type = 'text' AND text IS NOT NULL AND text NOT LIKE '[%]' ORDER BY created_at DESC LIMIT 12")
                .all(conv.id);
            sample = rows
                .map((r) => String(r.text ?? '').trim())
                .filter(Boolean)
                .reverse()
                .join('\n')
                .trim();
        }
    }
    if (!sample)
        return current || null;
    const now = Date.now();
    const checkedAt = Number(contact.language_checked_at ?? 0);
    let detected = detectLanguageByScript(sample);
    if (!detected) {
        const letters = (sample.match(/\p{L}/gu) ?? []).length;
        if (letters < 6)
            return current || null;
        if (!opts.force && checkedAt && now - checkedAt < LANGUAGE_RECHECK_MS)
            return current || null;
        const inflightKey = contactId;
        let job = languageDetectInFlight.get(inflightKey);
        if (!job) {
            const options = { priority: opts.priority ?? 'background' };
            const entry = { options, promise: Promise.resolve(null) };
            entry.promise = detectLanguageByAi(sample, undefined, options).finally(() => {
                if (languageDetectInFlight.get(inflightKey) === entry)
                    languageDetectInFlight.delete(inflightKey);
            });
            languageDetectInFlight.set(inflightKey, entry);
            job = entry;
        }
        else if (opts.priority === 'interactive') {
            job.options.priority = 'interactive';
        }
        detected = await job.promise;
        try {
            db.prepare('UPDATE contacts SET language_checked_at = ? WHERE id = ?').run(now, contactId);
        }
        catch {
            /* best effort */
        }
    }
    else {
        try {
            db.prepare('UPDATE contacts SET language_checked_at = ? WHERE id = ?').run(now, contactId);
        }
        catch {
            /* best effort */
        }
    }
    const code = detected ? normalizeLanguageCode(detected) : null;
    if (!code)
        return current || null;
    const fresh = db.prepare('SELECT * FROM contacts WHERE id = ?').get(contactId);
    if (!fresh || fresh.language_source === 'manual')
        return String(fresh?.language ?? code);
    if (fresh.language !== code) {
        db.prepare("UPDATE contacts SET language = ?, language_source = 'auto' WHERE id = ?").run(code, contactId);
        const convs = db.prepare('SELECT id FROM conversations WHERE contact_id = ?').all(contactId);
        for (const c of convs) {
            try {
                const snap = conversationDto(c.id);
                if (snap)
                    broadcast({ type: 'conversation.updated', conversation: snap });
            }
            catch {
                /* best effort */
            }
        }
    }
    return code;
}
export function ingest(accountId, event, opts = {}) {
    const db = getDb();
    // An archived (backed-up) account has no live device: webhooks that still
    // arrive for its gateway session must not resurrect it into any list.
    const archived = db.prepare('SELECT COALESCE(archived, 0) AS a FROM accounts WHERE id = ?').get(accountId);
    if (archived?.a === 1)
        return null;
    const chatId = event.isGroup ? event.waChatId : canonicalChatId(accountId, event.waChatId);
    const rawAt = event.timestamp && event.timestamp > 0 ? event.timestamp : Date.now();
    // WhatsApp/OpenWA timestamps can be seconds; normalize to milliseconds.
    const at = rawAt < 1e12 ? rawAt * 1000 : rawAt;
    const deletion = historyDeletion(accountId, chatId);
    if (deletion && (opts.history || at <= deletion.deleted_at))
        return null;
    const existingConversation = db
        .prepare('SELECT id FROM conversations WHERE account_id = ? AND wa_chat_id = ?')
        .get(accountId, chatId);
    const existed = Boolean(existingConversation);
    if (event.waMessageId) {
        const dup = findMessageRow(accountId, event.waMessageId, existingConversation?.id ?? '');
        if (dup) {
            // A revoke for a message we already have: mark it deleted instead of
            // returning silently, so removed media/text disappears from the chat.
            if (event.revoked) {
                db.prepare("UPDATE messages SET text = '[已撤回]', type = 'revoked', translation = NULL, transcript = NULL, transcript_translation = NULL WHERE id = ?").run(dup.id);
                const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(dup.id);
                broadcast({ type: 'message.updated', conversationId: dup.conversation_id, message: messageDto(updated) });
                return null;
            }
            if (dup.type === 'revoked')
                return null;
            // Repair timestamps imported by older builds (they used "now" instead of the message time).
            // Use the normalized value — a seconds-based timestamp would look infinitely
            // distant and would otherwise corrupt created_at back to the epoch.
            if (at && Math.abs(dup.created_at - at) > 60_000) {
                db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(at, dup.id);
            }
            // Re-sync can reveal the forwarded flag for history rows stored by an
            // older build that did not persist it.
            if (event.forwarded) {
                const changed = db.prepare('UPDATE messages SET forwarded = 1 WHERE id = ? AND forwarded = 0').run(dup.id);
                if (Number(changed.changes) > 0) {
                    const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(dup.id);
                    broadcast({ type: 'message.updated', conversationId: dup.conversation_id, message: messageDto(updated) });
                }
            }
            // A re-delivery repairs old placeholder rows as well as mislabelled audio.
            const incomingType = normalizedEventType(event);
            if (event.filename || event.mimetype || ((incomingType === 'document' || incomingType === 'contact') && dup.type !== incomingType)) {
                db.prepare(`UPDATE messages SET type = ?, text = CASE WHEN text LIKE '[%]' AND ? != '' THEN ? ELSE text END,
          filename = COALESCE(NULLIF(?, ''), filename), mimetype = COALESCE(NULLIF(?, ''), mimetype) WHERE id = ?`)
                    .run(incomingType, event.text, event.text, event.filename ?? null, event.mimetype ?? null, dup.id);
                const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(dup.id);
                broadcast({ type: 'message.updated', conversationId: dup.conversation_id, message: messageDto(updated) });
            }
            return null;
        }
    }
    // A revoke for a message we never ingested — nothing to do.
    if (event.revoked)
        return null;
    if (deletion)
        restoreDeletedConversation(accountId, chatId);
    const conv = ensureConversation(accountId, chatId, event.contactName, event.isGroup);
    // Dedupe rewrites/merges chat ids. During a silent (history) sync the sync loop
    // keeps ingesting under the snapshot chat id, so canonicalizing mid-sync would
    // split the conversation in two — only dedupe after live events.
    if (!existed && !opts.silent && !event.isGroup && /@lid$/i.test(event.waChatId)) {
        scheduleDedupe(accountId);
    }
    // History rows may arrive without an id; dedupe by conversation + text + time.
    if (!event.waMessageId) {
        const dup = db
            .prepare('SELECT id FROM messages WHERE conversation_id = ? AND text = ? AND created_at = ?')
            .get(conv.id, event.text, at);
        if (dup)
            return null;
    }
    const id = uid('m');
    const direction = event.fromMe ? 'out' : 'in';
    const eventType = normalizedEventType(event);
    // Inbound rows are not ack-tracked: "delivered" is an outbound receipt state
    // and made the chat paint a delivery tick under the customer's own message.
    const initialStatus = direction === 'out' ? 'sent' : 'received';
    db.prepare('INSERT INTO messages (id, conversation_id, account_id, wa_message_id, wa_chat_id, direction, type, text, translation, translated_lang, sender_name, sender_id, sender_phone, mentions_json, status, created_at, raw, filename, mimetype, forwarded, reply_to_wa_id, reply_to_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, conv.id, accountId, event.waMessageId ?? null, chatId, direction, eventType, event.text, null, null, event.senderName ?? null, event.senderId ?? null, event.senderPhone ?? null, event.mentions && event.mentions.length > 0 ? JSON.stringify(event.mentions) : null, initialStatus, at, null, event.filename ?? null, event.mimetype ?? null, event.forwarded ? 1 : 0, event.replyToWaId ?? null, event.replyToText ?? null);
    if (direction === 'in') {
        if (opts.history || opts.silent) {
            // Historical import: these rows are already old. Counting them as unread
            // inflated the badge and made /api/activity replay dozens of old messages
            // as fresh notifications. Keep the read watermark at the imported tail.
            const imported = db.prepare('SELECT rowid AS r FROM messages WHERE id = ?').get(id);
            db.prepare('UPDATE conversations SET last_message_at = MAX(last_message_at, ?), read_rowid = MAX(read_rowid, ?) WHERE id = ?').run(at, Number(imported?.r ?? 0), conv.id);
        }
        else {
            db.prepare('UPDATE conversations SET unread = unread + 1, last_message_at = MAX(last_message_at, ?) WHERE id = ?').run(at, conv.id);
        }
    }
    else {
        db.prepare('UPDATE conversations SET last_message_at = MAX(last_message_at, ?) WHERE id = ?').run(at, conv.id);
    }
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
    // Live 1:1 inbound text: infer the customer's language so "跟随对方" in the
    // composer translates into what they actually speak (not the default 'en').
    if (opts.detectLanguage && direction === 'in' && !opts.silent && !opts.history && !conv.is_group && eventType === 'text' && event.text && !/^\[/.test(event.text)) {
        void detectContactLanguage(conv.contact_id, { text: event.text }).catch(() => { });
    }
    // The gateway inlines inbound media into the webhook (up to its inline cap).
    // Caching those bytes now makes the first view instant; larger or omitted
    // blobs are warmed through the gateway in the background instead.
    if (MEDIA_TYPES.has(eventType)) {
        if (event.mediaBase64) {
            try {
                const bytes = Buffer.from(String(event.mediaBase64).replace(/\s+/g, ''), 'base64');
                if (bytes.length > 0 && bytes.length <= 8 * 1024 * 1024) {
                    storeCachedMedia(id, bytes, event.mediaMime || event.mimetype || 'application/octet-stream');
                }
            }
            catch {
                /* cache is best effort */
            }
        }
        else if (!opts.silent && accountRow(accountId)?.provider === 'openwa') {
            scheduleMediaWarm(id);
        }
    }
    if (!opts.silent) {
        const conversationSnapshot = conversationDto(conv.id);
        broadcast({
            type: 'message.new',
            conversationId: conv.id,
            accountId: conv.account_id,
            contactName: contactNotificationName(conversationSnapshot?.contact, Boolean(conversationSnapshot?.isGroup)),
            isGroup: Boolean(conv.is_group),
            muted: Boolean(conversationSnapshot?.muted),
            message: messageDto(row),
        });
        broadcast({ type: 'conversation.updated', conversation: conversationSnapshot });
    }
    if (!opts.silent &&
        direction === 'in' &&
        opts.translate !== false &&
        isTranslatable(event.text, eventType) &&
        getSetting('auto_translate_inbound', '1') === '1' &&
        conv.target_lang) {
        const request = beginMessageTranslation(id, JSON.stringify([eventType, event.text, conv.target_lang]), { priority: 'background' });
        void translateText({ text: event.text, target: conv.target_lang, priority: 'background' })
            .then((result) => {
            if (messageTranslationRequests.get(id) !== request)
                return;
            const write = db.prepare("UPDATE messages SET translation = ?, translated_lang = ? WHERE id = ? AND text = ? AND type = 'text'").run(result.text, result.target, id, event.text);
            if (!write.changes)
                return;
            const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
            broadcast({ type: 'message.updated', conversationId: conv.id, message: messageDto(updated) });
            broadcast({ type: 'conversation.updated', conversation: conversationDto(conv.id) });
        })
            .catch((error) => {
            broadcast({ type: 'translate.error', conversationId: conv.id, messageId: id, error: error?.message ?? String(error) });
        })
            .finally(() => finishMessageTranslation(id, request));
    }
    if (!opts.silent && !existed && !deletion && accountRow(accountId)?.provider === 'openwa') {
        scheduleAutoSync(conv.id);
    }
    if (!opts.silent &&
        direction === 'in' &&
        /audio|voice/i.test(eventType) &&
        // Choosing an ASR config is the opt-in; the inbound-translation toggle is
        // unrelated and used to silently disable transcription for everyone.
        getSetting('asr_config_id', '')) {
        setTimeout(() => {
            void transcribeMessage(id, { priority: 'background' }).catch(() => { });
        }, 3000);
    }
    return messageDto(row);
}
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
function storedMessageEvent(m, waChatId, isGroup) {
    const quoted = parseQuotedMessage(m);
    return {
        ...parseMessageContent(m), waChatId, isGroup,
        fromMe: Boolean(m?.fromMe ?? m?.direction === 'outgoing'),
        timestamp: messageTimeMs(m),
        waMessageId: m?.waMessageId ? String(m.waMessageId) : m?.id ? String(m.id) : undefined,
        senderName: m?.pushName ?? m?.chatName ?? undefined,
        senderId: m?.author ?? m?.participant ?? m?.key?.participant ?? undefined,
        senderPhone: m?.senderPhone ?? undefined,
        mentions: Array.isArray(m?.mentionedIds) ? m.mentionedIds.map(String) : undefined,
        revoked: Boolean(m?.revoked ?? m?.isRevoked),
        forwarded: Boolean(m?.isForwarded ?? Number(m?.forwardingScore ?? 0) > 0),
        replyToWaId: quoted?.waMessageId,
        replyToText: quoted?.text,
    };
}
function messageTimeMs(m) {
    return (toMillis(m?.timestamp) ??
        toMillis(m?.createdAt) ??
        toMillis(m?.time) ??
        toMillis(m?.meta?.timestamp) ??
        toMillis(m?.metadata?.timestamp));
}
/** Detects the real content type from magic bytes when the gateway only says
 * "application/octet-stream" — this is what turned PDFs into ".bin" downloads. */
function sniffContentType(bytes, current) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (buf.length < 12)
        return current || 'application/octet-stream';
    const head = buf.subarray(0, 12);
    const magic = (() => {
        if (head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46)
            return 'application/pdf';
        if (head[0] === 0x50 && head[1] === 0x4b && (head[2] === 3 || head[2] === 5 || head[2] === 7))
            return 'application/zip';
        if (head[0] === 0x52 && head[1] === 0x61 && head[2] === 0x72 && head[3] === 0x21)
            return 'application/x-rar-compressed';
        if (head[0] === 0x37 && head[1] === 0x7a && head[2] === 0xbc && head[3] === 0xaf)
            return 'application/x-7z-compressed';
        if (head[0] === 0x1f && head[1] === 0x8b)
            return 'application/gzip';
        if (head[0] === 0x89 && head[1] === 0x50)
            return 'image/png';
        if (head[0] === 0xff && head[1] === 0xd8)
            return 'image/jpeg';
        if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46)
            return 'image/gif';
        if (head[0] === 0x42 && head[1] === 0x4d)
            return 'image/bmp';
        if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
            // WebM carries both; an audio-only recording must not become a file card.
            return /^audio\//i.test(current) ? current : 'video/webm';
        }
        if (head.toString('ascii', 4, 8) === 'ftyp') {
            // .m4a and an MP4 video share the same container; keep an explicit audio
            // content type instead of turning a voice note into a video element.
            if (/^audio\//i.test(current))
                return current;
            return head.toString('ascii', 8, 12).startsWith('M4A') ? 'audio/mp4' : 'video/mp4';
        }
        if (head.toString('ascii', 0, 4) === 'OggS')
            return 'audio/ogg';
        if (head.toString('ascii', 0, 5) === '<?xml' || head.toString('ascii', 0, 5) === '<!xml')
            return 'text/xml';
        if (head[0] === 0xd0 && head[1] === 0xcf)
            return 'application/msword';
        if (head.toString('utf8', 0, 5) === '{\\rtf' || head.toString('ascii', 0, 5) === '{\\rtf')
            return 'application/rtf';
        return '';
    })();
    // Trust real bytes over OpenWA's content-type: it sometimes labels an XLSX or
    // ZIP as audio/ogg, which made the UI render a document as an audio player.
    return magic || current || 'application/octet-stream';
}
function placeholderForType(type) {
    const t = String(type ?? '').toLowerCase();
    if (!t || t === 'text')
        return '';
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
    return `[${t}]`;
}
const syncJobs = new Map();
const syncPromises = new Map();
function cancelDeletedSync(conversationId) {
    const job = syncJobs.get(conversationId);
    if (job?.status === 'running') {
        job.status = 'cancelled';
        job.finishedAt = Date.now();
    }
    syncJobs.delete(conversationId);
    syncPromises.delete(conversationId);
}
/** Periodic housekeeping: expire translate cache rows and prune cache
 * directories / in-memory maps that would otherwise grow without bound. */
/** Writes one administrative action to the audit log. Never throws. */
export function recordAudit(action, opts = {}) {
    try {
        getDb()
            .prepare('INSERT INTO audit_log (at, actor, role, account_id, action, target, detail) VALUES (?,?,?,?,?,?,?)')
            .run(Date.now(), String(opts.actor ?? '').slice(0, 200), String(opts.role ?? '').slice(0, 20), String(opts.accountId ?? '').slice(0, 100), String(action ?? '').slice(0, 100), String(opts.target ?? '').slice(0, 200), opts.detail === undefined ? null : JSON.stringify(opts.detail).slice(0, 2000));
    }
    catch {
        /* auditing must never break the operation it records */
    }
}
/** Newest audit rows first; admin-only route. */
export function listAuditLog(limit = 200) {
    const cap = Math.min(Math.max(Math.trunc(Number(limit) || 200), 1), 1000);
    return getDb()
        .prepare('SELECT id, at, actor, role, account_id, action, target, detail FROM audit_log ORDER BY id DESC LIMIT ?')
        .all(cap).map((row) => ({
        id: row.id,
        at: row.at,
        actor: row.actor ?? '',
        role: row.role ?? '',
        accountId: row.account_id ?? '',
        action: row.action,
        target: row.target ?? '',
        detail: row.detail ? (() => { try {
            return JSON.parse(row.detail);
        }
        catch {
            return row.detail;
        } })() : null,
    }));
}
export function runMaintenance() {
    try {
        const db = getDb();
        const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
        db.prepare('DELETE FROM translate_cache WHERE created_at < ?').run(cutoff);
    }
    catch {
        /* best effort */
    }
    try {
        // Only prune cached media whose message row is gone. The 7-day sweep used to
        // delete every cached file, including the copy we keep for media we sent
        // ("outgoing media must load instantly even if OpenWA cannot serve it
        // later") — so a chat older than a week lost its pictures permanently.
        const dir = path.join(config.dataDir, 'media-cache');
        if (existsSync(dir)) {
            const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
            const lookup = getDb();
            const exists = lookup.prepare('SELECT 1 AS hit FROM messages WHERE id = ?');
            for (const file of readdirSync(dir)) {
                if (!file.endsWith('.bin'))
                    continue;
                const full = path.join(dir, file);
                try {
                    if (statSync(full).mtimeMs >= cutoff)
                        continue;
                    const id = file.replace(/\.bin$/, '');
                    if (exists.get(id))
                        continue;
                    unlinkSync(full);
                    try {
                        unlinkSync(path.join(dir, `${id}.json`));
                    }
                    catch {
                        /* meta may be missing */
                    }
                }
                catch {
                    /* skip */
                }
            }
            // Keep the media cache aligned with the N most recently active chats
            // (plus archived backups and our own outbound copies). Without this the
            // cache of an old chat lives until the global size cap evicts it by age;
            // the database itself stays small because only the file cache is pruned.
            // By default keep all inbound media cached (bounded only by the 4 GiB
            // total cap below). The old 500-chat window silently deleted older chats'
            // media after maintenance, so opening them re-downloaded every file.
            // Set RECENT_CHAT_CACHE_LIMIT to a positive number to opt back in.
            const rawRecentLimit = Number(process.env.RECENT_CHAT_CACHE_LIMIT);
            const recentLimit = Number.isFinite(rawRecentLimit) && rawRecentLimit > 0 ? Math.trunc(rawRecentLimit) : 0;
            if (recentLimit > 0) {
                const recent = new Set(lookup
                    .prepare('SELECT id FROM conversations ORDER BY COALESCE(last_message_at, 0) DESC LIMIT ?')
                    .all(recentLimit).map((entry) => entry.id));
                for (const entry of lookup
                    .prepare('SELECT c.id FROM conversations c JOIN accounts a ON a.id = c.account_id WHERE a.archived = 1')
                    .all()) {
                    recent.add(entry.id);
                }
                const cacheInfo = lookup.prepare('SELECT conversation_id, direction FROM messages WHERE id = ?');
                let evictedByWindow = 0;
                for (const file of readdirSync(dir)) {
                    if (!file.endsWith('.bin'))
                        continue;
                    const id = file.replace(/\.bin$/, '');
                    const info = cacheInfo.get(id);
                    if (!info)
                        continue;
                    // Outbound media is the only copy of what we sent (the gateway often
                    // cannot serve it later), so it is never evicted by the chat window.
                    if (String(info.direction ?? '') === 'out')
                        continue;
                    if (recent.has(String(info.conversation_id ?? '')))
                        continue;
                    try {
                        unlinkSync(path.join(dir, file));
                        try {
                            unlinkSync(path.join(dir, `${id}.json`));
                        }
                        catch {
                            /* meta may be missing */
                        }
                        evictedByWindow += 1;
                    }
                    catch {
                        /* skip */
                    }
                }
                if (evictedByWindow > 0) {
                    console.info(`[maintenance] media-cache: evicted ${evictedByWindow} file(s) outside the ${recentLimit} most recent chats`);
                }
            }
            // Bound the cache by total size (LRU by mtime). The orphan sweep above
            // never shrinks a long-lived account, and media-cache grows with every
            // attachment; a full disk would take the whole CRM down. Files stay
            // re-downloadable, so evicting the oldest is safe.
            const maxBytes = Number(process.env.MEDIA_CACHE_MAX_BYTES) > 0 ? Number(process.env.MEDIA_CACHE_MAX_BYTES) : 4 * 1024 * 1024 * 1024;
            const cached = readdirSync(dir)
                .filter((file) => file.endsWith('.bin'))
                .map((file) => {
                const full = path.join(dir, file);
                try {
                    const stat = statSync(full);
                    return { full, size: stat.size, mtime: stat.mtimeMs, id: file.replace(/\.bin$/, '') };
                }
                catch {
                    return null;
                }
            })
                .filter((entry) => Boolean(entry));
            // Outbound media is our only copy, and archived accounts are read-only
            // backups: neither may be evicted by the global size cap.
            const protectedKeys = new Set();
            const protectedStmt = lookup.prepare(`SELECT 1 AS hit FROM messages m JOIN conversations c ON c.id = m.conversation_id
         JOIN accounts a ON a.id = c.account_id
         WHERE m.id = ? AND (m.direction = 'out' OR COALESCE(a.archived, 0) = 1)`);
            for (const entry of cached) {
                try {
                    if (protectedStmt.get(entry.id))
                        protectedKeys.add(entry.id);
                }
                catch {
                    /* if lookup fails, be conservative and keep the file */
                    protectedKeys.add(entry.id);
                }
            }
            let total = cached.reduce((sum, entry) => sum + entry.size, 0);
            if (total > maxBytes) {
                cached.sort((a, b) => a.mtime - b.mtime);
                for (const entry of cached) {
                    if (total <= maxBytes)
                        break;
                    if (protectedKeys.has(entry.id))
                        continue;
                    try {
                        unlinkSync(entry.full);
                        try {
                            unlinkSync(entry.full.replace(/\.bin$/, '.json'));
                        }
                        catch {
                            /* meta may be missing */
                        }
                        total -= entry.size;
                    }
                    catch {
                        /* skip */
                    }
                }
            }
        }
        // Bound inline preview cache too: remove previews of deleted messages and
        // keep the directory under a reasonable size cap by age.
        try {
            const previewDir = path.join(config.dataDir, 'media-preview');
            if (existsSync(previewDir)) {
                const lookupPreview = getDb();
                const hasMessage = lookupPreview.prepare('SELECT 1 AS hit FROM messages WHERE id = ?');
                const previewCutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
                for (const file of readdirSync(previewDir)) {
                    if (!file.endsWith('.jpg'))
                        continue;
                    const full = path.join(previewDir, file);
                    try {
                        const key = file.replace(/(\.tmp)?\.jpg$/, '');
                        if (statSync(full).mtimeMs >= previewCutoff && hasMessage.get(key))
                            continue;
                        unlinkSync(full);
                    }
                    catch {
                        /* skip */
                    }
                }
            }
        }
        catch {
            /* best effort */
        }
        // Bulk record retention (default: keep 90 days; BULK_RETENTION_DAYS=0 keeps forever).
        try {
            const rawDays = Number(process.env.BULK_RETENTION_DAYS);
            const days = Number.isFinite(rawDays) && rawDays >= 0 ? rawDays : 90;
            if (days > 0) {
                const cutoffTs = Date.now() - days * 24 * 60 * 60 * 1000;
                const dbBulk = getDb();
                dbBulk
                    .prepare("DELETE FROM bulk_record_items WHERE record_id IN (SELECT id FROM bulk_records WHERE status != 'running' AND started_at < ?)")
                    .run(cutoffTs);
                dbBulk.prepare("DELETE FROM bulk_records WHERE status != 'running' AND started_at < ?").run(cutoffTs);
            }
        }
        catch {
            /* best effort */
        }
        const avatars = path.join(config.dataDir, 'avatar-cache');
        if (existsSync(avatars)) {
            const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
            // `/api/avatar` keys its disk cache by host+path of the signed CDN URL.
            // Keep only pictures a contact still references, so removed contacts or
            // replaced pictures do not pile up; the age and count caps below remain
            // as a fallback when the contact table cannot be read or is empty.
            const liveKeys = new Set();
            try {
                const rows = getDb().prepare("SELECT avatar FROM contacts WHERE avatar LIKE 'http%'").all();
                for (const row of rows) {
                    try {
                        const u = new URL(row.avatar);
                        liveKeys.add(createHash('sha256').update(`${u.hostname}${u.pathname}`).digest('hex'));
                    }
                    catch {
                        /* not a URL: nothing cached under it */
                    }
                }
            }
            catch {
                /* best effort */
            }
            const entries = readdirSync(avatars)
                .filter((file) => file.endsWith('.bin'))
                .map((file) => {
                const full = path.join(avatars, file);
                try {
                    return { key: file.slice(0, -4), full, mtime: statSync(full).mtimeMs };
                }
                catch {
                    return null;
                }
            })
                .filter((f) => Boolean(f));
            const removeAvatar = (entry) => {
                try {
                    unlinkSync(entry.full);
                    unlinkSync(path.join(avatars, `${entry.key}.json`));
                }
                catch {
                    /* skip */
                }
            };
            const survivors = entries.filter((entry) => {
                if (liveKeys.size > 0 && !liveKeys.has(entry.key)) {
                    removeAvatar(entry);
                    return false;
                }
                if (entry.mtime < cutoff) {
                    removeAvatar(entry);
                    return false;
                }
                return true;
            });
            // Bound the directory by count as well: WhatsApp CDN URLs carry rotating
            // tokens, which means an endless supply of distinct cache keys.
            const MAX_AVATARS = 3000;
            if (survivors.length > MAX_AVATARS) {
                survivors
                    .sort((a, b) => a.mtime - b.mtime)
                    .slice(0, survivors.length - MAX_AVATARS)
                    .forEach(removeAvatar);
            }
        }
    }
    catch {
        /* best effort */
    }
    try {
        if (syncJobs.size > 400) {
            const drop = syncJobs.size - 300;
            let removed = 0;
            for (const [key, job] of [...syncJobs.entries()]) {
                if (job.status === 'running')
                    continue;
                syncJobs.delete(key);
                removed += 1;
                if (removed >= drop)
                    break;
            }
        }
    }
    catch {
        /* best effort */
    }
    try {
        // Keep the durable copy bounded too: finished runs older than a week.
        getDb().prepare('DELETE FROM sync_jobs WHERE updated_at < ?').run(Date.now() - 7 * 24 * 60 * 60 * 1000);
    }
    catch {
        /* best effort */
    }
    try {
        // Child rows whose parent is gone (SQLite FKs are not enforced here).
        const db = getDb();
        db.exec('DELETE FROM message_receipts WHERE message_id NOT IN (SELECT id FROM messages)');
        db.exec('DELETE FROM conversation_local_labels WHERE conversation_id NOT IN (SELECT id FROM conversations)');
        db.exec('DELETE FROM sync_jobs WHERE conversation_id NOT IN (SELECT id FROM conversations)');
    }
    catch {
        /* best effort */
    }
    try {
        // Sessions live 30 days. Deleting a row while its v2 token is still valid
        // would make authContext fall back to legacy admin access, so only rows
        // older than the token lifetime are removed.
        getDb().prepare('DELETE FROM auth_sessions WHERE created_at < ?').run(Date.now() - 31 * 24 * 60 * 60 * 1000);
    }
    catch {
        /* best effort */
    }
    try {
        // The audit trail is kept, but bounded: newest N rows win.
        const maxRows = Number(process.env.AUDIT_LOG_MAX_ROWS) > 0 ? Math.trunc(Number(process.env.AUDIT_LOG_MAX_ROWS)) : 20_000;
        const db = getDb();
        const highest = db.prepare('SELECT MAX(id) AS id FROM audit_log').get().id ?? 0;
        if (highest > maxRows)
            db.prepare('DELETE FROM audit_log WHERE id <= ?').run(highest - maxRows);
    }
    catch {
        /* best effort */
    }
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        void import('./openwa-media.js').then((m) => m.trimMediaCaches()).catch(() => { });
    }
    catch {
        /* best effort */
    }
    try {
        // 通讯录自动刷新：每 24 小时从 OpenWA 拉一次最新通讯录（每账号独立计时）。
        // 失败/未连接不记账（下个周期再试），成功后写入时间戳。
        const accounts = listAccounts().filter((a) => a.provider === 'openwa');
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        for (const account of accounts) {
            const key = `dirSyncAt:${account.id}`;
            const last = Number(getSetting(key, '0'));
            if (last > cutoff)
                continue;
            void refreshAccountDirectory(account.id)
                .then(() => {
                setSetting(key, String(Date.now()));
            })
                .catch(() => {
                /* 未连接/网关不可达：下个维护周期再试 */
            });
        }
    }
    catch {
        /* best effort */
    }
}
/** Runs maintenance now and every 6 hours. */
export function startMaintenance() {
    runMaintenance();
    setInterval(runMaintenance, 6 * 60 * 60 * 1000).unref?.();
}
const globalSyncJobs = new Map();
export function getGlobalSyncJob(accountId) {
    if (accountId)
        return globalSyncJobs.get(accountId) ?? null;
    let latest = null;
    for (const job of globalSyncJobs.values()) {
        if (!latest || job.startedAt > latest.startedAt)
            latest = job;
    }
    return latest;
}
/** Pulls the account's chat list so conversations that were never stored appear in the list. */
export async function discoverAccountChats(accountId, limit = 500) {
    const account = accountRow(accountId);
    if (!account || account.provider !== 'openwa')
        return { found: 0, created: 0, updated: 0 };
    const pa = toProviderAccount(account);
    const sessionId = String(pa.config.sessionId ?? '');
    if (!sessionId)
        return { found: 0, created: 0, updated: 0 };
    const { listChats, normalizeChatId } = await import('./providers/openwa.js');
    const chats = await listChats(pa, sessionId, Math.min(Math.max(limit, 1), 1000));
    const db = getDb();
    let created = 0;
    let updated = 0;
    for (const chat of chats) {
        const rawId = String(chat?.id ?? chat?.chatId ?? chat?.waChatId ?? '');
        if (!rawId || /@broadcast$/i.test(rawId) || /@newsletter$/i.test(rawId))
            continue;
        const isGroup = Boolean(chat?.isGroup ?? /@g\.us$/i.test(rawId));
        let waChatId = normalizeChatId(rawId);
        if (!isGroup)
            waChatId = canonicalChatId(accountId, waChatId);
        const rawName = String(chat?.name ?? chat?.formattedTitle ?? chat?.contact?.name ?? chat?.pushName ?? '').trim();
        const name = rawName || waChatId.replace(/@.*$/, '');
        if (historyDeletion(accountId, waChatId))
            continue;
        const existed = db
            .prepare('SELECT id FROM conversations WHERE account_id = ? AND wa_chat_id = ?')
            .get(accountId, waChatId);
        const conv = ensureConversation(accountId, waChatId, name, isGroup);
        if (!existed)
            created += 1;
        else
            updated += 1;
        const at = toMillis(chat?.timestamp) ?? toMillis(chat?.lastMessage?.timestamp) ?? 0;
        // Replace fabricated discovery times from older builds, while keeping any
        // newer message received locally during this request.
        if (at > 0) {
            db.prepare(`UPDATE conversations SET last_message_at = MAX(?, COALESCE(
        (SELECT MAX(created_at) FROM messages WHERE conversation_id = ?), 0)) WHERE id = ?`).run(at, conv.id, conv.id);
        }
        if (rawName && !/^[+\d\s()-]+$/.test(rawName)) {
            db.prepare('UPDATE contacts SET name = CASE WHEN is_my_contact = 1 THEN name ELSE ? END WHERE id = ?').run(rawName, conv.contact_id);
        }
    }
    return { found: chats.length, created, updated };
}
/** Chat id candidates for history reads; LID chats never probe a phone dialect. */
function historyChatCandidates(waChatId) {
    const digits = /@(?:c\.us|s\.whatsapp\.net)$/i.test(waChatId) ? waChatId.replace(/@.*$/, '') : '';
    return [
        waChatId,
        digits ? `${digits}@c.us` : '',
        digits ? `${digits}@s.whatsapp.net` : '',
    ].filter((v, i, arr) => v && arr.indexOf(v) === i);
}
/**
 * Incremental catch-up for a conversation whose full history walk already
 * finished. Pulls only the newest page (one gateway read, instead of walking
 * the whole history again) and ingests any missed messages quietly.
 */
async function syncCompletedConversationRecent(conversationId, limit = 100) {
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv)
        return 0;
    const account = accountRow(conv.account_id);
    if (!account || Number(account.archived) === 1 || account.provider !== 'openwa')
        return 0;
    const pa = toProviderAccount(account);
    const sessionId = String(pa.config.sessionId ?? '');
    if (!sessionId)
        return 0;
    const { listMessagesPage } = await import('./providers/openwa.js');
    let page = null;
    for (const candidate of historyChatCandidates(conv.wa_chat_id)) {
        const result = await listMessagesPage(pa, sessionId, candidate, limit, 0);
        if (result.messages.length > 0 || result.total > 0) {
            page = result;
            break;
        }
        page ??= result;
    }
    if (!page)
        return 0;
    // The conversation may have been removed while the gateway read was in flight.
    if (!db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(conversationId))
        return 0;
    let inserted = 0;
    for (const m of page.messages) {
        const event = storedMessageEvent(m, conv.wa_chat_id, Boolean(conv.is_group));
        if (!event.text)
            continue;
        const result = ingest(conv.account_id, event, { silent: true, translate: false, history: true });
        if (result)
            inserted += 1;
    }
    db.prepare('UPDATE conversations SET last_synced_at = ? WHERE id = ?').run(Date.now(), conversationId);
    if (inserted > 0) {
        broadcast({ type: 'history.synced', accountId: conv.account_id, conversationId, messages: inserted });
    }
    return inserted;
}
/**
 * Manual account sync job: discovers chats, walks every unfinished history,
 * pulls a lightweight delta for already-complete chats, then refreshes the
 * directory and dedupes. Runs in the background with per-chat progress and
 * failure counts; each conversation only runs one job at a time.
 */
export function startGlobalSync(accountId) {
    const targetAccount = String(accountId ?? '').trim();
    const existing = globalSyncJobs.get(targetAccount);
    if (existing?.running)
        return existing;
    const account = listAccounts().find((a) => a.provider === 'openwa' && a.id === targetAccount);
    if (!account) {
        throw Object.assign(new Error('请指定要同步的 OpenWA 账号'), { code: 'BAD_REQUEST' });
    }
    const db = getDb();
    const job = {
        running: true,
        accountId: account.id,
        accountName: account.name,
        total: 0,
        completed: 0,
        failed: 0,
        messages: 0,
        currentConversationId: null,
        currentName: null,
        startedAt: Date.now(),
        finishedAt: null,
    };
    globalSyncJobs.set(account.id, job);
    broadcast({ type: 'sync.all', accountId: account.id, job });
    void (async () => {
        try {
            // Discover chats first: the account may have hundreds of chats while only
            // a few dozen conversations were created previously. This is what makes
            // them appear in the list.
            const limit = Number(getSetting('chat_sync_limit', '500')) || 500;
            job.currentName = `正在获取对话列表：${account.name}`;
            broadcast({ type: 'sync.all', accountId: job.accountId, job });
            try {
                await discoverAccountChats(account.id, limit);
            }
            catch (e) {
                job.lastError = `获取对话列表失败：${e?.message ?? e}`;
            }
            const targets = db
                .prepare(`SELECT c.id, c.account_id, c.sync_status, ct.name AS contact_name
           FROM conversations c JOIN contacts ct ON ct.id = c.contact_id
           WHERE c.account_id = ?`)
                .all(account.id);
            job.total = targets.length;
            job.currentName = null;
            broadcast({ type: 'sync.all', accountId: job.accountId, job });
            for (const row of targets) {
                job.currentConversationId = row.id;
                job.currentName = row.contact_name;
                broadcast({ type: 'sync.all', accountId: job.accountId, job });
                try {
                    if (row.sync_status === 'complete') {
                        // Completed chats: pull only the newest page so missed messages are
                        // caught up without re-walking the whole history, then refresh the
                        // contact/avatar metadata as before.
                        job.messages += await syncCompletedConversationRecent(row.id);
                        await refreshConversationContact(row.id);
                    }
                    else {
                        const sub = await startFullConversationSync(row.id);
                        const promise = syncPromises.get(row.id);
                        if (promise)
                            await promise;
                        if (sub.status === 'error') {
                            job.failed += 1;
                            job.lastError = sub.error || job.lastError;
                        }
                        else if (sub.status === 'done') {
                            job.messages += sub.inserted;
                        }
                    }
                }
                catch (e) {
                    // Keep going: one bad chat must not stop the rest, but report it.
                    job.failed += 1;
                    job.lastError = e?.message ?? String(e);
                }
                job.completed += 1;
                broadcast({ type: 'sync.all', accountId: job.accountId, job });
            }
            try {
                await refreshAccountDirectory(account.id);
                job.deduped = (job.deduped ?? 0) + (await dedupeAccountConversations(account.id));
            }
            catch (e) {
                if (!job.lastError)
                    job.lastError = e?.message ?? String(e);
            }
        }
        catch (e) {
            job.lastError = e?.message ?? String(e);
        }
        finally {
            job.running = false;
            job.finishedAt = Date.now();
            job.currentConversationId = null;
            job.currentName = null;
            broadcast({ type: 'sync.all', accountId: job.accountId, job });
        }
    })();
    return job;
}
export function getSyncJob(conversationId) {
    return syncJobs.get(conversationId) ?? null;
}
export function listSyncJobs() {
    return Array.from(syncJobs.values());
}
function updateSyncJob(job) {
    if (!getDb().prepare('SELECT 1 FROM conversations WHERE id = ?').get(job.conversationId))
        return;
    syncJobs.set(job.conversationId, job);
    persistSyncJob(job);
    broadcast({ type: 'sync.progress', job });
}
/**
 * Sync progress used to live only in a process-local Map, so a restart lost it:
 * the UI showed "not synced" for work that had actually finished, and a
 * half-finished run left no trace. Mirror each update into SQLite.
 */
function persistSyncJob(job) {
    try {
        getDb()
            .prepare('INSERT INTO sync_jobs (conversation_id, payload, updated_at) VALUES (?,?,?) ON CONFLICT(conversation_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at')
            .run(job.conversationId, JSON.stringify(job), Date.now());
    }
    catch {
        /* durability is best effort */
    }
}
/** Reloads persisted sync state at boot; an interrupted run becomes an error. */
export function restoreSyncJobs() {
    try {
        const rows = getDb().prepare('SELECT payload FROM sync_jobs').all();
        for (const row of rows) {
            try {
                const job = JSON.parse(row.payload);
                if (!job?.conversationId)
                    continue;
                if (!getDb().prepare('SELECT 1 FROM conversations WHERE id = ?').get(job.conversationId)) {
                    getDb().prepare('DELETE FROM sync_jobs WHERE conversation_id = ?').run(job.conversationId);
                    continue;
                }
                if (job.status === 'running') {
                    job.status = 'error';
                    job.error = '服务重启，同步已中断，请重新同步';
                    job.finishedAt = Date.now();
                    persistSyncJob(job);
                }
                syncJobs.set(job.conversationId, job);
            }
            catch {
                /* skip a corrupt row */
            }
        }
        // The conversation summary carries its own sync_status; a run interrupted by
        // a restart used to leave that row at "running" forever, so 设置 → 同步
        // showed "同步中 x/y" permanently and the sync button stayed disabled.
        try {
            getDb().prepare("UPDATE conversations SET sync_status = 'error' WHERE sync_status = 'running'").run();
        }
        catch {
            /* best effort */
        }
    }
    catch {
        /* the table may not exist yet on a brand-new database */
    }
}
/**
 * Fails sync jobs that have been "running" far longer than any real history
 * walk (a gateway read that never settles used to pin the banner forever).
 */
const SYNC_STUCK_MS = 15 * 60_000;
export function reapStuckSyncJobs() {
    const now = Date.now();
    for (const job of syncJobs.values()) {
        if (job.status !== 'running')
            continue;
        if (now - job.startedAt < SYNC_STUCK_MS)
            continue;
        job.status = 'error';
        job.error = '同步超时（网关长时间无响应），请重新同步';
        job.finishedAt = now;
        updateSyncJob(job);
        try {
            getDb().prepare("UPDATE conversations SET sync_status = 'error' WHERE id = ? AND sync_status = 'running'").run(job.conversationId);
        }
        catch {
            /* best effort */
        }
        broadcast({ type: 'sync.progress', job });
    }
}
/** Starts (or returns) a full history sync for one conversation. */
export async function startFullConversationSync(conversationId) {
    const existing = syncJobs.get(conversationId);
    if (existing?.status === 'running')
        return existing;
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv)
        throw new Error('会话不存在');
    const account = accountRow(conv.account_id);
    if (!account || account.provider !== 'openwa')
        throw new Error('仅 OpenWA 账号支持同步历史');
    const sessionId = String(toProviderAccount(account).config.sessionId ?? '');
    if (!sessionId)
        throw new Error('账号尚未连接（缺少 sessionId）');
    const job = {
        conversationId,
        status: 'running',
        total: 0,
        fetched: 0,
        inserted: 0,
        startedAt: Date.now(),
    };
    syncJobs.set(conversationId, job);
    db.prepare('UPDATE conversations SET sync_status = ?, sync_total = 0, sync_fetched = 0 WHERE id = ?').run('running', conversationId);
    updateSyncJob(job);
    const run = runFullConversationSync(conv, job)
        .catch((e) => {
        if (syncJobs.get(conversationId) !== job)
            return;
        job.status = 'error';
        job.error = e?.message ?? String(e);
        job.finishedAt = Date.now();
        getDb().prepare('UPDATE conversations SET sync_status = ? WHERE id = ?').run('error', conversationId);
        updateSyncJob(job);
    })
        .finally(() => {
        syncPromises.delete(conversationId);
    });
    syncPromises.set(conversationId, run);
    return job;
}
async function runFullConversationSync(conv, job) {
    const db = getDb();
    const active = () => syncJobs.get(conv.id) === job && Boolean(db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(conv.id));
    // Losing the job slot (evicted, replaced, conversation deleted) must not
    // leave `sync_status = 'running'` behind: that is the "同步中" that never
    // ended, with the retry button disabled.
    const abandon = () => {
        try {
            db.prepare("UPDATE conversations SET sync_status = 'error' WHERE id = ? AND sync_status = 'running'").run(conv.id);
        }
        catch {
            /* best effort */
        }
        if (syncJobs.get(conv.id) === job && job.status === 'running') {
            job.status = 'error';
            job.error = '同步被新的任务或重启取代';
            job.finishedAt = Date.now();
        }
    };
    const account = accountRow(conv.account_id);
    const pa = toProviderAccount(account);
    const sessionId = String(pa.config.sessionId ?? '');
    const { listMessagesPage } = await import('./providers/openwa.js');
    if (!active()) {
        abandon();
        return;
    }
    // Privacy/group ids are not phone numbers. Only try the equivalent phone
    // dialect for a chat that is already a phone JID.
    const digits = /@(?:c\.us|s\.whatsapp\.net)$/i.test(conv.wa_chat_id) ? conv.wa_chat_id.replace(/@.*$/, '') : '';
    const candidates = [
        conv.wa_chat_id,
        digits ? `${digits}@c.us` : '',
        digits ? `${digits}@s.whatsapp.net` : '',
    ].filter((v, i, arr) => v && arr.indexOf(v) === i);
    // Find the chat id that actually holds messages (phone vs @lid dialect).
    let chatId = candidates[0];
    let total = 0;
    let initialPage = null;
    for (const candidate of candidates) {
        const page = await listMessagesPage(pa, sessionId, candidate, 100, 0);
        if (!active()) {
            abandon();
            return;
        }
        initialPage = page;
        chatId = candidate;
        total = page.total;
        if (page.messages.length > 0 || page.total > 0) {
            break;
        }
    }
    job.total = total;
    db.prepare('UPDATE conversations SET sync_total = ? WHERE id = ?').run(total, conv.id);
    updateSyncJob(job);
    let offset = 0;
    let cursor = '';
    const seen = new Set();
    let first = true;
    while (first || cursor || offset < total) {
        first = false;
        if (!active()) {
            abandon();
            return;
        }
        const page = initialPage ?? await listMessagesPage(pa, sessionId, chatId, 100, cursor ? 0 : offset, cursor);
        initialPage = null;
        if (!active()) {
            abandon();
            return;
        }
        if (page.messages.length === 0)
            break;
        let fresh = 0;
        for (const m of page.messages) {
            const key = String(m?.waMessageId ?? m?.id ?? '');
            if (key && seen.has(key))
                continue;
            if (key) {
                seen.add(key);
                fresh += 1;
            }
            const event = storedMessageEvent(m, conv.wa_chat_id, Boolean(conv.is_group));
            if (!event.text)
                continue;
            const result = ingest(conv.account_id, event, { silent: true, translate: false, history: true });
            if (result)
                job.inserted += 1;
        }
        // Guard against a gateway that ignores the cursor and returns the same page
        // again: without this the walk would spin forever and hammer the rate limit.
        if (cursor && fresh === 0)
            break;
        offset += page.messages.length;
        // Continue from the last row of this page; fall back to plain offset paging
        // if the gateway does not hand back usable row ids.
        const lastRowId = String(page.messages[page.messages.length - 1]?.id ?? '');
        cursor = lastRowId && lastRowId !== cursor ? lastRowId : '';
        job.fetched = offset;
        if (total === 0)
            total = offset;
        db.prepare('UPDATE conversations SET sync_fetched = ? WHERE id = ?').run(offset, conv.id);
        updateSyncJob(job);
        if (offset > 10000)
            break;
    }
    if (!active()) {
        abandon();
        return;
    }
    // Refresh name / push name / avatar / number; for groups this also refreshes the picture.
    try {
        await refreshConversationContact(conv.id);
    }
    catch {
        /* best effort */
    }
    if (!active()) {
        abandon();
        return;
    }
    job.status = 'done';
    job.finishedAt = Date.now();
    db.prepare('UPDATE conversations SET sync_status = ?, sync_total = ?, sync_fetched = ?, last_synced_at = ? WHERE id = ?').run('complete', Math.max(total, job.fetched), job.fetched, Date.now(), conv.id);
    updateSyncJob(job);
    broadcast({ type: 'history.synced', accountId: conv.account_id, conversationId: conv.id, messages: job.inserted });
}
/** Sends media (image/document/audio/video) and stores the outgoing message. */
export async function sendMediaMessage(accountId, conversationId, file) {
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ? AND account_id = ?').get(conversationId, accountId);
    if (!conv)
        throw new Error('会话不存在');
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const provider = await providerFor(toProviderAccount(account));
    if (!provider.sendMedia)
        throw new Error('该账号类型不支持发送媒体');
    const kind = file.mimetype.startsWith('image/')
        ? 'image'
        : file.mimetype.startsWith('video/')
            ? 'video'
            : file.mimetype.startsWith('audio/')
                ? 'audio'
                : 'document';
    const quotedWaId = String(file.replyToWaId ?? '').trim();
    // A microphone recording from the browser is WebM/Opus (or MP4 on Safari).
    // Android WebView sometimes CLAIMS audio/ogg while handing us WebM bytes, so
    // the browser's mimetype is never trusted: WhatsApp only renders a voice note
    // for real Ogg/Opus, and a WebM payload labelled audio/ogg arrives as an
    // unplayable/blank bubble on the other side. Sniff the bytes and always use
    // the gateway transcoder for voice when it is available.
    let sendBuffer = file.buffer;
    let sendMime = file.mimetype;
    let sendName = file.filename;
    let voiceNote = false;
    if (kind === 'audio' && file.voice) {
        const headBytes = file.buffer.subarray(0, 400);
        const isOgg = headBytes.toString('ascii', 0, 4) === 'OggS';
        const oggOpus = isOgg && headBytes.includes('OpusHead');
        const sniffed = sniffContentType(file.buffer, file.mimetype);
        const actualAudio = /^audio\//i.test(sniffed) || sniffed === 'video/webm' || sniffed === 'video/mp4';
        // WhatsApp's own voice notes are 16 kHz mono Ogg/Opus with the OpusTags
        // vendor set to "WhatsApp". Gateway ffmpeg output (48 kHz, vendor Lavf)
        // and browser encoders (44.1 kHz, RecorderJS) are rejected by clients even
        // though desktop players accept them — normalise locally when ffmpeg is
        // present, then fall back to the gateway transcoder, then to the original.
        const localVoice = await normalizeVoiceForWhatsApp(file.buffer).catch(() => null);
        if (localVoice && localVoice.length > 0) {
            sendBuffer = localVoice;
            sendMime = 'audio/ogg; codecs=opus';
            sendName = 'voice.ogg';
            voiceNote = true;
        }
        if (!voiceNote && account.provider === 'openwa' && provider.convertVoice) {
            const pa = toProviderAccount(account);
            const sessionId = String(pa.config.sessionId ?? '');
            if (sessionId) {
                const converted = await provider.convertVoice(pa, file.buffer.toString('base64')).catch(() => null);
                const bytes = converted?.base64 ? Buffer.from(converted.base64, 'base64') : Buffer.alloc(0);
                if (bytes.length > 0) {
                    sendBuffer = bytes;
                    sendMime = converted?.mimetype || 'audio/ogg; codecs=opus';
                    sendName = 'voice.ogg';
                    voiceNote = /^audio\/(ogg|opus)\b/i.test(sendMime);
                }
            }
        }
        if (!voiceNote && oggOpus) {
            // Converter unavailable but the browser already produced real Ogg/Opus.
            sendMime = 'audio/ogg';
            sendName = file.filename && /\.ogg$/i.test(file.filename) ? file.filename : 'voice.ogg';
            voiceNote = true;
        }
        if (!voiceNote) {
            // No converter (or it refused): send the real container as a plain audio
            // file — deliverable and playable everywhere — and only claim a voice
            // note when the bytes genuinely are Ogg.
            const head = sendBuffer.subarray(0, 12);
            const actual = head.toString('ascii', 0, 4) === 'OggS'
                ? 'audio/ogg'
                : head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3
                    ? 'audio/webm'
                    : head.toString('ascii', 4, 8) === 'ftyp'
                        ? 'audio/mp4'
                        : sniffContentType(sendBuffer, file.mimetype);
            const mime = actual === 'video/webm' ? 'audio/webm'
                : actual === 'video/mp4' ? 'audio/mp4'
                    : actual.startsWith('audio/') ? actual
                        : file.mimetype;
            if (actualAudio || actual.startsWith('audio/'))
                sendMime = mime;
            const ext = /ogg|opus/i.test(sendMime) ? 'ogg'
                : /webm/i.test(sendMime) ? 'webm'
                    : /mp4|m4a|aac/i.test(sendMime) ? 'm4a'
                        : /mpeg|mp3/i.test(sendMime) ? 'mp3'
                            : 'webm';
            const originalName = String(file.filename ?? '').trim();
            if (originalName && new RegExp('\\.' + ext + '$', 'i').test(originalName))
                sendName = originalName;
            else if (originalName)
                sendName = originalName.replace(/\.[A-Za-z0-9]{1,8}$/, '') + '.' + ext;
            else
                sendName = 'voice-' + Date.now() + '.' + ext;
            voiceNote = /^audio\/(ogg|opus)\b/i.test(sendMime) && isOgg && headBytes.includes('OpusHead');
        }
        if (voiceNote) {
            // OpenWA forwards this mimetype verbatim; WhatsApp needs the codec
            // parameter for ptt, otherwise the message is accepted but unusable.
            sendMime = 'audio/ogg; codecs=opus';
            if (!sendName || !/\.ogg$/i.test(sendName))
                sendName = 'voice.ogg';
        }
    }
    const sent = await provider.sendMedia(toProviderAccount(account), conv.wa_chat_id, {
        kind,
        base64: sendBuffer.toString('base64'),
        mimetype: sendMime,
        filename: sendName,
        caption: file.caption,
        quotedMessageId: quotedWaId || undefined,
        ...(kind === 'audio' ? { ptt: file.voice ? voiceNote : false } : {}),
    }, file.clientId);
    const id = uid('m');
    const at = Date.now();
    // Voice notes carry no caption: use the "[语音]" placeholder so the bubble
    // renders only the player (the old plain "语音" showed as a caption line).
    const text = file.caption || (kind === 'audio' && file.voice ? placeholderForType(kind) : sendName) || placeholderForType(kind);
    db.prepare('INSERT OR IGNORE INTO messages (id, conversation_id, account_id, wa_message_id, wa_chat_id, direction, type, text, translation, translated_lang, sender_name, sender_id, sender_phone, mentions_json, status, created_at, raw, filename, mimetype) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, conv.id, accountId, sent.id ?? null, conv.wa_chat_id, 'out', kind, text, null, null, null, null, null, null, 'sent', at, null, sendName ?? null, sendMime ?? null);
    // The send webhook may have stored the row first (INSERT OR IGNORE then did
    // nothing). Return that row instead of a null one — the old code crashed with
    // a 500 on a message that had actually been delivered.
    const stored = sent.id ? findMessageRow(accountId, sent.id, conv.id) : undefined;
    let row = (stored
        ? db.prepare('SELECT * FROM messages WHERE id = ?').get(stored.id)
        : db.prepare('SELECT * FROM messages WHERE id = ?').get(id));
    if (!row)
        row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
    if (!row)
        throw new Error('消息已发送，但本地记录写入失败');
    // The bytes we just uploaded are the only copy we are sure of: OpenWA often
    // refuses to re-serve media for a message it has just accepted (and CDN links
    // expire), so opening our own sent file used to end in 404. Keeping the upload
    // on disk makes every later click a local read.
    storeCachedMedia(row.id, sendBuffer, sendMime);
    if (quotedWaId) {
        let quotedText = '';
        try {
            const quoted = db
                .prepare('SELECT text, translation FROM messages WHERE conversation_id = ? AND wa_message_id = ? ORDER BY created_at DESC LIMIT 1')
                .get(conv.id, quotedWaId);
            quotedText = String(quoted?.translation || quoted?.text || '').slice(0, 200);
        }
        catch {
            /* preview is best effort */
        }
        db.prepare('UPDATE messages SET reply_to_wa_id = COALESCE(reply_to_wa_id, ?), reply_to_text = COALESCE(reply_to_text, ?) WHERE id = ?').run(quotedWaId, quotedText || null, row.id);
        row = db.prepare('SELECT * FROM messages WHERE id = ?').get(row.id);
    }
    // The webhook row can carry OpenWA's wrong classification (an XLSX arriving as
    // "voice"). We know what we sent, so normalise it back before it is shown.
    if (row.type !== kind ||
        (sendName && row.filename !== sendName) ||
        (sendMime && row.mimetype !== sendMime)) {
        db.prepare('UPDATE messages SET type = ?, text = ?, filename = COALESCE(?, filename), mimetype = COALESCE(?, mimetype) WHERE id = ?').run(kind, text, sendName ?? null, sendMime ?? null, row.id);
        row = db.prepare('SELECT * FROM messages WHERE id = ?').get(row.id);
    }
    // Keep our own copy: outgoing media must load instantly even if OpenWA cannot
    // serve it later. Key it by the row that actually exists, so a webhook-first
    // row still finds the cached bytes.
    try {
        storeCachedMedia(row.id, sendBuffer, sendMime || 'application/octet-stream');
        if (row.id !== id) {
            // The optimistic row id may have been referenced by the client briefly.
            const stale = mediaCachePaths(id);
            try {
                unlinkSync(stale.bin);
            }
            catch { /* nothing cached under the temporary id */ }
            try {
                unlinkSync(stale.meta);
            }
            catch { /* nothing cached under the temporary id */ }
        }
    }
    catch {
        /* cache is best effort */
    }
    db.prepare('UPDATE conversations SET last_message_at = MAX(last_message_at, ?) WHERE id = ?').run(at, conv.id);
    const conversationSnapshot = conversationDto(conv.id);
    broadcast({
        type: 'message.new',
        conversationId: conv.id,
        accountId: conv.account_id,
        contactName: contactNotificationName(conversationSnapshot?.contact, Boolean(conversationSnapshot?.isGroup)),
        isGroup: Boolean(conv.is_group),
        muted: Boolean(conversationSnapshot?.muted),
        clientRef: file.clientId ?? null,
        message: messageDto(row),
    });
    broadcast({ type: 'conversation.updated', conversation: conversationSnapshot });
    return { ...messageDto(row), voiceNote };
}
/** Parses messages.reactions_json into { senderId: emoji }. */
export function parseReactionsJson(raw) {
    if (!raw)
        return {};
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return {};
        const out = {};
        for (const [key, value] of Object.entries(parsed)) {
            const emoji = String(value ?? '').trim();
            if (emoji)
                out[String(key)] = emoji;
        }
        return out;
    }
    catch {
        return {};
    }
}
/** Distinct emoji summary stored in messages.reaction for old readers. */
export function reactionSummary(map) {
    const distinct = Array.from(new Set(Object.values(map).filter(Boolean)));
    return distinct.length > 0 ? distinct.join('') : null;
}
/** Adds/removes a reaction on one message */
export async function reactToMessage(messageId, emoji) {
    const db = getDb();
    const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    if (!m)
        throw new Error('消息不存在');
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(m.conversation_id);
    const account = accountRow(m.account_id);
    if (!account)
        throw new Error('账号不存在');
    const provider = await providerFor(toProviderAccount(account));
    if (!provider.react)
        throw new Error('该账号类型不支持表情回应');
    if (!m.wa_message_id)
        throw new Error('这条消息缺少 WhatsApp ID，无法回应');
    await provider.react(toProviderAccount(account), conv.wa_chat_id, m.wa_message_id, emoji);
    // Re-read AFTER the gateway round-trip and merge inside one immediate
    // transaction: a message.reaction webhook (another sender reacting while our
    // request was in flight) must not be overwritten by the stale row read above.
    db.exec('BEGIN IMMEDIATE');
    try {
        const fresh = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
        if (!fresh)
            throw new Error('消息不存在');
        // Keep other people's reactions: own entry lives under the key 'me'.
        const map = parseReactionsJson(fresh.reactions_json);
        if (Object.keys(map).length === 0 && fresh.reaction)
            map.legacy = String(fresh.reaction);
        if (emoji)
            map.me = emoji;
        else
            delete map.me;
        db.prepare('UPDATE messages SET reaction = ?, reactions_json = ? WHERE id = ?').run(reactionSummary(map), Object.keys(map).length > 0 ? JSON.stringify(map) : null, messageId);
        db.exec('COMMIT');
    }
    catch (error) {
        try {
            db.exec('ROLLBACK');
        }
        catch {
            /* no transaction left */
        }
        throw error;
    }
    const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    broadcast({ type: 'message.updated', conversationId: conv.id, message: messageDto(updated) });
    return messageDto(updated);
}
/** Marks a conversation read on WhatsApp and locally. */
export async function markConversationRead(conversationId) {
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv)
        throw new Error('会话不存在');
    // Collect the inbound ids first: Baileys acknowledges messages, not chats, so
    // sending only `chatId` left every message but the newest unread on the phone.
    const pending = db
        .prepare("SELECT wa_message_id FROM messages WHERE conversation_id = ? AND direction = 'in' AND wa_message_id IS NOT NULL ORDER BY created_at DESC LIMIT 100")
        .all(conversationId);
    // Clear locally FIRST: a gateway round-trip opens a window in which an inbound
    // message can increment unread, and the update below would wipe it again.
    // The watermark records which inbound rowids were read so a later catch-up
    // poll cannot notify the desktop for a message that is already read.
    const maxInbound = db
        .prepare("SELECT COALESCE(MAX(rowid), 0) AS row FROM messages WHERE conversation_id = ? AND direction = 'in'")
        .get(conversationId);
    db.prepare('UPDATE conversations SET unread = 0, read_rowid = MAX(read_rowid, ?) WHERE id = ?')
        .run(Number(maxInbound?.row ?? 0), conversationId);
    // Other devices must lose the badge immediately; a phone that stays "unread"
    // until the next list poll looked like the read never took.
    try {
        const snapshot = conversationDto(conversationId);
        if (snapshot)
            broadcast({ type: 'conversation.updated', conversation: snapshot });
    }
    catch {
        /* the badge is cosmetic; never fail a read over it */
    }
    // Acknowledge on the linked phone in the background: the local DB + WS badge
    // are already updated, and waiting for the gateway used to keep the /read
    // request (and the browser connection) busy for seconds.
    const account = accountRow(conv.account_id);
    if (account) {
        void providerFor(toProviderAccount(account))
            .then((provider) => provider
            .markRead?.(toProviderAccount(account), conv.wa_chat_id, pending.map((row) => String(row.wa_message_id)))
            .catch(() => { }))
            .catch(() => { });
    }
    return { ok: true };
}
const mediaInFlight = new Map();
/** Pace request starts per gateway; an unfinished video must not block every image or account. */
const mediaGates = new Map();
function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
function withMediaSlot(gateway, task) {
    let state = mediaGates.get(gateway);
    if (!state) {
        state = { tail: Promise.resolve(), active: 0, nextAt: 0, blockedUntil: 0, waiters: [] };
        mediaGates.set(gateway, state);
    }
    const gate = state;
    const start = gate.tail.catch(() => { }).then(async () => {
        if (gate.active >= 4)
            await new Promise((resolve) => { gate.waiters.push(resolve); });
        while (true) {
            const wait = Math.max(gate.nextAt, gate.blockedUntil) - Date.now();
            if (wait > 0) {
                await delay(wait);
                continue;
            }
            const now = Date.now();
            if (Math.max(gate.nextAt, gate.blockedUntil) > now)
                continue;
            gate.nextAt = now + 120;
            break;
        }
        gate.active += 1;
    });
    gate.tail = start;
    return start.then(task).then((result) => {
        const response = result;
        if (response?.status === 429 || response?.status === 503) {
            const retryAfter = Number(response.retryAfterMs);
            const cooldown = Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : 1500;
            gate.blockedUntil = Math.max(gate.blockedUntil, Date.now() + cooldown);
        }
        return result;
    }).finally(() => {
        gate.active -= 1;
        gate.waiters.shift()?.();
    });
}
/** Returns stored media bytes for a message (proxied from OpenWA, with a local disk cache). */
function mediaCachePaths(messageId) {
    const dir = path.join(config.dataDir, 'media-cache');
    if (!existsSync(dir))
        mkdirSync(dir, { recursive: true });
    const key = messageId.replace(/[^A-Za-z0-9_-]/g, '_');
    return { dir, bin: path.join(dir, `${key}.bin`), meta: path.join(dir, `${key}.json`) };
}
/** Persists media bytes for a message id so the reader never re-downloads them. */
export function storeCachedMedia(messageId, bytes, contentType) {
    try {
        const paths = mediaCachePaths(messageId);
        writeFileSync(paths.bin, bytes);
        writeFileSync(paths.meta, JSON.stringify({ contentType: sniffContentType(bytes, contentType), at: Date.now() }));
    }
    catch {
        /* cache is best effort */
    }
}
export async function getMessageMedia(messageId, opts = {}) {
    const db = getDb();
    const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    if (!m)
        throw new Error('消息不存在');
    const unavailable = { status: 404, contentType: 'text/plain', bytes: new ArrayBuffer(0), detail: '' };
    if (m.type === 'revoked')
        return unavailable;
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(m.conversation_id);
    const account = accountRow(m.account_id);
    if (!account)
        throw new Error('账号不存在');
    const mediaPaths = mediaCachePaths(messageId);
    const cacheBin = mediaPaths.bin;
    const cacheMeta = mediaPaths.meta;
    if (existsSync(cacheBin) && existsSync(cacheMeta)) {
        try {
            // Touch the file on a cache hit so the size-cap LRU evicts genuinely
            // least-recently-used media, not merely the oldest upload.
            try {
                const st = statSync(cacheBin);
                if (Date.now() - st.mtimeMs > 60 * 60 * 1000) {
                    const now = new Date();
                    utimesSync(cacheBin, now, now);
                }
            }
            catch {
                /* touch is best effort */
            }
            const meta = JSON.parse(readFileSync(cacheMeta, 'utf8'));
            const bytes = readFileSync(cacheBin);
            return {
                status: 200,
                contentType: sniffContentType(bytes, meta.contentType || 'application/octet-stream'),
                bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
                detail: 'cache',
            };
        }
        catch {
            /* fall through to OpenWA */
        }
    }
    if (Number(account.archived) === 1)
        return unavailable;
    if (!m.wa_message_id)
        throw new Error('这条消息缺少 WhatsApp ID');
    // Warm (background prefetch) and full requests must not share a promise: a
    // warm miss is expected, and the user's later click may still recover bytes
    // from the gateway's stored message that the warm path deliberately skipped.
    // Warm (background prefetch) and full requests must not both hit the gateway.
    // A background warm-up yields to a user's request; a user request may reuse a
    // warm transfer, then fall through to the full path (including CDN recovery)
    // when the warm attempt came back empty.
    const inflightKey = `${messageId}:${opts.recover === false ? 'warm' : 'full'}`;
    if (opts.recover === false) {
        if (mediaInFlight.has(`${messageId}:full`))
            return unavailable;
        const pendingWarm = mediaInFlight.get(inflightKey);
        if (pendingWarm)
            return pendingWarm;
    }
    else {
        const warm = mediaInFlight.get(`${messageId}:warm`);
        if (warm) {
            const warmResult = await warm;
            if (warmResult.status === 200)
                return warmResult;
        }
    }
    const pending = mediaInFlight.get(inflightKey);
    if (pending)
        return pending;
    const stillReadable = () => Boolean(db.prepare(`SELECT 1 FROM messages m JOIN accounts a ON a.id = m.account_id
     WHERE m.id = ? AND m.type != 'revoked' AND COALESCE(a.archived, 0) = 0`).get(messageId));
    const load = async () => {
        const pa = toProviderAccount(account);
        const provider = await providerFor(pa);
        if (!provider.getMedia)
            throw new Error('该账号类型不支持媒体下载');
        const phone = /^(\d+)@(c\.us|s\.whatsapp\.net)$/.exec(conv.wa_chat_id);
        const candidates = [
            m.wa_chat_id,
            conv.wa_chat_id,
            phone ? `${phone[1]}@${phone[2] === 'c.us' ? 's.whatsapp.net' : 'c.us'}` : '',
        ].filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i);
        let last = null;
        const waMessageId = lookupStoredMessageId(String(pa.config.sessionId ?? ''), m.wa_message_id) ?? m.wa_message_id;
        const gateway = account.provider === 'openwa' ? new URL(String(pa.config.baseUrl || 'http://localhost:2785/api')).origin : account.id;
        const getMedia = provider.getMedia;
        for (const chatId of candidates) {
            const result = await (async () => {
                for (let attempt = 0; attempt < 3; attempt += 1) {
                    const attemptResult = await withMediaSlot(gateway, () => stillReadable() ? getMedia(pa, chatId, waMessageId) : Promise.resolve(unavailable));
                    if ((attemptResult.status === 429 || attemptResult.status === 503) && attempt < 2) {
                        const wait = attemptResult.retryAfterMs ?? 1500 * (attempt + 1);
                        if (wait > 5000)
                            return attemptResult;
                        await delay(wait);
                        continue;
                    }
                    return attemptResult;
                }
                return { status: 429, contentType: 'text/plain', bytes: new ArrayBuffer(0) };
            })();
            if (!stillReadable())
                return unavailable;
            if (result.status === 200) {
                try {
                    const sniffed = sniffContentType(Buffer.from(result.bytes), result.contentType);
                    writeFileSync(cacheBin, Buffer.from(result.bytes));
                    writeFileSync(cacheMeta, JSON.stringify({ contentType: sniffed, at: Date.now() }));
                }
                catch {
                    /* cache is best effort */
                }
                return { ...result, contentType: sniffContentType(Buffer.from(result.bytes), result.contentType) };
            }
            let detail = '';
            try {
                detail = Buffer.from(result.bytes).toString('utf8').slice(0, 200);
            }
            catch {
                detail = '';
            }
            last = { ...result, detail };
            // A different chat spelling cannot fix authentication, throttling or a failed transfer.
            if (result.status !== 404)
                return last;
        }
        // History media may have no stored bytes, but Baileys kept the raw message (URL + mediaKey).
        // `recover: false` (background prefetch) never starts this download: it can
        // take tens of seconds and must stay a strictly user-initiated cost.
        if (account.provider === 'openwa' && opts.recover !== false) {
            const recovered = await recoverOpenwaMedia(String(pa.config.sessionId ?? ''), [waMessageId, m.wa_message_id], m.created_at);
            if (!stillReadable())
                return unavailable;
            if (recovered) {
                const sniffed = sniffContentType(Buffer.from(recovered.bytes), recovered.contentType);
                try {
                    writeFileSync(cacheBin, recovered.bytes);
                    writeFileSync(cacheMeta, JSON.stringify({ contentType: sniffed, at: Date.now() }));
                }
                catch {
                    /* cache is best effort */
                }
                return {
                    status: 200,
                    contentType: sniffed,
                    bytes: recovered.bytes.buffer.slice(recovered.bytes.byteOffset, recovered.bytes.byteOffset + recovered.bytes.byteLength),
                    detail: 'openwa-store',
                };
            }
        }
        return last ?? unavailable;
    };
    const run = load().finally(() => {
        if (mediaInFlight.get(inflightKey) === run)
            mediaInFlight.delete(inflightKey);
    });
    mediaInFlight.set(inflightKey, run);
    return run;
}
function toArrayBuffer(bytes) {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}
function previewCachePaths(messageId) {
    const dir = path.join(config.dataDir, 'media-preview');
    if (!existsSync(dir))
        mkdirSync(dir, { recursive: true });
    const key = messageId.replace(/[^A-Za-z0-9_-]/g, '_');
    return { dir, bin: path.join(dir, `${key}.jpg`), tmp: path.join(dir, `${key}.tmp.jpg`) };
}
/**
 * A small JPEG of a stored picture, used for the inline bubble.
 *
 * The bubble used to download the original 1–3 MB file, which on a China → US
 * link took tens of seconds and starved the messages request of the chat the
 * operator wanted to read. Previews are generated locally from the bytes we
 * already cache, so the only network cost is a 40–80 KB response.
 *
 * Returns the original bytes whenever a preview cannot be produced (no ffmpeg,
 * HEIC, a document) — the caller then behaves exactly as before.
 */
export async function getMessageMediaPreview(messageId) {
    const row = getDb()
        .prepare('SELECT type, filename, mimetype, text FROM messages WHERE id = ?')
        .get(messageId);
    if (!row)
        return { status: 404, contentType: 'text/plain', bytes: new ArrayBuffer(0), detail: '消息不存在' };
    const kind = normalizedMediaType(row.type ?? '', row.filename ?? null, row.mimetype ?? null, row.text ?? null);
    // Documents and audio have no useful visual preview; the client never asks.
    if (kind !== 'image' && kind !== 'sticker') {
        const full = await getMessageMedia(messageId, { recover: false });
        return { ...full, preview: false };
    }
    const paths = previewCachePaths(messageId);
    if (previewReady(paths.bin)) {
        try {
            return { status: 200, contentType: 'image/jpeg', bytes: toArrayBuffer(readFileSync(paths.bin)), detail: 'preview-cache', preview: true };
        }
        catch {
            /* regenerate below */
        }
    }
    // `recover: false` keeps the inline path off the slow CDN recovery: a picture
    // whose bytes are gone shows its placeholder and the user's click retries.
    const full = await getMessageMedia(messageId, { recover: false });
    if (full.status !== 200)
        return { ...full, preview: false };
    const source = mediaCachePaths(messageId).bin;
    if (existsSync(source)) {
        const ok = await writeImagePreview(source, paths.tmp);
        if (ok) {
            try {
                renameSync(paths.tmp, paths.bin);
            }
            catch {
                /* a racing writer already published it */
            }
            if (previewReady(paths.bin)) {
                try {
                    return { status: 200, contentType: 'image/jpeg', bytes: toArrayBuffer(readFileSync(paths.bin)), detail: 'preview', preview: true };
                }
                catch {
                    /* fall through to the original */
                }
            }
        }
        try {
            if (existsSync(paths.tmp))
                unlinkSync(paths.tmp);
        }
        catch {
            /* best effort */
        }
    }
    return { ...full, preview: false };
}
/** Cheap strong validator: media bytes never change for one message id. */
export function mediaEtag(messageId, bytes) {
    const buf = bytes instanceof ArrayBuffer ? Buffer.from(bytes) : bytes;
    const head = buf.subarray(0, 64 * 1024);
    return `"${createHash('sha1').update(messageId).update(head).update(String(buf.length)).digest('base64url')}"`;
}
/** Deletes one message (locally and on WhatsApp). */
export async function deleteMessageById(messageId, forEveryone = true) {
    const db = getDb();
    const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    if (!m)
        throw new Error('消息不存在');
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(m.conversation_id);
    const account = accountRow(m.account_id);
    if (!account)
        throw new Error('账号不存在');
    const provider = await providerFor(toProviderAccount(account));
    if (!provider.deleteMessage)
        throw new Error('该账号类型不支持删除消息');
    if (m.wa_message_id)
        await provider.deleteMessage(toProviderAccount(account), conv.wa_chat_id, m.wa_message_id, forEveryone);
    db.prepare("UPDATE messages SET text = '[已删除]', type = 'revoked', translation = NULL WHERE id = ?").run(messageId);
    const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    broadcast({ type: 'message.updated', conversationId: conv.id, message: messageDto(updated) });
    return messageDto(updated);
}
/** Edits an outgoing message's text. */
export async function editMessageById(messageId, body) {
    if (!body.trim())
        throw new Error('内容不能为空');
    const db = getDb();
    const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    if (!m)
        throw new Error('消息不存在');
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(m.conversation_id);
    const account = accountRow(m.account_id);
    if (!account)
        throw new Error('账号不存在');
    const provider = await providerFor(toProviderAccount(account));
    if (!provider.editMessage)
        throw new Error('该账号类型不支持编辑消息');
    if (!m.wa_message_id)
        throw new Error('这条消息缺少 WhatsApp ID');
    await provider.editMessage(toProviderAccount(account), conv.wa_chat_id, m.wa_message_id, body);
    db.prepare('UPDATE messages SET text = ?, translation = NULL WHERE id = ?').run(body, messageId);
    const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    broadcast({ type: 'message.updated', conversationId: conv.id, message: messageDto(updated) });
    return messageDto(updated);
}
/** Forwards a message to another conversation of the same account. */
export async function forwardMessageById(messageId, targetConversationId, clientId) {
    const db = getDb();
    const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    if (!m)
        throw new Error('消息不存在');
    if (!m.wa_message_id)
        throw new Error('这条消息缺少 WhatsApp ID');
    const source = db.prepare('SELECT * FROM conversations WHERE id = ?').get(m.conversation_id);
    const target = db.prepare('SELECT * FROM conversations WHERE id = ?').get(targetConversationId);
    if (!target)
        throw new Error('目标会话不存在');
    if (target.account_id !== source.account_id)
        throw new Error('只能在同一个 WhatsApp 账号内转发');
    const account = accountRow(m.account_id);
    if (!account)
        throw new Error('账号不存在');
    const provider = await providerFor(toProviderAccount(account));
    if (!provider.forwardMessage)
        throw new Error('该账号类型不支持转发');
    const sent = await provider.forwardMessage(toProviderAccount(account), source.wa_chat_id, target.wa_chat_id, m.wa_message_id, clientId);
    const id = uid('m');
    const at = Date.now();
    // The message.sent webhook can land before this insert; tolerate the unique
    // (account_id, wa_message_id) race and return the row the webhook stored.
    const inserted = db.prepare('INSERT OR IGNORE INTO messages (id, conversation_id, account_id, wa_message_id, direction, type, text, translation, translated_lang, sender_name, sender_id, status, created_at, raw, filename, mimetype, forwarded) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, target.id, target.account_id, sent.id ?? null, 'out', m.type, m.text, null, null, null, null, 'sent', at, null, m.filename ?? null, m.mimetype ?? null, 1);
    let row = null;
    if (Number(inserted.changes) > 0) {
        row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
    }
    if (!row && sent.id) {
        const found = findMessageRow(target.account_id, sent.id, target.id);
        if (found) {
            row = db.prepare('SELECT * FROM messages WHERE id = ?').get(found.id);
        }
    }
    if (!row) {
        row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
    }
    if (!row)
        throw new Error('转发已提交，但本地记录写入失败');
    db.prepare('UPDATE conversations SET last_message_at = MAX(last_message_at, ?) WHERE id = ?').run(row.created_at || at, target.id);
    if (Number(inserted.changes) > 0) {
        const conversationSnapshot = conversationDto(target.id);
        broadcast({
            type: 'message.new',
            conversationId: target.id,
            accountId: target.account_id,
            contactName: contactNotificationName(conversationSnapshot?.contact, Boolean(conversationSnapshot?.isGroup)),
            isGroup: Boolean(target.is_group),
            muted: Boolean(conversationSnapshot?.muted),
            message: messageDto(row),
        });
        broadcast({ type: 'conversation.updated', conversation: conversationSnapshot });
    }
    return messageDto(row);
}
/** Stars / unstars a message (private bookmark). */
export async function starMessageById(messageId, star) {
    const db = getDb();
    const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    if (!m)
        throw new Error('消息不存在');
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(m.conversation_id);
    const account = accountRow(m.account_id);
    if (!account)
        throw new Error('账号不存在');
    const provider = await providerFor(toProviderAccount(account));
    if (m.wa_message_id && provider.starMessage) {
        await provider.starMessage(toProviderAccount(account), conv.wa_chat_id, m.wa_message_id, star);
    }
    db.prepare('UPDATE messages SET starred = ? WHERE id = ?').run(star ? 1 : 0, messageId);
    const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    broadcast({ type: 'message.updated', conversationId: conv.id, message: messageDto(updated) });
    return messageDto(updated);
}
/** Use only identities actually known for this peer; a LID is not a phone. */
function contactPictureIds(jid, phone = '', lid = '') {
    const primary = String(jid ?? '').trim().replace(/^([^@]*):\d+@/, '$1@');
    const ids = [primary];
    if (phone && !/@lid$/i.test(phone)) {
        const digits = phone.replace(/@.*$/, '').replace(/\D/g, '');
        if (digits)
            ids.push(`${digits}@c.us`);
    }
    if (lid)
        ids.push(`${lid.replace(/@.*$/, '')}@lid`);
    if (/@(?:c\.us|s\.whatsapp\.net)$/i.test(primary)) {
        const digits = primary.replace(/@.*$/, '');
        ids.push(`${digits}@c.us`, `${digits}@s.whatsapp.net`);
    }
    return Array.from(new Set(ids.filter(Boolean)));
}
async function fetchContactPicture(pa, sessionId, ids) {
    const { getProfilePicture } = await import('./providers/openwa.js');
    for (const id of ids) {
        const url = await getProfilePicture(pa, sessionId, id).catch(() => null);
        if (url)
            return url;
    }
    return null;
}
/** Profile picture URL for one contact JID (used by shared contact cards). */
export async function getContactAvatar(accountId, jid) {
    const account = accountRow(accountId);
    if (!account || account.provider !== 'openwa')
        return null;
    const pa = toProviderAccount(account);
    const sessionId = String(pa.config.sessionId ?? '');
    if (!sessionId)
        return null;
    const id = String(jid ?? '').trim();
    if (!id)
        return null;
    const digits = id.replace(/@.*$/, '').replace(/\D/g, '');
    if (!digits)
        return null;
    // A contact we already know may carry the avatar from an earlier sync; this
    // avoids a gateway round-trip (and works when OpenWA is momentarily busy).
    try {
        const isLid = /@lid$/i.test(id);
        const identity = isLid
            ? `(ct.lid = ? OR EXISTS (SELECT 1 FROM conversations c WHERE c.account_id = ct.account_id
          AND c.contact_id = ct.id AND c.wa_chat_id = ?))`
            : `(ct.wa_id IN (?, ?, ?)) AND COALESCE(ct.lid, '') != ?
         AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.account_id = ct.account_id
           AND c.contact_id = ct.id AND c.wa_chat_id = ?)`;
        const local = getDb()
            .prepare(`SELECT ct.avatar FROM contacts ct WHERE ct.account_id = ? AND ct.avatar IS NOT NULL
           AND ct.avatar != '' AND ${identity} LIMIT 1`)
            .get(accountId, ...(isLid ? [digits, id] : [digits, `${digits}@c.us`, `${digits}@s.whatsapp.net`, digits, `${digits}@lid`]));
        if (local?.avatar)
            return local.avatar;
    }
    catch {
        /* best effort */
    }
    const { getProfilePictures, getContactById } = await import('./providers/openwa.js');
    // Contact cards are rendered inside the chat: this lookup must stay a couple
    // of round trips, not one request per spelling. Ask for every candidate in a
    // single batch, then one explicit current-picture call before metadata.
    const candidates = contactPictureIds(id.includes('@') ? id : `${digits}@c.us`);
    const pictures = await getProfilePictures(pa, sessionId, candidates).catch(() => ({}));
    for (const candidate of candidates) {
        const url = pictures[candidate];
        if (url)
            return url;
    }
    const currentPicture = await fetchContactPicture(pa, sessionId, candidates);
    if (currentPicture)
        return currentPicture;
    // Older gateways can expose only the cached URL on contact metadata.
    for (const candidate of candidates) {
        const contact = await getContactById(pa, sessionId, candidate);
        const url = contact?.profilePicUrl ?? contact?.avatar ?? contact?.profilePicture ?? null;
        if (url)
            return String(url);
    }
    return null;
}
export async function sendTyping(conversationId, state) {
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv)
        throw new Error('会话不存在');
    const account = accountRow(conv.account_id);
    if (!account)
        throw new Error('账号不存在');
    const provider = await providerFor(toProviderAccount(account));
    await provider.setTyping?.(toProviderAccount(account), conv.wa_chat_id, state);
    return { ok: true };
}
/** Mute / archive / mark unread, mirrored to WhatsApp. */
export async function setConversationFlags(conversationId, input) {
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv)
        throw new Error('会话不存在');
    const account = accountRow(conv.account_id);
    if (!account)
        throw new Error('账号不存在');
    const provider = await providerFor(toProviderAccount(account));
    const pa = toProviderAccount(account);
    if (typeof input.muted === 'boolean') {
        await provider.muteChat?.(pa, conv.wa_chat_id, input.muted ? Date.now() + 365 * 86400000 : null).catch(() => { });
        db.prepare('UPDATE conversations SET muted = ? WHERE id = ?').run(input.muted ? 1 : 0, conversationId);
    }
    if (typeof input.archived === 'boolean') {
        await provider.archiveChat?.(pa, conv.wa_chat_id, input.archived).catch(() => { });
        db.prepare('UPDATE conversations SET archived = ? WHERE id = ?').run(input.archived ? 1 : 0, conversationId);
    }
    if (input.unread) {
        await provider.markUnread?.(pa, conv.wa_chat_id).catch(() => { });
        db.prepare('UPDATE conversations SET unread = MAX(unread, 1) WHERE id = ?').run(conversationId);
    }
    const dto = conversationDto(conversationId);
    broadcast({ type: 'conversation.updated', conversation: dto });
    return dto;
}
async function providerContext(conversationId) {
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv)
        throw new Error('会话不存在');
    const account = accountRow(conv.account_id);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    return { db, conv, account, pa, provider: await providerFor(pa) };
}
export async function sendLocation(conversationId, input) {
    const { conv, provider, pa, account } = await providerContext(conversationId);
    if (!provider.sendLocation)
        throw new Error('该账号不支持发送位置');
    const sent = await provider.sendLocation(pa, conv.wa_chat_id, input);
    return ingest(account.id, {
        waChatId: conv.wa_chat_id,
        text: `📍 ${input.description || input.address || `${input.latitude}, ${input.longitude}`}`,
        type: 'location',
        fromMe: true,
        waMessageId: sent.id,
        isGroup: Boolean(conv.is_group),
    });
}
export async function sendContactCard(conversationId, input) {
    const { conv, provider, pa, account } = await providerContext(conversationId);
    if (!provider.sendContact)
        throw new Error('该账号不支持发送联系人');
    const sent = await provider.sendContact(pa, conv.wa_chat_id, input);
    return ingest(account.id, {
        waChatId: conv.wa_chat_id,
        text: `📇 ${input.name} +${input.number}`,
        type: 'contact',
        fromMe: true,
        waMessageId: sent.id,
        isGroup: Boolean(conv.is_group),
    });
}
export async function sendPoll(conversationId, input) {
    const { conv, provider, pa, account } = await providerContext(conversationId);
    if (!provider.sendPoll)
        throw new Error('该账号不支持发送投票');
    const sent = await provider.sendPoll(pa, conv.wa_chat_id, input);
    return ingest(account.id, {
        waChatId: conv.wa_chat_id,
        text: `📊 ${input.name}\n${input.options.join(' / ')}`,
        type: 'poll',
        fromMe: true,
        waMessageId: sent.id,
        isGroup: Boolean(conv.is_group),
    });
}
export async function sendSticker(conversationId, media) {
    const { conv, provider, pa, account } = await providerContext(conversationId);
    if (!provider.sendSticker)
        throw new Error('该账号不支持发送贴纸');
    const sent = await provider.sendSticker(pa, conv.wa_chat_id, media);
    return ingest(account.id, {
        waChatId: conv.wa_chat_id,
        text: '[贴纸]',
        type: 'sticker',
        fromMe: true,
        waMessageId: sent.id,
        isGroup: Boolean(conv.is_group),
    });
}
export async function sendAlbum(conversationId, items, clientId) {
    const { conv, provider, pa, account } = await providerContext(conversationId);
    if (!provider.sendAlbum)
        throw new Error('该账号不支持相册');
    const result = await provider.sendAlbum(pa, conv.wa_chat_id, items, clientId);
    const ids = Array.isArray(result?.messages) ? result.messages.map((m) => String(m.messageId ?? '')) : [];
    const caption = items.map((item) => String(item.caption ?? '').trim()).find(Boolean);
    if (ids.length === 0) {
        const message = ingest(account.id, {
            waChatId: conv.wa_chat_id,
            text: caption ? `[相册] ${caption}` : `[相册] ${items.length} 张图片`,
            type: 'image',
            fromMe: true,
            isGroup: Boolean(conv.is_group),
        });
        return { message, ids };
    }
    let first = null;
    for (let i = 0; i < ids.length; i += 1) {
        const text = i === 0 ? (caption ? `[相册] ${caption}` : `[相册] ${items.length} 张图片`) : '[相册]';
        const message = ingest(account.id, {
            waChatId: conv.wa_chat_id,
            text,
            type: 'image',
            fromMe: true,
            waMessageId: ids[i],
            isGroup: Boolean(conv.is_group),
        });
        if (!first && message)
            first = message;
        // Keep our own copy of every uploaded photo (not only the first one): the
        // gateway often cannot serve outgoing media later.
        const stored = message ?? findMessageRow(account.id, ids[i], conv.id);
        const bytes = items[i]?.base64 ? Buffer.from(items[i].base64, 'base64') : null;
        if (stored?.id && bytes && bytes.length > 0) {
            try {
                storeCachedMedia(stored.id, bytes, items[i]?.mimetype || 'image/jpeg');
            }
            catch {
                /* cache is best effort */
            }
        }
    }
    return { message: first, ids };
}
export async function createGroupConversation(accountId, name, participants) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.createGroup)
        throw new Error('该账号不支持创建群组');
    const result = await provider.createGroup(pa, name, participants.map((p) => (p.includes('@') ? p : `${p.replace(/\D/g, '')}@c.us`)));
    const groupId = String(result?.id ?? result?.groupId ?? '');
    if (!groupId)
        throw new Error('创建群组失败：未返回群 ID');
    const conv = ensureConversation(accountId, groupId, String(result?.name ?? name), true);
    await refreshConversationContact(conv.id).catch(() => { });
    return conversationDto(conv.id);
}
export async function manageGroupParticipants(conversationId, action, participants) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!conv.is_group)
        throw new Error('不是群组会话');
    if (!provider.groupParticipants)
        throw new Error('该账号不支持群成员管理');
    const result = await provider.groupParticipants(pa, conv.wa_chat_id, action, participants.map((p) => (p.includes('@') ? p : `${p.replace(/\D/g, '')}@c.us`)));
    await refreshConversationContact(conversationId).catch(() => { });
    broadcast({ type: 'conversation.updated', conversation: conversationDto(conversationId) });
    return result;
}
export async function updateGroupInfo(conversationId, input) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!conv.is_group)
        throw new Error('不是群组会话');
    if (!provider.updateGroupInfo)
        throw new Error('该账号不支持修改群资料');
    await provider.updateGroupInfo(pa, conv.wa_chat_id, input);
    await refreshConversationContact(conversationId).catch(() => { });
    return conversationDto(conversationId);
}
export async function leaveGroup(conversationId) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!conv.is_group)
        throw new Error('不是群组会话');
    if (!provider.leaveGroup)
        throw new Error('该账号不支持退群');
    await provider.leaveGroup(pa, conv.wa_chat_id);
    return { ok: true };
}
export async function getGroupInvite(conversationId) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!conv.is_group)
        throw new Error('不是群组会话');
    if (!provider.getGroupInvite)
        throw new Error('该账号不支持群邀请');
    return provider.getGroupInvite(pa, conv.wa_chat_id);
}
export async function getGroupSettings(conversationId) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!conv.is_group)
        throw new Error('不是群组会话');
    return provider.getGroupSettings?.(pa, conv.wa_chat_id) ?? null;
}
export async function updateGroupSettings(conversationId, settings) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!conv.is_group)
        throw new Error('不是群组会话');
    if (!provider.updateGroupSettings)
        throw new Error('该账号不支持修改群设置');
    await provider.updateGroupSettings(pa, conv.wa_chat_id, settings);
    return { ok: true };
}
export async function pinMessageById(messageId, pinned) {
    const db = getDb();
    const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    if (!m)
        throw new Error('消息不存在');
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(m.conversation_id);
    const account = accountRow(m.account_id);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!m.wa_message_id)
        throw new Error('这条消息缺少 WhatsApp ID');
    if (pinned)
        await provider.pinMessage?.(pa, conv.wa_chat_id, m.wa_message_id);
    else
        await provider.unpinMessage?.(pa, conv.wa_chat_id, m.wa_message_id);
    // Track it locally so the chat can show a "pinned message" banner.
    db.prepare('UPDATE messages SET pinned = ? WHERE id = ?').run(pinned ? 1 : 0, messageId);
    const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    broadcast({ type: 'message.updated', conversationId: conv.id, message: messageDto(updated) });
    return { ok: true };
}
export async function getMessageReactions(messageId) {
    const db = getDb();
    const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    if (!m)
        throw new Error('消息不存在');
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(m.conversation_id);
    const account = accountRow(m.account_id);
    if (!account || !m.wa_message_id)
        return [];
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    return (await provider.getReactions?.(pa, conv.wa_chat_id, m.wa_message_id)) ?? [];
}
export async function clearConversationMessages(conversationId) {
    const { db, conv, provider, pa } = await providerContext(conversationId);
    await provider.clearChat?.(pa, conv.wa_chat_id).catch(() => { });
    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(conversationId);
    db.prepare('UPDATE conversations SET unread = 0, last_message_at = 0 WHERE id = ?').run(conversationId);
    broadcast({ type: 'conversation.updated', conversation: conversationDto(conversationId) });
    return { ok: true };
}
export async function deleteConversationChat(conversationId, opts = {}) {
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv)
        throw new Error('会话不存在');
    if (!opts.localOnly) {
        const { provider, pa } = await providerContext(conversationId);
        await provider.deleteChat?.(pa, conv.wa_chat_id).catch(() => { });
    }
    db.exec('BEGIN');
    try {
        const mark = db.prepare('INSERT INTO deleted_conversations (account_id, wa_chat_id, deleted_at) VALUES (?, ?, ?) ON CONFLICT(account_id, wa_chat_id) DO UPDATE SET deleted_at = excluded.deleted_at');
        for (const id of new Set([conv.wa_chat_id, canonicalChatId(conv.account_id, conv.wa_chat_id)]))
            mark.run(conv.account_id, id, Date.now());
        db.prepare('DELETE FROM message_receipts WHERE message_id IN (SELECT id FROM messages WHERE conversation_id = ?)').run(conversationId);
        db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(conversationId);
        db.prepare('DELETE FROM conversation_local_labels WHERE conversation_id = ?').run(conversationId);
        db.prepare('DELETE FROM sync_jobs WHERE conversation_id = ?').run(conversationId);
        db.prepare('DELETE FROM conversations WHERE id = ?').run(conversationId);
        db.exec('COMMIT');
    }
    catch (e) {
        db.exec('ROLLBACK');
        throw e;
    }
    cancelDeletedSync(conversationId);
    forgetGroupDetails(conv.account_id, conversationId);
    broadcast({ type: 'conversation.deleted', accountId: conv.account_id, conversationId });
    return { ok: true };
}
/**
 * CRM-side labels. The gateway's own label routes are unavailable on the
 * Baileys engine (reads answer 501), so these live entirely in our database and
 * work for every account type.
 */
export function listLocalLabels(accountId) {
    if (!accountId)
        return [];
    return getDb()
        .prepare(`SELECT l.id, l.name, l.color, l.created_at AS createdAt,
        (SELECT COUNT(*) FROM conversation_local_labels cl
          JOIN conversations c ON c.id = cl.conversation_id
         WHERE cl.label_id = l.id AND c.account_id = l.account_id) AS count
       FROM local_labels l WHERE l.account_id = ? ORDER BY l.created_at ASC`)
        .all(accountId)
        .map((row) => ({ ...row, color: Number(row.color) || 0, count: Number(row.count) || 0 }));
}
export function createLocalLabel(accountId, name, color = 0) {
    if (!accountRow(accountId))
        throw new Error('账号不存在');
    const clean = String(name ?? '').trim().slice(0, 40);
    if (!clean)
        throw Object.assign(new Error('标签名称不能为空'), { code: 'EMPTY_TEXT' });
    const id = uid('lab');
    getDb()
        .prepare('INSERT INTO local_labels (id, account_id, name, color, created_at) VALUES (?,?,?,?,?)')
        .run(id, accountId, clean, Math.max(0, Math.min(19, Math.trunc(Number(color) || 0))), Date.now());
    return { id, name: clean, color: Number(color) || 0, count: 0 };
}
export function updateLocalLabel(accountId, id, input) {
    const row = getDb()
        .prepare('SELECT * FROM local_labels WHERE id = ? AND account_id = ?')
        .get(id, accountId);
    if (!row)
        throw new Error('标签不存在');
    const name = typeof input.name === 'string' ? input.name.trim().slice(0, 40) : '';
    if (typeof input.name === 'string' && !name) {
        throw Object.assign(new Error('标签名称不能为空'), { code: 'EMPTY_TEXT' });
    }
    const color = typeof input.color === 'number' ? Math.max(0, Math.min(19, Math.trunc(input.color))) : Number(row.color);
    getDb()
        .prepare('UPDATE local_labels SET name = ?, color = ? WHERE id = ?')
        .run(name || row.name, color, id);
    return { id, name: name || row.name, color };
}
export function deleteLocalLabel(accountId, id) {
    const db = getDb();
    const row = db.prepare('SELECT id FROM local_labels WHERE id = ? AND account_id = ?').get(id, accountId);
    if (!row)
        throw new Error('标签不存在');
    db.prepare('DELETE FROM conversation_local_labels WHERE label_id = ?').run(id);
    db.prepare('DELETE FROM local_labels WHERE id = ?').run(id);
    return { ok: true };
}
export function getConversationLocalLabels(conversationId) {
    return getDb()
        .prepare(`SELECT l.id, l.name, l.color FROM conversation_local_labels cl
        JOIN local_labels l ON l.id = cl.label_id
       WHERE cl.conversation_id = ? ORDER BY l.created_at ASC`)
        .all(conversationId)
        .map((row) => ({ ...row, color: Number(row.color) || 0 }));
}
export function addConversationLocalLabel(conversationId, labelId) {
    const db = getDb();
    const conv = db.prepare('SELECT account_id FROM conversations WHERE id = ?').get(conversationId);
    if (!conv)
        throw new Error('会话不存在');
    const label = db
        .prepare('SELECT account_id FROM local_labels WHERE id = ?')
        .get(labelId);
    if (!label || label.account_id !== conv.account_id)
        throw new Error('标签不存在');
    db.prepare('INSERT OR IGNORE INTO conversation_local_labels (conversation_id, label_id, created_at) VALUES (?,?,?)').run(conversationId, labelId, Date.now());
    return getConversationLocalLabels(conversationId);
}
export function removeConversationLocalLabel(conversationId, labelId) {
    getDb()
        .prepare('DELETE FROM conversation_local_labels WHERE conversation_id = ? AND label_id = ?')
        .run(conversationId, labelId);
    return getConversationLocalLabels(conversationId);
}
/** Conversation ids carrying one label (used by the assign-chats sheet). */
export function listLocalLabelConversations(accountId, labelId) {
    return getDb()
        .prepare(`SELECT cl.conversation_id AS conversationId FROM conversation_local_labels cl
        JOIN conversations c ON c.id = cl.conversation_id
       WHERE cl.label_id = ? AND c.account_id = ?`)
        .all(labelId, accountId)
        .map((row) => String(row.conversationId));
}
export async function listLabels(accountId) {
    const account = accountRow(accountId);
    if (!account)
        return [];
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    return (await provider.listLabels?.(pa)) ?? [];
}
export async function getConversationLabels(conversationId) {
    const { conv, provider, pa } = await providerContext(conversationId);
    return (await provider.getChatLabels?.(pa, conv.wa_chat_id)) ?? [];
}
export async function addConversationLabel(conversationId, labelId) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!provider.addChatLabel)
        throw new Error('该账号不支持标签');
    await provider.addChatLabel(pa, conv.wa_chat_id, labelId);
    return { ok: true };
}
export async function removeConversationLabel(conversationId, labelId) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!provider.removeChatLabel)
        throw new Error('该账号不支持标签');
    await provider.removeChatLabel(pa, conv.wa_chat_id, labelId);
    return { ok: true };
}
/** Keep the sender's JID type: a privacy id is not the same-digit phone number. */
function extractStatusSender(raw, depth = 0, senderObject = false) {
    const pickJid = (value) => {
        const s = String(value ?? '');
        const jid = /(\d{7,20})(?::\d+)?@(c\.us|s\.whatsapp\.net|lid)/i.exec(s);
        if (jid)
            return `${jid[1]}@${jid[2].toLowerCase() === 's.whatsapp.net' ? 'c.us' : jid[2].toLowerCase()}`;
        const bare = s.split('@')[0].replace(/:\d+$/, '');
        return /^\d{7,20}$/.test(bare) && !s.includes('@') ? `${bare}@c.us` : '';
    };
    if (raw == null || depth > 4)
        return '';
    if (typeof raw === 'string')
        return pickJid(raw);
    if (Array.isArray(raw)) {
        for (const item of raw) {
            const found = extractStatusSender(item, depth + 1);
            if (found)
                return found;
        }
        return '';
    }
    if (typeof raw === 'object') {
        const record = raw;
        for (const [key, value] of Object.entries(record)) {
            if (/^(from|wid|sender|senderid|author|participant|chat|remotejid|wa_chat_id)$/i.test(key)) {
                const found = typeof value === 'object' ? extractStatusSender(value, depth + 1, true) : pickJid(value);
                if (found)
                    return found;
            }
        }
        for (const [key, value] of Object.entries(record)) {
            if (typeof value !== 'object' && key !== '_serialized')
                continue;
            const found = extractStatusSender(value, depth + 1);
            if (found)
                return found;
        }
        // Message ids are a fallback only; explicit from/author fields preserve LIDs.
        for (const key of ['id', '_id']) {
            const value = record[key];
            if (value && typeof value === 'object') {
                const found = extractStatusSender(value, depth + 1);
                if (found)
                    return found;
            }
            else if (typeof value === 'string') {
                const found = (senderObject ? pickJid(value) : '') || pickJid(value.includes('@') ? value : value.split('_')[1]);
                if (found)
                    return found;
            }
        }
    }
    return '';
}
/** Fetch content once; resolve optional sender metadata locally for this account. */
/**
 * Server-side cache for the status list. The gateway now rate-limits read
 * traffic, and every open of the Features page used to hit it directly;
 * caching per account for a short window means several devices (admin +
 * staff), tabs and reloads share one gateway read. Publishing or deleting a
 * status drops the entry so the poster sees their change immediately.
 */
const statusListCache = new Map();
const STATUS_CACHE_LIMIT = 24;
function statusCacheTtlMs() {
    const configured = Number(process.env.STATUS_CACHE_MS);
    return Number.isFinite(configured) && configured >= 0 ? configured : 90_000;
}
function invalidateStatusCache(accountId) {
    statusListCache.delete(accountId);
}
/** Test hook: drop every cached status list. */
export function resetStatusListCache() {
    statusListCache.clear();
}
export async function getStatuses(accountId) {
    const ttl = statusCacheTtlMs();
    const cached = statusListCache.get(accountId);
    if (cached && ttl > 0 && Date.now() - cached.at < ttl)
        return cached.items;
    const account = accountRow(accountId);
    if (!account)
        return [];
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    const raw = (await provider.getStatuses?.(pa)) ?? [];
    if (!Array.isArray(raw))
        return [];
    const db = getDb();
    const phoneContact = db.prepare(`SELECT ct.name, ct.avatar FROM contacts ct WHERE ct.account_id = ?
    AND ct.wa_id IN (?, ?, ?) AND COALESCE(ct.lid, '') != ?
    AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.account_id = ct.account_id
      AND c.contact_id = ct.id AND c.wa_chat_id = ?) LIMIT 1`);
    const privacyContact = db.prepare(`SELECT ct.name, ct.avatar FROM contacts ct WHERE ct.account_id = ?
    AND (ct.lid IN (?, ?) OR ct.wa_id = ? OR EXISTS (
      SELECT 1 FROM conversations c WHERE c.account_id = ct.account_id AND c.contact_id = ct.id AND c.wa_chat_id = ?
    )) LIMIT 1`);
    const items = raw
        .map((s) => {
        const rawId = String(s?.id ?? s?._id ?? '');
        const type = String(s?.type ?? s?.messageType ?? s?._data?.type ?? '').toLowerCase();
        let kind = 'text';
        if (/image|photo|picture/.test(type))
            kind = 'image';
        else if (/video/.test(type))
            kind = 'video';
        else if (/audio|voice|ptt/.test(type))
            kind = 'voice';
        const text = String(s?.caption ?? s?.body ?? s?.text ?? s?._data?.body ?? s?.content ?? '').trim();
        const senderJid = extractStatusSender(s);
        const digits = senderJid.split('@')[0];
        const privacy = /@lid$/i.test(senderJid);
        const from = privacy ? senderJid : digits;
        const isOwn = Boolean(s?.fromMe ?? s?.self ?? s?._data?.fromMe ?? /^true_/.test(rawId));
        const contact = senderJid ? (privacy
            ? privacyContact.get(accountId, digits, senderJid, senderJid, senderJid)
            : phoneContact.get(accountId, digits, senderJid, `${digits}@s.whatsapp.net`, digits, `${digits}@lid`)) : undefined;
        // The store-backed gateway also hands us the poster's real WhatsApp name;
        // use it whenever the local directory has no row for this account.
        const remote = s?.contact ?? {};
        const remoteName = String(remote?.name ?? remote?.pushName ?? '').trim();
        return {
            id: rawId || `${from}-${s?.t ?? ''}`,
            kind,
            text,
            timestamp: toMillis(s?.t) ?? toMillis(s?.timestamp) ?? toMillis(s?._data?.t) ?? 0,
            from: from || '',
            contactName: contact?.name || remoteName || (isOwn ? '我' : digits) || '联系人',
            contactAvatar: contact?.avatar ?? null,
            isOwn,
        };
    })
        .filter((s) => s.id);
    // Content must not wait for dozens of rate-limited sender lookups. Names and
    // photos come from this account's directory, which sync already refreshes.
    if (ttl > 0) {
        statusListCache.set(accountId, { at: Date.now(), items });
        while (statusListCache.size > STATUS_CACHE_LIMIT) {
            const oldest = statusListCache.keys().next().value;
            if (oldest === undefined)
                break;
            statusListCache.delete(oldest);
        }
    }
    return items;
}
export async function sendStatusText(accountId, text) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.sendStatusText)
        throw new Error('该账号不支持发送动态');
    const result = await provider.sendStatusText(pa, text);
    invalidateStatusCache(accountId);
    return result;
}
export async function sendStatusMedia(accountId, kind, media) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.sendStatusMedia)
        throw new Error('该账号不支持发送动态媒体');
    const result = await provider.sendStatusMedia(pa, kind, media);
    invalidateStatusCache(accountId);
    return result;
}
export async function getStatusMedia(accountId, statusId) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.getStatusMedia)
        throw new Error('该账号不支持动态媒体');
    return provider.getStatusMedia(pa, statusId);
}
function loadBulkVariables(accountId) {
    const row = getDb().prepare('SELECT * FROM bulk_variables WHERE account_id = ?').get(accountId);
    const clamp = (value, fallback, max) => {
        const n = Math.trunc(Number(value));
        return Number.isFinite(n) ? Math.min(Math.max(n, 1), max) : fallback;
    };
    return {
        lettersLen: clamp(row?.letters_len, 6, 32),
        digitsLen: clamp(row?.digits_len, 6, 32),
        alnumLen: clamp(row?.alnum_len, 8, 48),
        emojiCount: clamp(row?.emoji_count, 1, 10),
        emojis: (() => {
            try {
                const list = JSON.parse(String(row?.emojis ?? '[]'));
                return Array.isArray(list) ? list.map(String).filter(Boolean).slice(0, 100) : [];
            }
            catch {
                return [];
            }
        })(),
    };
}
export function getBulkConfig(accountId) {
    const contents = getDb()
        .prepare('SELECT id, body, media_name, media_mime, enabled, created_at FROM bulk_contents WHERE account_id = ? ORDER BY created_at ASC')
        .all(accountId);
    return { contents: contents.map((row) => ({ ...row, enabled: Boolean(row.enabled) })), variables: loadBulkVariables(accountId) };
}
function sniffBulkMediaMime(bytes) {
    if (bytes.length < 4)
        return null;
    if (bytes[0] === 0xff && bytes[1] === 0xd8)
        return 'image/jpeg';
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
        return 'image/png';
    if (bytes.subarray(0, 4).toString('ascii') === 'GIF8')
        return 'image/gif';
    if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP')
        return 'image/webp';
    if (bytes.subarray(0, 4).toString('ascii') === '%PDF')
        return 'application/pdf';
    if (bytes.subarray(0, 4).toString('ascii') === 'OggS')
        return 'audio/ogg';
    if (bytes.subarray(0, 4).toString('ascii') === 'fLaC')
        return 'audio/flac';
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3)
        return 'video/webm';
    if (bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
        const brand = bytes.subarray(8, 12).toString('ascii');
        return /qt/i.test(brand) ? 'video/quicktime' : 'video/mp4';
    }
    if (bytes.subarray(0, 3).toString('ascii') === 'ID3')
        return 'audio/mpeg';
    return null;
}
export async function saveBulkContent(accountId, input) {
    const db = getDb();
    const requestedId = input.id ? String(input.id) : '';
    const existing = requestedId
        ? db.prepare('SELECT * FROM bulk_contents WHERE id = ? AND account_id = ?').get(requestedId, accountId)
        : undefined;
    // Never let a client pick a new primary key: an arbitrary id could collide
    // with another account's bulk-media filename before the insert fails.
    const id = existing ? requestedId : uid('bc');
    let mediaName = existing?.media_name ?? null;
    let mediaMime = existing?.media_mime ?? null;
    let mediaPath = existing?.media_path ?? null;
    const mediaDir = path.join(config.dataDir, 'bulk-media');
    if (!existsSync(mediaDir))
        mkdirSync(mediaDir, { recursive: true });
    const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
    const safeAccount = accountId.replace(/[^A-Za-z0-9_-]/g, '_');
    const dropMedia = () => {
        if (mediaPath && existsSync(mediaPath)) {
            try {
                unlinkSync(mediaPath);
            }
            catch {
                /* best effort */
            }
        }
        mediaPath = null;
        mediaName = null;
        mediaMime = null;
    };
    if (input.removeMedia && (mediaPath || mediaName))
        dropMedia();
    const bytes = input.mediaBuffer ?? (input.mediaBase64 ? Buffer.from(input.mediaBase64, 'base64') : null);
    if (bytes && bytes.length > 0) {
        dropMedia();
        const mime = sniffBulkMediaMime(bytes);
        if (!mime)
            throw Object.assign(new Error('不支持的群发媒体类型（仅支持 JPG/PNG/WebP/GIF、MP4/WebM、OGG/MP3、PDF）'), { code: 'BAD_MEDIA' });
        if (bytes.length > 25 * 1024 * 1024)
            throw Object.assign(new Error('群发媒体不能超过 25MB'), { code: 'BAD_MEDIA' });
        const ext = mime.includes('png') ? 'png' : mime.includes('jpeg') ? 'jpg' : mime.includes('webp') ? 'webp' : mime.includes('gif') ? 'gif' : mime.includes('mp4') ? 'mp4' : mime.includes('webm') ? 'webm' : mime.includes('ogg') ? 'ogg' : mime.includes('mpeg') ? 'mp3' : mime.includes('pdf') ? 'pdf' : 'bin';
        mediaPath = path.join(mediaDir, `${safeAccount}-${safeId}.${ext}`);
        writeFileSync(mediaPath, bytes);
        mediaName = String(input.mediaName ?? `媒体.${ext}`).slice(0, 200);
        mediaMime = mime;
    }
    if (existing) {
        db.prepare('UPDATE bulk_contents SET body = ?, enabled = ?, media_name = ?, media_mime = ?, media_path = ? WHERE id = ?')
            .run(String(input.body ?? existing.body ?? ''), input.enabled === undefined ? existing.enabled : input.enabled ? 1 : 0, mediaName, mediaMime, mediaPath, id);
    }
    else {
        db.prepare('INSERT INTO bulk_contents (id, account_id, body, media_name, media_mime, media_path, enabled, created_at) VALUES (?,?,?,?,?,?,?,?)')
            .run(id, accountId, String(input.body ?? ''), mediaName, mediaMime, mediaPath, input.enabled === false ? 0 : 1, Date.now());
    }
    const saved = db
        .prepare('SELECT id, body, media_name, media_mime, enabled, created_at FROM bulk_contents WHERE id = ?')
        .get(id);
    return { ...saved, enabled: Boolean(saved.enabled) };
}
export function deleteBulkContent(accountId, id) {
    const row = getDb().prepare('SELECT * FROM bulk_contents WHERE id = ? AND account_id = ?').get(id, accountId);
    if (row?.media_path && existsSync(row.media_path)) {
        try {
            unlinkSync(row.media_path);
        }
        catch {
            /* best effort */
        }
    }
    getDb().prepare('DELETE FROM bulk_contents WHERE id = ? AND account_id = ?').run(id, accountId);
    return { ok: true };
}
export function saveBulkVariables(accountId, cfg) {
    const current = loadBulkVariables(accountId);
    const clamp = (value, fallback, max) => {
        const n = Math.trunc(Number(value));
        return Number.isFinite(n) ? Math.min(Math.max(n, 1), max) : fallback;
    };
    getDb()
        .prepare(`INSERT INTO bulk_variables (account_id, letters_len, digits_len, alnum_len, emoji_count, emojis, updated_at)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(account_id) DO UPDATE SET
         letters_len = excluded.letters_len, digits_len = excluded.digits_len, alnum_len = excluded.alnum_len,
         emoji_count = excluded.emoji_count, emojis = excluded.emojis, updated_at = excluded.updated_at`)
        .run(accountId, clamp(cfg.lettersLen, current.lettersLen, 32), clamp(cfg.digitsLen, current.digitsLen, 32), clamp(cfg.alnumLen, current.alnumLen, 48), clamp(cfg.emojiCount, current.emojiCount, 10), JSON.stringify(Array.isArray(cfg.emojis) ? cfg.emojis.map(String).filter(Boolean).slice(0, 100) : current.emojis), Date.now());
    return loadBulkVariables(accountId);
}
const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const DIGITS = '0123456789';
const ALNUM = LETTERS + DIGITS;
function randOf(chars, len) {
    let out = '';
    for (let i = 0; i < len; i += 1)
        out += chars[Math.floor(Math.random() * chars.length)];
    return out;
}
/** 变量按次渲染：每个接收人拿到的随机值都是新的。 */
export function renderBulkText(body, cfg) {
    const now = new Date();
    const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const datetime = `${date} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    let out = String(body ?? '');
    out = out.split('{{日期时间}}').join(datetime);
    out = out.split('{{日期}}').join(date);
    out = out.split('{{字母}}').join(randOf(LETTERS, cfg.lettersLen));
    out = out.split('{{数字}}').join(randOf(DIGITS, cfg.digitsLen));
    out = out.split('{{组合}}').join(randOf(ALNUM, cfg.alnumLen));
    if (cfg.emojis.length > 0) {
        out = out
            .split('{{表情}}')
            .join(Array.from({ length: cfg.emojiCount }, () => cfg.emojis[Math.floor(Math.random() * cfg.emojis.length)]).join(''));
    }
    else {
        out = out.split('{{表情}}').join('');
    }
    return out;
}
const bulkJobs = new Map();
/** Record id -> WhatsApp account id, so staff socket scoping can route bulk events. */
const bulkAccountByRecord = new Map();
/** 号码注册检查缓存（24h）：大批量群发时几百个号码不重复打网关。 */
const bulkCheckCache = new Map();
function bulkLog(recordId, level, text) {
    broadcast({ type: 'bulk.log', recordId, accountId: bulkAccountByRecord.get(recordId), level, text, at: Date.now() });
}
/**
 * A run lives only in this process (`bulkJobs`); after a restart or a crash the
 * record row still says `running` but nothing is sending. That stale row used to
 * block every later run with "已有群发任务正在进行" until the operator deleted it,
 * which the UI cannot do. Mark them stopped on boot so the account is usable.
 */
export function recoverInterruptedBulkRuns() {
    getDb().prepare("UPDATE bulk_records SET status = 'stopped', finished_at = ? WHERE status = 'running'").run(Date.now());
}
export async function startBulkRun(accountId, input) {
    const db = getDb();
    const active = db.prepare("SELECT id FROM bulk_records WHERE account_id = ? AND status = 'running'").get(accountId);
    if (active)
        throw new Error('已有群发任务正在进行，请先在「日志」里停止或等它结束');
    const wanted = new Set(input.contentIds ?? []);
    const contents = db.prepare('SELECT * FROM bulk_contents WHERE account_id = ? AND enabled = 1 ORDER BY created_at ASC').all(accountId)
        .filter((c) => wanted.size === 0 || wanted.has(c.id));
    if (contents.length === 0)
        throw new Error('请先在「内容」里添加并勾选至少一条内容');
    const clampInterval = (value, fallback) => {
        const n = Math.trunc(Number(value));
        return Number.isFinite(n) ? Math.min(Math.max(n, 5), 500) : fallback;
    };
    const intervalMin = clampInterval(input.intervalMin, 5);
    const intervalMax = Math.max(clampInterval(input.intervalMax, intervalMin), intervalMin);
    const convTargets = Array.from(new Set(input.conversationIds ?? []))
        .map((cid) => db
        .prepare('SELECT c.id, c.wa_chat_id, k.name FROM conversations c LEFT JOIN contacts k ON k.id = c.contact_id WHERE c.id = ? AND c.account_id = ?')
        .get(cid, accountId))
        .filter(Boolean)
        .map((t) => ({ kind: 'conv', ...t }));
    // 自定义号码：不在通讯录/会话里的号码也能发。发送前会检查是否注册了
    // WhatsApp，未注册的直接记一条失败（并发到日志），不打断整批任务。
    const coveredPhones = new Set(convTargets.filter((t) => !String(t.wa_chat_id).endsWith('@g.us')).map((t) => String(t.wa_chat_id).split('@')[0].replace(/\D/g, '')));
    const phoneTargets = Array.from(new Set((input.customNumbers ?? [])
        .map((n) => String(n).replace(/\D/g, ''))
        .filter((d) => /^\d{7,20}$/.test(d) && !coveredPhones.has(d)))).map((digits) => {
        const customName = input.customNames?.[digits];
        return {
            kind: 'phone',
            digits,
            wa_chat_id: `${digits}@c.us`,
            name: customName ? `${customName}（+${digits}）` : `+${digits}`,
            knownName: customName ?? null,
        };
    });
    const targets = [...convTargets, ...phoneTargets];
    if (targets.length === 0)
        throw new Error('请先勾选要群发的会话，或在自定义号码里填写号码');
    const recordId = uid('br');
    db.prepare('INSERT INTO bulk_records (id, account_id, status, started_at, interval_min, interval_max, contents, targets_total) VALUES (?,?,?,?,?,?,?,?)').run(recordId, accountId, 'running', Date.now(), intervalMin, intervalMax, JSON.stringify(contents.map((c) => ({ id: c.id, body: c.body, mediaName: c.media_name ?? null }))), targets.length);
    const flag = { recordId, stopped: false };
    bulkJobs.set(recordId, flag);
    bulkAccountByRecord.set(recordId, accountId);
    void runBulkJob(accountId, recordId, flag, targets, contents, intervalMin, intervalMax);
    return { recordId, total: targets.length, interval: [intervalMin, intervalMax] };
}
function sleepBulk(ms, flag) {
    return new Promise((resolve) => {
        const step = 500;
        let waited = 0;
        const timer = window_setInterval_safe(() => {
            waited += step;
            if (flag.stopped || waited >= ms) {
                clearInterval(timer);
                resolve();
            }
        }, step);
    });
}
/** 兼容包装：node 环境没有 window.setInterval。 */
function window_setInterval_safe(fn, ms) {
    return setInterval(fn, ms);
}
async function runBulkJob(accountId, recordId, flag, targets, contents, intervalMin, intervalMax) {
    const db = getDb();
    const cfg = loadBulkVariables(accountId);
    const insertItem = db.prepare('INSERT INTO bulk_record_items (id, record_id, wa_chat_id, contact_name, content_index, text_sent, has_media, status, error, wait, sent_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    const updateProgress = db.prepare('UPDATE bulk_records SET ok = ?, failed = ? WHERE id = ?');
    let ok = 0;
    let failed = 0;
    try {
        const account = accountRow(accountId);
        if (!account)
            throw new Error('账号不存在');
        const pa = toProviderAccount(account);
        const provider = await providerFor(pa);
        let pendingWait = 0; // 本次发送之前等待的随机秒数（首条为 0）
        for (let i = 0; i < targets.length; i += 1) {
            if (flag.stopped)
                break;
            const target = targets[i];
            const contentIndex = i % contents.length;
            const content = contents[contentIndex];
            const text = renderBulkText(content.body, cfg);
            const waitUsed = pendingWait;
            pendingWait = 0;
            try {
                if (target.kind === 'phone') {
                    // 自定义号码/无会话的联系人：先确认已注册 WhatsApp。若该号码其实有
                    // 会话（通讯录勾选了有聊天记录的联系人），走会话发送，消息会留在
                    // 对应聊天里；否则直接通过网关发送，结果只记录在群发记录/日志中。
                    // 注册检查结果缓存 24 小时：大批量（几百个号码）不重复打网关。
                    const checkKey = `${accountId}:${target.digits}`;
                    let check = bulkCheckCache.get(checkKey);
                    if (!check || Date.now() - check.at > 24 * 60 * 60 * 1000) {
                        const result = await checkNumber(accountId, target.digits);
                        check = { onWhatsApp: result.onWhatsApp, waId: result.waId, name: result.name, at: Date.now() };
                        // Sweep expired rows before growing the map: an operator who bulk
                        // checks thousands of numbers over weeks would otherwise keep every
                        // positive result in memory until the next restart.
                        if (bulkCheckCache.size > 5000) {
                            const cutoff = Date.now() - 24 * 60 * 60 * 1000;
                            for (const [key, value] of bulkCheckCache)
                                if (value.at < cutoff)
                                    bulkCheckCache.delete(key);
                            if (bulkCheckCache.size > 8000)
                                bulkCheckCache.clear();
                        }
                        bulkCheckCache.set(checkKey, check);
                    }
                    if (!check.onWhatsApp)
                        throw new Error('该号码没有注册 WhatsApp');
                    if (check.waId)
                        target.wa_chat_id = check.waId;
                    if (!target.knownName && check.name)
                        target.name = `${check.name}（+${target.digits}）`;
                    const existingConv = db
                        .prepare('SELECT id FROM conversations WHERE account_id = ? AND wa_chat_id = ?')
                        .get(accountId, target.wa_chat_id);
                    if (existingConv) {
                        if (content.media_path && existsSync(content.media_path)) {
                            const buffer = readFileSync(content.media_path);
                            await sendMediaMessage(accountId, existingConv.id, {
                                buffer,
                                mimetype: content.media_mime || 'application/octet-stream',
                                filename: content.media_name || undefined,
                                caption: text || undefined,
                            });
                        }
                        else {
                            await sendMessage(accountId, existingConv.id, text, {});
                        }
                    }
                    else if (content.media_path && existsSync(content.media_path)) {
                        const buffer = readFileSync(content.media_path);
                        if (!provider.sendMedia)
                            throw new Error('该账号不支持发送媒体');
                        await provider.sendMedia(pa, target.wa_chat_id, {
                            kind: (content.media_mime ?? '').startsWith('image/')
                                ? 'image'
                                : (content.media_mime ?? '').startsWith('video/')
                                    ? 'video'
                                    : (content.media_mime ?? '').startsWith('audio/')
                                        ? 'audio'
                                        : 'document',
                            base64: buffer.toString('base64'),
                            mimetype: content.media_mime || 'application/octet-stream',
                            filename: content.media_name || undefined,
                            caption: text || undefined,
                        });
                    }
                    else {
                        if (!provider.sendText)
                            throw new Error('该账号不支持发送文本');
                        await provider.sendText(pa, target.wa_chat_id, text);
                    }
                }
                else if (content.media_path && existsSync(content.media_path)) {
                    const buffer = readFileSync(content.media_path);
                    await sendMediaMessage(accountId, target.id, {
                        buffer,
                        mimetype: content.media_mime || 'application/octet-stream',
                        filename: content.media_name || undefined,
                        caption: text || undefined,
                    });
                }
                else {
                    await sendMessage(accountId, target.id, text, {});
                }
                // sent_at 记录网关确认后的真实时间
                const sentAt = Date.now();
                ok += 1;
                insertItem.run(uid('bi'), recordId, target.wa_chat_id, target.name, contentIndex, text, content.media_path ? 1 : 0, 'ok', null, waitUsed, sentAt);
                bulkLog(recordId, 'ok', `已发送给 ${target.name}（${target.wa_chat_id}）：${text.slice(0, 60)}${text.length > 60 ? '…' : ''}`);
            }
            catch (e) {
                failed += 1;
                insertItem.run(uid('bi'), recordId, target.wa_chat_id, target.name, contentIndex, text, content.media_path ? 1 : 0, 'failed', String(e?.message ?? e), waitUsed, Date.now());
                bulkLog(recordId, 'err', `发送失败 ${target.name}：${e?.message ?? e}`);
            }
            updateProgress.run(ok, failed, recordId);
            broadcast({
                type: 'bulk.progress',
                recordId,
                accountId,
                done: ok + failed,
                total: targets.length,
                ok,
                failed,
                status: 'running',
            });
            if (i < targets.length - 1 && !flag.stopped) {
                const wait = intervalMin + Math.floor(Math.random() * (intervalMax - intervalMin + 1));
                pendingWait = wait;
                const next = targets[i + 1];
                broadcast({
                    type: 'bulk.countdown',
                    recordId,
                    accountId,
                    seconds: wait,
                    nextName: next?.name ?? '',
                    nextChat: next?.wa_chat_id ?? '',
                    nextText: renderBulkText(contents[(i + 1) % contents.length].body, cfg),
                    at: Date.now(),
                });
                bulkLog(recordId, 'info', `随机间隔 ${wait} 秒后发送给 ${next?.name}（${next?.wa_chat_id}）`);
                await sleepBulk(wait * 1000, flag);
            }
        }
        db.prepare('UPDATE bulk_records SET status = ?, finished_at = ?, ok = ?, failed = ? WHERE id = ?').run(flag.stopped ? 'stopped' : 'done', Date.now(), ok, failed, recordId);
        broadcast({
            type: 'bulk.progress',
            recordId,
            accountId,
            done: ok + failed,
            total: targets.length,
            ok,
            failed,
            status: flag.stopped ? 'stopped' : 'done',
        });
        bulkLog(recordId, 'info', flag.stopped ? '群发已停止' : `群发完成：成功 ${ok}，失败 ${failed}`);
    }
    catch (e) {
        db.prepare("UPDATE bulk_records SET status = 'error', finished_at = ? WHERE id = ?").run(Date.now(), recordId);
        bulkLog(recordId, 'err', `群发异常：${e?.message ?? e}`);
    }
    finally {
        bulkJobs.delete(recordId);
        bulkAccountByRecord.delete(recordId);
    }
}
export function stopBulkRun(accountId, recordId) {
    const row = getDb().prepare('SELECT * FROM bulk_records WHERE id = ? AND account_id = ?').get(recordId, accountId);
    if (!row)
        throw new Error('记录不存在');
    const job = bulkJobs.get(recordId);
    if (job) {
        job.stopped = true;
    }
    else if (row.status === 'running') {
        getDb().prepare("UPDATE bulk_records SET status = 'stopped', finished_at = ? WHERE id = ?").run(Date.now(), recordId);
        broadcast({
            type: 'bulk.progress',
            recordId,
            accountId,
            done: Number(row.ok ?? 0) + Number(row.failed ?? 0),
            total: Number(row.targets_total ?? 0),
            ok: Number(row.ok ?? 0),
            failed: Number(row.failed ?? 0),
            status: 'stopped',
        });
    }
    return { ok: true };
}
export function getBulkActive(accountId) {
    const row = getDb()
        .prepare("SELECT id, started_at, targets_total, ok, failed, interval_min, interval_max FROM bulk_records WHERE account_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1")
        .get(accountId);
    if (!row)
        return null;
    return {
        id: row.id,
        startedAt: Number(row.started_at),
        total: Number(row.targets_total),
        ok: Number(row.ok),
        failed: Number(row.failed),
        interval: [Number(row.interval_min), Number(row.interval_max)],
    };
}
export function listBulkRecords(accountId, limit = 50) {
    return getDb()
        .prepare('SELECT * FROM bulk_records WHERE account_id = ? ORDER BY started_at DESC LIMIT ?')
        .all(accountId, Math.min(Math.max(Math.trunc(Number(limit)) || 50, 1), 200));
}
export function getBulkRecord(accountId, recordId) {
    const row = getDb().prepare('SELECT * FROM bulk_records WHERE id = ? AND account_id = ?').get(recordId, accountId);
    if (!row)
        return null;
    const items = getDb()
        .prepare('SELECT * FROM bulk_record_items WHERE record_id = ? ORDER BY sent_at ASC')
        .all(recordId);
    return { record: row, items };
}
export async function deleteStatus(accountId, statusId) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.deleteStatus)
        throw new Error('该账号不支持删除动态');
    await provider.deleteStatus(pa, statusId);
    invalidateStatusCache(accountId);
    return { ok: true };
}
export async function createChannel(accountId, name, description = '') {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.createChannel)
        throw new Error('该账号不支持创建频道');
    return provider.createChannel(pa, name, description);
}
export async function deleteChannel(accountId, channelId) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.deleteChannel)
        throw new Error('该账号不支持删除频道');
    await provider.deleteChannel(pa, channelId);
    return { ok: true };
}
export async function muteChannel(accountId, channelId, mute) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.muteChannel)
        throw new Error('该账号不支持频道静音');
    await provider.muteChannel(pa, channelId, mute);
    return { ok: true };
}
export async function sendProduct(conversationId, productId) {
    const { conv, provider, pa, account } = await providerContext(conversationId);
    if (!provider.sendProduct)
        throw new Error('该账号不支持发送商品');
    const sent = await provider.sendProduct(pa, conv.wa_chat_id, productId);
    return ingest(account.id, {
        waChatId: conv.wa_chat_id,
        text: '[商品]',
        type: 'product',
        fromMe: true,
        waMessageId: sent.id,
        isGroup: Boolean(conv.is_group),
    });
}
export async function getGroupRequests(conversationId) {
    const { conv, provider, pa } = await providerContext(conversationId);
    return (await provider.getGroupRequests?.(pa, conv.wa_chat_id)) ?? [];
}
export async function groupRequestAction(conversationId, participantId, approve) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!provider.groupRequestAction)
        throw new Error('该账号不支持进群审批');
    return provider.groupRequestAction(pa, conv.wa_chat_id, participantId, approve);
}
export async function blockContact(conversationId, blocked) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!provider.blockContact)
        throw new Error('该账号不支持拉黑');
    await provider.blockContact(pa, conv.wa_chat_id, blocked);
    return { ok: true };
}
/**
 * Checks whether a phone number is registered on WhatsApp ("new chat" flow).
 * Returns the resolved JID (may be @lid), display name and avatar so the client
 * can start a conversation with one click.
 */
export async function checkNumber(accountId, number) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.checkNumber)
        throw new Error('该账号不支持号码检查');
    const digits = String(number).replace(/\D/g, '');
    if (!/^\d{7,15}$/.test(digits))
        throw new Error('号码格式不对，需要完整手机号（含国家码）');
    let raw = null;
    try {
        raw = await provider.checkNumber(pa, digits);
    }
    catch (e) {
        // The gateway answers 404 for a number that is not on WhatsApp.
        if (/404|not.?found/i.test(String(e?.message ?? '')))
            raw = { numberExists: false };
        else
            throw e;
    }
    const details = raw?.numberDetails ?? raw?.details ?? null;
    const jid = String(details?.id ?? details?.wid ?? details?.jid ?? raw?.whatsappId ?? raw?.jid ?? '').trim();
    const exists = raw?.numberExists ?? raw?.exists ?? (jid ? true : raw == null ? true : false);
    // The gateway may resolve the number to a @lid JID; prefer it over @c.us so
    // messages actually reach the contact on multi-device accounts.
    const waId = jid || (exists ? `${digits}@c.us` : '');
    const avatar = exists && waId ? await getContactAvatar(accountId, waId).catch(() => null) : null;
    const name = String(details?.name ?? details?.pushname ?? details?.notify ?? details?.verifiedName ?? raw?.name ?? '').trim();
    return {
        onWhatsApp: Boolean(exists),
        number: digits,
        waId,
        name,
        verifiedName: String(details?.verifiedName ?? details?.businessName ?? '').trim(),
        isBusiness: Boolean(details?.isBusiness ?? details?.is_business),
        avatar: avatar ?? null,
    };
}
export async function getChannels(accountId) {
    const account = accountRow(accountId);
    if (!account)
        return [];
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    return (await provider.getChannels?.(pa)) ?? [];
}
export async function getChannelMessages(accountId, channelId) {
    const account = accountRow(accountId);
    if (!account)
        return [];
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    return (await provider.getChannelMessages?.(pa, channelId)) ?? [];
}
export async function subscribeChannel(accountId, inviteCode) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.subscribeChannel)
        throw new Error('该账号不支持频道');
    return provider.subscribeChannel(pa, inviteCode);
}
export async function getCatalog(accountId, chatId) {
    const account = accountRow(accountId);
    if (!account)
        return null;
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    return provider.getCatalog?.(pa, chatId) ?? null;
}
export async function getCatalogProducts(accountId, chatId) {
    const account = accountRow(accountId);
    if (!account)
        return [];
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    return (await provider.getCatalogProducts?.(pa, chatId)) ?? [];
}
/** One catalog product by id (GET /catalog/products/:id, no full-list walk). */
export async function getCatalogProduct(accountId, productId) {
    const account = accountRow(accountId);
    if (!account)
        return null;
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    return (await provider.getCatalogProduct?.(pa, productId)) ?? null;
}
export async function updateProfile(accountId, input) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (typeof input.name === 'string')
        await provider.updateProfileName?.(pa, input.name);
    if (typeof input.status === 'string')
        await provider.updateProfileStatus?.(pa, input.status);
    // Remember the last-set values so the profile form can be prefilled (OpenWA has
    // no read-back endpoint for name/about).
    const db = getDb();
    const set = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    if (typeof input.name === 'string' && input.name.trim())
        set.run(`profile_name:${accountId}`, input.name.trim());
    if (typeof input.status === 'string')
        set.run(`profile_status:${accountId}`, input.status);
    return { ok: true };
}
export function getStoredProfile(accountId) {
    const db = getDb();
    const rows = db
        .prepare("SELECT key, value FROM settings WHERE key IN (?, ?)")
        .all(`profile_name:${accountId}`, `profile_status:${accountId}`);
    const name = rows.find((r) => r.key.startsWith('profile_name'))?.value ?? '';
    const status = rows.find((r) => r.key.startsWith('profile_status'))?.value ?? '';
    return { name, status };
}
export async function updateProfilePicture(accountId, media) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.updateProfilePicture)
        throw new Error('该账号不支持修改头像');
    await provider.updateProfilePicture(pa, media);
    return { ok: true };
}
export async function deleteProfilePicture(accountId) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.deleteProfilePicture)
        throw new Error('该账号不支持删除头像');
    await provider.deleteProfilePicture(pa);
    return { ok: true };
}
export async function createCallLink(accountId, type, startTime) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.createCallLink)
        throw new Error('该账号不支持通话链接');
    return provider.createCallLink(pa, type, startTime);
}
export async function rejectCall(accountId, callId) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.rejectCall)
        throw new Error('该账号不支持拒接');
    await provider.rejectCall(pa, callId);
    return { ok: true };
}
export async function votePoll(conversationId, pollMessageId, options) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!provider.votePoll)
        throw new Error('该账号不支持投票');
    return provider.votePoll(pa, conv.wa_chat_id, pollMessageId, options);
}
export async function clickButton(conversationId, messageId, buttonId, text) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!provider.clickButton)
        throw new Error('该账号不支持按钮点击');
    return provider.clickButton(pa, conv.wa_chat_id, messageId, buttonId, text);
}
export async function sendBulk(accountId, batchId, messages) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.sendBulk)
        throw new Error('该账号不支持批量发送');
    return provider.sendBulk(pa, batchId, messages);
}
export async function getBulkStatus(accountId, batchId) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.getBulkStatus)
        throw new Error('该账号不支持批量发送');
    return provider.getBulkStatus(pa, batchId);
}
export async function cancelBulk(accountId, batchId) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.cancelBulk)
        throw new Error('该账号不支持批量发送');
    return provider.cancelBulk(pa, batchId);
}
export async function getBlockedContacts(accountId) {
    const account = accountRow(accountId);
    if (!account)
        return [];
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    return (await provider.getBlockedContacts?.(pa)) ?? [];
}
export async function updateContact(accountId, contactId, firstName, lastName) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.updateContact)
        throw new Error('该账号不支持保存联系人');
    await provider.updateContact(pa, contactId, firstName, lastName);
    return { ok: true };
}
export async function deleteContact(accountId, contactId) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.deleteContact)
        throw new Error('该账号不支持删除联系人');
    await provider.deleteContact(pa, contactId);
    return { ok: true };
}
export async function setGroupPicture(conversationId, media) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!provider.setGroupPicture)
        throw new Error('该账号不支持修改群头像');
    await provider.setGroupPicture(pa, conv.wa_chat_id, media);
    return { ok: true };
}
export async function deleteGroupPicture(conversationId) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!provider.deleteGroupPicture)
        throw new Error('该账号不支持删除群头像');
    await provider.deleteGroupPicture(pa, conv.wa_chat_id);
    return { ok: true };
}
export async function setMemberLabel(conversationId, label) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!provider.setMemberLabel)
        throw new Error('该账号不支持群昵称标签');
    await provider.setMemberLabel(pa, conv.wa_chat_id, label);
    return { ok: true };
}
export async function revokeGroupInvite(conversationId) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (!provider.revokeGroupInvite)
        throw new Error('该账号不支持重置邀请码');
    return provider.revokeGroupInvite(pa, conv.wa_chat_id);
}
export async function getGroupJoinInfo(accountId, code) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.getGroupJoinInfo)
        throw new Error('该账号不支持查看群邀请');
    return provider.getGroupJoinInfo(pa, code);
}
export async function joinGroup(accountId, inviteCode) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.joinGroup)
        throw new Error('该账号不支持加入群组');
    return provider.joinGroup(pa, inviteCode);
}
export async function getChannel(accountId, channelId) {
    const account = accountRow(accountId);
    if (!account)
        return null;
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    return (await provider.getChannel?.(pa, channelId)) ?? null;
}
export async function demoteChannelAdmin(accountId, channelId, userId) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.demoteChannelAdmin)
        throw new Error('该账号不支持');
    await provider.demoteChannelAdmin(pa, channelId, userId);
    return { ok: true };
}
export async function transferChannelOwner(accountId, channelId, userId) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.transferChannelOwner)
        throw new Error('该账号不支持');
    await provider.transferChannelOwner(pa, channelId, userId);
    return { ok: true };
}
export async function deleteChannelById(accountId, channelId) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.deleteChannelById)
        throw new Error('该账号不支持');
    await provider.deleteChannelById(pa, channelId);
    return { ok: true };
}
export async function getLabel(accountId, labelId) {
    const account = accountRow(accountId);
    if (!account)
        return null;
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    return (await provider.getLabel?.(pa, labelId)) ?? null;
}
export async function upsertLabel(accountId, labelId, input) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.upsertLabel)
        throw new Error('该账号不支持标签编辑');
    return provider.upsertLabel(pa, labelId, input);
}
export async function deleteLabel(accountId, labelId) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.deleteLabel)
        throw new Error('该账号不支持标签编辑');
    await provider.deleteLabel(pa, labelId);
    return { ok: true };
}
export async function getLabelChats(accountId, labelId) {
    const account = accountRow(accountId);
    if (!account)
        return [];
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    return (await provider.getLabelChats?.(pa, labelId)) ?? [];
}
export async function listProviderTemplates(accountId) {
    const account = accountRow(accountId);
    if (!account)
        return [];
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    return (await provider.listProviderTemplates?.(pa)) ?? [];
}
export async function sendProviderTemplate(conversationId, input) {
    const { conv, provider, pa, account } = await providerContext(conversationId);
    if (!provider.sendProviderTemplate)
        throw new Error('该账号不支持模板消息发送');
    const sent = await provider.sendProviderTemplate(pa, conv.wa_chat_id, input);
    return ingest(account.id, {
        waChatId: conv.wa_chat_id,
        text: '[模板消息]',
        type: 'template',
        fromMe: true,
        waMessageId: String(sent?.messageId ?? sent?.id ?? '') || undefined,
        isGroup: Boolean(conv.is_group),
    });
}
export async function setPresence(accountId, available) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.setPresence)
        throw new Error('该账号不支持在线状态');
    await provider.setPresence(pa, available);
    return { ok: true };
}
export async function convertVoice(accountId, base64) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.convertVoice)
        throw new Error('该账号不支持语音转换');
    return provider.convertVoice(pa, base64);
}
export async function convertVideo(accountId, base64) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    if (!provider.convertVideo)
        throw new Error('该账号不支持视频转换');
    return provider.convertVideo(pa, base64);
}
export async function pinChat(conversationId, pinned) {
    const { conv, provider, pa } = await providerContext(conversationId);
    if (provider.pinChat)
        await provider.pinChat(pa, conv.wa_chat_id, pinned);
    return { ok: true };
}
export async function searchGlobal(accountId, query, limit = 50) {
    const account = accountRow(accountId);
    if (!account)
        return [];
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    return (await provider.searchGlobal?.(pa, query, limit)) ?? [];
}
function toHit(r) {
    return {
        id: r.id,
        conversationId: r.conversation_id,
        accountId: r.account_id,
        contactName: r.contact_name,
        direction: r.direction,
        text: r.text,
        translation: r.translation,
        createdAt: r.created_at,
    };
}
/**
 * Full-text search over stored messages.
 *
 * Uses the trigram FTS index when available (substring matching works for CJK
 * too) and falls back to LIKE — which cannot use an index and degrades to a
 * full scan — only for very short queries or if the index is unavailable.
 */
export function searchMessages(query, accountId, opts = {}) {
    const q = query.trim();
    if (!q)
        return [];
    const db = getDb();
    const includeArchived = opts.includeArchived ? 1 : 0;
    // trigram needs at least 3 characters to form a single token.
    if (hasFts() && q.length >= 3) {
        try {
            // A quoted string is a valid FTS5 literal; double quotes are escaped by doubling.
            const match = `"${q.replace(/"/g, '""')}"`;
            const rows = db
                .prepare(`SELECT m.id, m.conversation_id, m.direction, m.text, m.translation, m.created_at,
                  ct.name AS contact_name, c.account_id
           FROM messages_fts f
           JOIN messages m ON m.rowid = f.rowid
           JOIN conversations c ON c.id = m.conversation_id
           JOIN contacts ct ON ct.id = c.contact_id
           JOIN accounts a ON a.id = c.account_id
           WHERE messages_fts MATCH ?
             AND (? = 1 OR COALESCE(a.archived, 0) = 0)
             AND (? IS NULL OR c.account_id = ?)
           ORDER BY m.created_at DESC LIMIT 80`)
                .all(match, includeArchived, accountId ?? null, accountId ?? null);
            if (rows.length > 0)
                return rows.map(toHit);
        }
        catch {
            /* fall through to LIKE */
        }
    }
    // Escape LIKE wildcards so a "%"/"_" query doesn't match everything.
    const escaped = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    const like = `%${escaped}%`;
    const rows = db
        .prepare(`SELECT m.id, m.conversation_id, m.direction, m.text, m.translation, m.created_at,
              ct.name AS contact_name, c.account_id
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       JOIN contacts ct ON ct.id = c.contact_id
       JOIN accounts a ON a.id = c.account_id
       WHERE (m.text LIKE ? ESCAPE '\\' OR m.translation LIKE ? ESCAPE '\\')
         AND (? = 1 OR COALESCE(a.archived, 0) = 0)
         AND (? IS NULL OR c.account_id = ?)
       ORDER BY m.created_at DESC LIMIT 80`)
        .all(like, like, includeArchived, accountId ?? null, accountId ?? null);
    return rows.map(toHit);
}
/** Same search, scoped to one conversation (the in-chat search box). */
export function searchInConversation(conversationId, query, limit = 50) {
    const q = query.trim();
    if (!q)
        return [];
    const db = getDb();
    const cap = Math.min(Math.max(Math.trunc(limit) || 50, 1), 200);
    if (hasFts() && q.length >= 3) {
        try {
            const match = `"${q.replace(/"/g, '""')}"`;
            const rows = db
                .prepare(`SELECT m.* FROM messages_fts f JOIN messages m ON m.rowid = f.rowid
           WHERE messages_fts MATCH ? AND m.conversation_id = ?
           ORDER BY m.created_at DESC LIMIT ?`)
                .all(match, conversationId, cap);
            if (rows.length > 0)
                return rows.map(messageDto);
        }
        catch {
            /* fall through */
        }
    }
    const escaped = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    const rows = db
        .prepare("SELECT * FROM messages WHERE conversation_id = ? AND (text LIKE ? ESCAPE '\\' OR translation LIKE ? ESCAPE '\\') ORDER BY created_at DESC LIMIT ?")
        .all(conversationId, `%${escaped}%`, `%${escaped}%`, cap);
    return rows.map(messageDto);
}
/** One page of history before `beforeCreatedAt`, for "load earlier messages". */
export function listMessagesBefore(conversationId, beforeCreatedAt, limit = 60, beforeId = '') {
    const db = getDb();
    const cap = Math.min(Math.max(Math.trunc(limit) || 60, 1), 300);
    const before = Number.isFinite(beforeCreatedAt) && beforeCreatedAt > 0 ? beforeCreatedAt : Date.now() + 1;
    // `created_at` alone is not unique (several messages can share a millisecond),
    // so use (created_at, id) as the cursor; otherwise the next page silently
    // skips every message that shares the boundary timestamp.
    const sql = beforeId
        ? `SELECT * FROM (
         SELECT * FROM messages
          WHERE conversation_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
          ORDER BY created_at DESC, id DESC LIMIT ?
       ) ORDER BY created_at ASC, id ASC`
        : `SELECT * FROM (
         SELECT * FROM messages
          WHERE conversation_id = ? AND created_at < ?
          ORDER BY created_at DESC, id DESC LIMIT ?
       ) ORDER BY created_at ASC, id ASC`;
    const rows = (beforeId
        ? db.prepare(sql).all(conversationId, before, before, beforeId, cap)
        : db.prepare(sql).all(conversationId, before, cap));
    const oldest = rows.length > 0 ? rows[0] : null;
    return {
        messages: rows.map(messageDto),
        hasMore: rows.length === cap,
        oldestAt: oldest?.created_at ?? null,
        oldestId: oldest?.id ?? null,
    };
}
/**
 * Messages strictly newer than the (created_at, id) cursor.
 *
 * The open chat only needs what arrived since it last looked; re-downloading a
 * fixed 120-row page every few seconds was the biggest repeated payload on a
 * phone link and the reason a message could appear seconds late.
 */
export function listMessagesAfter(conversationId, afterCreatedAt, afterId = '', limit = 200) {
    const db = getDb();
    const cap = Math.min(Math.max(Math.trunc(Number(limit) || 200), 1), 500);
    const after = Number.isFinite(afterCreatedAt) && afterCreatedAt > 0 ? afterCreatedAt : 0;
    // (created_at, id) is the cursor: several messages can share a millisecond,
    // and a bare timestamp would either repeat or skip the boundary rows.
    const rows = (afterId
        ? db
            .prepare(`SELECT * FROM messages
            WHERE conversation_id = ? AND (created_at > ? OR (created_at = ? AND id > ?))
            ORDER BY created_at ASC, id ASC LIMIT ?`)
            .all(conversationId, after, after, afterId, cap)
        : db
            .prepare(`SELECT * FROM messages WHERE conversation_id = ? AND created_at > ?
            ORDER BY created_at ASC, id ASC LIMIT ?`)
            .all(conversationId, after, cap));
    return rows.map(messageDto);
}
/**
 * New inbound messages across an account, for the HTTP fallback poll that keeps
 * phones receiving messages when the realtime socket is stalled on a lossy
 * cross-border link.
 *
 * The cursor is SQLite's insertion rowid, not the WhatsApp `created_at`: a
 * delayed/offline message can arrive with an old timestamp and must still be
 * delivered. A first call without `afterRow` only returns the current high
 * water mark, so enabling the poll never replays history as notifications.
 */
export function listAccountActivity(opts = {}) {
    const db = getDb();
    const accountId = opts.accountId ?? null;
    const cap = Math.min(Math.max(Math.trunc(Number(opts.limit) || 100), 1), 200);
    const afterRaw = opts.afterRow;
    if (afterRaw === undefined || afterRaw === null || !Number.isFinite(Number(afterRaw))) {
        const max = db.prepare('SELECT COALESCE(MAX(rowid), 0) AS row FROM messages').get();
        return { messages: [], cursor: { row: Number(max?.row ?? 0), id: '' } };
    }
    const afterRow = Math.max(0, Math.trunc(Number(afterRaw)));
    const afterId = String(opts.afterId ?? '');
    const rows = db
        .prepare(`SELECT m.*, m.rowid AS _activity_rowid, m.rowid > COALESCE(c.read_rowid, 0) AS _activity_unread,
              c.is_group AS _conv_is_group, c.muted AS _conv_muted,
              ct.name AS _contact_name, ct.wa_id AS _contact_wa_id, ct.push_name AS _contact_push_name
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         JOIN accounts a ON a.id = m.account_id AND COALESCE(a.archived, 0) = 0
         LEFT JOIN contacts ct ON ct.id = c.contact_id
        WHERE m.direction = 'in' AND m.type != 'revoked'
          AND (? IS NULL OR m.account_id = ?)
          AND (m.rowid > ? OR (? <> '' AND m.rowid = ? AND m.id <> ?))
        ORDER BY m.rowid ASC LIMIT ?`)
        .all(accountId, accountId, afterRow, afterId, afterRow, afterId, cap);
    if (rows.length === 0)
        return { messages: [], cursor: { row: afterRow, id: afterId } };
    const messages = rows.map((row) => ({
        conversationId: row.conversation_id,
        accountId: row.account_id,
        contactName: contactNotificationName({ name: row._contact_name, wa_id: row._contact_wa_id, push_name: row._contact_push_name }, Boolean(row._conv_is_group)) ?? '',
        isGroup: Boolean(row._conv_is_group),
        muted: Boolean(row._conv_muted),
        unread: Boolean(row._activity_unread),
        message: messageDto(row),
    }));
    const last = rows[rows.length - 1];
    return {
        messages,
        cursor: { row: Number(last._activity_rowid ?? afterRow), id: last.id },
    };
}
/** Messages flagged as pinned in this conversation (newest first). */
export function listPinnedMessages(conversationId, limit = 5) {
    const rows = getDb()
        .prepare('SELECT * FROM messages WHERE conversation_id = ? AND pinned = 1 ORDER BY created_at DESC LIMIT ?')
        .all(conversationId, Math.min(Math.max(Math.trunc(limit) || 5, 1), 20));
    return rows.map(messageDto);
}
/** Contacts with their conversation id (if a chat exists). */
export function listContacts(accountId) {
    const rows = getDb()
        .prepare(`SELECT ct.*, c.id AS conversation_id, c.unread, c.is_group,
         COALESCE((SELECT created_at FROM messages m WHERE m.conversation_id = c.id
           ORDER BY created_at DESC LIMIT 1), c.last_message_at, 0) AS last_message_at
       FROM contacts ct
       LEFT JOIN conversations c ON c.contact_id = ct.id
       WHERE (? IS NULL OR ct.account_id = ?)
         AND COALESCE((SELECT archived FROM accounts WHERE id = ct.account_id), 0) = 0
       ORDER BY last_message_at DESC, ct.name COLLATE NOCASE ASC
       LIMIT 1000`)
        .all(accountId ?? null, accountId ?? null);
    return rows.map((r) => ({
        id: r.id,
        accountId: r.account_id,
        name: r.name,
        waId: r.wa_id,
        language: r.language,
        avatar: r.avatar,
        note: r.note ?? null,
        verifiedName: r.verified_name ?? null,
        isBusiness: Boolean(r.is_business),
        pushName: r.push_name ?? null,
        username: r.username ?? null,
        about: r.about ?? null,
        isMyContact: Boolean(r.is_my_contact),
        isGroup: Boolean(r.is_group),
        conversationId: r.conversation_id ?? null,
        lastMessageAt: r.last_message_at ?? 0,
        unread: r.unread ?? 0,
    }));
}
/** Creates an empty conversation for a contact (used by the contacts page). */
export function createConversationForContact(accountId, waId, name, isGroup = false) {
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    const digits = String(waId).trim();
    const chatId = digits.includes('@') ? digits : `${digits}@c.us`;
    restoreDeletedConversation(accountId, chatId);
    const conv = ensureConversation(accountId, chatId, name || digits.replace(/@.*$/, ''), isGroup);
    return conversationDto(conv.id);
}
function phoneDigits(value) {
    const digits = String(value ?? '').replace(/\D/g, '');
    return /^\d{7,15}$/.test(digits) ? digits : '';
}
function mergeContacts(keepId, dropId) {
    if (!keepId || !dropId || keepId === dropId)
        return keepId;
    const db = getDb();
    const keep = db.prepare('SELECT * FROM contacts WHERE id = ?').get(keepId);
    const drop = db.prepare('SELECT * FROM contacts WHERE id = ?').get(dropId);
    if (!keep)
        return dropId;
    if (!drop)
        return keepId;
    db.prepare('UPDATE conversations SET contact_id = ? WHERE contact_id = ?').run(keepId, dropId);
    // Free the unique (account_id, wa_id) slot before giving it to the surviving row.
    db.prepare("UPDATE contacts SET wa_id = wa_id || '#merged-' || id WHERE id = ?").run(dropId);
    const keepPhone = phoneDigits(keep.wa_id);
    const dropPhone = phoneDigits(drop.wa_id);
    const number = keepPhone || dropPhone || keep.wa_id;
    const preferSaved = Boolean(drop.is_my_contact) && !Boolean(keep.is_my_contact);
    const name = preferSaved ? drop.name || keep.name : keep.name || drop.name;
    try {
        db.prepare(`UPDATE contacts SET wa_id=?, name=?, language=?, avatar=?, note=?, verified_name=?, is_business=?,
         push_name=?, username=?, about=?, is_my_contact=?, lid=? WHERE id=?`).run(number, name, keep.language || drop.language || 'en', keep.avatar || drop.avatar, keep.note || drop.note, keep.verified_name || drop.verified_name, Math.max(Number(keep.is_business) || 0, Number(drop.is_business) || 0), keep.push_name || drop.push_name, keep.username || drop.username, keep.about || drop.about, Math.max(Number(keep.is_my_contact) || 0, Number(drop.is_my_contact) || 0), keep.lid || drop.lid, keepId);
    }
    catch {
        /* keep the original row if a constraint still refuses */
    }
    try {
        db.prepare('DELETE FROM contacts WHERE id = ?').run(dropId);
    }
    catch {
        /* ignore */
    }
    return keepId;
}
/** Moves all messages/flags of `dropId` into `keepId`, then deletes the duplicate. */
export function mergeConversations(keepId, dropId) {
    if (!keepId || !dropId || keepId === dropId)
        return keepId;
    const db = getDb();
    const keep = db.prepare('SELECT * FROM conversations WHERE id = ?').get(keepId);
    const drop = db.prepare('SELECT * FROM conversations WHERE id = ?').get(dropId);
    if (!keep)
        return dropId;
    if (!drop)
        return keepId;
    db.prepare('UPDATE messages SET conversation_id = ? WHERE conversation_id = ?').run(keepId, dropId);
    db.prepare(`UPDATE conversations SET unread = unread + ?, pinned = MAX(pinned, ?), muted = MAX(muted, ?),
       archived = MAX(archived, ?), last_message_at = MAX(last_message_at, ?),
       sync_status = NULL, sync_total = 0, sync_fetched = 0, last_synced_at = NULL
     WHERE id = ?`).run(drop.unread, drop.pinned, drop.muted, drop.archived, drop.last_message_at, keepId);
    db.prepare('DELETE FROM conversations WHERE id = ?').run(dropId);
    if (keep.contact_id !== drop.contact_id) {
        mergeContacts(keep.contact_id, drop.contact_id);
    }
    return keepId;
}
/** Makes every spelling of one person (phone / @lid / @s.whatsapp.net) point at one conversation. */
export function canonicalizeConversation(conversationId, phone) {
    const digits = phoneDigits(phone);
    if (!digits)
        return conversationId;
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv || conv.is_group)
        return conversationId;
    const target = `${digits}@c.us`;
    if (conv.wa_chat_id === target)
        return conversationId;
    const twin = db
        .prepare('SELECT * FROM conversations WHERE account_id = ? AND wa_chat_id = ? AND id <> ?')
        .get(conv.account_id, target, conversationId);
    const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(conv.contact_id);
    const contactTwin = db
        .prepare('SELECT * FROM contacts WHERE account_id = ? AND wa_id = ? AND id <> ?')
        .get(conv.account_id, digits, conv.contact_id);
    const lid = /@lid$/i.test(conv.wa_chat_id) ? conv.wa_chat_id.replace(/@.*$/, '') : contact?.lid ?? null;
    if (contactTwin) {
        const keepContactId = mergeContacts(contactTwin.id, conv.contact_id);
        db.prepare('UPDATE conversations SET contact_id = ? WHERE id = ?').run(keepContactId, conversationId);
        if (lid)
            db.prepare('UPDATE contacts SET lid = COALESCE(lid, ?) WHERE id = ?').run(lid, keepContactId);
    }
    else {
        try {
            db.prepare('UPDATE contacts SET wa_id = ?, lid = COALESCE(lid, ?) WHERE id = ?').run(digits, lid, conv.contact_id);
        }
        catch {
            /* ignore */
        }
    }
    if (twin) {
        const keepConvId = twin.id < conversationId ? twin.id : conversationId;
        const dropConvId = keepConvId === twin.id ? conversationId : twin.id;
        return mergeConversations(keepConvId, dropConvId);
    }
    db.prepare('UPDATE conversations SET wa_chat_id = ? WHERE id = ?').run(target, conversationId);
    return conversationId;
}
const dedupeTimers = new Map();
/** Debounced duplicate repair after a new LID-keyed chat appears. */
export function scheduleDedupe(accountId) {
    const current = dedupeTimers.get(accountId);
    if (current)
        clearTimeout(current);
    dedupeTimers.set(accountId, setTimeout(() => {
        dedupeTimers.delete(accountId);
        void dedupeAccountConversations(accountId).catch(() => { });
    }, 700));
}
/** Resolves LID/alt spellings to phone numbers and merges conversations that name the same person. */
export async function dedupeAccountConversations(accountId) {
    const db = getDb();
    const account = accountRow(accountId);
    if (!account)
        return 0;
    const provider = await providerFor(toProviderAccount(account));
    const pa = toProviderAccount(account);
    const rows = db
        .prepare(`SELECT c.*, ct.wa_id AS contact_wa, ct.lid AS contact_lid
       FROM conversations c JOIN contacts ct ON ct.id = c.contact_id
       WHERE c.account_id = ? AND c.is_group = 0`)
        .all(accountId);
    const before = rows.length;
    for (const row of rows) {
        try {
            const chatDigits = phoneDigits(row.wa_chat_id);
            const privacy = /@lid$/i.test(row.wa_chat_id);
            const lid = row.contact_lid || (privacy ? chatDigits : '');
            let phone = privacy ? accountLidPhone(accountId, lid) || '' : chatDigits;
            if (!phone && /@lid$/i.test(row.wa_chat_id)) {
                phone = (await provider.getContactPhone?.(pa, row.wa_chat_id)) ?? '';
                if (phoneDigits(phone) === chatDigits)
                    phone = '';
            }
            // ensureConversation stores the raw LID digits in wa_id until resolved.
            // Those digits are not evidence of a phone number.
            const contactPhone = phoneDigits(row.contact_wa);
            if (!phone && (!/@lid$/i.test(row.wa_chat_id) || contactPhone !== chatDigits))
                phone = contactPhone;
            if (phone)
                canonicalizeConversation(row.id, phone);
        }
        catch {
            /* one bad row must not stop the repair */
        }
    }
    const after = db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE account_id = ? AND is_group = 0').get(accountId).n;
    return Math.max(0, before - after);
}
/** Refreshes name / push name / avatar / number / group picture from WhatsApp. */
export async function refreshConversationContact(conversationId) {
    const db = getDb();
    let conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv)
        return null;
    const account = accountRow(conv.account_id);
    if (!account || account.provider !== 'openwa')
        return null;
    const pa = toProviderAccount(account);
    const sessionId = String(pa.config.sessionId ?? '');
    if (!sessionId)
        return null;
    const { getContactById, normalizeChatId, listContacts: listWaContacts, getProfilePictures } = await import('./providers/openwa.js');
    const provider = await providerFor(pa);
    let resolvedId = conversationId;
    if (conv.is_group) {
        try {
            const info = await provider.getGroupInfo?.(pa, conv.wa_chat_id);
            if (info) {
                const name = String(info.name ?? '').trim();
                if (name)
                    db.prepare('UPDATE contacts SET name = ? WHERE id = ?').run(name, conv.contact_id);
                if (info.description)
                    db.prepare('UPDATE contacts SET about = ? WHERE id = ?').run(String(info.description), conv.contact_id);
            }
            const picture = await provider.getGroupPicture?.(pa, conv.wa_chat_id);
            if (picture)
                db.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run(picture, conv.contact_id);
        }
        catch {
            /* best effort */
        }
    }
    else {
        let contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(conv.contact_id);
        const convChatId = conv.wa_chat_id;
        const digits = phoneDigits(contact?.wa_id);
        const knownPhone = /@lid$/i.test(convChatId) && digits === convChatId.split('@')[0] ? '' : digits;
        const candidates = contactPictureIds(convChatId, knownPhone, contact?.lid ?? '');
        let info = null;
        for (const candidate of candidates) {
            info = await getContactById(pa, sessionId, candidate);
            if (info)
                break;
        }
        if (!info) {
            try {
                const all = await listWaContacts(pa, sessionId, 1000);
                info = all.find((c) => String(c?.id ?? '') === convChatId ||
                    normalizeChatId(String(c?.id ?? '')) === convChatId ||
                    (!/@lid$/i.test(convChatId) && digits && !/@lid$/i.test(String(c?.id ?? '')) && String(c?.number ?? '') === digits));
            }
            catch {
                /* ignore */
            }
        }
        const chatDigits = phoneDigits(conv.wa_chat_id);
        const lidHint = /@lid$/i.test(conv.wa_chat_id) ? chatDigits : contact?.lid ?? '';
        const mappedPhone = /@lid$/i.test(conv.wa_chat_id) ? accountLidPhone(conv.account_id, lidHint) : null;
        const infoPhone = phoneDigits(info?.number);
        let phone = /@lid$/i.test(conv.wa_chat_id) && infoPhone === chatDigits ? '' : infoPhone;
        phone = mappedPhone || phone;
        if (!phone && /@lid$/i.test(conv.wa_chat_id)) {
            phone = (await provider.getContactPhone?.(pa, conv.wa_chat_id)) ?? '';
            if (phoneDigits(phone) === chatDigits)
                phone = '';
        }
        if (!phone && !/@lid$/i.test(conv.wa_chat_id)) {
            phone = chatDigits;
        }
        if (!phone && /@lid$/i.test(conv.wa_chat_id)) {
            db.prepare('UPDATE contacts SET lid = COALESCE(lid, ?) WHERE id = ?').run(chatDigits, conv.contact_id);
        }
        if (mappedPhone && lidHint) {
            db.prepare('UPDATE contacts SET lid = COALESCE(lid, ?) WHERE id = ?').run(lidHint, conv.contact_id);
        }
        if (info) {
            const savedName = String(info.name ?? '').trim();
            const pushName = String(info.pushName ?? info.notify ?? '').trim();
            const verified = String(info.verifiedName ?? '').trim();
            const about = String(info.about ?? info.status ?? '').trim();
            const username = String(info.username ?? '').trim();
            const isMyContact = Boolean(info.isMyContact ?? savedName);
            if (savedName && !/^\d+$/.test(savedName)) {
                db.prepare('UPDATE contacts SET name = ?, is_my_contact = 1 WHERE id = ?').run(savedName, conv.contact_id);
            }
            if (pushName)
                db.prepare("UPDATE contacts SET push_name = COALESCE(NULLIF(push_name, ''), ?) WHERE id = ?").run(pushName, conv.contact_id);
            if (verified)
                db.prepare('UPDATE contacts SET verified_name = ? WHERE id = ?').run(verified, conv.contact_id);
            if (about)
                db.prepare('UPDATE contacts SET about = ? WHERE id = ?').run(about, conv.contact_id);
            if (username)
                db.prepare('UPDATE contacts SET username = ? WHERE id = ?').run(username, conv.contact_id);
            if (info.isBusiness || info.isEnterprise)
                db.prepare('UPDATE contacts SET is_business = 1 WHERE id = ?').run(conv.contact_id);
            if (info.profilePicUrl)
                db.prepare("UPDATE contacts SET avatar = COALESCE(NULLIF(avatar, ''), ?) WHERE id = ?").run(info.profilePicUrl, conv.contact_id);
            db.prepare('UPDATE contacts SET is_my_contact = ? WHERE id = ?').run(isMyContact ? 1 : 0, conv.contact_id);
        }
        // Remember the private id even when the phone cannot be resolved (display falls back to pushName).
        if (/@lid$/i.test(conv.wa_chat_id)) {
            db.prepare('UPDATE contacts SET lid = COALESCE(lid, ?) WHERE id = ?').run(conv.wa_chat_id.replace(/@.*$/, ''), conv.contact_id);
        }
        if (phone) {
            resolvedId = canonicalizeConversation(conversationId, phone);
            conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(resolvedId) ?? conv;
            contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(conv.contact_id);
        }
        // Saved URLs expire. Always ask the picture API during an explicit refresh,
        // preserving the original LID if the conversation was canonicalized above.
        const pictureIds = contactPictureIds(convChatId, phone, contact?.lid ?? '');
        let picture = await fetchContactPicture(pa, sessionId, pictureIds);
        if (!picture) {
            for (const id of pictureIds) {
                const pics = await getProfilePictures(pa, sessionId, [id]).catch(() => ({}));
                if (pics[id]) {
                    picture = pics[id];
                    break;
                }
            }
        }
        if (picture)
            db.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run(picture, conv.contact_id);
    }
    const dto = conversationDto(resolvedId);
    if (dto)
        broadcast({ type: 'conversation.updated', conversation: dto });
    return dto;
}
/** Group members with avatars/phone numbers (WhatsApp Web-style contact panel). */
const groupDetailsCache = new Map();
function forgetGroupDetails(accountId, conversationId) {
    const key = `groupDetails:${accountId}:${conversationId}`;
    groupDetailsCache.delete(key);
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(key);
}
/** Drops the cached roster so the next details read refreshes from the gateway
 *  while still painting the saved copy (used by group.join/leave/update). */
export function invalidateGroupDetails(conversationId) {
    const row = getDb().prepare('SELECT account_id FROM conversations WHERE id = ?').get(conversationId);
    if (!row)
        return;
    groupDetailsCache.delete(`groupDetails:${row.account_id}:${conversationId}`);
}
function memberJid(value) {
    const raw = typeof value === 'string' ? value : value?._serialized ?? value?.id?._serialized ?? value?.id ?? '';
    const id = String(raw).replace(/:\d+(?=@)/, '').replace(/@s\.whatsapp\.net$/i, '@c.us');
    return id.includes('@') ? id : id ? `${id}@${id.length >= 14 ? 'lid' : 'c.us'}` : '';
}
/** A real person name: not empty, not '?', not phone-ish and not a raw JID. */
function personName(value) {
    const s = String(value ?? '').trim();
    if (!s || s === '?')
        return '';
    if (/^[+\d\s()@.\-]+$/.test(s))
        return '';
    if (/@(c\.us|lid|s\.whatsapp\.net|g\.us)$/i.test(s))
        return '';
    return s;
}
/** Member rows that came from a sender/placeholder carry no usable name until one is learned. */
function hasRealMemberName(m) {
    const n = String(m.name ?? '').trim();
    return n !== '' && n !== '群成员' && Boolean(personName(n));
}
function directoryEntryOf(c) {
    const id = memberJid(c?.id ?? '');
    const isLid = /@lid$/i.test(id);
    const idDigits = id.split('@')[0] ?? '';
    const number = phoneDigits(c?.number);
    return {
        id,
        lid: isLid ? idDigits : '',
        phone: isLid ? (number && number !== idDigits ? number : '') : number,
        name: personName(c?.name),
        pushName: personName(c?.pushName ?? c?.notify),
        avatar: /^https?:\/\//i.test(String(c?.profilePicUrl ?? '')) ? String(c.profilePicUrl) : '',
        saved: c?.isMyContact === true,
    };
}
function applyDirectoryEntry(m, entry) {
    if (entry.saved)
        m.isSaved = true;
    if (entry.name)
        m.name = entry.name;
    else if (!hasRealMemberName(m) && entry.pushName)
        m.name = entry.pushName;
    if (entry.pushName)
        m.pushName = entry.pushName;
    if (entry.avatar && !m.avatar)
        m.avatar = entry.avatar;
    if (entry.phone && !m.number) {
        m.number = entry.phone;
        m.waId = entry.phone;
    }
    if (entry.lid && entry.lid !== m.lid && !(m.lids ?? []).includes(entry.lid)) {
        m.lids = [...(m.lids ?? []), entry.lid];
    }
    if (!m.lid && entry.lid)
        m.lid = entry.lid;
}
/**
 * Normalizes one group roster row (gateway participant, saved participant or a
 * message sender) against the local contact book.
 *
 * OpenWA's group participant ids are `<phone>@c.us`, or `<lid>@lid` when the
 * phone is unknown, and for a `@lid` participant `number` holds the LID's own
 * digits (not a phone). Keeping those rules straight here is what prevents the
 * same person from appearing once as a phone member and once as a LID member.
 */
function localGroupParticipant(accountId, raw) {
    const jid = memberJid(raw.jid ?? raw.id ?? raw.waId ?? '');
    const digits = jid.split('@')[0] ?? '';
    const isLidJid = /@lid$/i.test(jid);
    const rawNumber = phoneDigits(raw.number);
    let lid = isLidJid ? digits : phoneDigits(raw.lid ?? (Array.isArray(raw.lids) ? raw.lids[0] : ''));
    const explicitPhone = isLidJid
        ? rawNumber && rawNumber !== digits ? rawNumber : ''
        : rawNumber || (/@c\.us$/i.test(jid) ? digits : '');
    // A privacy id must never pick up a same-digit phone contact by accident.
    const contacts = getDb()
        .prepare("SELECT * FROM contacts WHERE account_id = ? AND (wa_id IN (?, ?, ?) OR (lid IS NOT NULL AND lid != '' AND lid = ?))")
        .all(accountId, jid, isLidJid ? '' : digits, explicitPhone || '__no_phone__', lid || '__no_lid__');
    const existing = contacts.find((c) => {
        if (isLidJid) {
            if (lid && c.lid && phoneDigits(c.lid) === lid)
                return true;
            if (c.wa_id === jid)
                return true;
            if (explicitPhone && c.wa_id === explicitPhone && c.lid !== explicitPhone)
                return true;
            return false;
        }
        // Phone-dialect: never match a privacy contact that merely shares the digits.
        return !(c.lid === digits && c.wa_id === digits) && (c.wa_id === jid || c.wa_id === digits || (explicitPhone !== '' && c.wa_id === explicitPhone));
    }) ?? null;
    let phone = explicitPhone;
    if (!phone && isLidJid) {
        if (existing && existing.wa_id && !/@lid$/i.test(existing.wa_id)) {
            const mapped = phoneDigits(existing.wa_id);
            if (mapped && mapped !== digits)
                phone = mapped;
        }
        if (!phone)
            phone = accountLidPhone(accountId, digits) || '';
    }
    if (!phone && !isLidJid)
        phone = digits;
    if (!lid && existing?.lid)
        lid = phoneDigits(existing.lid);
    const lids = Array.from(new Set([
        lid,
        ...(Array.isArray(raw.lids) ? raw.lids.map((v) => phoneDigits(v)) : []),
        ...(existing?.lid ? [phoneDigits(existing.lid)] : []),
    ].filter((v) => Boolean(v) && v !== phone)));
    const saved = personName(raw.name);
    const pushIn = personName(raw.pushName ?? raw.notify);
    const existingName = existing && personName(existing.name) && personName(existing.name) !== phoneDigits(existing.wa_id) ? personName(existing.name) : '';
    const existingPush = personName(existing?.push_name);
    const pushName = pushIn || existingPush || null;
    const display = saved || pushIn || existingName || existingPush || '';
    const name = display || phone || (isLidJid ? '群成员' : digits) || '群成员';
    const waId = phone || jid;
    return {
        id: existing?.id ?? jid,
        jid,
        waId,
        lid: lid || null,
        lids,
        name,
        pushName,
        number: phone || null,
        avatar: raw.avatar || raw.profilePicUrl || existing?.avatar || null,
        isSaved: Boolean(existing?.is_my_contact) || Boolean(raw.isSaved),
        isAdmin: Boolean(raw.isAdmin),
        isSuperAdmin: Boolean(raw.isSuperAdmin),
        isMe: Boolean(raw.isMe),
    };
}
function groupMemberKey(m) {
    if (m.number)
        return `p:${m.number}`;
    if (m.lid)
        return `l:${m.lid}`;
    return `j:${m.jid}`;
}
function mergeGroupMember(a, b) {
    let namePick = '';
    if (hasRealMemberName(a))
        namePick = a.name;
    else if (hasRealMemberName(b))
        namePick = b.name;
    if (!namePick)
        namePick = personName(a.pushName) || personName(b.pushName) || a.name || b.name;
    const pushName = personName(a.pushName) || personName(b.pushName) || a.pushName || b.pushName || null;
    const number = a.number || b.number || null;
    const lids = Array.from(new Set([...a.lids, ...b.lids, ...(a.lid ? [a.lid] : []), ...(b.lid ? [b.lid] : [])].filter(Boolean)));
    const lid = a.lid || b.lid || lids[0] || null;
    const jid = !/@lid$/i.test(a.jid) ? a.jid : !/@lid$/i.test(b.jid) ? b.jid : a.jid || b.jid;
    return {
        ...a,
        ...b,
        id: [a.id, b.id].find((v) => v && /^ct[-_]/.test(v)) ?? a.id ?? b.id,
        jid,
        waId: number || jid,
        lid,
        lids,
        name: namePick || number || '群成员',
        pushName,
        number,
        avatar: a.avatar || b.avatar || null,
        isSaved: Boolean(a.isSaved || b.isSaved),
        isAdmin: Boolean(a.isAdmin || b.isAdmin),
        isSuperAdmin: Boolean(a.isSuperAdmin || b.isSuperAdmin),
        isMe: Boolean(a.isMe || b.isMe),
    };
}
/**
 * Collapses members that are the same person (phone-dialect participant plus
 * the LID sender of their messages, or two gateway rows for one number).
 * `extras` only enrich an existing member unless `allowNew` is set.
 */
function dedupeGroupMembers(base, extras = [], allowNew = true) {
    const byKey = new Map();
    const byPhone = new Map();
    const byLid = new Map();
    const remember = (key, m) => {
        if (m.number)
            byPhone.set(m.number, key);
        for (const l of m.lids)
            byLid.set(l, key);
        if (m.lid)
            byLid.set(m.lid, key);
    };
    const findKey = (m) => {
        const own = groupMemberKey(m);
        if (byKey.has(own))
            return own;
        if (m.number && byPhone.has(m.number))
            return byPhone.get(m.number);
        for (const l of [...m.lids, ...(m.lid ? [m.lid] : [])]) {
            if (byLid.has(l))
                return byLid.get(l);
        }
        // A phone-dialect member can also be matched by the LID list of an existing member.
        if (m.lids.some((l) => byLid.has(l)))
            return byLid.get(m.lids.find((l) => byLid.has(l)));
        return undefined;
    };
    const add = (m, create) => {
        const hit = findKey(m);
        if (hit) {
            const merged = mergeGroupMember(byKey.get(hit), m);
            byKey.set(hit, merged);
            remember(hit, merged);
            return;
        }
        if (!create)
            return;
        const key = groupMemberKey(m);
        byKey.set(key, m);
        remember(key, m);
    };
    for (const m of base)
        add(m, true);
    for (const m of extras)
        add(m, allowNew);
    return [...byKey.values()];
}
function localGroupDetails(conv, previous) {
    const db = getDb();
    const roster = (previous?.participants ?? [])
        .map((p) => localGroupParticipant(conv.account_id, {
        ...p,
        id: p.jid || (p.lid && !p.number ? `${p.lid}@lid` : p.waId),
    }))
        .filter((p) => p.jid);
    // The gateway roster is authoritative. Message senders only ENRICH matching
    // members (name, LID, phone); a former member who once spoke must not show up
    // as an extra row in a group they already left. Without any roster (gateway
    // slow or unavailable) the senders are the only names we have, so they stand in.
    const senders = db
        .prepare('SELECT sender_id, sender_name, sender_phone FROM messages WHERE conversation_id = ? AND sender_id IS NOT NULL ORDER BY created_at DESC LIMIT 1000')
        .all(conv.id);
    const senderMembers = senders
        .map((row) => localGroupParticipant(conv.account_id, { id: row.sender_id, pushName: row.sender_name, number: row.sender_phone }))
        .filter((m) => m.jid);
    const participants = roster.length > 0 ? dedupeGroupMembers(roster, senderMembers, false) : dedupeGroupMembers(senderMembers);
    const contact = conversationDto(conv.id)?.contact ?? null;
    const senderAvatars = {};
    const senderPhones = {};
    for (const p of participants) {
        // Keep typed keys; a private ID is never a same-digit phone alias.
        if (p.avatar)
            senderAvatars[p.jid] = p.avatar;
        if (p.number)
            senderPhones[p.jid] = p.number;
    }
    const counts = db.prepare("SELECT SUM(starred = 1) AS starred, SUM(type IN ('image','video')) AS media FROM messages WHERE conversation_id = ?").get(conv.id);
    return {
        isGroup: true, contact, group: previous?.group ?? { id: conv.wa_chat_id, name: contact?.name ?? '', description: contact?.about ?? '', picture: contact?.avatar ?? null },
        participants, senderAvatars, senderPhones,
        starredCount: counts.starred || 0, mediaCount: counts.media || 0,
    };
}
/** IDs whose by-id name lookup recently came back empty; avoids re-asking every refresh. */
const groupNameLookupMiss = new Map();
/** Returns local group data immediately; shared gateway reads enrich it later. */
export async function getConversationDetails(conversationId, force = false) {
    const conv = getDb().prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv)
        throw new Error('会话不存在');
    if (!conv.is_group) {
        // 1:1 chats used to AWAIT a gateway contact refresh on every open — with a
        // busy sync queue the chat header/avatar lagged behind the messages. Return
        // local details instantly and refresh in the background instead.
        if (force) {
            void refreshConversationContact(conversationId).catch(() => { });
        }
        const fresh = getDb().prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId) ?? conv;
        return {
            isGroup: false,
            contact: conversationDto(conversationId)?.contact ?? null,
            starredCount: getDb().prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND starred = 1').get(conversationId).n,
            mediaCount: getDb()
                .prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND type IN ('image','video')")
                .get(conversationId).n,
            participants: [],
            group: null,
        };
    }
    const key = `groupDetails:${conv.account_id}:${conv.id}`;
    let state = groupDetailsCache.get(key);
    if (!state) {
        let saved;
        try {
            saved = JSON.parse(getSetting(key, '{}'));
        }
        catch { /* no saved roster */ }
        state = { details: localGroupDetails(conv, saved), at: 0, refreshing: false, error: '' };
        groupDetailsCache.set(key, state);
        if (groupDetailsCache.size > 200) {
            for (const [oldKey, old] of groupDetailsCache)
                if (!old.refreshing && oldKey !== key) {
                    groupDetailsCache.delete(oldKey);
                    break;
                }
        }
    }
    if (!state.refreshing && (force || Date.now() - state.at > (state.error ? 30_000 : 300_000))) {
        state.refreshing = true;
        state.error = '';
        const current = state;
        void refreshConversationDetails(conversationId).then((details) => {
            if (!getDb().prepare('SELECT 1 FROM conversations WHERE id = ?').get(conversationId))
                return;
            current.details = details;
            setSetting(key, JSON.stringify(details));
            // Names that neither the roster nor the address book knew are filled in
            // by the by-id contact route afterwards, so a large group does not wait
            // on dozens of paced reads before it appears.
            void enrichNamelessMembers(conversationId).catch(() => { });
        }).catch((e) => { current.error = e.message || '群成员资料读取失败'; }).finally(() => {
            current.refreshing = false;
            current.at = Date.now();
            if (getDb().prepare('SELECT 1 FROM conversations WHERE id = ?').get(conversationId))
                broadcast({ type: 'conversation.details', conversationId });
        });
    }
    state.details = localGroupDetails(conv, state.details);
    return { ...state.details, refreshing: state.refreshing, error: state.error || null };
}
async function refreshConversationDetails(conversationId) {
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv)
        throw new Error('会话不存在');
    const account = accountRow(conv.account_id);
    if (!account)
        throw new Error('账号不存在');
    const refreshed = conv.is_group ? null : await refreshConversationContact(conversationId).catch(() => null);
    const resolvedId = refreshed?.id ?? conversationId;
    const fresh = db.prepare('SELECT * FROM conversations WHERE id = ?').get(resolvedId) ?? conv;
    const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(fresh.contact_id);
    if (!fresh.is_group) {
        return {
            isGroup: false,
            contact: conversationDto(resolvedId)?.contact ?? null,
            starredCount: db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND starred = 1').get(resolvedId).n,
            mediaCount: db
                .prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND type IN ('image','video')")
                .get(resolvedId).n,
            participants: [],
            group: null,
        };
    }
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    const sessionId = String(pa.config.sessionId ?? '');
    const assertGroupExists = () => {
        if (!db.prepare('SELECT 1 FROM conversations WHERE id = ? AND account_id = ?').get(fresh.id, fresh.account_id))
            throw new Error('会话已删除');
    };
    const info = await provider.getGroupInfo?.(pa, fresh.wa_chat_id);
    assertGroupExists();
    if (!info)
        throw new Error('群成员资料暂时不可用，请重试');
    const rawList = Array.isArray(info?.participants) ? info.participants : [];
    const initialMembers = dedupeGroupMembers(rawList
        .map((p) => localGroupParticipant(fresh.account_id, typeof p === 'string' ? { id: p } : { ...p, id: memberJid(p.id ?? p.jid) }))
        .filter((m) => m.jid));
    const state = groupDetailsCache.get(`groupDetails:${fresh.account_id}:${fresh.id}`);
    const publishMembers = (members) => {
        assertGroupExists();
        if (!state)
            return;
        state.details = localGroupDetails(fresh, { ...state.details, participants: members });
        broadcast({ type: 'conversation.details', conversationId: fresh.id });
    };
    publishMembers(initialMembers);
    const { getProfilePictures, getProfilePicture, listContacts, getContactById } = await import('./providers/openwa.js');
    // OpenWA on Baileys lists only the saved address book in GET /contacts; a
    // peer known only by its push name still resolves through GET /contacts/:id.
    // Page the directory and match members by JID, LID and phone — never by
    // guessing that a LID's digits are a phone number.
    const directory = [];
    try {
        for (let offset = 0; offset < 3000; offset += 1000) {
            const page = await listContacts(pa, sessionId, 1000, offset);
            assertGroupExists();
            if (!Array.isArray(page) || page.length === 0)
                break;
            directory.push(...page);
            if (page.length < 1000)
                break;
        }
    }
    catch {
        /* the directory is optional: the roster already painted */
    }
    const byId = new Map();
    const byLid = new Map();
    const byPhone = new Map();
    for (const c of directory) {
        const entry = directoryEntryOf(c);
        if (!entry.id)
            continue;
        if (!byId.has(entry.id))
            byId.set(entry.id, entry);
        if (entry.lid && !byLid.has(entry.lid))
            byLid.set(entry.lid, entry);
        if (entry.phone && !byPhone.has(entry.phone))
            byPhone.set(entry.phone, entry);
    }
    let members = initialMembers;
    for (const p of members) {
        const pLid = p.lid || (/@lid$/i.test(p.jid) ? p.jid.split('@')[0] : '');
        const entry = byId.get(p.jid) ||
            (p.number ? byId.get(`${p.number}@c.us`) : undefined) ||
            (pLid ? byLid.get(pLid) : undefined) ||
            (p.number ? byPhone.get(p.number) : undefined);
        if (entry)
            applyDirectoryEntry(p, entry);
    }
    members = dedupeGroupMembers(members);
    publishMembers(members);
    const senderRows = db
        .prepare('SELECT id, wa_message_id, sender_id, sender_name, sender_phone, text, mentions_json FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 2000')
        .all(resolvedId);
    const senderIds = new Set(senderRows.map((row) => String(row.sender_id ?? '')).filter(Boolean));
    const missingSenderIds = senderRows
        .filter((row) => !row.sender_id && row.wa_message_id)
        .map((row) => String(row.wa_message_id));
    if (missingSenderIds.length > 0) {
        const recovered = lookupStoredSenders(sessionId, missingSenderIds);
        const patch = db.prepare("UPDATE messages SET sender_id = COALESCE(sender_id, ?), sender_name = CASE WHEN sender_name IS NULL OR sender_name = '?' THEN ? ELSE sender_name END WHERE id = ?");
        for (const row of senderRows) {
            if ((row.sender_id && row.sender_name && row.sender_name !== '?') || !row.wa_message_id)
                continue;
            const stored = recovered.get(row.wa_message_id);
            if (!stored)
                continue;
            const participantDigits = memberJid(stored.participant);
            if (participantDigits)
                senderIds.add(participantDigits);
            try {
                patch.run(participantDigits || null, stored.pushName || null, row.id);
            }
            catch {
                /* best effort */
            }
        }
    }
    // Message senders that match a roster member enrich that member's name and
    // LID (a LID sender whose phone is known collapses onto the phone member).
    const messageMembers = senderRows
        .map((row) => localGroupParticipant(fresh.account_id, { id: row.sender_id, pushName: row.sender_name, number: row.sender_phone }))
        .filter((m) => m.jid);
    const beforeNames = members.map((m) => `${m.jid}:${m.name}`).join('|');
    members = dedupeGroupMembers(members, messageMembers, members.length === 0);
    if (members.map((m) => `${m.jid}:${m.name}`).join('|') !== beforeNames)
        publishMembers(members);
    const ids = [...new Set([...members.map((m) => m.jid), ...[...senderIds].map(memberJid)])].filter(Boolean);
    let pics = {};
    try {
        for (let i = 0; i < ids.length; i += 50) {
            const chunk = ids.slice(i, i + 50);
            const result = await getProfilePictures(pa, sessionId, chunk);
            assertGroupExists();
            Object.assign(pics, result);
            for (const id of chunk) {
                const member = members.find((p) => p.jid === id);
                const known = member ? member.avatar : null;
                if (!pics[id] && !known)
                    pics[id] = await getProfilePicture(pa, sessionId, id).catch(() => null);
                assertGroupExists();
                if (member && pics[id]) {
                    member.avatar = pics[id];
                    publishMembers(members);
                }
            }
        }
    }
    catch {
        /* best effort */
    }
    assertGroupExists();
    const participants = [];
    for (const m of members) {
        const rawId = m.jid;
        if (!rawId)
            continue;
        const phone = m.number || '';
        const display = hasRealMemberName(m) ? m.name : personName(m.pushName) || '';
        const pushName = personName(m.pushName) || null;
        const lidDigits = m.lid || (/@lid$/i.test(rawId) ? rawId.replace(/@.*$/, '') : '');
        const waId = phone || rawId;
        const avatar = m.avatar || null;
        let existing = db
            .prepare('SELECT * FROM contacts WHERE account_id = ? AND id = ? LIMIT 1')
            .get(fresh.account_id, m.id);
        if (!existing && m.id !== rawId) {
            existing = db
                .prepare('SELECT * FROM contacts WHERE account_id = ? AND id = ? LIMIT 1')
                .get(fresh.account_id, rawId);
        }
        const name = display || pushName || phone || (m.lid ? m.name : '') || rawId;
        if (existing) {
            db.prepare(`UPDATE contacts SET name = CASE WHEN ? != '' THEN ? ELSE name END,
           push_name = COALESCE(NULLIF(?, ''), push_name), avatar = COALESCE(?, avatar),
           lid = COALESCE(NULLIF(?, ''), lid),
           is_my_contact = CASE WHEN ? = 1 THEN 1 ELSE is_my_contact END WHERE id = ?`).run(display, display, pushName ?? '', avatar || existing.avatar || null, lidDigits, m.isSaved ? 1 : 0, existing.id);
            // A member first stored under its LID can now be confirmed as a phone
            // contact; only move wa_id when no other row already holds that phone.
            if (phone && existing.wa_id !== phone && /@lid$/i.test(existing.wa_id)) {
                const clash = db
                    .prepare('SELECT id FROM contacts WHERE account_id = ? AND wa_id = ? AND id != ? LIMIT 1')
                    .get(fresh.account_id, phone, existing.id);
                if (!clash)
                    db.prepare('UPDATE contacts SET wa_id = ? WHERE id = ?').run(phone, existing.id);
            }
        }
        else {
            const id = uid('ct');
            db.prepare('INSERT INTO contacts (id, account_id, wa_id, name, language, avatar, push_name, lid, is_my_contact) VALUES (?,?,?,?,?,?,?,?,?)').run(id, fresh.account_id, waId, name, 'en', avatar, pushName, lidDigits || null, m.isSaved ? 1 : 0);
            existing = db.prepare('SELECT * FROM contacts WHERE id = ?').get(id);
        }
        participants.push({
            id: existing.id,
            jid: rawId,
            waId,
            lid: lidDigits || existing.lid || null,
            lids: Array.from(new Set([...(lidDigits ? [lidDigits] : []), ...(existing.lid ? [existing.lid] : []), ...m.lids].filter(Boolean))),
            name,
            pushName: pushName || existing.push_name || null,
            number: phone || null,
            avatar,
            isSaved: Boolean(m.isSaved || existing.is_my_contact),
            isAdmin: m.isAdmin,
            isSuperAdmin: m.isSuperAdmin,
            isMe: m.isMe,
        });
    }
    const groupPicture = await provider.getGroupPicture?.(pa, fresh.wa_chat_id);
    assertGroupExists();
    if (groupPicture)
        db.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run(groupPicture, fresh.contact_id);
    if (info?.name)
        db.prepare('UPDATE contacts SET name = ? WHERE id = ?').run(String(info.name), fresh.contact_id);
    if (info?.description)
        db.prepare('UPDATE contacts SET about = ? WHERE id = ?').run(String(info.description), fresh.contact_id);
    const senderAvatars = {};
    const senderPhones = {};
    const rememberSender = (raw, avatar, phone) => {
        const jid = memberJid(raw);
        if (avatar)
            senderAvatars[jid] = avatar;
        if (phone)
            senderPhones[jid] = phone;
    };
    for (const p of participants)
        rememberSender(p.jid, p.avatar, p.number);
    for (const id of senderIds) {
        const jid = memberJid(id);
        const avatar = pics[jid] ?? null;
        const member = participants.find((p) => p.jid === jid);
        rememberSender(jid, avatar, member?.number ?? null);
    }
    // Mentioned people may never have spoken in this group; resolve their LID from message text.
    const mentionDigits = new Set();
    for (const row of senderRows) {
        for (const match of String(row.text ?? '').matchAll(/@(\d{7,16})/g))
            mentionDigits.add(match[1]);
        if (row.mentions_json) {
            try {
                const list = JSON.parse(row.mentions_json);
                if (Array.isArray(list)) {
                    for (const value of list) {
                        const digits = String(value).replace(/@.*$/, '').replace(/\D/g, '');
                        if (digits)
                            mentionDigits.add(digits);
                    }
                }
            }
            catch {
                /* ignore */
            }
        }
    }
    for (const digits of mentionDigits) {
        const member = participants.find((p) => p.lid === digits || p.number === digits);
        const phone = member?.number || null;
        if (phone)
            rememberSender(digits, senderAvatars[digits] ?? null, phone);
    }
    return {
        isGroup: true,
        contact: conversationDto(resolvedId)?.contact ?? null,
        group: {
            id: fresh.wa_chat_id,
            name: String(info?.name ?? contact?.name ?? ''),
            description: String(info?.description ?? contact?.about ?? ''),
            owner: String(info?.owner ?? ''),
            createdAt: (() => {
                const raw = Number(info?.createdAt ?? 0);
                return raw ? (raw < 1e12 ? raw * 1000 : raw) : null;
            })(),
            isAnnounce: Boolean(info?.isAnnounce),
            isReadOnly: Boolean(info?.isReadOnly),
            picture: groupPicture || contact?.avatar || null,
        },
        participants,
        senderAvatars,
        senderPhones,
        starredCount: db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND starred = 1').get(resolvedId).n,
        mediaCount: db
            .prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND type IN ('image','video')")
            .get(resolvedId).n,
    };
}
/** One enrichment pass per conversation at a time. */
const groupNameEnriching = new Set();
/**
 * OpenWA (Baileys) lists only the saved address book in GET /contacts; a peer
 * known only by its push name resolves through GET /contacts/:id with
 * isMyContact:false. Ask that route for the roster members that still have no
 * real name (bounded, and a miss is remembered for ten minutes), persist what
 * comes back and broadcast the updated roster as each name lands.
 */
async function enrichNamelessMembers(conversationId) {
    if (groupNameEnriching.has(conversationId))
        return;
    const conv = getDb().prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv || !conv.is_group)
        return;
    const account = accountRow(conv.account_id);
    if (!account || account.provider !== 'openwa')
        return;
    const rawKey = `groupDetails:${conv.account_id}:${conv.id}`;
    const state = groupDetailsCache.get(rawKey);
    if (!state)
        return;
    const targets = (state.details?.participants ?? []).filter((p) => !hasRealMemberName(p) && p.jid);
    if (targets.length === 0)
        return;
    groupNameEnriching.add(conversationId);
    try {
        const pa = toProviderAccount(account);
        const sessionId = String(pa.config.sessionId ?? '');
        if (!sessionId)
            return;
        const { getContactById } = await import('./providers/openwa.js');
        let lookups = 0;
        for (const p of targets) {
            if (lookups >= 40)
                break;
            if (!groupDetailsCache.has(rawKey) || !getDb().prepare('SELECT 1 FROM conversations WHERE id = ?').get(conversationId))
                break;
            const missKey = `${conv.account_id}:${p.jid}`;
            const missedAt = groupNameLookupMiss.get(missKey) ?? 0;
            if (missedAt && Date.now() - missedAt < 10 * 60_000)
                continue;
            lookups += 1;
            const tryIds = [p.jid, p.number ? `${p.number}@c.us` : ''].filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i);
            let detail = null;
            for (const cid of tryIds) {
                detail = await getContactById(pa, sessionId, cid).catch(() => null);
                if (detail && (personName(detail.name) || personName(detail.pushName)))
                    break;
            }
            if (!getDb().prepare('SELECT 1 FROM conversations WHERE id = ?').get(conversationId))
                break;
            const entry = detail ? directoryEntryOf(detail) : null;
            const foundName = entry?.name || entry?.pushName || '';
            if (!entry || (!foundName && !entry.avatar)) {
                if (groupNameLookupMiss.size > 5000)
                    groupNameLookupMiss.clear();
                groupNameLookupMiss.set(missKey, Date.now());
                continue;
            }
            const db = getDb();
            // Persist onto the roster participant and the contact row so the next
            // read (and any restart) keeps the name.
            p.name = foundName || p.name;
            if (entry.pushName)
                p.pushName = entry.pushName;
            if (entry.avatar && !p.avatar)
                p.avatar = entry.avatar;
            const contact = db
                .prepare('SELECT * FROM contacts WHERE account_id = ? AND (id = ? OR id = ? OR wa_id = ?) LIMIT 1')
                .get(conv.account_id, p.id, p.jid, p.waId);
            if (contact) {
                const savedName = entry.name && entry.name !== contact.name ? entry.name : '';
                db.prepare(`UPDATE contacts SET name = CASE WHEN ? != '' THEN ? ELSE name END,
             push_name = COALESCE(NULLIF(?, ''), push_name), avatar = COALESCE(NULLIF(?, ''), avatar),
             is_my_contact = CASE WHEN ? = 1 THEN 1 ELSE is_my_contact END WHERE id = ?`).run(savedName, savedName, entry.pushName, entry.avatar, entry.saved ? 1 : 0, contact.id);
            }
            const freshConv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
            state.details = localGroupDetails(freshConv, state.details);
            try {
                setSetting(rawKey, JSON.stringify(state.details));
            }
            catch {
                /* cache durability is best effort */
            }
            broadcast({ type: 'conversation.details', conversationId });
        }
    }
    finally {
        groupNameEnriching.delete(conversationId);
    }
}
/** Address-book names + avatars for every conversation of one account. */
export async function refreshAccountDirectory(accountId) {
    const db = getDb();
    const account = accountRow(accountId);
    if (!account || account.provider !== 'openwa')
        return 0;
    const pa = toProviderAccount(account);
    const sessionId = String(pa.config.sessionId ?? '');
    if (!sessionId)
        return 0;
    const { listContacts: listWaContacts, getProfilePictures, normalizeChatId } = await import('./providers/openwa.js');
    let updated = 0;
    try {
        const waContacts = await listWaContacts(pa, sessionId, 1000);
        for (const c of waContacts) {
            const number = String(c?.number ?? '').replace(/\D/g, '');
            const waRaw = memberJid(c?.id || (number ? `${number}@c.us` : ''));
            if (!waRaw)
                continue;
            const member = localGroupParticipant(accountId, { ...c, id: waRaw });
            const waId = member.number || waRaw;
            const existing = db
                .prepare('SELECT * FROM contacts WHERE account_id = ? AND id = ? LIMIT 1')
                .get(accountId, member.id);
            const savedName = String(c?.name ?? '').trim();
            const pushName = String(c?.pushName ?? '').trim();
            const avatar = String(c?.profilePicUrl ?? '').trim();
            if (existing) {
                db.prepare(`UPDATE contacts SET name = CASE WHEN ? != '' THEN ? ELSE name END,
             push_name = COALESCE(NULLIF(?, ''), push_name),
             avatar = COALESCE(NULLIF(avatar, ''), NULLIF(?, '')),
             is_my_contact = CASE WHEN ? != '' THEN 1 ELSE is_my_contact END,
             lid = COALESCE(NULLIF(?, ''), lid) WHERE id = ?`).run(savedName, savedName, pushName, avatar, savedName, /@lid$/i.test(waRaw) ? waRaw.replace(/@.*$/, '') : '', existing.id);
                updated += 1;
            }
            else {
                db.prepare('INSERT INTO contacts (id, account_id, wa_id, name, language, avatar, push_name, is_my_contact, lid) VALUES (?,?,?,?,?,?,?,?,?)').run(uid('ct'), accountId, waId, savedName || pushName || waId, 'en', avatar || null, pushName || null, savedName ? 1 : 0, /@lid$/i.test(waRaw) ? waRaw.replace(/@.*$/, '') : null);
                updated += 1;
            }
        }
    }
    catch {
        /* best effort */
    }
    // Unsaved chats still deserve an avatar: batch-fetch by conversation id.
    const convs = db
        .prepare(`SELECT c.id, c.wa_chat_id, c.contact_id, ct.wa_id, ct.lid FROM conversations c
      JOIN contacts ct ON ct.id = c.contact_id WHERE c.account_id = ? AND c.is_group = 0`)
        .all(accountId);
    for (let i = 0; i < convs.length; i += 50) {
        const chunk = convs.slice(i, i + 50);
        const pics = await getProfilePictures(pa, sessionId, chunk.map((c) => normalizeChatId(c.wa_chat_id)))
            .catch(() => ({}));
        for (const c of chunk) {
            const ids = contactPictureIds(c.wa_chat_id, /@lid$/i.test(c.wa_chat_id) && c.wa_id === c.wa_chat_id.split('@')[0] ? '' : c.wa_id, c.lid ?? '');
            const url = pics[normalizeChatId(c.wa_chat_id)] || await fetchContactPicture(pa, sessionId, ids);
            if (url)
                db.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run(url, c.contact_id);
        }
    }
    return updated;
}
/** Puts every conversation back to "never synced" so a full pull starts from scratch. */
export function resetAllSyncStatuses(accountId) {
    const targetAccount = String(accountId ?? '').trim();
    if (!targetAccount) {
        throw Object.assign(new Error('请指定账号'), { code: 'BAD_REQUEST' });
    }
    const db = getDb();
    const conversations = db
        .prepare('SELECT id FROM conversations WHERE account_id = ?')
        .all(targetAccount);
    // Drop both the in-memory and persisted per-chat jobs, otherwise the UI keeps
    // showing an old "synced" badge from before the reset.
    db.prepare('DELETE FROM sync_jobs WHERE conversation_id IN (SELECT id FROM conversations WHERE account_id = ?)').run(targetAccount);
    for (const conversation of conversations)
        syncJobs.delete(conversation.id);
    const result = db
        .prepare(`UPDATE conversations SET sync_status = NULL, sync_total = 0, sync_fetched = 0, last_synced_at = NULL
       WHERE account_id = ?`)
        .run(targetAccount);
    return Number(result.changes ?? 0);
}
/** Re-registers webhooks so own sends from WhatsApp Web arrive as `message.sent`. */
export async function ensureWebhooks() {
    const base = publicWebhookBase();
    if (!base)
        return 0;
    const { registerWebhook } = await import('./providers/openwa.js');
    const { webhookSecret } = await import('./auth.js');
    const secret = webhookSecret();
    let updated = 0;
    const rows = getDb().prepare("SELECT * FROM accounts WHERE provider = 'openwa'").all();
    for (const account of rows) {
        const pa = toProviderAccount(account);
        const sessionId = String(pa.config.sessionId ?? '');
        if (!sessionId)
            continue;
        const result = await registerWebhook(pa, sessionId, `${base}/api/webhooks/openwa/${account.id}`, secret).catch(() => ({ ok: false }));
        if (result.ok)
            updated += 1;
    }
    return updated;
}
/** Subscribes to presence/typing updates for one chat (survives only while connected). */
export async function subscribeConversationPresence(conversationId) {
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv)
        throw new Error('会话不存在');
    const account = accountRow(conv.account_id);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    await provider.subscribePresence?.(pa, conv.wa_chat_id);
    return { ok: true };
}
/** Last known presence, including last-seen when the contact allows it. */
export async function getConversationPresence(conversationId) {
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv)
        throw new Error('会话不存在');
    const account = accountRow(conv.account_id);
    if (!account)
        return null;
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    const raw = await provider.getPresence?.(pa, conv.wa_chat_id);
    if (!raw)
        return null;
    const participants = Array.isArray(raw.participants) ? raw.participants : [];
    // In a group the typing member is rarely the first entry; prefer whoever is
    // actually composing/recording so the indicator is not lost.
    const active = participants.find((p) => /typing|composing|recording/i.test(String(p?.state ?? '')));
    const first = active ?? participants[0] ?? raw;
    const state = String(first.state ?? raw.state ?? 'unavailable').toLowerCase();
    const lastSeenRaw = first.lastSeen ?? raw.lastSeen;
    const lastSeen = lastSeenRaw ? (Number(lastSeenRaw) < 1e12 ? Number(lastSeenRaw) * 1000 : Number(lastSeenRaw)) : null;
    return {
        state,
        lastSeen,
        groupOnlineCount: raw.groupOnlineCount ?? null,
        observedAt: raw.observedAt ?? null,
        participants: participants.map((p) => ({
            id: String(p.id ?? ''),
            state: String(p.state ?? 'unavailable'),
            lastSeen: p.lastSeen ? (Number(p.lastSeen) < 1e12 ? Number(p.lastSeen) * 1000 : Number(p.lastSeen)) : null,
        })),
    };
}
/** Delivery/read/played ordering for per-recipient receipts. */
const RECEIPT_RANK = { delivered: 1, read: 2, played: 3 };
/** Stores one per-recipient receipt, never downgrading a later state. */
export function upsertMessageReceipt(messageId, participant, status, at = Date.now()) {
    const value = String(status ?? '').toLowerCase();
    const who = String(participant ?? '').trim();
    if (!messageId || !who || !(value in RECEIPT_RANK))
        return;
    const db = getDb();
    const existing = db
        .prepare('SELECT status FROM message_receipts WHERE message_id = ? AND participant = ?')
        .get(messageId, who);
    if (existing && (RECEIPT_RANK[String(existing.status)] ?? 0) >= RECEIPT_RANK[value])
        return;
    db.prepare(`INSERT INTO message_receipts (message_id, participant, status, updated_at) VALUES (?,?,?,?)
     ON CONFLICT(message_id, participant) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`).run(messageId, who, value, Number.isFinite(at) && at > 0 ? at : Date.now());
}
/** Per-recipient receipts stored for one message, oldest first. */
export function messageReceiptMembers(messageId) {
    return getDb()
        .prepare('SELECT participant, status, updated_at FROM message_receipts WHERE message_id = ? ORDER BY updated_at ASC')
        .all(messageId).map((entry) => ({ participant: entry.participant, status: entry.status, updatedAt: entry.updated_at }));
}
/** Aggregate delivery/read state plus per-recipient receipts when the engine supports them. */
export async function getMessageReceipts(messageId) {
    const db = getDb();
    const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    if (!m)
        throw new Error('消息不存在');
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(m.conversation_id);
    const account = accountRow(m.account_id);
    if (!account)
        throw new Error('账号不存在');
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    // The receipts endpoint matches the full serialized id returned by the send
    // routes; a bare/local short id may miss, so resolve it like media reads do.
    const resolvedWaId = m.wa_message_id
        ? (lookupStoredMessageId(String(pa.config.sessionId ?? ''), m.wa_message_id) ?? m.wa_message_id)
        : '';
    const receipts = resolvedWaId
        ? await provider.getReceipts?.(pa, conv.wa_chat_id, resolvedWaId).catch(() => null)
        : null;
    // OpenWA answers { delivery, read, played, *Remaining } with
    // { participant, timestamp(seconds) } entries. Persist them (forward-only)
    // so a later engine/version that cannot answer still shows what was known.
    if (receipts && typeof receipts === 'object') {
        for (const [status, key] of [['delivered', 'delivery'], ['read', 'read'], ['played', 'played']]) {
            const list = Array.isArray(receipts[key]) ? receipts[key] : [];
            for (const entry of list) {
                const stamp = Number(entry?.timestamp);
                upsertMessageReceipt(m.id, String(entry?.participant ?? ''), status, stamp > 0 ? stamp * 1000 : Date.now());
            }
        }
    }
    return {
        messageId: m.id,
        status: m.status,
        createdAt: m.created_at,
        receipts: receipts ?? null,
        members: messageReceiptMembers(m.id),
    };
}
const transcribing = new Set();
/** Voice message → transcript. Translation is a separate, retryable operation. */
export async function transcribeMessage(messageId, opts = {}) {
    if (transcribing.has(messageId))
        throw new Error('该语音正在转写中');
    transcribing.add(messageId);
    try {
        const db = getDb();
        const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
        if (!m)
            throw new Error('消息不存在');
        if (!isAudioType(normalizedMediaType(m.type, m.filename, m.mimetype, m.text)))
            throw new Error('这条消息不是语音');
        if (!m.wa_message_id)
            throw new Error('这条消息缺少 WhatsApp ID');
        const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(m.conversation_id);
        const media = await getMessageMedia(messageId);
        if (media.status !== 200) {
            throw new Error('语音文件不可用：请在 OpenWA 设置 CHAT_MEDIA_ARCHIVE_ENABLED=true 并重新同步该会话');
        }
        const result = await transcribeAudio({
            buffer: Buffer.from(media.bytes),
            mimetype: media.contentType || 'audio/ogg',
            filename: 'voice.ogg',
            configId: getSetting('asr_config_id', '') || undefined,
            model: getSetting('asr_model', 'whisper-1'),
            priority: opts.priority,
        });
        db.prepare('UPDATE messages SET transcript = ?, transcript_translation = CASE WHEN transcript = ? THEN transcript_translation ELSE NULL END WHERE id = ?')
            .run(result.text, result.text, messageId);
        const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
        broadcast({ type: 'message.updated', conversationId: conv.id, message: messageDto(updated) });
        return messageDto(updated);
    }
    finally {
        transcribing.delete(messageId);
    }
}
const accountHistorySyncs = new Map();
/** Pulls chats + recent messages from the OpenWA gateway into our DB (no translation). */
export async function syncAccountHistory(accountId, opts = {}) {
    const existing = accountHistorySyncs.get(accountId);
    if (existing)
        return existing;
    const run = runAccountHistorySync(accountId, opts).finally(() => {
        if (accountHistorySyncs.get(accountId) === run)
            accountHistorySyncs.delete(accountId);
    });
    accountHistorySyncs.set(accountId, run);
    return run;
}
async function runAccountHistorySync(accountId, opts = {}) {
    const row = accountRow(accountId);
    if (!row)
        throw new Error('账号不存在');
    if (Number(row.archived) === 1)
        throw Object.assign(new Error('备份账号为只读，不能同步'), { code: 'ACCOUNT_ARCHIVED' });
    if (row.provider !== 'openwa')
        throw new Error('仅 OpenWA 账号支持同步历史');
    const pa = toProviderAccount(row);
    const sessionId = String(pa.config.sessionId ?? '');
    if (!sessionId)
        throw new Error('账号尚未连接（缺少 sessionId）');
    const { listChats, listMessagesForChat, listContacts, getProfilePictures, normalizeChatId } = await import('./providers/openwa.js');
    const chatLimit = Math.min(Math.max(opts.chatLimit ?? 500, 1), 1000);
    const perChat = Math.min(Math.max(opts.messagesPerChat ?? 30, 1), 100);
    const chats = await listChats(pa, sessionId, chatLimit);
    const contacts = await listContacts(pa, sessionId, 1000).catch(() => []);
    const byId = new Map();
    const byNumber = new Map();
    for (const c of contacts) {
        if (c?.id)
            byId.set(String(c.id), c);
        if (c?.number)
            byNumber.set(String(c.number), c);
    }
    const db = getDb();
    const relevant = chats.filter((c) => !/status|broadcast|channel/i.test(String(c?.kind ?? '')));
    let conversations = 0;
    let inserted = 0;
    let failed = 0;
    const avatarIds = [];
    // Sequential on purpose. Each read still goes through the shared gateway
    // pacing queue (OPENWA_READ_INTERVAL_MS); do not add a second fixed sleep
    // here or long account syncs get ~20% slower for nothing.
    for (const chat of relevant) {
        const chatId = String(chat?.id ?? '');
        if (!chatId)
            continue;
        const waChatId = normalizeChatId(chatId);
        if (historyDeletion(accountId, waChatId))
            continue;
        const digits = waChatId.replace(/@.*$/, '');
        const contact = byId.get(chatId) ??
            byId.get(waChatId) ??
            byNumber.get(digits) ??
            byNumber.get(String(chat?.phone ?? '')) ??
            null;
        const rawName = String(chat?.name || contact?.name || contact?.pushName || chat?.phone || '').trim();
        const name = rawName || digits;
        const avatar = contact?.profilePicUrl ?? null;
        const conv = ensureConversation(accountId, waChatId, name, Boolean(chat?.isGroup));
        conversations += 1;
        db.prepare("UPDATE contacts SET avatar = COALESCE(NULLIF(avatar, ''), ?) WHERE id = ?").run(avatar, conv.contact_id);
        const phone = String(chat?.phone || contact?.number || '').trim();
        if (/^\d+$/.test(phone)) {
            try {
                db.prepare('UPDATE OR IGNORE contacts SET wa_id = ? WHERE id = ?').run(phone, conv.contact_id);
            }
            catch {
                /* keep the old number on conflict */
            }
        }
        if (rawName && !/^\d+$/.test(rawName)) {
            // Never overwrite an address-book / operator-saved contact name.
            db.prepare("UPDATE contacts SET name = CASE WHEN is_my_contact = 1 AND name != '' THEN name ELSE ? END WHERE id = ?").run(rawName, conv.contact_id);
        }
        avatarIds.push(chatId);
        let maxAt = 0;
        try {
            const rows = await listMessagesForChat(pa, sessionId, chatId, perChat);
            if (!db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(conv.id))
                continue;
            for (const m of rows) {
                const event = storedMessageEvent(m, waChatId, Boolean(chat?.isGroup ?? /@g\.us$/i.test(waChatId)));
                if (!event.text)
                    continue;
                const ts = messageTimeMs(m);
                if (ts && ts > maxAt)
                    maxAt = ts;
                const result = ingest(accountId, { ...event, contactName: name }, { silent: true, translate: false, history: true });
                if (result)
                    inserted += 1;
            }
        }
        catch {
            failed += 1;
        }
        // History sync is strictly quiet: the gateway's unreadCount is NOT copied
        // into the local unread badge (otherwise a first sync makes every chat look
        // unread even though no new message arrived). Keep the operator's existing
        // unread state unchanged, and never push an empty chat to the top with a
        // fabricated timestamp.
        const lastAt = maxAt || toMillis(chat?.timestamp) || 0;
        const pinned = chat?.pinned ? 1 : 0;
        const current = db.prepare('SELECT last_message_at FROM conversations WHERE id = ?').get(conv.id);
        if (current) {
            const nextLastAt = lastAt > 0 ? Math.max(current.last_message_at, lastAt) : current.last_message_at;
            db.prepare('UPDATE conversations SET pinned = ?, last_message_at = ? WHERE id = ?').run(pinned, nextLastAt, conv.id);
        }
    }
    // Address-book URLs are optional and can be stale. Resolve every requested
    // chat, including null/omitted batch entries, through the current photo API.
    for (let i = 0; i < avatarIds.length; i += 50) {
        const ids = avatarIds.slice(i, i + 50);
        const pics = await getProfilePictures(pa, sessionId, ids).catch(() => ({}));
        for (const id of ids) {
            const found = db
                .prepare('SELECT id, contact_id, is_group FROM conversations WHERE account_id = ? AND wa_chat_id = ?')
                .get(accountId, normalizeChatId(id));
            if (!found)
                continue;
            if (pics[id])
                db.prepare('UPDATE contacts SET avatar = ? WHERE id = ?').run(pics[id], found.contact_id);
            else
                await refreshConversationContact(found.id).catch(() => { });
        }
    }
    broadcast({ type: 'history.synced', accountId, conversations, messages: inserted });
    return { conversations, messages: inserted, failed };
}
/** Pulls recent messages for one conversation from OpenWA. */
export async function syncConversationHistory(conversationId, limit = 100) {
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv)
        throw new Error('会话不存在');
    const row = accountRow(conv.account_id);
    if (!row || row.provider !== 'openwa')
        throw new Error('仅 OpenWA 账号支持同步历史');
    const pa = toProviderAccount(row);
    const sessionId = String(pa.config.sessionId ?? '');
    if (!sessionId)
        throw new Error('账号尚未连接（缺少 sessionId）');
    const { listMessagesForChat } = await import('./providers/openwa.js');
    const rows = await listMessagesForChat(pa, sessionId, conv.wa_chat_id, Math.min(Math.max(limit, 1), 100));
    if (!db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(conversationId))
        return { messages: 0 };
    let inserted = 0;
    for (const m of rows) {
        const event = storedMessageEvent(m, conv.wa_chat_id, Boolean(conv.is_group));
        if (!event.text)
            continue;
        const result = ingest(conv.account_id, event, { silent: true, translate: false, history: true });
        if (result)
            inserted += 1;
    }
    await refreshConversationContact(conversationId).catch(() => { });
    broadcast({ type: 'history.synced', accountId: conv.account_id, conversationId, messages: inserted });
    return { messages: inserted };
}
/**
 * Lightweight live catch-up for one open conversation.
 *
 * Webhooks are the primary path, but when a delivery is late/lost (gateway
 * retry, reconnect, an outgoing message sent from WhatsApp Web/the phone) the
 * gateway DB still holds the newest rows. Opening or keeping a chat on screen
 * asks for just the newest page through the interactive fast lane, ingests
 * anything missing silently (no unread, no notification) and tells clients to
 * refresh. Throttled + single-flight per conversation so a busy chat or several
 * tabs cannot spam the gateway.
 */
const latestCatchUpAt = new Map();
const latestCatchUpRunning = new Map();
function latestCatchUpIntervalMs() {
    const raw = Number(process.env.LATEST_CATCH_UP_INTERVAL_MS ?? 3000);
    return Number.isFinite(raw) && raw >= 0 ? raw : 3000;
}
export function catchUpConversationLatest(conversationId, opts = {}) {
    const running = latestCatchUpRunning.get(conversationId);
    if (running)
        return running;
    const now = Date.now();
    const last = latestCatchUpAt.get(conversationId) ?? 0;
    if (!opts.force && now - last < latestCatchUpIntervalMs()) {
        return Promise.resolve({ inserted: 0, skipped: true });
    }
    latestCatchUpAt.set(conversationId, now);
    if (latestCatchUpAt.size > 500) {
        for (const [id, at] of latestCatchUpAt) {
            if (now - at > 10 * 60_000)
                latestCatchUpAt.delete(id);
        }
    }
    const promise = (async () => {
        const db = getDb();
        const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
        if (!conv)
            return { inserted: 0 };
        const account = accountRow(conv.account_id);
        if (!account || Number(account.archived) === 1 || account.provider !== 'openwa')
            return { inserted: 0 };
        const pa = toProviderAccount(account);
        const sessionId = String(pa.config.sessionId ?? '');
        if (!sessionId)
            return { inserted: 0 };
        const cap = Math.min(Math.max(Math.trunc(Number(opts.limit) || 100), 1), 100);
        const { listMessagesPage } = await import('./providers/openwa.js');
        let page = null;
        // One fast-lane read with a short timeout and no retry: a missing/late
        // webhook must not turn opening a chat into a 30s spinner. If the gateway
        // is unavailable the local DB + normal polling still work.
        for (const candidate of historyChatCandidates(conv.wa_chat_id)) {
            const result = await listMessagesPage(pa, sessionId, candidate, cap, 0, '', {
                fast: true,
                timeoutMs: 8_000,
                retries: 0,
            });
            if (result.messages.length > 0 || result.total > 0) {
                page = result;
                break;
            }
            page ??= result;
        }
        if (!page || page.messages.length === 0) {
            db.prepare('UPDATE conversations SET last_synced_at = ? WHERE id = ?').run(Date.now(), conversationId);
            return { inserted: 0 };
        }
        if (!db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(conversationId))
            return { inserted: 0 };
        let inserted = 0;
        // Ingest oldest → newest so rowids/read watermarks follow the conversation.
        for (const m of [...page.messages].reverse()) {
            const event = storedMessageEvent(m, conv.wa_chat_id, Boolean(conv.is_group));
            if (!event.text)
                continue;
            const result = ingest(conv.account_id, event, { silent: true, translate: false, history: true });
            if (result)
                inserted += 1;
        }
        db.prepare('UPDATE conversations SET last_synced_at = ? WHERE id = ?').run(Date.now(), conversationId);
        if (inserted > 0) {
            broadcast({ type: 'history.synced', accountId: conv.account_id, conversationId, messages: inserted });
        }
        return { inserted };
    })()
        .catch(() => ({ inserted: 0 }))
        .finally(() => {
        if (latestCatchUpRunning.get(conversationId) === promise)
            latestCatchUpRunning.delete(conversationId);
    });
    latestCatchUpRunning.set(conversationId, promise);
    return promise;
}
/** Translates every untranslated message in a conversation (bounded, cached). */
export async function translateConversationMessages(conversationId, limit = 200) {
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv)
        throw new Error('会话不存在');
    const target = conv.target_lang || getSetting('default_lang', 'zh');
    const rows = db
        .prepare(
    // Only real text. Media rows hold a placeholder like `[图片]`, which is
    // not something to spend tokens on (and comes back as a nonsense
    // "translation" bubble). LIKE treats brackets literally; the previous
    // GLOB pattern needed escaping and matched everything.
    "SELECT * FROM messages WHERE conversation_id = ? AND type = 'text' AND text NOT LIKE '[%]' AND (translation IS NULL OR translation = '') ORDER BY created_at DESC LIMIT ?")
        .all(conversationId, Math.min(Math.max(Math.trunc(limit) || 200, 1), 500));
    let translated = 0;
    let failed = 0;
    let firstError = null;
    // Keep ten workers in newest-first order (matching the browser extension's
    // queue limit). Refill each free worker instead of waiting for the slowest
    // member of a wave. The shared AI limiter still caps actual
    // requests and gives drafts/single clicks priority.
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(10, rows.length) }, async () => {
        while (next < rows.length) {
            const m = rows[next++];
            // The batch query is a snapshot. An edit can happen while an earlier
            // worker is still running; never let that stale row take ownership of
            // the message's newer source revision when its turn arrives.
            const current = db.prepare(`SELECT m.text, m.type, c.target_lang FROM messages m
        JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ? AND m.conversation_id = ?`).get(m.id, conversationId);
            if (!current || current.text !== m.text || current.type !== m.type ||
                (current.target_lang || getSetting('default_lang', 'zh')) !== target)
                continue;
            const request = beginMessageTranslation(m.id, JSON.stringify([m.type, m.text, target]), { priority: 'background' });
            try {
                const r = await translateText({ text: m.text, target, priority: 'background' });
                if (messageTranslationRequests.get(m.id) === request) {
                    const saved = db.prepare(`UPDATE messages SET translation = ?, translated_lang = ?
            WHERE id = ? AND text = ? AND type = 'text'
              AND EXISTS (SELECT 1 FROM conversations c WHERE c.id = ?
                AND COALESCE(NULLIF(c.target_lang, ''), ?) = ?)`)
                        .run(r.text, r.target, m.id, m.text, conversationId, getSetting('default_lang', 'zh'), target);
                    if (saved.changes) {
                        translated += 1;
                        // Push each finished message as it lands: "翻译本会话" translates
                        // newest-first, and the open chat must not stay blank until every
                        // remaining message (up to 200) has been processed.
                        const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(m.id);
                        if (updated)
                            broadcast({ type: 'message.updated', conversationId, message: messageDto(updated) });
                    }
                }
            }
            catch (e) {
                failed += 1;
                firstError ??= e;
            }
            finally {
                finishMessageTranslation(m.id, request);
            }
        }
    }));
    if (rows.length > 0 && translated === 0 && firstError) {
        throw firstError;
    }
    broadcast({ type: 'messages.translated', conversationId, translated, failed });
    return { total: rows.length, translated, failed };
}
/** Translates one message on demand. With `onPartial`, consumes the upstream
 * stream so the bubble can show the translation as it arrives (like the
 * browser extension) instead of waiting for the whole reply. */
export async function translateMessage(messageId, opts = {}) {
    const db = getDb();
    const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    if (!m)
        throw new Error('消息不存在');
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(m.conversation_id);
    const target = conv.target_lang || getSetting('default_lang', 'zh');
    const voice = isAudioType(normalizedMediaType(m.type, m.filename, m.mimetype, m.text));
    const text = voice ? String(m.transcript ?? '').trim() : m.text;
    if (voice && !text)
        throw new Error('请先将语音转写为文字，再翻译');
    if (!voice && !isTranslatable(text, m.type))
        throw new Error('这条消息没有可翻译的文字');
    const request = beginMessageTranslation(m.id, JSON.stringify([m.type, text, target]), opts);
    try {
        const r = opts.onPartial
            ? await streamTranslateText({ text, target, noCache: Boolean(opts.noCache) }, opts.onPartial)
            : await translateText({ text, target, noCache: Boolean(opts.noCache) });
        if (messageTranslationRequests.get(m.id) === request) {
            db.prepare(voice
                ? 'UPDATE messages SET transcript_translation = ?, translated_lang = ? WHERE id = ? AND transcript = ? AND type = ?'
                : 'UPDATE messages SET translation = ?, translated_lang = ? WHERE id = ? AND text = ? AND type = ?')
                .run(r.text, r.target, m.id, voice ? m.transcript : m.text, m.type);
        }
    }
    finally {
        finishMessageTranslation(m.id, request);
    }
    const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(m.id);
    if (!updated)
        throw new Error('消息不存在');
    broadcast({ type: 'message.updated', conversationId: conv.id, message: messageDto(updated) });
    return messageDto(updated);
}
/** Local rows already claimed by an in-flight send's gateway echo (see sendMessage). */
const sendEchoClaims = new Map();
export async function sendMessage(accountId, conversationId, text, opts = {}) {
    const db = getDb();
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ? AND account_id = ?').get(conversationId, accountId);
    if (!conv)
        throw new Error('会话不存在');
    const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(conv.contact_id);
    if (!contact)
        throw new Error('联系人数据缺失，请重新同步该会话');
    const account = accountRow(accountId);
    if (!account)
        throw new Error('账号不存在');
    let sentText = text;
    let original = null;
    let translatedLang = null;
    if (opts.sendText) {
        sentText = opts.sendText;
        original = opts.originalText ?? null;
        translatedLang = opts.targetLang ?? null;
    }
    else if (opts.translate) {
        const target = opts.targetLang || contact.language || 'en';
        const result = await translateText({ text, target });
        sentText = result.text;
        original = text;
        translatedLang = target;
    }
    const pa = toProviderAccount(account);
    const provider = await providerFor(pa);
    const sessionId = String(pa.config.sessionId ?? '');
    // Include WhatsApp mention metadata so `@<digits>` renders as a real mention.
    const mentions = Array.from(sentText.matchAll(/@(\d{7,16})/g)).map((match) => {
        const digits = match[1];
        const domain = digits.length >= 14 || accountLidPhone(conv.account_id, digits) ? 'lid' : 'c.us';
        return `${digits}@${domain}`;
    });
    let quotedId = opts.replyToWaId ?? '';
    if (quotedId) {
        const resolved = lookupStoredMessageId(sessionId, quotedId);
        if (resolved)
            quotedId = resolved;
    }
    let sent;
    // Remember the outbound rowid high-water mark before the gateway call: a
    // webhook echo may be ingested while sendText is in flight, sometimes under a
    // different message-id spelling (or with no id). That row must be claimed
    // instead of inserting a second outgoing message.
    const echoBaselineRowId = Number(db.prepare('SELECT COALESCE(MAX(rowid), 0) AS r FROM messages WHERE conversation_id = ?').get(conv.id)?.r ?? 0);
    if (quotedId && provider.sendReply) {
        try {
            sent = await provider.sendReply(pa, conv.wa_chat_id, quotedId, sentText, mentions, opts.clientId);
        }
        catch (error) {
            // A reply to a message OpenWA no longer has (older history) must not block the send.
            if (/not found|404/i.test(String(error?.message ?? ''))) {
                sent = await provider.sendText(pa, conv.wa_chat_id, sentText, mentions, opts.clientId);
            }
            else {
                throw error;
            }
        }
    }
    else {
        sent = await provider.sendText(pa, conv.wa_chat_id, sentText, mentions, opts.clientId);
    }
    const id = uid('m');
    const at = Date.now();
    // The gateway dispatches `message.sent` the moment it accepts the send, and
    // that webhook may land before this INSERT — sometimes with a bare hash while
    // the HTTP response used `true_<chat>_<hash>` (or vice versa). Inserting
    // blind then hit UNIQUE(account_id, wa_message_id) and answered 500, or worse:
    // a different spelling slipped past the unique index and produced a second
    // local bubble while WhatsApp only had one message. Claim any existing echo
    // row first (suffix-aware lookup), then a fresh outbound row with the exact
    // text created after this send started; only otherwise insert a new row.
    // Remember which message this one quotes so the workspace renders the same
    // quote block WhatsApp Web shows (the row may not be the echo row, so the
    // preview text is stored alongside the id).
    const quotedWaId = String(opts.replyToWaId ?? '').trim();
    let quotedText = '';
    if (quotedWaId) {
        try {
            const quoted = db
                .prepare('SELECT text, translation FROM messages WHERE conversation_id = ? AND wa_message_id = ? ORDER BY created_at DESC LIMIT 1')
                .get(conv.id, quotedWaId);
            quotedText = String(quoted?.translation || quoted?.text || '').slice(0, 200);
        }
        catch {
            /* preview is best effort */
        }
    }
    let targetId = '';
    if (sent.id) {
        const existing = findMessageRow(accountId, sent.id, conv.id);
        if (existing)
            targetId = existing.id;
    }
    if (!targetId) {
        const candidates = db
            .prepare("SELECT id FROM messages WHERE conversation_id = ? AND direction = 'out' AND rowid > ? AND text = ? AND wa_message_id IS NOT NULL ORDER BY rowid DESC LIMIT 20")
            .all(conv.id, echoBaselineRowId, sentText);
        for (const candidate of candidates) {
            if (sendEchoClaims.has(candidate.id))
                continue;
            targetId = candidate.id;
            break;
        }
    }
    if (targetId) {
        sendEchoClaims.set(targetId, at);
    }
    else {
        db.prepare('INSERT OR IGNORE INTO messages (id, conversation_id, account_id, wa_message_id, direction, type, text, translation, translated_lang, status, created_at, raw, reply_to_wa_id, reply_to_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,?,?)').run(id, conv.id, accountId, sent.id ?? null, 'out', 'text', sentText, original, translatedLang, 'sent', at, quotedWaId || null, quotedText || null);
        const stored = sent.id ? findMessageRow(accountId, sent.id, conv.id) : undefined;
        targetId = stored?.id ?? id;
        sendEchoClaims.set(targetId, at);
    }
    if (sendEchoClaims.size > 500) {
        for (const [rowId, at0] of sendEchoClaims) {
            if (at - at0 > 2 * 60_000)
                sendEchoClaims.delete(rowId);
        }
    }
    db.prepare(`UPDATE messages SET
       translation = COALESCE(?, translation),
       translated_lang = COALESCE(?, translated_lang),
       reply_to_wa_id = COALESCE(reply_to_wa_id, ?),
       reply_to_text = COALESCE(reply_to_text, ?)
     WHERE id = ?`).run(original, translatedLang, quotedWaId || null, quotedText || null, targetId);
    let finalRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(targetId);
    if (!finalRow) {
        finalRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
    }
    db.prepare('UPDATE conversations SET last_message_at = MAX(last_message_at, ?) WHERE id = ?').run(at, conv.id);
    const conversationSnapshot = conversationDto(conv.id);
    broadcast({
        type: 'message.new',
        conversationId: conv.id,
        accountId: conv.account_id,
        contactName: contactNotificationName(conversationSnapshot?.contact, Boolean(conversationSnapshot?.isGroup)),
        muted: Boolean(conversationSnapshot?.muted),
        clientRef: opts.clientId ?? null,
        message: messageDto(finalRow),
    });
    broadcast({ type: 'conversation.updated', conversation: conversationSnapshot });
    return messageDto(finalRow);
}
