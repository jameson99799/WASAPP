import { Readable } from 'node:stream';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, createReadStream, statSync } from 'node:fs';
import path from 'node:path';
import { getDb, uid } from './db.js';
import { checkAccessKey, currentAccessKey, issueTokenFor, issueWsTicket, issueMediaTicket, webhookSecret, authContextFromRequest, tokenFromRequest, revokeStaffSessions, revokeSessionToken, revokeAllAdminSessions } from './auth.js';
import { accountDiagnostics, updateAccountSessionConfig, accountPairingCode, accountQr, accountRow, addConversationLabel, blockContact, checkNumber, clearConversationMessages, connectAccount, conversationDto, healStaleAccountStatuses, forceKillAccount, invalidateGroupDetails, parseReactionsJson, reactionSummary, detectContactLanguage, createAccount, createConversationForContact, createGroupConversation, createCallLink, createChannel, cancelBulk, clickButton, convertVideo, convertVoice, demoteChannelAdmin, deleteChannelById, deleteContact, deleteGroupPicture, deleteLabel, deleteProfilePicture, dedupeAccountConversations, getBlockedContacts, getBulkStatus, getChannel, getOpenwaApiKey, getGroupJoinInfo, getLabel, getLabelChats, joinGroup, listProviderTemplates, pinChat, rejectCall, revokeGroupInvite, searchGlobal, sendBulk, sendProviderTemplate, setGroupPicture, setMemberLabel, setPresence, transferChannelOwner, updateContact, updateProfilePicture, upsertLabel, votePoll, archiveAccount, startManualBackupJob, getBackupJob, listBackupJobs, restoreAccount, deleteGatewaySessionForAccount, stopAccountSession, testAccountWebhook, deleteAccountWebhook, listAccountWebhookFailures, redriveAccountWebhookFailures, listArchivedAccounts, listAuditLog, recordAudit, purgeArchivedAccount, deleteConversationChat, deleteMessageById, deleteStatus, deleteChannel, editMessageById, forwardMessageById, getConversationDetails, getConversationLabels, getContactAvatar, getConversationPresence, getChannels, getChannelMessages, getCatalog, getCatalogProducts, getCatalogProduct, getGlobalSyncJob, getGroupInvite, getGroupRequests, getGroupSettings, getStatuses, getStatusMedia, groupRequestAction, muteChannel, getStoredProfile, sendProduct, sendStatusMedia, subscribeChannel, updateProfile, getMessageMedia, getMessageMediaPreview, getMessageReactions, getMessageReceipts, upsertMessageReceipt, getSetting, publicWebhookBase, logoutAccount, getSyncJob, ingest, leaveGroup, listAccounts, listContacts, listConversations, listLabels, listLocalLabels, listLocalLabelConversations, createLocalLabel, updateLocalLabel, deleteLocalLabel, getConversationLocalLabels, addConversationLocalLabel, removeConversationLocalLabel, listMessages, listAccountActivity, listSyncJobs, manageGroupParticipants, markConversationRead, mediaEtag, messageDto, pinMessageById, reactToMessage, refreshAccountDirectory, refreshAccountStatus, refreshConversationContact, removeConversationLabel, resetAllSyncStatuses, searchMessages, searchInConversation, listMessagesBefore, listMessagesAfter, listPinnedMessages, sendAlbum, sendContactCard, sendLocation, sendMediaMessage, sendMessage, sendPoll, sendSticker, sendStatusText, sendTyping, setConversationFlags, starMessageById, startFullConversationSync, startGlobalSync, subscribeConversationPresence, syncAccountHistory, syncConversationHistory, catchUpConversationLatest, toProviderAccount, transcribeMessage, translateConversationMessages, translateMessage, updateAccountConfig, applyAccountStatus, resetAccountStatusHistory, updateGroupInfo, updateGroupSettings, } from './service.js';
import { broadcast } from './ws.js';
import { diagnoseOpenwaMedia } from './openwa-media.js';
import { getBulkActive, getBulkConfig, getBulkRecord, listBulkRecords, saveBulkContent, saveBulkVariables, deleteBulkContent, startBulkRun, stopBulkRun, } from './service.js';
import { providerFor } from './providers/index.js';
import { assertAiEndpointUrl, listConfigs, listModels, streamTranslateText, testConfig, translateText } from './translation.js';
import { config } from './config.js';
const ERROR_STATUS = {
    NO_AI_CONFIG: 409,
    AI_CONFIG_INCOMPLETE: 409,
    NOT_FOUND: 404,
    EMPTY_TEXT: 400,
    BAD_REQUEST: 400,
    ACCOUNT_ARCHIVED: 403,
    GATEWAY_RATE_LIMITED: 429,
    GATEWAY_UNSUPPORTED: 501,
};
/**
 * Finds our row for a WhatsApp message id. Falls back to a suffix match because
 * OpenWA/WhatsApp ids come in both `true_<chat>_<hash>` and bare `<hash>` forms.
 * When the event names its chat, the suffix scan stays inside that chat's rows
 * (indexed by account+chat) instead of scanning the whole account.
 */
function findMessageByWaId(db, accountId, waId, rawChatId = '') {
    if (!waId)
        return null;
    const exact = db
        .prepare('SELECT * FROM messages WHERE account_id = ? AND wa_message_id = ?')
        .get(accountId, waId);
    if (exact)
        return exact;
    const short = waId.split('_').pop() ?? '';
    if (short.length < 5)
        return null;
    const bare = db
        .prepare('SELECT * FROM messages WHERE account_id = ? AND wa_message_id = ?')
        .get(accountId, short);
    if (bare)
        return bare;
    const chatId = String(rawChatId ?? '').trim().replace(/:\d+@/, '@').replace(/@s\.whatsapp\.net$/i, '@c.us');
    const pattern = `%${short.replace(/[\\%_]/g, (ch) => `\\${ch}`)}`;
    if (chatId) {
        const scoped = db
            .prepare("SELECT * FROM messages WHERE account_id = ? AND wa_chat_id = ? AND wa_message_id LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT 1")
            .get(accountId, chatId, pattern);
        if (scoped)
            return scoped;
    }
    return (db
        .prepare("SELECT * FROM messages WHERE account_id = ? AND wa_message_id LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT 1")
        .get(accountId, pattern) ?? null);
}
function fail(reply, error) {
    const code = String(error?.code ?? '');
    const message = String(error?.message ?? error ?? '');
    if (code === 'GATEWAY_RATE_LIMITED' && Number.isFinite(error.retryAfterSeconds)) {
        reply.header('Retry-After', String(error.retryAfterSeconds));
    }
    // OpenWA/Claude/OpenAI can be unreachable or time out. Those are "the upstream
    // is down", not "your request was wrong": answer 502 (and let the web app show
    // a Chinese hint) instead of leaking a generic Fastify 500 / bare English
    // "Internal Server Error" into a toast.
    const network = /ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|UND_ERR|fetch failed|socket hang up|aborted|network/i.test(`${message} ${code}`);
    // An upstream AI/ASR failure must not leak its own 401/403 to the client:
    // the web app treats 401 as "session expired" and would log the user out.
    const status = code.startsWith('AI_') || code.startsWith('ASR_')
        ? (ERROR_STATUS[code] ?? 502)
        : (ERROR_STATUS[code] ?? (network ? 502 : 400));
    return reply.code(status).send({
        error: network && !code.startsWith('AI_') && !code.startsWith('ASR_') && !message.includes('网关')
            ? `无法连接 WhatsApp 网关，请确认 OpenWA 是否在运行（${message.slice(0, 120)}）`
            : message,
        code: error?.code,
    });
}
function aiDto(row) {
    return {
        id: row.id,
        name: row.name,
        url: row.url,
        model: row.model,
        systemPrompt: row.system_prompt,
        temperature: row.temperature,
        isDefault: Boolean(row.is_default),
        hasKey: Boolean(row.api_key),
        keyHint: row.api_key ? `••••${row.api_key.slice(-4)}` : '',
    };
}
export async function registerRoutes(app) {
    // Archived accounts double as read-only backups (manual snapshots and
    // deleted-account archives). Block every mutation that targets one; reads
    // stay available to the admin, and explicit backup management endpoints
    // (restore, backup creation, archive purge) keep working.
    app.addHook('preHandler', async (req, reply) => {
        const method = String(req.method || '').toUpperCase();
        if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS')
            return;
        const path = String(req.raw?.url ?? '').split('?')[0];
        if (!path.startsWith('/api/'))
            return;
        try {
            if (isStaff(req))
                return;
        }
        catch {
            /* auth guard handles unauthenticated requests */
        }
        const db = getDb();
        const isArchived = (id) => {
            const value = String(id ?? '').trim();
            if (!value)
                return false;
            try {
                const row = db.prepare('SELECT COALESCE(archived, 0) AS a FROM accounts WHERE id = ?').get(value);
                return Number(row?.a) === 1;
            }
            catch {
                return false;
            }
        };
        const denyArchived = () => reply.code(403).send({ error: '备份为只读，不能修改其中的内容', code: 'ACCOUNT_ARCHIVED' });
        const accountMatch = /^\/api\/accounts\/([^/]+)(?:\/(.*))?$/.exec(path);
        if (accountMatch) {
            const id = decodeURIComponent(accountMatch[1]);
            const rest = accountMatch[2] ?? '';
            if (method === 'POST' && rest === 'restore')
                return;
            if (isArchived(id))
                return denyArchived();
            return;
        }
        const convMatch = /^\/api\/conversations\/([^/]+)(?:\/(.*))?$/.exec(path);
        if (convMatch) {
            const id = decodeURIComponent(convMatch[1]);
            const rest = convMatch[2] ?? '';
            // Translation of a backup is derived text saved on its own rows; it
            // never edits the original message, so it stays available in a
            // read-only snapshot (the same for a single message below).
            if (method === 'POST' && rest === 'translate-messages')
                return;
            const row = db.prepare('SELECT account_id FROM conversations WHERE id = ?').get(id);
            if (row?.account_id && isArchived(row.account_id))
                return denyArchived();
            return;
        }
        const msgMatch = /^\/api\/messages\/([^/]+)(?:\/(.*))?$/.exec(path);
        if (msgMatch && msgMatch[1] !== 'bulk') {
            const id = decodeURIComponent(msgMatch[1]);
            const rest = msgMatch[2] ?? '';
            if (method === 'POST' && rest === 'translate')
                return;
            const row = db.prepare('SELECT account_id FROM messages WHERE id = ?').get(id);
            if (row?.account_id && isArchived(row.account_id))
                return denyArchived();
            return;
        }
        const contactMatch = /^\/api\/contacts\/([^/]+)$/.exec(path);
        if (contactMatch && contactMatch[1] !== 'sync') {
            const id = decodeURIComponent(contactMatch[1]);
            const row = db.prepare('SELECT account_id FROM contacts WHERE id = ?').get(id);
            if (row?.account_id && isArchived(row.account_id))
                return denyArchived();
            return;
        }
        // Anything else that names an archived account in the body or query.
        const bodyAccount = req.body?.accountId;
        const queryAccount = req.query?.accountId;
        if (isArchived(bodyAccount) || isArchived(queryAccount))
            return denyArchived();
    });
    // ---------- auth ----------
    // Brute-force guard for the access key: 5 failures per IP → 15-minute lockout.
    const loginFails = new Map();
    let nextLoginCleanup = 0;
    app.post('/api/auth/login', async (req, reply) => {
        const now = Date.now();
        const ip = req.ip ?? 'unknown';
        if ((loginFails.size >= 1000 && now >= nextLoginCleanup) || loginFails.size >= 10000) {
            for (const [key, value] of loginFails)
                if (value.expiresAt <= now)
                    loginFails.delete(key);
            nextLoginCleanup = now + 60_000;
        }
        let entry = loginFails.get(ip);
        if (entry && entry.expiresAt <= now) {
            loginFails.delete(ip);
            entry = undefined;
        }
        if (entry && entry.until > now) {
            const wait = Math.ceil((entry.until - now) / 1000);
            return reply.code(429).send({ error: `失败次数过多，请 ${wait} 秒后再试` });
        }
        const body = (req.body ?? {});
        const key = String(body.key ?? '');
        // Staff logins share the same entry point: their key resolves to exactly
        // one bound WhatsApp account, while the admin access key unlocks everything.
        // Keys match case-insensitively so a copy-pasted key cannot lock a worker out.
        const staff = getDb().prepare('SELECT * FROM staff_users WHERE lower(login_key) = lower(?)').get(key);
        const isAdmin = !staff && checkAccessKey(key);
        if (!staff && !isAdmin) {
            const fails = (entry?.fails ?? 0) + 1;
            if (!entry && loginFails.size >= 10000) {
                return reply.code(429).send({ error: '登录请求过多，请稍后再试' });
            }
            const until = fails >= 5 ? now + 15 * 60 * 1000 : 0;
            loginFails.set(ip, { fails, until, expiresAt: until || entry?.expiresAt || now + 15 * 60 * 1000 });
            return reply.code(401).send({ error: '访问密钥不正确' });
        }
        if (staff) {
            // A staff member may be created without a WhatsApp binding; they bind
            // (create their own account) from their own settings page later.
            if (staff.account_id && !accountRow(staff.account_id)) {
                return reply.code(401).send({ error: '该员工绑定的 WhatsApp 账号已被删除，请联系管理员' });
            }
        }
        if (entry)
            loginFails.delete(ip);
        const role = staff ? 'staff' : 'admin';
        const accountId = staff ? (staff.account_id || null) : null;
        const token = issueTokenFor(role, accountId, staff?.id ?? null);
        recordAudit('login', { actor: staff?.label ?? '管理员', role, accountId: accountId ?? undefined });
        return {
            token,
            // Lets the app render avatar/download URLs immediately after login
            // instead of waiting for the first /api/media-ticket round-trip.
            mediaTicket: issueMediaTicket(token),
            role,
            accountId,
            staffUserId: staff?.id ?? null,
            label: staff?.label ?? '管理员',
        };
    });
    /**
     * Auth context of the current request. Everything below is either admin-only
     * (`isStaff` false) or hard-scoped to the staff member's bound account, which
     * may be unset until the staff member creates their own WhatsApp account.
     */
    function authOf(req) {
        const context = req.mediaTicketContext ?? authContextFromRequest(req.headers ?? {});
        if (!context)
            throw Object.assign(new Error('unauthorized'), { statusCode: 401 });
        return context;
    }
    function isStaff(req) {
        return authOf(req).role === 'staff';
    }
    /** undefined is admin; null is staff without an account and grants no scope. */
    function staffAccountId(req) {
        const auth = authOf(req);
        return auth.role === 'staff' ? auth.accountId : undefined;
    }
    const ADMIN_ONLY = '仅管理员账号可以执行此操作';
    function denyStaff(reply) {
        return reply.code(403).send({ error: ADMIN_ONLY });
    }
    /** Sentinel: scopedAccountId refused a staff request and already replied. */
    const STAFF_DENIED = '\u0000staff-denied';
    /**
     * Resolves the requested account id for staff clients: empty means "my own
     * bound account", anything else must match it or the request is refused.
     * Admin requests pass the value through unchanged (possibly empty).
     */
    function scopedAccountId(req, reply, requested) {
        if (!isStaff(req))
            return String(requested ?? '').trim();
        const own = staffAccountId(req);
        if (!own) {
            reply.code(403).send({ error: '请先在「我的账号」里绑定你的 WhatsApp 账号' });
            return STAFF_DENIED;
        }
        const value = String(requested ?? '').trim();
        if (!value || value === own)
            return own;
        reply.code(403).send({ error: '员工账号只能操作自己绑定的 WhatsApp 账号' });
        return STAFF_DENIED;
    }
    /** 404 (not 403) so foreign ids cannot be probed through the error. */
    function scopedConversation(reply, conv, own) {
        if (own !== undefined && (!own || !conv || conv.account_id !== own)) {
            reply.code(404).send({ error: '会话不存在' });
            return false;
        }
        return true;
    }
    /** Account of one message row, for scoping per-message routes. */
    function messageAccountId(messageId) {
        try {
            const row = getDb().prepare('SELECT account_id FROM messages WHERE id = ?').get(messageId);
            return row?.account_id ?? null;
        }
        catch {
            return null;
        }
    }
    // ---------- staff management (admin only) ----------
    const staffDto = (row) => ({
        id: row.id,
        label: row.label,
        loginKey: row.login_key,
        accountId: row.account_id || null,
        accountName: row.account_id ? (accountRow(row.account_id)?.name ?? '(已删除)') : '(未绑定)',
        createdAt: row.created_at,
    });
    app.get('/api/staff', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const rows = getDb().prepare('SELECT * FROM staff_users ORDER BY created_at ASC').all();
        return rows.map(staffDto);
    });
    app.post('/api/staff', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const body = (req.body ?? {});
        const label = String(body.label ?? '').trim();
        const loginKey = String(body.loginKey ?? '').trim();
        const accountId = String(body.accountId ?? '').trim();
        if (!label || label.length > 50)
            return reply.code(400).send({ error: '员工名称须为 1–50 个字符' });
        if (!/^[A-Za-z0-9_-]{4,64}$/.test(loginKey))
            return reply.code(400).send({ error: '登录密钥须为 4–64 位字母、数字、下划线或短横线' });
        if (accountId && !accountRow(accountId))
            return reply.code(400).send({ error: '绑定的 WhatsApp 账号不存在' });
        const dupe = getDb().prepare('SELECT id FROM staff_users WHERE lower(login_key) = lower(?)').get(loginKey);
        if (dupe)
            return reply.code(400).send({ error: '该登录密钥已被使用' });
        const row = { id: uid('staff'), label, login_key: loginKey, account_id: accountId, created_at: Date.now() };
        getDb().prepare('INSERT INTO staff_users (id, label, login_key, account_id, created_at) VALUES (?,?,?,?,?)')
            .run(row.id, row.label, row.login_key, row.account_id, row.created_at);
        recordAudit('staff.create', { actor: '管理员', role: 'admin', accountId: row.account_id || undefined, target: row.id, detail: { label } });
        return staffDto(row);
    });
    app.patch('/api/staff/:id', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const row = getDb().prepare('SELECT * FROM staff_users WHERE id = ?').get(String(req.params.id));
        if (!row)
            return reply.code(404).send({ error: '员工不存在' });
        const body = (req.body ?? {});
        let { label, login_key, account_id } = row;
        if (body.label !== undefined) {
            label = String(body.label ?? '').trim();
            if (!label || label.length > 50)
                return reply.code(400).send({ error: '员工名称须为 1–50 个字符' });
        }
        if (body.loginKey !== undefined) {
            login_key = String(body.loginKey ?? '').trim();
            if (!/^[A-Za-z0-9_-]{4,64}$/.test(login_key))
                return reply.code(400).send({ error: '登录密钥须为 4–64 位字母、数字、下划线或短横线' });
            const dupe = getDb().prepare('SELECT id FROM staff_users WHERE lower(login_key) = lower(?) AND id != ?').get(login_key, row.id);
            if (dupe)
                return reply.code(400).send({ error: '该登录密钥已被使用' });
        }
        if (body.accountId !== undefined) {
            account_id = String(body.accountId ?? '').trim();
            if (account_id && !accountRow(account_id))
                return reply.code(400).send({ error: '请选择要绑定的 WhatsApp 账号' });
        }
        const loginKeyChanged = login_key !== row.login_key;
        getDb().prepare('UPDATE staff_users SET label = ?, login_key = ?, account_id = ? WHERE id = ?').run(label, login_key, account_id, row.id);
        // Rotating a staff login key (or moving its binding) must revoke existing
        // employee devices; otherwise a leaked key's sessions stay valid for 30 days.
        if (loginKeyChanged || account_id !== row.account_id) {
            revokeStaffSessions(account_id || row.account_id, row.id);
        }
        recordAudit('staff.update', {
            actor: '管理员', role: 'admin', target: row.id,
            detail: { label, accountId: account_id, loginKeyChanged: login_key !== row.login_key },
        });
        return staffDto({ ...row, label, login_key, account_id });
    });
    app.delete('/api/staff/:id', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const row = getDb().prepare('SELECT * FROM staff_users WHERE id = ?').get(String(req.params.id));
        if (!row)
            return reply.code(404).send({ error: '员工不存在' });
        getDb().prepare('DELETE FROM staff_users WHERE id = ?').run(row.id);
        revokeStaffSessions(row.account_id, row.id);
        recordAudit('staff.delete', { actor: '管理员', role: 'admin', target: row.id, detail: { label: row.label } });
        return { ok: true };
    });
    /**
     * Staff "delete" only removes the staff-side binding: the WhatsApp account
     * and all of its chats stay in the admin's workspace, exactly like removing
     * a member from a shared inbox.
     */
    app.delete('/api/my-binding', async (req, reply) => {
        const auth = authOf(req);
        if (auth.role !== 'staff')
            return reply.code(404).send({ error: '仅员工账号使用此操作' });
        getDb().prepare('UPDATE staff_users SET account_id = ? WHERE id = ?').run('', auth.staffUserId);
        recordAudit('staff.unbind', { actor: String(auth.staffUserId ?? ''), role: 'staff', target: String(auth.staffUserId ?? '') });
        return { ok: true, unbound: true };
    });
    app.get('/api/public-config', async () => {
        const stored = getSetting('server_address', config.publicBaseUrl);
        // A loopback address saved in settings is only valid on the server itself;
        // handing it to phones/browsers makes them connect to their own localhost.
        const loopback = /^https?:\/\/(127\.|localhost|\[::1\])/i.test(stored);
        const serverAddress = loopback && config.publicBaseUrl ? config.publicBaseUrl : stored;
        return {
            serverAddress,
            appName: 'WA 客服台',
        };
    });
    app.get('/api/me', async () => ({ ok: true }));
    // Logout revokes the auth_sessions row so a copied/persisted token cannot
    // keep reading mail (or reviving KeepAlive after logout) for 30 days.
    app.post('/api/auth/logout', async (req) => {
        const who = authOf(req);
        revokeSessionToken(tokenFromRequest(req.headers));
        recordAudit('logout', { actor: String(who.staffUserId ?? '管理员'), role: who.role });
        return { ok: true };
    });
    // Admin: sign out every administrator device (e.g. a lost laptop).
    app.post('/api/auth/logout-all', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const revoked = revokeAllAdminSessions();
        recordAudit('logout.all', { actor: '管理员', role: 'admin', detail: { revoked } });
        return { ok: true, revoked };
    });
    // Administrative audit trail (newest first). Staff never see it.
    app.get('/api/audit', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        return listAuditLog(Number(req.query?.limit) || 200);
    });
    app.get('/api/overview', async (req) => {
        const db = getDb();
        const own = staffAccountId(req);
        if (own === null)
            return { accounts: 0, conversations: 0, unread: 0 };
        const accounts = own
            ? db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE id = ? AND COALESCE(archived, 0) = 0').get(own).n
            : db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE COALESCE(archived, 0) = 0').get().n;
        const convWhere = own ? 'WHERE c.account_id = ?' : '';
        const convParams = own ? [own] : [];
        const conversations = db.prepare(`SELECT COUNT(*) AS n FROM conversations c JOIN accounts a ON a.id = c.account_id
         WHERE COALESCE(a.archived, 0) = 0 ${own ? 'AND c.account_id = ?' : ''}`).get(...convParams).n;
        const unread = db.prepare(`SELECT COALESCE(SUM(c.unread), 0) AS n FROM conversations c JOIN accounts a ON a.id = c.account_id
         WHERE COALESCE(a.archived, 0) = 0 ${own ? 'AND c.account_id = ?' : ''}`).get(...convParams).n;
        return { accounts, conversations, unread };
    });
    // ---------- accounts ----------
    app.get('/api/accounts', async (req) => {
        const own = staffAccountId(req);
        if (own === undefined) {
            const rows = listAccounts();
            // Self-heal stale QR states (staff scanned right before closing the app):
            // throttled probes update the DB and broadcast to every open client.
            healStaleAccountStatuses(rows);
            return rows;
        }
        // Staff get the same self-healing: otherwise their own device keeps showing
        // the stale "等待扫码" state the admin's next list read would have fixed.
        const mine = own ? listAccounts().filter((a) => a.id === own) : [];
        healStaleAccountStatuses(mine);
        return mine;
    });
    /**
     * Admin gateway defaults: every new OpenWA account inherits Base URL and
     * API key from here, so "add WhatsApp" is just a remark (+ type for admin).
     */
    function gatewayDefaults() {
        return {
            baseUrl: getSetting('gateway_base_url', ''),
            apiKey: getSetting('gateway_api_key', ''),
        };
    }
    app.post('/api/accounts', async (req, reply) => {
        const auth = authOf(req);
        const body = (req.body ?? {});
        if (!body.name)
            return reply.code(400).send({ error: '缺少账号名称' });
        const provider = ['mock', 'openwa', 'cloud'].includes(body.provider) ? body.provider : 'mock';
        const name = String(body.name).slice(0, 100);
        if (auth.role === 'staff') {
            // Staff create exactly one WhatsApp account, bound to themselves, and
            // inherit the admin's gateway defaults — no credentials to type.
            if (provider !== 'openwa')
                return reply.code(403).send({ error: '员工账号只能绑定 WhatsApp（OpenWA）账号' });
            if (staffAccountId(req))
                return reply.code(403).send({ error: '你已绑定 WhatsApp 账号，如需更换请联系管理员' });
            const defaults = gatewayDefaults();
            if (!defaults.baseUrl || !defaults.apiKey) {
                return reply.code(400).send({ error: '管理员还没有设置默认网关配置，请联系管理员' });
            }
            const row = createAccount({ name, provider: 'openwa', config: { baseUrl: defaults.baseUrl, apiKey: defaults.apiKey, sessionId: '' } });
            if (row && auth.staffUserId) {
                getDb().prepare('UPDATE staff_users SET account_id = ? WHERE id = ?').run(row.id, auth.staffUserId);
            }
            if (!row)
                return reply.code(500).send({ error: '账号创建失败' });
            recordAudit('account.create', { actor: String(auth.staffUserId ?? ''), role: 'staff', accountId: row.id, target: row.id, detail: { name } });
            broadcast({ type: 'account.updated', account: aiSafeAccount(row) });
            return aiSafeAccount(row);
        }
        if (provider === 'openwa' && !String(body.config?.baseUrl ?? '').trim() && !String(body.config?.apiKey ?? '').trim()) {
            // Admin form is simplified too: an OpenWA account without explicit
            // gateway settings inherits the stored defaults.
            const defaults = gatewayDefaults();
            if (!defaults.baseUrl || !defaults.apiKey) {
                return reply.code(400).send({ error: '请先在 设置 → 账号 → 网关默认配置 里填写 Base URL 和 API Key' });
            }
            body.config = { ...(body.config ?? {}), baseUrl: defaults.baseUrl, apiKey: defaults.apiKey };
        }
        try {
            const row = createAccount({ name, provider, config: body.config ?? {} });
            recordAudit('account.create', { actor: '管理员', role: 'admin', accountId: row?.id, target: row?.id, detail: { name, provider } });
            return aiSafeAccount(row);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/accounts/:id/connect', async (req, reply) => {
        const own = staffAccountId(req);
        if (own !== undefined && own !== String(req.params.id))
            return denyStaff(reply);
        try {
            return await connectAccount(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/accounts/:id/qr', async (req, reply) => {
        const own = staffAccountId(req);
        if (own !== undefined && own !== String(req.params.id))
            return denyStaff(reply);
        try {
            return await accountQr(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/accounts/:id/pairing-code', async (req, reply) => {
        const own = staffAccountId(req);
        if (own !== undefined && own !== String(req.params.id))
            return denyStaff(reply);
        try {
            const body = (req.body ?? {});
            if (!body.phoneNumber)
                return reply.code(400).send({ error: '缺少 phoneNumber' });
            return await accountPairingCode(req.params.id, String(body.phoneNumber));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/accounts/:id/diagnostics', async (req, reply) => {
        const own = staffAccountId(req);
        if (own !== undefined && own !== String(req.params.id))
            return denyStaff(reply);
        try {
            return await accountDiagnostics(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/accounts/:id/stop', async (req, reply) => {
        const own = staffAccountId(req);
        if (own !== undefined && own !== String(req.params.id))
            return denyStaff(reply);
        try {
            return await stopAccountSession(String(req.params.id));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // Session knobs on the gateway (auto-reject calls, link previews, reconnect
    // attempts). Staff may tune the account they are bound to.
    app.patch('/api/accounts/:id/session-config', async (req, reply) => {
        const own = staffAccountId(req);
        if (own !== undefined && own !== String(req.params.id))
            return denyStaff(reply);
        try {
            return await updateAccountSessionConfig(String(req.params.id), (req.body ?? {}));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/accounts/:id/gateway-sessions/:sessionId', async (req, reply) => {
        // Orphan cleanup can touch other accounts' sessions on the same gateway.
        if (isStaff(req))
            return denyStaff(reply);
        try {
            return await deleteGatewaySessionForAccount(String(req.params.id), String(req.params.sessionId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/accounts/:id/webhooks/:hookId/test', async (req, reply) => {
        const own = staffAccountId(req);
        if (own !== undefined && own !== String(req.params.id))
            return denyStaff(reply);
        try {
            return await testAccountWebhook(String(req.params.id), String(req.params.hookId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/accounts/:id/webhooks/:hookId', async (req, reply) => {
        // Removing the CRM's own webhook stops message delivery for the account.
        if (isStaff(req))
            return denyStaff(reply);
        try {
            return await deleteAccountWebhook(String(req.params.id), String(req.params.hookId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/accounts/:id/webhook-failures', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        try {
            return await listAccountWebhookFailures(String(req.params.id));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/accounts/:id/webhook-failures/redrive', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        try {
            return await redriveAccountWebhookFailures(String(req.params.id));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/accounts/:id/force-kill', async (req, reply) => {
        const own = staffAccountId(req);
        if (own !== undefined && own !== String(req.params.id))
            return denyStaff(reply);
        try {
            return await forceKillAccount(String(req.params.id));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/accounts/:id/status', async (req, reply) => {
        const own = staffAccountId(req);
        if (own !== undefined && own !== String(req.params.id))
            return denyStaff(reply);
        try {
            return await refreshAccountStatus(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/accounts/:id/sync-history', async (req, reply) => {
        const own = staffAccountId(req);
        if (own !== undefined && own !== String(req.params.id))
            return denyStaff(reply);
        try {
            const body = (req.body ?? {});
            return await syncAccountHistory(req.params.id, {
                chatLimit: Number(body.chatLimit) || undefined,
                messagesPerChat: Number(body.messagesPerChat) || undefined,
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/accounts/:id', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        try {
            // Admin "delete" archives the account: the whole chat backup stays
            // readable from 设置 → 备份 until the backup is purged explicitly.
            archiveAccount(String(req.params.id));
            recordAudit('account.archive', { actor: '管理员', role: 'admin', accountId: String(req.params.id), target: String(req.params.id) });
            return { ok: true, archived: true };
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/accounts/:id/restore', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        try {
            const id = String(req.params.id);
            restoreAccount(id);
            recordAudit('account.restore', { actor: '管理员', role: 'admin', accountId: id, target: id });
            const account = accountRow(id);
            return { ok: true, account: account ? { id: account.id, name: account.name } : null };
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // Manual backup: copies the selected content types of one active account into
    // an immutable, server-local snapshot account. Admin only. The copy runs as
    // a background job (media backfill + thumbnail pre-generation + atomic copy)
    // so the request returns immediately and leaving the page does not stop it.
    app.post('/api/accounts/:id/backup', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        try {
            const id = String(req.params.id);
            const body = (req.body ?? {});
            const { job, reused } = startManualBackupJob(id, body.options ?? body);
            if (!reused) {
                recordAudit('account.backup.start', {
                    actor: '管理员',
                    role: 'admin',
                    accountId: id,
                    target: job.id,
                    detail: { options: job.options },
                });
            }
            return reply.code(202).send({ ok: true, job, reused });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // Background backup job status. GET is never blocked by the archived-account
    // read-only guard; finished jobs stay queryable for a while.
    app.get('/api/backup-jobs', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const accountId = String(req.query?.accountId ?? '').trim();
        return { jobs: listBackupJobs(accountId || undefined) };
    });
    app.get('/api/backup-jobs/:jobId', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const job = getBackupJob(String(req.params.jobId));
        if (!job) {
            return reply.code(404).send({ error: '备份任务不存在或已过期，请重新发起备份', code: 'BACKUP_JOB_NOT_FOUND' });
        }
        return job;
    });
    // ---------- chat backup (archived accounts, admin only) ----------
    app.get('/api/archive', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        return listArchivedAccounts();
    });
    app.get('/api/archive/:id/conversations', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const id = String(req.params.id);
        const row = getDb().prepare('SELECT id FROM accounts WHERE id = ? AND COALESCE(archived, 0) = 1').get(id);
        if (!row)
            return reply.code(404).send({ error: '归档账号不存在' });
        return listConversations(id, { includeArchived: true });
    });
    app.delete('/api/archive/:id', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        try {
            const purged = purgeArchivedAccount(String(req.params.id));
            recordAudit('account.purge', { actor: '管理员', role: 'admin', accountId: String(req.params.id), target: String(req.params.id), detail: purged });
            return purged;
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/accounts/:id/logout', async (req, reply) => {
        const own = staffAccountId(req);
        if (own !== undefined && own !== String(req.params.id))
            return denyStaff(reply);
        try {
            const id = String(req.params.id);
            await logoutAccount(id);
            // Explicit unlink: the next QR must show 等待扫码, not the smoothed
            // "连接中" used for transient drops of a linked account.
            resetAccountStatusHistory(id);
            getDb().prepare('UPDATE accounts SET status = ? WHERE id = ?').run('disconnected', id);
            recordAudit('account.logout', { actor: String(own ?? '管理员'), role: own === undefined ? 'admin' : 'staff', accountId: id, target: id });
            return { ok: true, status: 'disconnected' };
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.patch('/api/accounts/:id', async (req, reply) => {
        const auth = authOf(req);
        const { id } = req.params;
        const conv = getDb().prepare('SELECT * FROM accounts WHERE id = ?').get(id);
        if (!conv)
            return reply.code(404).send({ error: '账号不存在' });
        const body = (req.body ?? {});
        // Staff may rename their own bound account only; every other change is admin-only.
        if (auth.role === 'staff') {
            if (staffAccountId(req) !== id)
                return reply.code(404).send({ error: '账号不存在' });
            if (typeof body.name !== 'string' || Object.keys(body).some((k) => k !== 'name')) {
                return reply.code(403).send({ error: '员工只能修改账号备注名称' });
            }
            const name = body.name.trim();
            if (!name || name.length > 100)
                return reply.code(400).send({ error: '账号备注须为 1–100 个字符' });
            getDb().prepare('UPDATE accounts SET name = ? WHERE id = ?').run(name, id);
            const updated = aiSafeAccount(accountRow(id));
            broadcast({ type: 'account.updated', account: updated });
            return updated;
        }
        if (typeof body.name === 'string' || Object.prototype.hasOwnProperty.call(body, 'name')) {
            const name = typeof body.name === 'string' ? body.name.trim() : '';
            if (!name || name.length > 100)
                return reply.code(400).send({ error: '账号备注须为 1–100 个字符' });
            getDb().prepare('UPDATE accounts SET name = ? WHERE id = ?').run(name, id);
        }
        if (body.config)
            updateAccountConfig(id, body.config);
        const account = aiSafeAccount(accountRow(id));
        recordAudit('account.update', {
            actor: auth.role === 'staff' ? String(auth.staffUserId ?? '') : '管理员',
            role: auth.role,
            accountId: id,
            target: id,
            detail: { fields: Object.keys(body) },
        });
        broadcast({ type: 'account.updated', account });
        return account;
    });
    // ---------- conversations ----------
    app.get('/api/conversations', async (req, reply) => {
        const own = staffAccountId(req);
        const requested = String(req.query.accountId ?? '').trim();
        if (isStaff(req)) {
            // Staff lists are pinned to their bound account; an unbound staff member
            // has nothing to see yet, and a foreign filter is a probing attempt.
            if (!own)
                return [];
            if (requested && requested !== own)
                return reply.code(403).send({ error: '员工账号只能查看自己绑定的 WhatsApp 账号' });
            return listConversations(own);
        }
        const account = requested
            ? getDb().prepare('SELECT COALESCE(archived, 0) AS a FROM accounts WHERE id = ?').get(requested)
            : undefined;
        return listConversations(requested || undefined, { includeArchived: Number(account?.a) === 1 });
    });
    // Lightweight HTTP fallback for realtime delivery. A phone on a direct
    // cross-border link can lose its WebSocket for tens of seconds without a
    // close event; polling this endpoint every few seconds returns only inbound
    // messages ingested since the cursor, so previews and notifications arrive
    // even while the socket is stalled. The cursor is an opaque `{row,id}` pair.
    app.get('/api/activity', async (req, reply) => {
        const own = staffAccountId(req);
        const requested = String(req.query.accountId ?? '').trim();
        let accountId;
        if (isStaff(req)) {
            if (!own)
                return { messages: [], cursor: { row: 0, id: '' } };
            if (requested && requested !== own) {
                return reply.code(403).send({ error: '员工账号只能查看自己绑定的 WhatsApp 账号' });
            }
            accountId = own;
        }
        else {
            accountId = requested || undefined;
        }
        const afterRaw = req.query.after;
        const hasAfter = afterRaw !== undefined && afterRaw !== null && String(afterRaw).trim() !== '';
        return listAccountActivity({
            accountId,
            afterRow: hasAfter ? Number(afterRaw) : null,
            afterId: String(req.query.afterId ?? ''),
            limit: Number(req.query.limit) || 100,
        });
    });
    app.post('/api/conversations', async (req, reply) => {
        try {
            const body = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, body.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            if (!accountId || !body.waId)
                return reply.code(400).send({ error: '缺少 accountId / waId' });
            return createConversationForContact(accountId, String(body.waId), String(body.name ?? ''), Boolean(body.isGroup));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/contacts', async (req, reply) => {
        const accountId = scopedAccountId(req, reply, req.query.accountId);
        if (accountId === STAFF_DENIED)
            return reply;
        return listContacts(accountId || undefined);
    });
    app.post('/api/contacts/sync', async (req, reply) => {
        try {
            const requested = scopedAccountId(req, reply, req.body?.accountId);
            if (requested === STAFF_DENIED)
                return reply;
            if (!requested)
                return reply.code(400).send({ error: '请指定账号' });
            const accounts = listAccounts().filter((a) => a.provider === 'openwa' && a.id === requested);
            for (const account of accounts) {
                await refreshAccountDirectory(account.id).catch(() => { });
            }
            return listContacts(requested);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/search', async (req, reply) => {
        const { q, accountId } = req.query;
        const scoped = scopedAccountId(req, reply, accountId);
        if (scoped === STAFF_DENIED)
            return reply;
        if (!q || !String(q).trim())
            return [];
        // An archived account opened from the backup list is searched inside that
        // snapshot only; active accounts keep the old "hide archived" behavior.
        const account = scoped
            ? getDb().prepare('SELECT COALESCE(archived, 0) AS a FROM accounts WHERE id = ?').get(scoped)
            : undefined;
        return searchMessages(String(q), scoped || undefined, { includeArchived: Number(account?.a) === 1 });
    });
    app.get('/api/conversations/:id', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!dto)
            return reply.code(404).send({ error: '会话不存在' });
        if (!scopedConversation(reply, { account_id: dto.accountId }, own))
            return reply;
        return dto;
    });
    app.get('/api/conversations/:id/messages', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        const { limit, after, afterId } = req.query;
        // The open chat polls this endpoint every few seconds. With `after` it only
        // gets what arrived since the newest bubble it already has (a few hundred
        // bytes); without it the caller wants a full page of history.
        if (after !== undefined) {
            return listMessagesAfter(req.params.id, Number(after) || 0, String(afterId ?? ''), Math.min(Number(limit) || 200, 500));
        }
        return listMessages(req.params.id, Math.min(Number(limit) || 2000, 5000));
    });
    app.get('/api/conversations/:id/details', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await getConversationDetails(req.params.id, req.query?.refresh === '1');
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/refresh', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            if (!dto?.isGroup)
                await refreshConversationContact(req.params.id);
            return await getConversationDetails(req.params.id, true);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/sync-history', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            const body = (req.body ?? {});
            return await syncConversationHistory(req.params.id, Number(body.limit) || 100);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // Lightweight newest-page catch-up for an open chat (fast lane, throttled).
    // Keeps missed/late live messages appearing within seconds without running a
    // full history walk; silent like history sync (no unread/notification).
    app.post('/api/conversations/:id/sync-latest', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await catchUpConversationLatest(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/sync-full', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await startFullConversationSync(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/conversations/:id/sync-status', async (req, reply) => {
        const own = staffAccountId(req);
        const { id } = req.params;
        const dto = conversationDto(id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        const job = getSyncJob(id);
        if (job)
            return job;
        if (!dto)
            return reply.code(404).send({ error: '会话不存在' });
        return {
            conversationId: id,
            status: dto.syncStatus ?? 'idle',
            total: dto.syncTotal,
            fetched: dto.syncFetched,
            inserted: 0,
        };
    });
    app.get('/api/sync-jobs', async (req) => {
        const own = staffAccountId(req);
        if (own === undefined)
            return listSyncJobs();
        if (!own)
            return [];
        return listSyncJobs().filter((job) => {
            const conv = getDb().prepare('SELECT account_id FROM conversations WHERE id = ?').get(job.conversationId);
            return conv?.account_id === own;
        });
    });
    app.post('/api/sync-all', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.body?.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            if (!accountId)
                return reply.code(400).send({ error: '请指定账号' });
            return startGlobalSync(accountId);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/sync-all/status', async (req) => {
        const own = staffAccountId(req);
        const requested = String(req.query.accountId ?? '').trim();
        if (own !== undefined && own && requested && requested !== own) {
            return { running: false, total: 0, completed: 0, messages: 0 };
        }
        const job = getGlobalSyncJob(own || requested || undefined);
        return (own === undefined || (own && job?.accountId === own) ? job : null) ?? { running: false, total: 0, completed: 0, messages: 0 };
    });
    app.post('/api/sync-all/reset', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.body?.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            if (!accountId)
                return reply.code(400).send({ error: '请指定账号' });
            const reset = resetAllSyncStatuses(accountId);
            const job = startGlobalSync(accountId);
            return { ok: true, reset, job };
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/dedupe', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.body?.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            if (!accountId)
                return reply.code(400).send({ error: '请指定账号' });
            const accounts = listAccounts().filter((a) => a.provider === 'openwa' && a.id === accountId);
            let merged = 0;
            for (const account of accounts) {
                await refreshAccountDirectory(account.id).catch(() => { });
                merged += await dedupeAccountConversations(account.id);
            }
            return { ok: true, merged };
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/typing', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            const body = (req.body ?? {});
            const state = ['typing', 'recording', 'paused'].includes(body.state) ? body.state : 'typing';
            return await sendTyping(req.params.id, state);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/presence/subscribe', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await subscribeConversationPresence(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/conversations/:id/presence', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return (await getConversationPresence(req.params.id)) ?? null;
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/messages/:id/receipts', async (req, reply) => {
        const own = staffAccountId(req);
        const accountId = messageAccountId(String(req.params.id));
        if (!scopedConversation(reply, accountId ? { account_id: accountId } : null, own))
            return reply;
        try {
            return await getMessageReceipts(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/read', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await markConversationRead(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/translate-messages', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            const body = (req.body ?? {});
            return await translateConversationMessages(req.params.id, Number(body.limit) || 200);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/messages', async (req, reply) => {
        try {
            const { id } = req.params;
            const dto = conversationDto(id);
            if (!dto)
                return reply.code(404).send({ error: '会话不存在' });
            if (!scopedConversation(reply, { account_id: dto.accountId }, staffAccountId(req)))
                return reply;
            const body = (req.body ?? {});
            if (!body.text?.trim())
                return reply.code(400).send({ error: '消息不能为空' });
            return await sendMessage(dto.accountId, id, String(body.text), {
                translate: Boolean(body.translate),
                targetLang: body.targetLang,
                replyToWaId: body.replyToWaId ? String(body.replyToWaId) : undefined,
                sendText: body.sendText ? String(body.sendText) : undefined,
                originalText: body.originalText ? String(body.originalText) : undefined,
                // The client's optimistic-message id doubles as the OpenWA
                // Idempotency-Key: retrying the same send cannot duplicate it.
                clientId: body.clientId ? String(body.clientId).slice(0, 200) : undefined,
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/media', { bodyLimit: 40 * 1024 * 1024 }, async (req, reply) => {
        try {
            const { id } = req.params;
            const dto = conversationDto(id);
            if (!dto)
                return reply.code(404).send({ error: '会话不存在' });
            if (!scopedConversation(reply, { account_id: dto.accountId }, staffAccountId(req)))
                return reply;
            let buffer = null;
            let mimetype = '';
            let filename;
            let caption;
            let clientId;
            let replyToWaId;
            let voice = false;
            if (req.isMultipart()) {
                // FormData upload: the file arrives raw from disk — no base64/dataURL
                // doubling in client or server memory.
                for await (const part of req.parts()) {
                    if (part.type === 'file') {
                        buffer = await part.toBuffer();
                        mimetype = part.mimetype || 'application/octet-stream';
                        filename = part.filename;
                    }
                    else if (part.fieldname === 'caption') {
                        caption = String(part.value ?? '') || undefined;
                    }
                    else if (part.fieldname === 'clientId') {
                        clientId = String(part.value ?? '').slice(0, 200) || undefined;
                    }
                    else if (part.fieldname === 'replyToWaId') {
                        replyToWaId = String(part.value ?? '').slice(0, 200) || undefined;
                    }
                    else if (part.fieldname === 'voice') {
                        voice = String(part.value ?? '') === '1' || String(part.value ?? '') === 'true';
                    }
                }
            }
            else {
                const body = (req.body ?? {});
                if (!body.base64 || !body.mimetype)
                    return reply.code(400).send({ error: '缺少文件数据' });
                const raw = String(body.base64).replace(/^data:[^;]+;base64,/, '');
                buffer = Buffer.from(raw, 'base64');
                mimetype = String(body.mimetype);
                filename = body.filename ? String(body.filename) : undefined;
                caption = body.caption ? String(body.caption) : undefined;
                clientId = body.clientId ? String(body.clientId).slice(0, 200) : undefined;
                replyToWaId = body.replyToWaId ? String(body.replyToWaId).slice(0, 200) : undefined;
                voice = body.voice === true || body.voice === '1' || body.voice === 'true';
            }
            if (!buffer || buffer.length === 0)
                return reply.code(400).send({ error: '文件为空' });
            if (buffer.length > 25 * 1024 * 1024)
                return reply.code(413).send({ error: '文件超过 25MB' });
            return await sendMediaMessage(dto.accountId, id, {
                buffer,
                mimetype: mimetype || 'application/octet-stream',
                filename,
                caption,
                clientId,
                replyToWaId,
                voice,
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    /** Infers the contact's language from their past messages ("跟随对方"). */
    app.post('/api/conversations/:id/detect-language', async (req, reply) => {
        const { id } = req.params;
        const conv = getDb().prepare('SELECT * FROM conversations WHERE id = ?').get(id);
        if (!conv)
            return reply.code(404).send({ error: '会话不存在' });
        if (!scopedConversation(reply, { account_id: conv.account_id }, staffAccountId(req)))
            return reply;
        try {
            if (conv.is_group)
                return { language: null, contact: null, group: true };
            const language = await detectContactLanguage(conv.contact_id, { force: Boolean(req.body?.force), priority: 'interactive' });
            const dto = conversationDto(id);
            return { language: language ?? null, contact: dto?.contact ?? null };
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.patch('/api/conversations/:id', async (req, reply) => {
        const { id } = req.params;
        const conv = getDb().prepare('SELECT * FROM conversations WHERE id = ?').get(id);
        if (!conv)
            return reply.code(404).send({ error: '会话不存在' });
        if (!scopedConversation(reply, { account_id: conv.account_id }, staffAccountId(req)))
            return reply;
        const body = (req.body ?? {});
        if (typeof body.muted === 'boolean' || typeof body.archived === 'boolean' || body.unread === true) {
            try {
                return await setConversationFlags(id, {
                    muted: typeof body.muted === 'boolean' ? body.muted : undefined,
                    archived: typeof body.archived === 'boolean' ? body.archived : undefined,
                    unread: body.unread === true,
                });
            }
            catch (e) {
                return fail(reply, e);
            }
        }
        if (typeof body.pinned === 'boolean') {
            getDb().prepare('UPDATE conversations SET pinned = ? WHERE id = ?').run(body.pinned ? 1 : 0, id);
        }
        if (typeof body.unread === 'number') {
            getDb().prepare('UPDATE conversations SET unread = ? WHERE id = ?').run(Math.max(0, body.unread), id);
        }
        if (typeof body.targetLang === 'string' && body.targetLang) {
            getDb().prepare('UPDATE conversations SET target_lang = ? WHERE id = ?').run(body.targetLang, id);
        }
        if (body.draftLang === null || typeof body.draftLang === 'string') {
            getDb().prepare('UPDATE conversations SET draft_lang = ? WHERE id = ?').run(body.draftLang || null, id);
            if (body.draftLang === 'contact' && !conv.is_group) {
                void detectContactLanguage(conv.contact_id).catch(() => { });
            }
        }
        if (typeof body.language === 'string' && body.language) {
            // An explicit choice in 编辑联系人资料 is authoritative: auto-detection
            // must never overwrite it afterwards.
            getDb().prepare("UPDATE contacts SET language = ?, language_source = 'manual' WHERE id = ?").run(body.language, conv.contact_id);
        }
        if (typeof body.name === 'string' && body.name.trim()) {
            // A name typed by the operator is a saved contact: without this flag the
            // UI keeps showing the raw phone number instead of the name.
            getDb().prepare('UPDATE contacts SET name = ?, is_my_contact = 1 WHERE id = ?').run(body.name.trim(), conv.contact_id);
        }
        if (typeof body.note === 'string') {
            getDb().prepare('UPDATE contacts SET note = ? WHERE id = ?').run(body.note, conv.contact_id);
        }
        return conversationDto(id);
    });
    /** Single-use ticket so the WebSocket URL does not carry the bearer token. */
    app.post('/api/ws-ticket', async (req) => {
        const bearer = tokenFromRequest(req.headers);
        return { ticket: issueWsTicket(bearer) };
    });
    // URL-safe credential for <img> avatars and plain media download links. The
    // ticket is media-only and revalidated against the live session on each use,
    // so the 30-day session token never has to appear in a URL or access log.
    app.post('/api/media-ticket', async (req, reply) => {
        try {
            return issueMediaTicket(tokenFromRequest(req.headers));
        }
        catch {
            return reply.code(401).send({ error: 'unauthorized' });
        }
    });
    app.get('/api/conversations/:id/search', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        const { q, limit } = req.query;
        return searchInConversation(String(req.params.id), String(q ?? ''), Number(limit) || 50);
    });
    /** One page of older messages, for infinite scroll-up. */
    app.get('/api/conversations/:id/messages/page', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        const { before, beforeId, limit } = req.query;
        return listMessagesBefore(String(req.params.id), Number(before) || 0, Number(limit) || 60, String(beforeId ?? ''));
    });
    app.get('/api/conversations/:id/pinned', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        return listPinnedMessages(String(req.params.id), Number(req.query.limit) || 5);
    });
    // ---------- messages ----------
    app.get('/api/messages/:id/media-debug', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        try {
            const id = String(req.params.id);
            const m = getDb().prepare('SELECT * FROM messages WHERE id = ?').get(id);
            if (!m)
                return reply.code(404).send({ error: '消息不存在' });
            const account = accountRow(m.account_id);
            if (!account)
                return reply.code(404).send({ error: '账号不存在' });
            let config = {};
            try {
                config = JSON.parse(account.config_json || '{}');
            }
            catch {
                config = {};
            }
            const shortId = String(m.wa_message_id ?? '').split('_').pop() ?? '';
            return diagnoseOpenwaMedia(String(config.sessionId ?? ''), [m.wa_message_id, shortId].filter(Boolean));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    function etagMatches(header, etag) {
        if (typeof header !== 'string' || !header.trim())
            return false;
        return header
            .split(',')
            .map((part) => part.trim().replace(/^W\//, ''))
            .includes(etag);
    }
    app.get('/api/messages/:id/media', async (req, reply) => {
        const own = staffAccountId(req);
        const messageId = String(req.params.id);
        const accountId = messageAccountId(messageId);
        if (!scopedConversation(reply, accountId ? { account_id: accountId } : null, own))
            return reply;
        try {
            // Inline bubbles ask for the small preview (`?preview=1`); the viewer and
            // downloads still ask for the original bytes. The preview is generated
            // locally from the cached copy, so it costs 40–80 KB instead of 1–3 MB.
            if (String(req.query.preview ?? '').trim() !== '') {
                const preview = await getMessageMediaPreview(messageId);
                if (preview.status !== 200) {
                    return reply.code(preview.status === 404 ? 404 : 502).send({
                        error: '预览不可用',
                        status: preview.status,
                        detail: preview.preview ? '' : '原图未能保存到本地，点击可重试下载',
                    });
                }
                const bytes = Buffer.from(preview.bytes);
                const etag = mediaEtag(messageId, bytes);
                if (etagMatches(req.headers['if-none-match'], etag)) {
                    return reply
                        .code(304)
                        .header('Cache-Control', 'private, max-age=2592000, immutable')
                        .header('ETag', etag)
                        .header('X-Media-Preview', preview.preview ? '1' : '0')
                        .send();
                }
                return reply
                    .type(preview.contentType)
                    .header('Cache-Control', 'private, max-age=2592000, immutable')
                    .header('ETag', etag)
                    .header('X-Media-Preview', preview.preview ? '1' : '0')
                    .send(bytes);
            }
            const result = await getMessageMedia(messageId);
            if (result.status !== 200) {
                const detail = String(result.detail ?? '').trim();
                return reply.code(result.status === 404 ? 404 : 502).send({
                    error: '媒体不可用',
                    status: result.status,
                    detail: detail ||
                        (result.status === 404
                            ? 'OpenWA 没有这条消息的媒体副本，且无法从 OpenWA 原始消息重新下载（媒体链接可能已过期或原始消息已被清理）。请在 OpenWA 的 .env 开启 CHAT_MEDIA_ARCHIVE_ENABLED=true 并重启，之后新收到的图片/视频/语音会自动保存。'
                            : 'OpenWA 返回错误，请检查账号连接状态。'),
                });
            }
            // A message's media bytes never change, so the phone may keep them: one
            // month without re-downloading is what makes reopening a chat cheap on a
            // cross-border link.
            const bytes = Buffer.from(result.bytes);
            const etag = mediaEtag(messageId, bytes);
            if (etagMatches(req.headers['if-none-match'], etag)) {
                return reply
                    .code(304)
                    .header('Cache-Control', 'private, max-age=2592000, immutable')
                    .header('ETag', etag)
                    .send();
            }
            return reply
                .type(result.contentType)
                .header('Cache-Control', 'private, max-age=2592000, immutable')
                .header('ETag', etag)
                .send(bytes);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/messages/:id/react', async (req, reply) => {
        const accountId = messageAccountId(String(req.params.id));
        if (!scopedConversation(reply, accountId ? { account_id: accountId } : null, staffAccountId(req)))
            return reply;
        try {
            const body = (req.body ?? {});
            return await reactToMessage(req.params.id, String(body.emoji ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // Browsers send Origin on same-origin POST requests too (https://<site>):
    // only an allow-list made the production web app fail with 403 and lose
    // SSE streaming, falling back to the slower non-streaming endpoint. Same host
    // (including the first X-Forwarded-Host behind nginx), loopback and explicit
    // CORS origins are allowed; cross-site origins are rejected.
    const streamOrigin = (req) => {
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
        const extraCorsOrigins = String(process.env.CORS_ORIGINS ?? '').split(',').map((v) => v.trim()).filter(Boolean);
        const requestHost = String(req.headers.host ?? '').trim().toLowerCase();
        const forwardedHost = String(req.headers['x-forwarded-host'] ?? '').split(',')[0].trim().toLowerCase();
        let originHost = '';
        try {
            originHost = origin ? new URL(origin).host.toLowerCase() : '';
        }
        catch {
            originHost = '';
        }
        const allowed = !origin ||
            extraCorsOrigins.includes(origin) ||
            /^(capacitor|ionic):\/\/localhost$/i.test(origin) ||
            /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin) ||
            (Boolean(originHost) && (originHost === requestHost || originHost === forwardedHost));
        return { origin, allowed };
    };
    const startEventStream = (reply, origin) => {
        reply.hijack();
        reply.raw.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'X-Content-Type-Options': 'nosniff',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
            'Access-Control-Allow-Headers': 'content-type, authorization',
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            Vary: 'Origin',
        });
    };
    const eventStreamSender = (reply) => (payload) => {
        try {
            reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
        catch {
            /* client closed */
        }
    };
    const endEventStream = (reply) => {
        try {
            reply.raw.end();
        }
        catch {
            /* client closed */
        }
    };
    app.post('/api/messages/:id/translate', async (req, reply) => {
        const accountId = messageAccountId(String(req.params.id));
        if (!scopedConversation(reply, accountId ? { account_id: accountId } : null, staffAccountId(req)))
            return reply;
        const body = (req.body ?? {});
        const wantsStream = Boolean(body.stream) || String(req.headers.accept ?? '').includes('text/event-stream');
        if (!wantsStream) {
            try {
                return await translateMessage(req.params.id, { noCache: Boolean(body.noCache) });
            }
            catch (e) {
                return fail(reply, e);
            }
        }
        const access = streamOrigin(req);
        if (!access.allowed)
            return reply.code(403).send({ error: 'origin not allowed' });
        startEventStream(reply, access.origin);
        const send = eventStreamSender(reply);
        try {
            const message = await translateMessage(req.params.id, {
                noCache: Boolean(body.noCache),
                onPartial: (partial) => send({ partial }),
            });
            send({ done: true, message });
        }
        catch (e) {
            send({ error: e?.message ?? '翻译失败', code: e?.code });
        }
        finally {
            endEventStream(reply);
        }
    });
    app.post('/api/messages/:id/transcribe', async (req, reply) => {
        const accountId = messageAccountId(String(req.params.id));
        if (!scopedConversation(reply, accountId ? { account_id: accountId } : null, staffAccountId(req)))
            return reply;
        try {
            return await transcribeMessage(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/messages/:id', async (req, reply) => {
        const accountId = messageAccountId(String(req.params.id));
        if (!scopedConversation(reply, accountId ? { account_id: accountId } : null, staffAccountId(req)))
            return reply;
        try {
            const forEveryone = String(req.query.forEveryone ?? 'true') !== 'false';
            return await deleteMessageById(req.params.id, forEveryone);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.patch('/api/messages/:id', async (req, reply) => {
        const accountId = messageAccountId(String(req.params.id));
        if (!scopedConversation(reply, accountId ? { account_id: accountId } : null, staffAccountId(req)))
            return reply;
        try {
            const body = (req.body ?? {});
            if (typeof body.text === 'string')
                return await editMessageById(req.params.id, body.text);
            if (typeof body.starred === 'boolean')
                return await starMessageById(req.params.id, body.starred);
            return reply.code(400).send({ error: '缺少 text 或 starred' });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/messages/:id/forward', async (req, reply) => {
        const accountId = messageAccountId(String(req.params.id));
        if (!scopedConversation(reply, accountId ? { account_id: accountId } : null, staffAccountId(req)))
            return reply;
        try {
            const body = (req.body ?? {});
            if (!body.conversationId)
                return reply.code(400).send({ error: '缺少目标会话' });
            return await forwardMessageById(req.params.id, String(body.conversationId), body.clientId ? String(body.clientId) : undefined);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- translate ----------
    app.post('/api/translate', async (req, reply) => {
        try {
            const body = (req.body ?? {});
            if (!body.text?.trim())
                return reply.code(400).send({ error: '文本不能为空' });
            if (!body.target)
                return reply.code(400).send({ error: '缺少目标语言' });
            return await translateText({
                text: String(body.text),
                target: String(body.target),
                configId: body.configId,
                noCache: Boolean(body.noCache),
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/translate/stream', async (req, reply) => {
        const body = (req.body ?? {});
        if (!body.text?.trim() || !body.target) {
            return reply.code(400).send({ error: '缺少原文或目标语言' });
        }
        const access = streamOrigin(req);
        if (!access.allowed)
            return reply.code(403).send({ error: 'origin not allowed' });
        startEventStream(reply, access.origin);
        const send = eventStreamSender(reply);
        try {
            const result = await streamTranslateText({
                text: String(body.text),
                target: String(body.target),
                configId: body.configId,
                noCache: Boolean(body.noCache),
            }, (partial) => send({ partial }));
            send({ done: true, text: result.text, cached: result.cached });
        }
        catch (e) {
            send({ error: e?.message ?? '翻译失败', code: e?.code });
        }
        finally {
            endEventStream(reply);
        }
    });
    // ---------- AI configs ----------
    app.get('/api/ai-configs', async (req, reply) => {
        // Staff devices never see the admin's AI configuration; the UI hides the
        // panel, and the app's startup fetch receives an empty list.
        if (isStaff(req))
            return [];
        return listConfigs().map(aiDto);
    });
    app.post('/api/ai-configs', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const body = (req.body ?? {});
        if (!body.name)
            return reply.code(400).send({ error: '缺少配置名称' });
        if (body.url) {
            try {
                assertAiEndpointUrl(String(body.url));
            }
            catch (e) {
                return reply.code(400).send({ error: e?.message ?? '接口地址不合法' });
            }
        }
        const id = uid('ai');
        const db = getDb();
        if (body.isDefault)
            db.prepare('UPDATE ai_configs SET is_default = 0').run();
        db.prepare('INSERT INTO ai_configs (id, name, url, api_key, model, system_prompt, temperature, is_default, created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id, String(body.name), String(body.url ?? ''), String(body.apiKey ?? ''), String(body.model ?? ''), String(body.systemPrompt ?? ''), Number(body.temperature ?? 0.2), body.isDefault ? 1 : 0, Date.now());
        return aiDto(getDb().prepare('SELECT * FROM ai_configs WHERE id = ?').get(id));
    });
    app.patch('/api/ai-configs/:id', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const { id } = req.params;
        const row = getDb().prepare('SELECT * FROM ai_configs WHERE id = ?').get(id);
        if (!row)
            return reply.code(404).send({ error: '配置不存在' });
        const body = (req.body ?? {});
        if (body.url !== undefined) {
            try {
                assertAiEndpointUrl(String(body.url));
            }
            catch (e) {
                return reply.code(400).send({ error: e?.message ?? '接口地址不合法' });
            }
        }
        const db = getDb();
        if (body.isDefault)
            db.prepare('UPDATE ai_configs SET is_default = 0').run();
        // 空 Key 表示保留已保存的 Key（表单里显示的是掩码）
        const apiKey = typeof body.apiKey === 'string' && body.apiKey.trim() && !body.apiKey.startsWith('••••')
            ? body.apiKey.trim()
            : row.api_key;
        db.prepare('UPDATE ai_configs SET name = ?, url = ?, api_key = ?, model = ?, system_prompt = ?, temperature = ?, is_default = ? WHERE id = ?').run(body.name ?? row.name, body.url ?? row.url, apiKey, body.model ?? row.model, body.systemPrompt ?? row.system_prompt, body.temperature ?? row.temperature, body.isDefault === undefined ? row.is_default : body.isDefault ? 1 : 0, id);
        return aiDto(getDb().prepare('SELECT * FROM ai_configs WHERE id = ?').get(id));
    });
    app.delete('/api/ai-configs/:id', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        getDb().prepare('DELETE FROM ai_configs WHERE id = ?').run(req.params.id);
        return { ok: true };
    });
    app.post('/api/ai-configs/:id/test', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const row = getDb()
            .prepare('SELECT * FROM ai_configs WHERE id = ?')
            .get(req.params.id);
        if (!row)
            return reply.code(404).send({ error: '配置不存在' });
        return testConfig(row);
    });
    app.get('/api/ai-configs/:id/models', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const row = getDb()
            .prepare('SELECT * FROM ai_configs WHERE id = ?')
            .get(req.params.id);
        if (!row)
            return reply.code(404).send({ error: '配置不存在' });
        try {
            return { models: await listModels({ url: row.url, api_key: row.api_key }) };
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // 未保存的配置也能先拉模型
    app.post('/api/ai/models', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const body = (req.body ?? {});
        let url = String(body.url ?? '');
        let apiKey = String(body.apiKey ?? '');
        if (body.configId) {
            const row = getDb()
                .prepare('SELECT * FROM ai_configs WHERE id = ?')
                .get(String(body.configId));
            if (row) {
                url = url || row.url;
                apiKey = apiKey || row.api_key;
            }
        }
        if (!url)
            return reply.code(400).send({ error: '请先填写接口地址' });
        try {
            return { models: await listModels({ url, api_key: apiKey }) };
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- templates ----------
    const templateOwnerName = (owner) => {
        if (!owner || owner === 'admin')
            return '管理员';
        const staff = getDb().prepare('SELECT label FROM staff_users WHERE id = ?').get(owner);
        return staff?.label ? `员工：${staff.label}` : '员工';
    };
    const templateDto = (r) => ({
        id: r.id,
        title: r.title,
        body: r.body,
        bodyZh: r.body_zh ?? null,
        category: r.category,
        lang: r.lang,
        sort: r.sort,
        owner: r.owner || 'admin',
        ownerName: templateOwnerName(r.owner || 'admin'),
    });
    const staffTemplatesSyncOn = () => getSetting('staff_templates_sync', '1') === '1';
    app.get('/api/templates', async (req) => {
        const auth = authOf(req);
        let rows;
        if (auth.role === 'staff' && auth.staffUserId) {
            // Sync on: shared admin scripts + own group. Sync off: own scripts only.
            const scope = staffTemplatesSyncOn()
                ? "owner = 'admin' OR owner = ?"
                : 'owner = ?';
            rows = getDb().prepare(`SELECT * FROM templates WHERE ${scope} ORDER BY sort ASC, title ASC`).all(auth.staffUserId);
        }
        else {
            rows = getDb().prepare('SELECT * FROM templates ORDER BY sort ASC, title ASC').all();
        }
        // body_zh → bodyZh：中文对照只用于显示，发送永远用 body（英文原文）
        return rows.map(templateDto);
    });
    app.post('/api/templates', async (req, reply) => {
        const auth = authOf(req);
        const body = (req.body ?? {});
        if (!body.title || !body.body)
            return reply.code(400).send({ error: '标题和内容不能为空' });
        let owner = 'admin';
        if (auth.role === 'staff') {
            if (!auth.staffUserId)
                return reply.code(403).send({ error: '请先绑定 WhatsApp 账号' });
            if (!staffTemplatesSyncOn())
                return reply.code(403).send({ error: '管理员未开启员工话术同步，请联系管理员' });
            owner = auth.staffUserId;
        }
        else if (typeof body.owner === 'string' && body.owner.trim()) {
            owner = body.owner.trim();
        }
        const id = uid('tpl');
        getDb()
            .prepare('INSERT INTO templates (id, title, body, body_zh, category, lang, sort, owner) VALUES (?,?,?,?,?,?,?,?)')
            .run(id, String(body.title), String(body.body), body.bodyZh ? String(body.bodyZh) : null, String(body.category ?? '通用'), String(body.lang ?? 'zh'), Number(body.sort ?? 100), owner);
        return templateDto(getDb().prepare('SELECT * FROM templates WHERE id = ?').get(id));
    });
    app.patch('/api/templates/:id', async (req, reply) => {
        const auth = authOf(req);
        const { id } = req.params;
        const row = getDb().prepare('SELECT * FROM templates WHERE id = ?').get(id);
        if (!row)
            return reply.code(404).send({ error: '话术不存在' });
        if (auth.role === 'staff') {
            // Staff edit only the scripts they created themselves.
            if (!auth.staffUserId || row.owner !== auth.staffUserId)
                return reply.code(404).send({ error: '话术不存在' });
        }
        const body = (req.body ?? {});
        getDb()
            .prepare('UPDATE templates SET title = ?, body = ?, body_zh = ?, category = ?, lang = ?, sort = ? WHERE id = ?')
            .run(body.title ?? row.title, body.body ?? row.body, body.bodyZh !== undefined ? (body.bodyZh ? String(body.bodyZh) : null) : (row.body_zh ?? null), body.category ?? row.category, body.lang ?? row.lang, body.sort ?? row.sort, id);
        return templateDto(getDb().prepare('SELECT * FROM templates WHERE id = ?').get(id));
    });
    app.delete('/api/templates/:id', async (req, reply) => {
        const auth = authOf(req);
        const row = getDb().prepare('SELECT * FROM templates WHERE id = ?').get(String(req.params.id));
        if (!row)
            return reply.code(404).send({ error: '话术不存在' });
        if (auth.role === 'staff') {
            if (!auth.staffUserId || row.owner !== auth.staffUserId)
                return reply.code(404).send({ error: '话术不存在' });
        }
        getDb().prepare('DELETE FROM templates WHERE id = ?').run(row.id);
        return { ok: true };
    });
    /** 清空全部话术（“全部清除重新导入”）：只动 templates 表。 */
    app.delete('/api/templates', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const info = getDb().prepare('DELETE FROM templates').run();
        return { cleared: Number(info?.changes ?? 0) };
    });
    /**
     * 从浏览器扩展的备份 JSON 直接导入话术（只导入 tabs.groupType === 'script' 的
     * 话术内容，其余（翻译设置/缓存/UI 偏好）全部忽略）。也接受已转换的 items。
     * 去重：分类+内容 相同的跳过（库内已有或本批重复）。
     */
    app.post('/api/templates/import', async (req, reply) => {
        const importer = authOf(req);
        if (importer.role === 'staff' && !staffTemplatesSyncOn()) {
            return reply.code(403).send({ error: '管理员未开启员工话术同步，请联系管理员' });
        }
        const payload = (req.body ?? {});
        const items = [];
        const push = (title, category, body, bodyZh, lang, sort, source) => {
            const t = title.replace(/\s+/g, ' ').trim().slice(0, 40);
            const b = body.replace(/\r/g, '').trim();
            const zh = bodyZh.replace(/\r/g, '').trim();
            const c = category.replace(/\s+/g, ' ').trim().slice(0, 24) || '导入';
            if (!t || (!b && !zh))
                return;
            items.push({ title: t, category: c, body: b || zh, bodyZh: zh, lang, sort, owner: String(source?.owner ?? '') });
        };
        if (Array.isArray(payload?.tabs)) {
            let tabIndex = 0;
            for (const tab of payload.tabs) {
                // 标签分组的顺序 = 备份里 tab 的先后顺序（插件导出顺序），
                // sort 按 tab 分段，前端据此稳定地渲染分组页。
                const sortBase = tabIndex * 10000;
                tabIndex += 1;
                const groupType = String(tab?.groupType ?? '').toLowerCase();
                // 只导入话术（script）；其他 tab 类型一律忽略
                if (groupType && groupType !== 'script')
                    continue;
                const category = String(tab?.name ?? '').trim() || '导入';
                let sort = sortBase + 10;
                const messages = Array.isArray(tab?.messages) ? tab.messages : [];
                for (const m of messages) {
                    const original = String(m?.original ?? '').replace(/\r/g, '').trim();
                    const translated = String(m?.translated ?? '').replace(/\r/g, '').trim();
                    if (!original && !translated)
                        continue;
                    const title = (translated || original).replace(/\s+/g, ' ').trim();
                    // 插件习惯：英文原文用于发送（body），中文翻译只用于对照显示（bodyZh）
                    push(title, category, original, translated, original && translated ? 'en' : 'zh', sort, m);
                    sort += 1;
                }
            }
        }
        else if (Array.isArray(payload?.items)) {
            payload.items.forEach((it, index) => {
                push(String(it?.title ?? ''), String(it?.category ?? '导入'), String(it?.body ?? ''), String(it?.bodyZh ?? it?.translation ?? ''), String(it?.lang ?? 'zh'), Number(it?.sort ?? 100 + index), it);
            });
        }
        if (items.length === 0)
            return reply.code(400).send({ error: '备份里没有可导入的话术内容' });
        const db = getDb();
        // Owner targeting: staff import always lands in their own group; the admin
        // picks a target group (owner: 'keep' honors the per-item owner from an
        // exported backup so round-trips preserve the grouping).
        const selfOwner = authOf(req).role === 'staff' ? authOf(req).staffUserId : null;
        let targetOwner = selfOwner;
        if (!targetOwner && payload.owner !== undefined) {
            targetOwner = String(payload.owner ?? '').trim() || 'admin';
        }
        const existingRows = db.prepare('SELECT id, title, body, category, body_zh FROM templates').all();
        const existing = new Set(existingRows.map((r) => `${r.title}|${r.body}|${r.category}`));
        const seen = new Set();
        const insert = db.prepare('INSERT INTO templates (id, title, body, body_zh, category, lang, sort, owner) VALUES (?,?,?,?,?,?,?,?)');
        const fillZh = db.prepare('UPDATE templates SET body_zh = ? WHERE id = ? AND (body_zh IS NULL OR body_zh = ?)');
        let imported = 0;
        let skipped = 0;
        let updated = 0;
        for (const item of items) {
            const key = `${item.title}|${item.body}|${item.category}`;
            if (existing.has(key) || seen.has(key)) {
                // 已存在（比如之前旧版本导入过）：只补上中文对照，不动正文
                const match = existingRows.find((r) => `${r.title}|${r.body}|${r.category}` === key);
                if (match && item.bodyZh && !match.body_zh) {
                    fillZh.run(item.bodyZh, match.id);
                    updated += 1;
                }
                skipped += 1;
                continue;
            }
            seen.add(key);
            const itemOwner = targetOwner === 'keep' ? (item.owner || 'admin') : (targetOwner ?? 'admin');
            insert.run(uid('tpl'), item.title, item.body, item.bodyZh || null, item.category, item.lang, item.sort, itemOwner);
            existing.add(key);
            imported += 1;
        }
        return { imported, skipped, updated, total: items.length };
    });
    /** Export scripts as an import-compatible JSON; admin may scope by owner. */
    app.get('/api/templates/export', async (req, reply) => {
        const auth = authOf(req);
        let rows;
        if (auth.role === 'staff' && auth.staffUserId) {
            rows = getDb().prepare('SELECT * FROM templates WHERE owner = ? ORDER BY sort ASC, title ASC').all(auth.staffUserId);
        }
        else {
            const owner = String(req.query.owner ?? '').trim();
            rows = owner
                ? getDb().prepare('SELECT * FROM templates WHERE owner = ? ORDER BY sort ASC, title ASC').all(owner)
                : getDb().prepare('SELECT * FROM templates ORDER BY sort ASC, title ASC').all();
        }
        reply.header('Content-Disposition', `attachment; filename="wa-crm-templates-${new Date().toISOString().slice(0, 10)}.json"`);
        return {
            exportedAt: new Date().toISOString(),
            items: rows.map((r) => ({
                title: r.title,
                category: r.category,
                body: r.body,
                bodyZh: r.body_zh ?? '',
                lang: r.lang ?? 'zh',
                sort: r.sort ?? 100,
                owner: r.owner || 'admin',
                ownerName: templateOwnerName(r.owner || 'admin'),
            })),
        };
    });
    // ---------- template groups (categories) ----------
    app.get('/api/templates/groups', async (req) => {
        const db = getDb();
        const groups = new Map();
        for (const g of db.prepare('SELECT name FROM template_groups ORDER BY name ASC').all()) {
            groups.set(g.name, 0);
        }
        const rows = getSetting('staff_templates_sync', '1') === '1'
            ? db.prepare('SELECT category, COUNT(*) AS n FROM templates GROUP BY category').all()
            : (() => {
                const auth = authOf(req);
                const owner = auth.role === 'staff' ? auth.staffUserId : null;
                return owner
                    ? db.prepare('SELECT category, COUNT(*) AS n FROM templates WHERE owner = ? GROUP BY category').all(owner)
                    : db.prepare('SELECT category, COUNT(*) AS n FROM templates GROUP BY category').all();
            })();
        for (const r of rows) {
            const name = String(r.category ?? '');
            if (name)
                groups.set(name, Number(r.n));
        }
        return Array.from(groups.entries()).map(([name, count]) => ({ name, count }));
    });
    app.post('/api/templates/groups', async (req, reply) => {
        const auth = authOf(req);
        if (auth.role === 'staff' && !staffTemplatesSyncOn()) {
            return reply.code(403).send({ error: '管理员未开启员工话术同步，请联系管理员' });
        }
        const name = String(req.body?.name ?? '').trim().slice(0, 24);
        if (!name)
            return reply.code(400).send({ error: '分组名称不能为空' });
        const exists = getDb().prepare('SELECT name FROM template_groups WHERE name = ?').get(name)
            || getDb().prepare('SELECT id FROM templates WHERE category = ? LIMIT 1').get(name);
        if (exists)
            return reply.code(400).send({ error: '该分组已存在' });
        getDb().prepare('INSERT INTO template_groups (name, created_at) VALUES (?,?)').run(name, Date.now());
        return { ok: true, name };
    });
    /** Move scripts out of a group before deleting it (optional id list). */
    app.post('/api/templates/groups/move', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const body = (req.body ?? {});
        const from = String(body.from ?? '').trim();
        const to = String(body.to ?? '').trim();
        if (!from || !to)
            return reply.code(400).send({ error: '缺少 from / to 分组' });
        if (from === to)
            return reply.code(400).send({ error: '目标分组不能与原分组相同' });
        const ids = Array.isArray(body.ids) ? body.ids.map(String) : null;
        const info = ids && ids.length > 0
            ? getDb().prepare(`UPDATE templates SET category = ? WHERE category = ? AND id IN (${ids.map(() => '?').join(',')})`).run(to, from, ...ids)
            : getDb().prepare('UPDATE templates SET category = ? WHERE category = ?').run(to, from);
        return { ok: true, moved: Number(info?.changes ?? 0) };
    });
    app.delete('/api/templates/groups/:name', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const name = String(req.params.name);
        const db = getDb();
        const remaining = Number(db.prepare('SELECT COUNT(*) AS n FROM templates WHERE category = ?').get(name).n);
        if (remaining > 0) {
            return reply.code(400).send({ error: `该分组下还有 ${remaining} 条话术，请先移动或选择删除`, remaining });
        }
        db.prepare('DELETE FROM template_groups WHERE name = ?').run(name);
        return { ok: true };
    });
    /** Group detail: scripts inside, for the move-before-delete picker. */
    app.get('/api/templates/groups/:name', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const name = String(req.params.name);
        const rows = getDb().prepare('SELECT id, title FROM templates WHERE category = ? ORDER BY sort ASC, title ASC').all(name);
        return { name, count: rows.length, items: rows };
    });
    /** Admin force-delete: remove the group AND all of its scripts. */
    app.post('/api/templates/groups/purge', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const name = String(req.body?.name ?? '').trim();
        if (!name)
            return reply.code(400).send({ error: '缺少分组名称' });
        const info = getDb().prepare('DELETE FROM templates WHERE category = ?').run(name);
        getDb().prepare('DELETE FROM template_groups WHERE name = ?').run(name);
        return { ok: true, deleted: Number(info?.changes ?? 0) };
    });
    /** Batch operations: move scripts to a group, or delete them. Staff may only
     * touch their own scripts; admins may touch anything. */
    app.post('/api/templates/bulk-move', async (req, reply) => {
        const auth = authOf(req);
        const body = (req.body ?? {});
        const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
        const category = String(body.category ?? '').trim();
        if (ids.length === 0 || !category)
            return reply.code(400).send({ error: '缺少话术或目标分组' });
        const placeholders = ids.map(() => '?').join(',');
        let moved = 0;
        if (auth.role === 'staff' && auth.staffUserId) {
            const info = getDb().prepare(`UPDATE templates SET category = ? WHERE id IN (${placeholders}) AND owner = ?`).run(category, ...ids, auth.staffUserId);
            moved = Number(info?.changes ?? 0);
        }
        else {
            const info = getDb().prepare(`UPDATE templates SET category = ? WHERE id IN (${placeholders})`).run(category, ...ids);
            moved = Number(info?.changes ?? 0);
        }
        if (moved < ids.length)
            return reply.code(404).send({ error: '部分话术不存在或不属于你', moved });
        return { ok: true, moved };
    });
    app.post('/api/templates/bulk-delete', async (req, reply) => {
        const auth = authOf(req);
        const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : [];
        if (ids.length === 0)
            return reply.code(400).send({ error: '缺少话术' });
        const placeholders = ids.map(() => '?').join(',');
        let deleted = 0;
        if (auth.role === 'staff' && auth.staffUserId) {
            const info = getDb().prepare(`DELETE FROM templates WHERE id IN (${placeholders}) AND owner = ?`).run(...ids, auth.staffUserId);
            deleted = Number(info?.changes ?? 0);
        }
        else {
            const info = getDb().prepare(`DELETE FROM templates WHERE id IN (${placeholders})`).run(...ids);
            deleted = Number(info?.changes ?? 0);
        }
        return { ok: true, deleted };
    });
    // ---------- avatar proxy (public, strict WhatsApp hosts, disk cached) ----------
    // Concurrent requests for the same picture (rotated signed URL, several
    // bubbles showing the same contact) share one upstream fetch. Identity is
    // host + path: WhatsApp CDN links rotate their query signature while the
    // image stays the same.
    const avatarInFlight = new Map();
    app.get('/api/avatar', async (req, reply) => {
        // <img src> cannot send an Authorization header, so this route accepts a
        // short-lived media ticket (or a Bearer token from an API client). The
        // long-lived session token is never read from the URL.
        const context = req.mediaTicketContext ?? authContextFromRequest(req.headers);
        if (!context) {
            return reply.code(401).send({ error: 'unauthorized' });
        }
        const raw = String(req.query.url ?? '');
        let target;
        try {
            target = new URL(raw);
        }
        catch {
            return reply.code(400).send({ error: 'bad url' });
        }
        if (!/^https:$/i.test(target.protocol))
            return reply.code(400).send({ error: 'bad protocol' });
        const host = target.hostname.toLowerCase();
        const allowed = /(^|\.)whatsapp\.net$/i.test(host) ||
            /(^|\.)whatsapp\.com$/i.test(host) ||
            /(^|\.)fbcdn\.net$/i.test(host) ||
            host === 'graph.facebook.com' ||
            host === 'lookaside.fbsbx.com';
        if (!allowed)
            return reply.code(403).send({ error: 'host not allowed' });
        const dir = path.join(config.dataDir, 'avatar-cache');
        if (!existsSync(dir))
            mkdirSync(dir, { recursive: true });
        // Signed WhatsApp CDN links rotate `oh`/`oe`/`_nc_*` on every sync while the
        // picture is unchanged. Keying the disk cache by the full URL therefore
        // missed on every rotation and forced a fresh upstream download for every
        // avatar at app start — hundreds of slow requests that starved the phone's
        // connection pool. Host + path identifies the actual image.
        const key = createHash('sha256').update(`${target.hostname}${target.pathname}`).digest('hex');
        const bin = path.join(dir, `${key}.bin`);
        const meta = path.join(dir, `${key}.json`);
        if (existsSync(bin) && existsSync(meta)) {
            try {
                const info = JSON.parse(readFileSync(meta, 'utf8'));
                const contentType = String(info.contentType || '');
                if (/^image\/(jpeg|png|webp|gif);?/i.test(contentType) && !/svg/i.test(contentType)) {
                    return reply.type(contentType).header('Cache-Control', 'private, max-age=604800').send(readFileSync(bin));
                }
            }
            catch {
                /* refetch */
            }
        }
        const fetchAvatar = async () => {
            // Follow at most a few redirects, re-validating every hop: `fetch` would
            // otherwise happily follow a 302 into an internal address (SSRF).
            let current = target;
            let res = null;
            for (let hop = 0; hop < 4; hop += 1) {
                const hopHost = current.hostname.toLowerCase();
                const hopAllowed = /(^|\.)whatsapp\.net$/i.test(hopHost) ||
                    /(^|\.)whatsapp\.com$/i.test(hopHost) ||
                    /(^|\.)fbcdn\.net$/i.test(hopHost) ||
                    hopHost === 'graph.facebook.com' ||
                    hopHost === 'lookaside.fbsbx.com';
                if (!/^https:$/i.test(current.protocol) || !hopAllowed) {
                    throw Object.assign(new Error('host not allowed'), { forbidden: true });
                }
                res = await fetch(current, {
                    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'image/*,*/*' },
                    redirect: 'manual',
                    // Short budget: an avatar must never hold one of the phone's six
                    // connections for the old 20-second timeout.
                    signal: AbortSignal.timeout(8_000),
                });
                const location = res.headers.get('location');
                if (res.status >= 300 && res.status < 400 && location) {
                    try {
                        current = new URL(location, current);
                    }
                    catch {
                        throw new Error('avatar unavailable');
                    }
                    continue;
                }
                break;
            }
            if (!res || !res.ok || (res.status >= 300 && res.status < 400))
                throw new Error('avatar unavailable');
            const contentType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
            if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'].includes(contentType)) {
                throw new Error('avatar not an image');
            }
            const declared = Number(res.headers.get('content-length') || 0);
            if (declared > 6 * 1024 * 1024)
                throw new Error('avatar too large');
            const reader = res.body?.getReader();
            const chunks = [];
            let totalBytes = 0;
            if (reader) {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    totalBytes += value.byteLength;
                    if (totalBytes > 6 * 1024 * 1024) {
                        void reader.cancel().catch(() => { });
                        throw new Error('avatar too large');
                    }
                    chunks.push(value);
                }
            }
            const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
            if (bytes.length === 0)
                throw new Error('avatar empty');
            // Magic-byte check: never cache HTML/SVG (or an error page) as an image.
            const isImage = (bytes[0] === 0xff && bytes[1] === 0xd8) ||
                (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) ||
                bytes.subarray(0, 4).toString('ascii') === 'GIF8' ||
                (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP');
            if (!isImage)
                throw new Error('avatar not an image');
            try {
                writeFileSync(bin, bytes);
                writeFileSync(meta, JSON.stringify({ contentType, at: Date.now() }));
            }
            catch {
                /* cache is best effort */
            }
            return { bytes, contentType };
        };
        try {
            let pending = avatarInFlight.get(key);
            if (!pending) {
                pending = fetchAvatar().finally(() => {
                    if (avatarInFlight.get(key) === pending)
                        avatarInFlight.delete(key);
                });
                avatarInFlight.set(key, pending);
            }
            const { bytes, contentType } = await pending;
            return reply.type(contentType).header('Cache-Control', 'private, max-age=604800').send(bytes);
        }
        catch (e) {
            return reply.code(e?.forbidden ? 403 : 404).send({ error: 'avatar unavailable' });
        }
    });
    // ---------- settings ----------
    const defaultDraftLangs = ['contact', 'en', 'zh', 'pt', 'es', 'ar'];
    const maskSecret = (value) => (value ? `••••${value.slice(-4)}` : '');
    function settingsPayload(staffUserId = null) {
        const pref = (key, fallback) => {
            if (staffUserId) {
                const row = getDb().prepare('SELECT value FROM staff_settings WHERE staff_user_id = ? AND key = ?').get(staffUserId, key);
                if (row?.value !== undefined)
                    return row.value;
            }
            return getSetting(key, fallback);
        };
        let draftLangs = defaultDraftLangs;
        try {
            const raw = pref('draft_langs', '');
            if (raw) {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed) && parsed.every((v) => typeof v === 'string'))
                    draftLangs = parsed;
            }
        }
        catch {
            /* keep defaults */
        }
        const rawAccessKey = currentAccessKey();
        const rawGatewayKey = getSetting('gateway_api_key', '');
        const payload = {
            defaultLang: getSetting('default_lang', 'zh'),
            autoTranslateInbound: pref('auto_translate_inbound', '1') === '1',
            asrConfigId: getSetting('asr_config_id', ''),
            asrModel: getSetting('asr_model', 'whisper-1'),
            autoLoadImages: pref('auto_load_images', '1') === '1',
            autoLoadVideos: pref('auto_load_videos', '0') === '1',
            autoLoadAudio: pref('auto_load_audio', '1') === '1',
            draftLangs,
            timeColor: pref('time_color', '#667781'),
            chatSyncLimit: Number(pref('chat_sync_limit', '500')) || 500,
            translateHotkey: pref('translate_hotkey', 'F4'),
            editPreviewHotkey: pref('edit_preview_hotkey', 'F2'),
            hotkeyRepeatSeconds: Number(pref('hotkey_repeat_seconds', '5')) || 5,
            // Secrets are never shipped in the general settings payload; the admin
            // UI fetches them explicitly via /api/settings/secrets (audited).
            accessKey: '',
            hasAccessKey: Boolean(rawAccessKey),
            accessKeyHint: maskSecret(rawAccessKey),
            serverAddress: getSetting('server_address', config.publicBaseUrl || ''),
            publicBaseUrl: config.publicBaseUrl,
            gatewayBaseUrl: getSetting('gateway_base_url', ''),
            gatewayApiKey: '',
            hasGatewayApiKey: Boolean(rawGatewayKey),
            gatewayApiKeyHint: maskSecret(rawGatewayKey),
            staffTemplatesSync: getSetting('staff_templates_sync', '1') === '1',
        };
        if (staffUserId !== null) {
            // Staff clients never see the admin's access key or server wiring.
            const { accessKey: _a, hasAccessKey: _hk, accessKeyHint: _akHint, serverAddress: _b, publicBaseUrl: _c, asrConfigId: _d, asrModel: _e, gatewayBaseUrl: _f, gatewayApiKey: _g, hasGatewayApiKey: _hg, gatewayApiKeyHint: _gkHint, staffTemplatesSync: _h, ...rest } = payload;
            return rest;
        }
        return payload;
    }
    app.get('/api/settings', async (req) => settingsPayload(isStaff(req) ? (authOf(req).staffUserId ?? '') : null));
    // Explicit reveal/copy action for the admin's credentials; every reveal is audited.
    app.get('/api/settings/secrets', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        recordAudit('settings.reveal-secrets', { actor: '管理员', role: 'admin' });
        return {
            accessKey: currentAccessKey(),
            gatewayApiKey: getSetting('gateway_api_key', ''),
        };
    });
    const STAFF_SETTING_FIELDS = new Set([
        'autoTranslateInbound', 'autoLoadImages', 'autoLoadVideos', 'autoLoadAudio',
        'draftLangs', 'timeColor', 'chatSyncLimit', 'translateHotkey', 'editPreviewHotkey', 'hotkeyRepeatSeconds',
    ]);
    app.put('/api/settings', async (req, reply) => {
        const staffScope = isStaff(req);
        if (staffScope) {
            const body = (req.body ?? {});
            // Staff may tune their own reading preferences only; admin fields
            // (accessKey, serverAddress, ASR wiring, default language) are refused.
            const forbidden = Object.keys(body).filter((k) => !STAFF_SETTING_FIELDS.has(k));
            if (forbidden.length > 0)
                return denyStaff(reply);
        }
        const body = (req.body ?? {});
        const db = getDb();
        const staffId = staffScope ? (authOf(req).staffUserId ?? '') : '';
        const setPref = (key, value) => {
            if (staffId) {
                db.prepare(`INSERT INTO staff_settings (staff_user_id, key, value, updated_at) VALUES (?,?,?,?)
           ON CONFLICT(staff_user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(staffId, key, value, Date.now());
            }
            else {
                db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)').run(key, value);
            }
        };
        if (typeof body.defaultLang === 'string' && body.defaultLang) {
            db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)').run('default_lang', body.defaultLang);
        }
        if (typeof body.autoTranslateInbound === 'boolean') {
            setPref('auto_translate_inbound', body.autoTranslateInbound ? '1' : '0');
        }
        if (typeof body.asrConfigId === 'string') {
            db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)').run('asr_config_id', body.asrConfigId);
        }
        if (typeof body.asrModel === 'string') {
            db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)').run('asr_model', body.asrModel);
        }
        for (const [field, key] of [
            ['autoLoadImages', 'auto_load_images'],
            ['autoLoadVideos', 'auto_load_videos'],
            ['autoLoadAudio', 'auto_load_audio'],
        ]) {
            if (typeof body[field] === 'boolean') {
                setPref(key, body[field] ? '1' : '0');
            }
        }
        if (Array.isArray(body.draftLangs)) {
            const codes = body.draftLangs.filter((v) => typeof v === 'string' && v.length > 0);
            setPref('draft_langs', JSON.stringify(codes));
        }
        if (typeof body.timeColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.timeColor)) {
            setPref('time_color', body.timeColor);
        }
        if (typeof body.chatSyncLimit === 'number' && Number.isFinite(body.chatSyncLimit)) {
            const limit = Math.max(1, Math.min(1000, Math.trunc(body.chatSyncLimit)));
            setPref('chat_sync_limit', String(limit));
        }
        if (typeof body.translateHotkey === 'string') {
            const key = body.translateHotkey.trim().toUpperCase();
            if (/^F([1-9]|1[0-2])$/.test(key) || key === '') {
                setPref('translate_hotkey', key || 'F4');
            }
        }
        if (typeof body.editPreviewHotkey === 'string') {
            const key = body.editPreviewHotkey.trim().toUpperCase();
            if (/^F([1-9]|1[0-2])$/.test(key) || key === '') {
                setPref('edit_preview_hotkey', key || 'F2');
            }
        }
        if (typeof body.hotkeyRepeatSeconds === 'number' && Number.isFinite(body.hotkeyRepeatSeconds)) {
            const seconds = Math.max(1, Math.min(60, Math.trunc(body.hotkeyRepeatSeconds)));
            setPref('hotkey_repeat_seconds', String(seconds));
        }
        if (typeof body.accessKey === 'string') {
            const key = body.accessKey.trim();
            if (key.length < 6)
                return reply.code(400).send({ error: '访问密钥至少 6 位' });
            db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)').run('access_key', key);
        }
        if (body.gatewayBaseUrl !== undefined) {
            const value = String(body.gatewayBaseUrl ?? '').trim().replace(/\/+$/, '');
            if (value && !/^https?:\/\/\S+$/i.test(value)) {
                return reply.code(400).send({ error: '网关 Base URL 必须以 http:// 或 https:// 开头' });
            }
            if (value)
                db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)').run('gateway_base_url', value);
            else
                db.prepare('DELETE FROM settings WHERE key = ?').run('gateway_base_url');
        }
        if (body.gatewayApiKey !== undefined) {
            const value = String(body.gatewayApiKey ?? '').trim();
            if (value)
                db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)').run('gateway_api_key', value);
            else
                db.prepare('DELETE FROM settings WHERE key = ?').run('gateway_api_key');
        }
        if (body.staffTemplatesSync !== undefined) {
            db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)')
                .run('staff_templates_sync', body.staffTemplatesSync ? '1' : '0');
        }
        if (typeof body.serverAddress === 'string') {
            const address = body.serverAddress.trim().replace(/\/+$/, '');
            if (address && !/^https?:\/\/[^\s]+$/i.test(address)) {
                return reply.code(400).send({ error: '服务器地址必须以 http:// 或 https:// 开头' });
            }
            if (address) {
                db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)').run('server_address', address);
            }
            else {
                db.prepare('DELETE FROM settings WHERE key = ?').run('server_address');
            }
        }
        recordAudit('settings.update', {
            actor: staffScope ? '员工' : '管理员',
            role: staffScope ? 'staff' : 'admin',
            detail: { fields: Object.keys(body) },
        });
        return settingsPayload(staffScope ? (authOf(req).staffUserId ?? '') : null);
    });
    app.get('/api/accounts/:id/webhook-url', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const { id } = req.params;
        const base = publicWebhookBase() || 'https://<你的域名>';
        // The secret now travels in the webhook body (OpenWA signs deliveries with
        // X-OpenWA-Signature); never put it back into the URL where proxy/gateway
        // logs and low-privilege diagnostic screens can see it.
        return { url: `${base}/api/webhooks/openwa/${id}` };
    });
    // OpenWA 网关管理密钥（登录用户可见）：同机部署时直接读取网关的 data/.api-key，
    // 新增账号免 SSH。密钥长期不变；网关在别的机器上时返回带 SSH 命令的中文报错。
    app.get('/api/openwa-api-key', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        try {
            return { key: getOpenwaApiKey() };
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- webhooks (public) ----------
    const WEBHOOK_STATUS_ORDER = ['pending', 'sent', 'delivered', 'read', 'failed', 'deleted'];
    function likeEscape(value) {
        return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    }
    /** Verifies `X-OpenWA-Signature: sha256=<hex>` over the raw request body. */
    function validSignature(req, secret) {
        const header = req.headers['x-openwa-signature'];
        if (typeof header !== 'string' || !header.startsWith('sha256='))
            return false;
        const raw = req.rawBody;
        if (typeof raw !== 'string' && !Buffer.isBuffer(raw))
            return false;
        const expected = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
        const a = Buffer.from(header);
        const b = Buffer.from(expected);
        return a.length === b.length && timingSafeEqual(a, b);
    }
    app.post('/api/webhooks/:provider/:accountId', { bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
        const { provider: providerName, accountId } = req.params;
        const account = accountRow(accountId);
        if (!account)
            return reply.code(404).send({ error: 'account not found' });
        // The path names the provider; an account of another type must not accept
        // deliveries for it (the old code ignored the parameter entirely).
        if (String(account.provider) !== String(providerName)) {
            return reply.code(404).send({ error: 'account not found' });
        }
        // Fail closed: an unauthenticated webhook would let anyone inject messages
        // or rewrite read receipts, so no secret configured = reject everything.
        const expectedSecret = webhookSecret();
        if (!expectedSecret) {
            return reply.code(503).send({ error: 'WEBHOOK_SECRET 未配置，webhook 已禁用' });
        }
        // OpenWA signs the body with the `secret` set on the webhook. Older
        // registrations used the `?secret=` query parameter instead; accept either.
        const signed = validSignature(req, expectedSecret);
        if (!signed) {
            const got = String(req.query?.secret ?? req.headers['x-webhook-secret'] ?? '');
            const expected = Buffer.from(expectedSecret);
            const provided = Buffer.from(got);
            if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
                return reply.code(401).send({ error: 'invalid webhook secret' });
            }
        }
        const payload = req.body;
        const eventName = String(payload?.event ?? '');
        // Engine identity of the delivery. A session that was replaced (re-scan,
        // leftover duplicate) keeps sending session.status forever; letting it
        // write the account status is one way a healthy account "flaps".
        const eventSessionId = String(payload?.sessionId ?? payload?.data?.sessionId ?? '').trim();
        const storedSessionId = (() => {
            try {
                return String(JSON.parse(account.config_json || '{}').sessionId ?? '').trim();
            }
            catch {
                return '';
            }
        })();
        // Messages from a stale engine are still ingested (idempotent, useful),
        // but only status events are withheld: a wrong session identity must not
        // be able to paint 在线/离线.
        const staleSession = Boolean(eventSessionId && storedSessionId && eventSessionId !== storedSessionId);
        // ---- message.edited: the text of an existing message changed ----------
        if (eventName === 'message.edited') {
            const data = payload.data ?? {};
            const waId = String(data.messageId ?? data.id ?? '');
            const body = typeof data.body === 'string' ? data.body : undefined;
            if (!waId)
                return { ok: true, ignored: true };
            const db = getDb();
            const row = findMessageByWaId(db, accountId, waId, String(data.chatId ?? ''));
            if (row && body !== undefined) {
                db.prepare('UPDATE messages SET text = ?, translation = NULL WHERE id = ?').run(body, row.id);
                const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(row.id);
                broadcast({ type: 'message.updated', conversationId: updated.conversation_id, message: messageDto(updated) });
            }
            return { ok: true };
        }
        // ---- message.reaction: someone added/changed/removed a reaction -------
        if (eventName === 'message.reaction') {
            const data = payload.data ?? {};
            const waId = String(data.messageId ?? data.id ?? '');
            const reaction = String(data.reaction ?? '').trim();
            if (!waId)
                return { ok: true, ignored: true };
            const db = getDb();
            const row = findMessageByWaId(db, accountId, waId, String(payload.data?.chatId ?? ''));
            if (row) {
                // OpenWA sends either the post-apply { senderId: emoji } snapshot
                // (data.reactions) or a single change (data.senderId + data.reaction).
                // Older code overwrote one 'reaction' column, so in a group the second
                // member's emoji wiped the first one. Keep a per-sender map instead.
                const map = parseReactionsJson(row.reactions_json);
                if (Object.keys(map).length === 0 && row.reaction)
                    map.legacy = String(row.reaction);
                const snapshot = data.reactions && typeof data.reactions === 'object' && !Array.isArray(data.reactions)
                    ? data.reactions
                    : null;
                if (snapshot) {
                    // A snapshot lists the senders the gateway knows about. Keep our own
                    // local reaction across it: the gateway may omit the linked account
                    // from the snapshot, and dropping 'me' made a just-added chip vanish
                    // whenever somebody else reacted. If the snapshot already carries the
                    // same emoji (our reaction echoed under our own jid), do not add a
                    // second entry.
                    const own = map.me;
                    for (const key of Object.keys(map))
                        delete map[key];
                    for (const [sender, emoji] of Object.entries(snapshot)) {
                        const value = String(emoji ?? '').trim();
                        if (value)
                            map[String(sender)] = value;
                    }
                    if (own && !Object.values(map).includes(own))
                        map.me = own;
                }
                else {
                    const sender = String(data.senderId ?? data.participant ?? data.author ?? '').trim();
                    const convInfo = db
                        .prepare('SELECT cv.is_group, ct.wa_id, ct.lid FROM conversations cv LEFT JOIN contacts ct ON ct.id = cv.contact_id WHERE cv.id = ?')
                        .get(row.conversation_id);
                    let key = 'me';
                    if (sender) {
                        if (convInfo?.is_group) {
                            key = sender;
                        }
                        else {
                            // 1:1: anything sent by the customer's own id is theirs; any
                            // other sender id is our own linked account echoing back.
                            const ids = [convInfo?.wa_id, convInfo?.lid]
                                .map((v) => String(v ?? '').split('@')[0])
                                .filter(Boolean);
                            const bare = sender.split('@')[0];
                            key = ids.includes(sender) || ids.includes(bare) ? sender : 'me';
                        }
                    }
                    if (reaction)
                        map[key] = reaction;
                    else
                        delete map[key];
                }
                db.prepare('UPDATE messages SET reaction = ?, reactions_json = ? WHERE id = ?').run(reactionSummary(map), Object.keys(map).length > 0 ? JSON.stringify(map) : null, row.id);
                const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(row.id);
                broadcast({ type: 'message.updated', conversationId: updated.conversation_id, message: messageDto(updated) });
            }
            return { ok: true };
        }
        // ---- session lifecycle: keep the account chip honest -------------------
        if (eventName === 'session.status' || eventName === 'session.disconnected' || eventName === 'session.authenticated' || eventName === 'session.qr') {
            const data = payload.data ?? {};
            const status = eventName === 'session.disconnected'
                ? 'disconnected'
                : eventName === 'session.authenticated'
                    ? 'connected'
                    : eventName === 'session.qr'
                        ? 'qr_ready'
                        : String(data.status ?? 'unknown').trim().toLowerCase();
            // Only known wire states may overwrite the stored status; an unexpected
            // token would paint the account as "unknown" and look like flapping.
            const known = ['created', 'initializing', 'qr_ready', 'authenticating', 'ready', 'connected',
                'disconnected', 'action_required', 'failed', 'online', 'open', 'authenticated'];
            if (!known.includes(status))
                return { ok: true, ignored: true };
            if (staleSession) {
                // This delivery comes from a session the account no longer uses.
                return { ok: true, ignored: true, staleSession: true };
            }
            // A transient `qr_ready` for an account that is currently online is the
            // gateway restarting its engine, not a lost pairing. Verify against the
            // gateway before downgrading the chip to "等待扫码".
            const stored = String(accountRow(accountId)?.status ?? '').trim().toLowerCase();
            const online = ['connected', 'ready', 'authenticated', 'online', 'open'].includes(stored);
            if (status === 'qr_ready' && online) {
                void refreshAccountStatus(accountId).catch(() => { });
                return { ok: true, verified: true };
            }
            // Goes through the same writer as probes/connect so a late probe cannot
            // undo this newer observation; a short socket drop is reported as
            // 连接中 instead of flipping the chip to 离线.
            applyAccountStatus(accountId, status, Date.now());
            return { ok: true };
        }
        if (payload?.event === 'message.ack' || payload?.event === 'message.failed') {
            const data = payload.data ?? {};
            const waId = String(data.messageId ?? data.id ?? '');
            const requested = String(data.status ?? (payload.event === 'message.failed' ? 'failed' : 'delivered'));
            const db = getDb();
            let row = db
                .prepare('SELECT * FROM messages WHERE account_id = ? AND wa_message_id = ?')
                .get(accountId, waId);
            if (!row && waId) {
                const shortRaw = waId.split('_').pop() ?? '';
                if (shortRaw.length >= 5) {
                    row = db
                        .prepare('SELECT * FROM messages WHERE account_id = ? AND wa_message_id = ?')
                        .get(accountId, shortRaw);
                }
                if (!row) {
                    const short = likeEscape(shortRaw);
                    if (short.length >= 5) {
                        const chatId = String(data.chatId ?? '').trim().replace(/:\d+@/, '@').replace(/@s\.whatsapp\.net$/i, '@c.us');
                        row = chatId
                            ? db
                                .prepare("SELECT * FROM messages WHERE account_id = ? AND wa_chat_id = ? AND wa_message_id LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT 1")
                                .get(accountId, chatId, `%${short}`)
                            : db
                                .prepare("SELECT * FROM messages WHERE account_id = ? AND wa_message_id LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT 1")
                                .get(accountId, `%${short}`);
                    }
                }
            }
            if (row) {
                // Receipts may only move forward (or to failed/deleted); a forged ack
                // must not rewind a read message back to "sent".
                const current = WEBHOOK_STATUS_ORDER.indexOf(String(row.status));
                const next = WEBHOOK_STATUS_ORDER.indexOf(requested);
                if (next >= 0 && (next > current || requested === 'failed' || requested === 'deleted')) {
                    db.prepare('UPDATE messages SET status = ? WHERE id = ?').run(requested, row.id);
                    const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(row.id);
                    broadcast({ type: 'message.updated', conversationId: updated.conversation_id, message: messageDto(updated) });
                }
            }
            return { ok: true };
        }
        // ---- chat.update: mute/archive changed on the phone or another client --
        if (eventName === 'chat.update') {
            const data = payload.data ?? {};
            const rawChat = String(data.chatId ?? '');
            if (!rawChat)
                return { ok: true, ignored: true };
            const chatId = rawChat
                .replace(/:\d+@/, '@')
                .replace(/@s\.whatsapp\.net$/i, '@c.us');
            const bare = chatId.replace(/@.*$/, '');
            const db = getDb();
            const conv = db.prepare('SELECT id FROM conversations WHERE account_id = ? AND wa_chat_id = ?').get(accountId, chatId) ||
                db.prepare('SELECT c.id FROM conversations c JOIN contacts ct ON ct.id = c.contact_id WHERE c.account_id = ? AND (ct.wa_id = ? OR ct.lid = ?)').get(accountId, bare, bare);
            if (!conv)
                return { ok: true, ignored: true };
            const changedAt = Number(data.changedAt ?? 0) || 0;
            const existing = db.prepare('SELECT chat_updated_at FROM conversations WHERE id = ?').get(conv.id);
            // Deliveries are at-least-once and unordered: an older snapshot must not
            // overwrite a newer mute/archive state.
            if (changedAt && Number(existing?.chat_updated_at ?? 0) > changedAt)
                return { ok: true, ignored: true };
            // Gateways spell these differently (Baileys style muteEndTime, or plain
            // booleans). Accept all of them instead of silently ignoring the event.
            let muted;
            if (typeof data.muted === 'boolean')
                muted = data.muted;
            else if (typeof data.isMuted === 'boolean')
                muted = data.isMuted;
            else if (data.muteEndTime !== undefined && data.muteEndTime !== null && String(data.muteEndTime) !== '') {
                // 0 / null mean "not muted"; a timestamp in the future means muted.
                muted = Number(data.muteEndTime) > Date.now();
            }
            let muteExpiration = 0;
            const rawExpiration = Number(data.muteExpiration ?? data.muteEndTime ?? 0);
            if (Number.isFinite(rawExpiration) && rawExpiration > 0)
                muteExpiration = rawExpiration;
            if (muted === true && muteExpiration > 0 && muteExpiration <= Date.now())
                muted = false;
            let archived;
            if (typeof data.archived === 'boolean')
                archived = data.archived;
            else if (typeof data.isArchived === 'boolean')
                archived = data.isArchived;
            else if (typeof data.archive === 'boolean')
                archived = data.archive;
            const sets = [];
            const params = [];
            if (muted !== undefined) {
                sets.push('muted = ?', 'mute_expiration = ?');
                params.push(muted ? 1 : 0, muted ? muteExpiration : 0);
            }
            if (archived !== undefined) {
                sets.push('archived = ?');
                params.push(archived ? 1 : 0);
            }
            if (sets.length === 0)
                return { ok: true, ignored: true };
            sets.push('chat_updated_at = MAX(chat_updated_at, ?)');
            params.push(changedAt || Date.now());
            db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...params, conv.id);
            broadcast({ type: 'conversation.updated', conversation: conversationDto(conv.id) });
            return { ok: true };
        }
        // ---- message.receipt: one recipient received/read a sent message -------
        if (eventName === 'message.receipt') {
            const data = payload.data ?? {};
            const waId = String(data.messageId ?? data.id ?? '');
            const requested = String(data.status ?? '').toLowerCase();
            if (!waId || !['delivered', 'read', 'played'].includes(requested))
                return { ok: true, ignored: true };
            const db = getDb();
            const row = findMessageByWaId(db, accountId, waId, String(data.chatId ?? ''));
            if (!row)
                return { ok: true, ignored: true };
            const conv = db.prepare('SELECT is_group FROM conversations WHERE id = ?').get(row.conversation_id);
            const next = requested === 'delivered' ? 'delivered' : 'read';
            // Keep per-recipient state for the receipt sheet ("A delivered, B read").
            // message.ack only carries the aggregate tick, so this is the only place
            // the per-member truth is persisted.
            const participant = String(data.participant ?? data.senderId ?? '').trim() || (conv?.is_group ? '' : 'contact');
            if (participant)
                upsertMessageReceipt(row.id, participant, requested);
            // Group receipts are per member; the aggregate message.ack already decides
            // the group tick, so per-member receipts only feed the receipt sheet.
            if (conv && !conv.is_group) {
                const current = WEBHOOK_STATUS_ORDER.indexOf(String(row.status));
                if (WEBHOOK_STATUS_ORDER.indexOf(next) > current) {
                    db.prepare('UPDATE messages SET status = ? WHERE id = ?').run(next, row.id);
                    const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(row.id);
                    broadcast({ type: 'message.updated', conversationId: updated.conversation_id, message: messageDto(updated) });
                }
            }
            else {
                broadcast({
                    type: 'message.receipt',
                    conversationId: row.conversation_id,
                    messageId: row.id,
                    participant: String(data.participant ?? ''),
                    status: requested,
                });
            }
            return { ok: true };
        }
        // ---- group.join / leave / update / join_request: refresh the roster -----
        if (eventName === 'group.join' || eventName === 'group.leave' || eventName === 'group.update') {
            const rawGroup = String((payload.data ?? {}).groupId ?? '');
            if (!rawGroup)
                return { ok: true, ignored: true };
            const chatId = rawGroup.replace(/:\d+@/, '@').replace(/@s\.whatsapp\.net$/i, '@c.us');
            const conv = getDb()
                .prepare('SELECT id FROM conversations WHERE account_id = ? AND wa_chat_id = ?')
                .get(accountId, chatId);
            if (conv) {
                invalidateGroupDetails(conv.id);
                broadcast({ type: 'conversation.details', conversationId: conv.id });
            }
            return { ok: true };
        }
        if (eventName === 'group.join_request') {
            const rawGroup = String((payload.data ?? {}).groupId ?? '');
            if (!rawGroup)
                return { ok: true, ignored: true };
            const chatId = rawGroup.replace(/:\d+@/, '@').replace(/@s\.whatsapp\.net$/i, '@c.us');
            const conv = getDb()
                .prepare('SELECT id FROM conversations WHERE account_id = ? AND wa_chat_id = ?')
                .get(accountId, chatId);
            if (conv) {
                invalidateGroupDetails(conv.id);
                broadcast({ type: 'conversation.details', conversationId: conv.id });
                broadcast({ type: 'group.join_request', conversationId: conv.id });
            }
            return { ok: true };
        }
        // ---- poll.vote: a voter changed their selection --------------------------
        if (eventName === 'poll.vote') {
            const data = payload.data ?? {};
            const pollId = String(data.pollMessageId ?? data.messageId ?? '');
            const row = pollId ? findMessageByWaId(getDb(), accountId, pollId) : undefined;
            if (row) {
                broadcast({
                    type: 'poll.vote',
                    conversationId: row.conversation_id,
                    messageId: row.id,
                    voterId: String(data.voterId ?? ''),
                    selectedOptions: Array.isArray(data.selectedOptions) ? data.selectedOptions.map(String) : [],
                });
            }
            return { ok: true };
        }
        // ---- session restriction / reconnect loop: warn the operator ------------
        if (eventName === 'session.restriction' || eventName === 'session.reconnect_loop') {
            const data = payload.data ?? {};
            broadcast({
                type: eventName === 'session.restriction' ? 'account.restriction' : 'account.reconnect',
                accountId,
                ...(eventName === 'session.restriction'
                    ? { active: Boolean(data.active), kind: String(data.kind ?? ''), code: String(data.code ?? ''), expiresAt: data.expiresAt ?? null }
                    : { attempts: Number(data.attempts ?? 0), nextDelayMs: Number(data.nextDelayMs ?? 0) }),
            });
            return { ok: true };
        }
        // ---- calls: surface ringing / outcome (no call UI yet, just an alert) ---
        if (eventName === 'call.received' || eventName === 'call.accepted' || eventName === 'call.rejected' || eventName === 'call.missed') {
            const data = payload.data ?? {};
            broadcast({
                type: eventName === 'call.received' ? 'call.received' : 'call.ended',
                accountId,
                from: String(data.from ?? ''),
                isVideo: Boolean(data.isVideo),
                outcome: String(data.outcome ?? ''),
                callId: String(data.callId ?? ''),
            });
            return { ok: true };
        }
        if (payload?.event === 'presence.update') {
            const data = payload.data ?? {};
            // OpenWA sends { chatId, participants: [{ id, state, lastSeen? }], groupOnlineCount? }.
            // Older builds used top-level state/presence; support both, but the
            // participants array is the real contract (the old code read data.state,
            // so no typing event ever matched and the indicator never appeared).
            const participants = Array.isArray(data.participants) ? data.participants : [];
            const active = participants.find((p) => /typing|composing|recording/.test(String(p?.state ?? '').toLowerCase()));
            const chosen = active ?? participants[0] ?? null;
            const state = String(chosen?.state ?? data.state ?? data.presence ?? '').toLowerCase();
            // 'available' / 'unavailable' are just online status, not typing.
            if (!/typing|composing|paused|recording/.test(state))
                return { ok: true };
            const raw = String(data.chatId ?? data.id ?? '');
            if (!raw)
                return { ok: true };
            // Phone reports arrive as <number>:<device>@s.whatsapp.net; store ids use @c.us.
            const chatId = raw
                .replace(/:\d+@/, '@')
                .replace(/@s\.whatsapp\.net$/i, '@c.us');
            const bare = chatId.replace(/@.*$/, '');
            const db = getDb();
            const conv = db.prepare('SELECT id FROM conversations WHERE account_id = ? AND wa_chat_id = ?').get(accountId, chatId) ||
                db
                    .prepare('SELECT c.id FROM conversations c JOIN contacts ct ON ct.id = c.contact_id WHERE c.account_id = ? AND (ct.wa_id = ? OR ct.lid = ?)')
                    .get(accountId, bare, bare);
            if (conv) {
                broadcast({
                    type: 'presence',
                    conversationId: conv.id,
                    state,
                    participantId: chosen?.id ?? data.participantId ?? data.participant ?? null,
                    lastSeen: chosen?.lastSeen ?? data.lastSeen ?? null,
                    groupOnlineCount: data.groupOnlineCount ?? null,
                });
            }
            return { ok: true };
        }
        try {
            const impl = await providerFor(toProviderAccount(account));
            const event = impl.parseWebhook(toProviderAccount(account), req.body);
            if (!event)
                return { ok: true, ignored: true };
            // detectLanguage: live deliveries feed the contact's language inference
            // ("跟随对方"); history/backfill ingest keeps the default to stay quiet.
            const message = ingest(accountId, event, { detectLanguage: true });
            // Receiving a delivery proves the gateway session is alive: reconcile a
            // stale "offline" chip in the background (throttled per account).
            healStaleAccountStatuses([{ id: accountId, provider: String(account.provider) }]);
            return { ok: true, messageId: message?.id ?? null };
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- rich messages / group management / labels ----------
    app.post('/api/conversations/:id/location', async (req, reply) => {
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, staffAccountId(req)))
            return reply;
        try {
            const b = (req.body ?? {});
            return await sendLocation(req.params.id, {
                latitude: Number(b.latitude),
                longitude: Number(b.longitude),
                description: b.description,
                address: b.address,
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/contact', async (req, reply) => {
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, staffAccountId(req)))
            return reply;
        try {
            const b = (req.body ?? {});
            return await sendContactCard(req.params.id, { name: String(b.name), number: String(b.number) });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/poll', async (req, reply) => {
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, staffAccountId(req)))
            return reply;
        try {
            const b = (req.body ?? {});
            return await sendPoll(req.params.id, {
                name: String(b.name),
                options: Array.isArray(b.options) ? b.options.map(String) : [],
                allowMultipleAnswers: Boolean(b.allowMultipleAnswers),
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/sticker', async (req, reply) => {
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, staffAccountId(req)))
            return reply;
        try {
            const b = (req.body ?? {});
            return await sendSticker(req.params.id, {
                base64: String(b.base64),
                mimetype: String(b.mimetype || 'image/webp'),
                filename: b.filename,
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/album', { bodyLimit: 60 * 1024 * 1024 }, async (req, reply) => {
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, staffAccountId(req)))
            return reply;
        try {
            let items = [];
            let caption = '';
            let clientId = '';
            const MAX_TOTAL = 40 * 1024 * 1024;
            let totalBytes = 0;
            if (req.isMultipart()) {
                for await (const part of req.parts()) {
                    if (part.type === 'file') {
                        const buffer = await part.toBuffer();
                        if (buffer.length > 25 * 1024 * 1024) {
                            return reply.code(413).send({ error: `单张图片超过 25MB：${part.filename}` });
                        }
                        if (!/^image\/(jpeg|png|webp|gif)$/i.test(part.mimetype || '')) {
                            return reply.code(415).send({ error: `相册只支持 JPG/PNG/WebP/GIF：${part.filename}` });
                        }
                        totalBytes += buffer.length;
                        if (totalBytes > MAX_TOTAL)
                            return reply.code(413).send({ error: '相册总大小不能超过 40MB' });
                        items.push({
                            base64: buffer.toString('base64'),
                            mimetype: part.mimetype || 'image/jpeg',
                        });
                    }
                    else if (part.fieldname === 'caption') {
                        caption = String(part.value ?? '').trim();
                    }
                    else if (part.fieldname === 'clientId') {
                        clientId = String(part.value ?? '').trim();
                    }
                }
            }
            else {
                const b = (req.body ?? {});
                items = Array.isArray(b.items) ? b.items : [];
                caption = String(b.caption ?? '').trim();
                clientId = String(b.clientId ?? '').trim();
                totalBytes = items.reduce((sum, item) => sum + Math.ceil(String(item?.base64 ?? '').length * 0.75), 0);
                if (totalBytes > MAX_TOTAL)
                    return reply.code(413).send({ error: '相册总大小不能超过 40MB' });
            }
            if (caption && items.length > 0 && !items[0].caption)
                items[0].caption = caption;
            return await sendAlbum(req.params.id, items, clientId || undefined);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/groups', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await createGroupConversation(accountId, String(b.name), Array.isArray(b.participants) ? b.participants.map(String) : []);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/group/participants', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            const b = (req.body ?? {});
            const action = ['add', 'remove', 'promote', 'demote'].includes(b.action) ? b.action : 'add';
            return await manageGroupParticipants(req.params.id, action, Array.isArray(b.participants) ? b.participants.map(String) : []);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.put('/api/conversations/:id/group', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            const b = (req.body ?? {});
            return await updateGroupInfo(req.params.id, { subject: b.subject, description: b.description });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/conversations/:id/group/invite', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await getGroupInvite(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/group/leave', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await leaveGroup(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/conversations/:id/group/settings', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await getGroupSettings(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.put('/api/conversations/:id/group/settings', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await updateGroupSettings(req.params.id, req.body ?? {});
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/messages/:id/pin', async (req, reply) => {
        const accountId = messageAccountId(String(req.params.id));
        if (!scopedConversation(reply, accountId ? { account_id: accountId } : null, staffAccountId(req)))
            return reply;
        try {
            const pinned = req.body?.pinned !== false;
            return await pinMessageById(req.params.id, pinned);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/messages/:id/reactions', async (req, reply) => {
        const accountId = messageAccountId(String(req.params.id));
        if (!scopedConversation(reply, accountId ? { account_id: accountId } : null, staffAccountId(req)))
            return reply;
        try {
            return await getMessageReactions(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/conversations/:id/messages', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await clearConversationMessages(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/conversations/:id', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await deleteConversationChat(req.params.id, { localOnly: String(req.query.localOnly) === 'true' });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/labels', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return accountId ? await listLabels(accountId) : [];
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/conversations/:id/labels', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await getConversationLabels(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/labels', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await addConversationLabel(req.params.id, String(req.body?.labelId ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/conversations/:id/labels/:labelId', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await removeConversationLabel(req.params.id, req.params.labelId);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- status / channels / catalog / profile / calls ----------
    app.get('/api/status', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await getStatuses(accountId ?? '');
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/status/text', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.body?.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await sendStatusText(accountId ?? '', String(req.body?.text ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/status/media', { bodyLimit: 40 * 1024 * 1024 }, async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await sendStatusMedia(accountId ?? '', b.kind === 'video' ? 'video' : b.kind === 'voice' ? 'voice' : 'image', {
                base64: String(b.base64 ?? ''),
                mimetype: String(b.mimetype ?? 'image/jpeg'),
                caption: b.caption,
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/status/:id/media', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            const result = await getStatusMedia(accountId ?? '', String(req.params.id));
            if (result.status !== 200)
                return reply.code(result.status === 404 ? 404 : 502).send({ error: '动态媒体不可用' });
            return reply.type(result.contentType).header('Cache-Control', 'private, max-age=3600').send(Buffer.from(result.bytes));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/status/:id', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await deleteStatus(accountId ?? '', String(req.params.id));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/block', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await blockContact(req.params.id, Boolean(req.body?.blocked));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/contacts/check', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await checkNumber(accountId ?? '', String(req.query.number ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/contacts/avatar', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            const url = await getContactAvatar(accountId ?? '', String(req.query.jid ?? ''));
            return { url: url ?? null };
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/channels', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await getChannels(accountId ?? '');
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/channels', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await createChannel(accountId ?? '', String(b.name ?? ''), String(b.description ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/channels/:channelId', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await deleteChannel(accountId ?? '', String(req.params.channelId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/channels/:channelId/mute', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await muteChannel(accountId ?? '', String(req.params.channelId), Boolean(b.mute));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/channels/:channelId/messages', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await getChannelMessages(accountId ?? '', req.params.channelId);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/channels/subscribe', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await subscribeChannel(accountId ?? '', String(b.inviteCode ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/catalog', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await getCatalog(accountId ?? '', String(req.query.chatId ?? '') || undefined);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/catalog/products', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await getCatalogProducts(accountId ?? '', String(req.query.chatId ?? '') || undefined);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- bulk（群发） ----------
    app.get('/api/bulk/config', async (req, reply) => {
        const accountId = scopedAccountId(req, reply, req.query.accountId);
        if (accountId === STAFF_DENIED)
            return reply;
        return getBulkConfig(accountId ?? '');
    });
    app.put('/api/bulk/contents', { bodyLimit: 30 * 1024 * 1024 }, async (req, reply) => {
        try {
            const body = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, body.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await saveBulkContent(accountId ?? '', {
                id: body.id ? String(body.id) : undefined,
                body: body.body === undefined ? undefined : String(body.body),
                enabled: body.enabled === undefined ? undefined : Boolean(body.enabled),
                mediaBase64: body.mediaBase64 ? String(body.mediaBase64) : undefined,
                mediaMime: body.mediaMime ? String(body.mediaMime) : undefined,
                mediaName: body.mediaName ? String(body.mediaName) : undefined,
                removeMedia: Boolean(body.removeMedia),
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/bulk/contents/media', async (req, reply) => {
        try {
            if (!req.isMultipart())
                return reply.code(400).send({ error: '请使用表单上传媒体' });
            let mediaBuffer = null;
            let mediaMime = '';
            let mediaName = '';
            let id = '';
            let body = '';
            let enabled = true;
            let accountIdRaw = '';
            for await (const part of req.parts()) {
                if (part.type === 'file') {
                    const buffer = await part.toBuffer();
                    if (buffer.length > 25 * 1024 * 1024)
                        return reply.code(413).send({ error: '群发媒体不能超过 25MB' });
                    mediaBuffer = buffer;
                    mediaMime = part.mimetype || '';
                    mediaName = part.filename || '媒体';
                }
                else if (part.fieldname === 'accountId')
                    accountIdRaw = String(part.value ?? '');
                else if (part.fieldname === 'id')
                    id = String(part.value ?? '');
                else if (part.fieldname === 'body')
                    body = String(part.value ?? '');
                else if (part.fieldname === 'enabled')
                    enabled = String(part.value ?? '1') !== 'false' && String(part.value ?? '1') !== '0';
            }
            if (!mediaBuffer)
                return reply.code(400).send({ error: '缺少媒体文件' });
            const accountId = scopedAccountId(req, reply, accountIdRaw);
            if (accountId === STAFF_DENIED)
                return reply;
            return await saveBulkContent(accountId ?? '', {
                id: id || undefined,
                body,
                enabled,
                mediaBuffer,
                mediaMime,
                mediaName,
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/bulk/contents/:id', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return deleteBulkContent(accountId ?? '', String(req.params.id));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.put('/api/bulk/variables', async (req, reply) => {
        try {
            const body = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, body.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return saveBulkVariables(accountId ?? '', {
                lettersLen: body.lettersLen,
                digitsLen: body.digitsLen,
                alnumLen: body.alnumLen,
                emojiCount: body.emojiCount,
                emojis: Array.isArray(body.emojis) ? body.emojis : undefined,
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/bulk/run', async (req, reply) => {
        try {
            const body = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, body.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await startBulkRun(accountId ?? '', {
                conversationIds: Array.isArray(body.conversationIds) ? body.conversationIds.map(String) : [],
                contentIds: Array.isArray(body.contentIds) ? body.contentIds.map(String) : [],
                customNumbers: Array.isArray(body.customNumbers) ? body.customNumbers.map(String) : [],
                customNames: (body.customNames ?? {}),
                intervalMin: Number(body.intervalMin ?? 5),
                intervalMax: Number(body.intervalMax ?? 500),
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/bulk/stop', async (req, reply) => {
        try {
            const body = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, body.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return stopBulkRun(accountId ?? '', String(body.recordId ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/bulk/active', async (req, reply) => {
        const accountId = scopedAccountId(req, reply, req.query.accountId);
        if (accountId === STAFF_DENIED)
            return reply;
        return getBulkActive(accountId ?? '');
    });
    app.get('/api/bulk/records', async (req, reply) => {
        const accountId = scopedAccountId(req, reply, req.query.accountId);
        if (accountId === STAFF_DENIED)
            return reply;
        return listBulkRecords(accountId ?? '', Number(req.query.limit ?? 50));
    });
    app.get('/api/bulk/records/:id', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            const result = getBulkRecord(accountId ?? '', String(req.params.id));
            if (!result)
                return reply.code(404).send({ error: '记录不存在' });
            return result;
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.put('/api/profile', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await updateProfile(accountId ?? '', { name: b.name, status: b.status });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/profile', async (req, reply) => {
        const accountId = scopedAccountId(req, reply, req.query.accountId);
        if (accountId === STAFF_DENIED)
            return reply;
        return getStoredProfile(accountId ?? '');
    });
    app.post('/api/conversations/:id/product', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await sendProduct(req.params.id, String(req.body?.productId ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/conversations/:id/group/requests', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await getGroupRequests(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/group/requests/:requestId', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            const participant = String(req.body?.participant ?? req.params.requestId ?? '');
            return await groupRequestAction(req.params.id, participant, Boolean(req.body?.approve));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/calls/link', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await createCallLink(accountId ?? '', b.type === 'audio' ? 'audio' : 'video', Number(b.startTime) || Date.now());
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/calls/:callId/reject', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await rejectCall(accountId ?? '', String(req.params.callId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- poll / buttons / bulk ----------
    app.post('/api/conversations/:id/poll/vote', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            const b = (req.body ?? {});
            return await votePoll(req.params.id, String(b.pollMessageId ?? ''), Array.isArray(b.options) ? b.options.map(String) : []);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/button', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            const b = (req.body ?? {});
            return await clickButton(req.params.id, String(b.messageId ?? ''), String(b.buttonId ?? ''), b.text);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/messages/bulk', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            const raw = Array.isArray(b.messages) ? b.messages : [];
            if (raw.length === 0)
                return reply.code(400).send({ error: '没有要发送的消息' });
            if (raw.length > 100)
                return reply.code(400).send({ error: '单次群发最多 100 个接收人' });
            // OpenWA SendBulkMessageDto: { chatId, type, content: { text } }.
            const messages = raw
                .map((m) => ({ chatId: String(m.chatId ?? '').trim(), text: String(m.text ?? '') }))
                .filter((m) => m.chatId && m.text)
                .map((m) => ({ chatId: m.chatId, type: 'text', content: { text: m.text } }));
            if (messages.length === 0)
                return reply.code(400).send({ error: '消息内容为空' });
            return await sendBulk(accountId ?? '', b.batchId ? String(b.batchId) : undefined, messages);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/messages/bulk/:batchId', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await getBulkStatus(accountId ?? '', String(req.params.batchId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/messages/bulk/:batchId/cancel', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await cancelBulk(accountId ?? '', String(req.params.batchId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- contacts: blocked / save / delete / search ----------
    app.get('/api/contacts/blocked', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await getBlockedContacts(accountId ?? '');
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.put('/api/contacts/:contactId', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await updateContact(accountId ?? '', String(req.params.contactId), String(b.firstName ?? ''), b.lastName ? String(b.lastName) : undefined);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/contacts/:contactId', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await deleteContact(accountId ?? '', String(req.params.contactId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/search/remote', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            const q = String(req.query.q ?? '').trim();
            if (!q)
                return [];
            return await searchGlobal(accountId ?? '', q, Number(req.query.limit) || 50);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- group extras ----------
    app.put('/api/conversations/:id/group/picture', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            const b = (req.body ?? {});
            return await setGroupPicture(req.params.id, {
                base64: String(b.base64 ?? ''),
                mimetype: String(b.mimetype ?? 'image/jpeg'),
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/conversations/:id/group/picture', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await deleteGroupPicture(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.put('/api/conversations/:id/group/member-label', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await setMemberLabel(req.params.id, String(req.body?.label ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/group/invite/revoke', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await revokeGroupInvite(req.params.id);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/groups/join-info', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await getGroupJoinInfo(accountId ?? '', String(req.query.code ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/groups/join', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await joinGroup(accountId ?? '', String(b.inviteCode ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- channel extras ----------
    app.get('/api/channels/:channelId', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await getChannel(accountId ?? '', String(req.params.channelId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/channels/:channelId/admins/demote', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await demoteChannelAdmin(accountId ?? '', String(req.params.channelId), String(b.userId ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/channels/:channelId/owner/transfer', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await transferChannelOwner(accountId ?? '', String(req.params.channelId), String(b.userId ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/channels/:channelId/hard', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await deleteChannelById(accountId ?? '', String(req.params.channelId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    /** Unsubscribe from someone else's channel (DELETE, not the owned-channel delete). */
    app.delete('/api/channels/:channelId/unsubscribe', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await deleteChannelById(accountId ?? '', String(req.params.channelId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- labels CRUD ----------
    app.get('/api/labels/:labelId', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await getLabel(accountId ?? '', String(req.params.labelId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/labels/:labelId/chats', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await getLabelChats(accountId ?? '', String(req.params.labelId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.put('/api/labels/:labelId', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await upsertLabel(accountId ?? '', String(req.params.labelId), {
                ...(typeof b.name === 'string' ? { name: b.name } : {}),
                ...(b.color !== undefined ? { color: Number(b.color) } : {}),
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/labels/:labelId', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await deleteLabel(accountId ?? '', String(req.params.labelId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- CRM-side labels (work on every engine) ----------
    app.get('/api/local-labels', async (req, reply) => {
        const accountId = scopedAccountId(req, reply, req.query.accountId);
        if (accountId === STAFF_DENIED)
            return reply;
        return listLocalLabels(accountId ?? '');
    });
    app.post('/api/local-labels', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return createLocalLabel(accountId ?? '', String(b.name ?? ''), Number(b.color) || 0);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.put('/api/local-labels/:id', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return updateLocalLabel(accountId ?? '', String(req.params.id), {
                ...(typeof b.name === 'string' ? { name: b.name } : {}),
                ...(b.color !== undefined ? { color: Number(b.color) } : {}),
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/local-labels/:id', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return deleteLocalLabel(accountId ?? '', String(req.params.id));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.get('/api/local-labels/:id/conversations', async (req, reply) => {
        const accountId = scopedAccountId(req, reply, req.query.accountId);
        if (accountId === STAFF_DENIED)
            return reply;
        return listLocalLabelConversations(accountId ?? '', String(req.params.id));
    });
    app.get('/api/conversations/:id/local-labels', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        return getConversationLocalLabels(String(req.params.id));
    });
    app.post('/api/conversations/:id/local-labels', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return addConversationLocalLabel(String(req.params.id), String(req.body?.labelId ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/conversations/:id/local-labels/:labelId', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return removeConversationLocalLabel(String(req.params.id), String(req.params.labelId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- provider templates ----------
    app.get('/api/provider-templates', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await listProviderTemplates(accountId ?? '');
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/template', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            const b = (req.body ?? {});
            return await sendProviderTemplate(req.params.id, {
                templateId: b.templateId ? String(b.templateId) : undefined,
                templateName: b.templateName ? String(b.templateName) : undefined,
                vars: b.vars && typeof b.vars === 'object' ? b.vars : undefined,
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- catalog product ----------
    app.get('/api/catalog/products/:productId', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            // Direct lookup: the old version downloaded the whole list and searched
            // it locally, so any product past the first page was "not found".
            return await getCatalogProduct(accountId ?? '', String(req.params.productId));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- presence / profile picture / pin chat / media convert ----------
    app.put('/api/presence', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await setPresence(accountId ?? '', b.available !== false);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.put('/api/profile/picture', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await updateProfilePicture(accountId ?? '', {
                base64: String(b.base64 ?? ''),
                mimetype: String(b.mimetype ?? 'image/jpeg'),
            });
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.delete('/api/profile/picture', async (req, reply) => {
        try {
            const accountId = scopedAccountId(req, reply, req.query.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await deleteProfilePicture(accountId ?? '');
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/conversations/:id/pin', async (req, reply) => {
        const own = staffAccountId(req);
        const dto = conversationDto(req.params.id);
        if (!scopedConversation(reply, dto ? { account_id: dto.accountId } : null, own))
            return reply;
        try {
            return await pinChat(req.params.id, req.body?.pinned !== false);
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/media/convert/voice', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await convertVoice(accountId ?? '', String(b.base64 ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    app.post('/api/media/convert/video', async (req, reply) => {
        try {
            const b = (req.body ?? {});
            const accountId = scopedAccountId(req, reply, b.accountId);
            if (accountId === STAFF_DENIED)
                return reply;
            return await convertVideo(accountId ?? '', String(b.base64 ?? ''));
        }
        catch (e) {
            return fail(reply, e);
        }
    });
    // ---------- dev / demo ----------
    app.post('/api/dev/simulate', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        if (process.env.NODE_ENV === 'production' && process.env.DEMO_MODE !== '1') {
            return reply.code(403).send({ error: '演示模式未启用' });
        }
        const body = (req.body ?? {});
        const accounts = listAccounts();
        // Only available while the demo (mock) account exists. It writes a fake
        // message into the real database, so a production install running with
        // SEED_DEMO=0 must not expose it — and it may only target the mock account.
        const mock = accounts.find((a) => a.provider === 'mock');
        if (!mock) {
            return reply.code(403).send({ error: '演示模式未启用' });
        }
        const accountId = mock.id;
        const message = ingest(accountId, {
            waMessageId: `sim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            waChatId: String(body.waChatId ?? '5511987654321@c.us'),
            contactName: body.contactName ?? 'Ana Souza',
            text: String(body.text ?? 'Olá! Qual o preço do produto?'),
            fromMe: false,
            timestamp: Date.now(),
        });
        return { ok: true, messageId: message?.id ?? null };
    });
    /** Full data export (backup). Secrets are included — treat the file as a credential. */
    app.get('/api/export', async (req, reply) => {
        if (isStaff(req))
            return denyStaff(reply);
        const db = getDb();
        const tables = [
            'accounts', 'contacts', 'conversations', 'messages', 'message_receipts',
            'templates', 'template_groups', 'ai_configs', 'settings', 'translate_cache',
            'sync_jobs', 'deleted_conversations', 'local_labels', 'conversation_local_labels',
            'bulk_contents', 'bulk_variables', 'bulk_records', 'bulk_record_items',
            'staff_users', 'auth_sessions', 'audit_log', 'schema_migrations',
        ];
        const stamp = new Date().toISOString().slice(0, 10);
        reply.header('Content-Disposition', `attachment; filename="wa-crm-${stamp}.json"`);
        reply.type('application/json; charset=utf-8');
        // Stream the JSON so a large message history never has to be materialised
        // as one giant string in memory (systemd caps this service at 512 MB).
        async function* generate() {
            const header = { exportedAt: new Date().toISOString(), version: 2, warning: '包含 AI Key、访问密钥、Webhook 密钥及全部聊天记录，请勿外传', tables: {} };
            yield `{"exportedAt":${JSON.stringify(header.exportedAt)},"version":2,"warning":${JSON.stringify(header.warning)},"tables":{`;
            for (let i = 0; i < tables.length; i += 1) {
                const table = tables[i];
                yield `${i > 0 ? ',' : ''}${JSON.stringify(table)}:[`;
                let first = true;
                let buffer = '';
                try {
                    for (const row of db.prepare(`SELECT * FROM ${table}`).iterate()) {
                        buffer += `${first ? '' : ','}${JSON.stringify(row)}`;
                        first = false;
                        if (buffer.length >= 64 * 1024) {
                            yield buffer;
                            buffer = '';
                        }
                    }
                }
                catch {
                    /* table may not exist on very old databases */
                }
                if (buffer)
                    yield buffer;
                yield ']';
            }
            yield '}}';
        }
        return reply.send(Readable.from(generate()));
    });
    // ---------- health ----------
    app.get('/health', async () => ({ ok: true, ts: Date.now() }));
    // APK update hosting: the phone downloads directly from this server instead
    // of depending on GitHub. `scp`/git pull refreshes wa-crm-debug.apk in the
    // repo root, or set APK_PATH to a custom location. Public by design (an APK
    // is not a secret and Android's download manager cannot attach a Bearer token).
    const apkHashCache = new Map();
    function findApkFile() {
        const candidates = [
            process.env.APK_PATH ? path.resolve(process.env.APK_PATH) : '',
            path.join(config.dataDir, 'wa-crm-debug.apk'),
            path.resolve(process.cwd(), 'wa-crm-debug.apk'),
            path.resolve(process.cwd(), '..', 'wa-crm-debug.apk'),
        ].filter(Boolean);
        for (const candidate of candidates) {
            try {
                if (existsSync(candidate) && statSync(candidate).size > 1024)
                    return candidate;
            }
            catch {
                /* try next */
            }
        }
        return null;
    }
    function apkMetadata(file) {
        const st = statSync(file);
        const cached = apkHashCache.get(file);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size)
            return { size: st.size, sha256: cached.sha256 };
        const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase();
        apkHashCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, sha256 });
        return { size: st.size, sha256 };
    }
    app.get('/api/mobile/app.apk', async (_req, reply) => {
        const file = findApkFile();
        if (!file)
            return reply.code(404).send({ error: '服务器上还没有手机安装包（请把 wa-crm-debug.apk 放到项目根目录）' });
        let size = 0;
        try {
            size = statSync(file).size;
        }
        catch {
            return reply.code(404).send({ error: '安装包不可读' });
        }
        reply.header('Content-Type', 'application/vnd.android.package-archive');
        reply.header('Content-Length', String(size));
        reply.header('Content-Disposition', 'attachment; filename="wa-crm-latest.apk"');
        reply.header('Cache-Control', 'no-store');
        return reply.send(createReadStream(file));
    });
    app.get('/api/version', async (req) => {
        const file = findApkFile();
        let apkSize;
        let apkSha256;
        if (file) {
            try {
                const info = apkMetadata(file);
                apkSize = info.size;
                apkSha256 = info.sha256;
            }
            catch {
                /* metadata is best effort */
            }
        }
        let base = publicWebhookBase();
        if (!base) {
            const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim();
            const proto = forwardedProto || req.protocol || 'http';
            const host = String(req.headers.host ?? '').trim();
            if (host)
                base = `${proto}://${host}`;
        }
        const fallbackUrl = String(process.env.APK_URL ?? '').trim() || 'https://github.com/jameson99799/WASAPP/raw/main/wa-crm-debug.apk';
        return {
            version: '0.9.124',
            versionCode: 172,
            apkUrl: file && base ? `${base.replace(/\/+$/, '')}/api/mobile/app.apk` : fallbackUrl,
            apkHosted: Boolean(file),
            ...(apkSize ? { apkSize, apkSha256 } : {}),
            repoUrl: 'https://github.com/jameson99799/WASAPP',
        };
    });
}
function aiSafeAccount(row) {
    if (!row)
        return null;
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
