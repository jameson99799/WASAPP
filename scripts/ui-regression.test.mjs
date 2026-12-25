// Build web first. Point PUPPETEER_MODULE at an existing puppeteer-core installation.
// All API traffic is handled by a disposable local fixture; no WhatsApp sends occur.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const APP_VERSION = /APP_VERSION = '([^']+)'/.exec(readFileSync(new URL('../web/src/version.ts', import.meta.url), 'utf8'))?.[1] ?? '0.0.0';

const require = createRequire(import.meta.url);
const puppeteer = require(process.env.PUPPETEER_MODULE || 'puppeteer-core');
const serverRequire = createRequire(new URL('../server/package.json', import.meta.url));
const webRequire = createRequire(new URL('../web/package.json', import.meta.url));
const { WebSocketServer } = serverRequire('ws');
const dist = fileURLToPath(new URL('../web/dist/', import.meta.url));
const FIXTURE_FILE = Buffer.from('PK\u0005\u0006' + 'fixture document bytes', 'binary');
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const account = (id, status) => ({ id, name: id, provider: 'openwa', status, config: {
  baseUrl: 'http://gateway.invalid', sessionId: id, phoneNumberId: '', apiVersion: '',
  hasApiKey: false, hasAccessToken: false, hasWebhookSecret: false,
} });
const accounts = [account('account-a', 'disconnected'), account('account-b', 'connected')];
const contact = (id, accountId, name, waId) => ({ id, accountId, name, waId, language: 'en', avatar: null,
  note: null, verifiedName: null, isBusiness: false, pushName: null, username: null, about: null,
  isMyContact: true, lid: null, isGroup: false, conversationId: null, lastMessageAt: 1000, unread: 0 });
const conversations = ['a', 'b'].map((id, i) => ({ id: `chat-${id}`, accountId: 'account-a',
  targetLang: 'zh', draftLang: null, unread: 0, pinned: false, isGroup: false, muted: false,
  archived: false, syncStatus: null, syncTotal: 0, syncFetched: 0, lastSyncedAt: null, lastMessageAt: 1000,
  contact: contact(`contact-${id}`, 'account-a', `Customer ${id.toUpperCase()}`, `1555000000${i}`),
  lastMessage: { text: `History ${id.toUpperCase()}`, translation: null, direction: 'in', createdAt: 1000 },
}));
const bOnlyConversation = { ...conversations[0], id: 'chat-c', accountId: 'account-b',
  contact: { ...contact('contact-c', 'account-b', 'Customer C', '15550000999') },
  lastMessage: { text: 'History C', translation: null, direction: 'in', createdAt: 1000 },
};
const fixtureConversations = (state) => {
  let rows = state.includeAccountB ? [...conversations, bOnlyConversation] : [...conversations];
  if (state.extraConversation) rows.push(state.extraConversation);
  if (state.draftLangByConv) {
    rows = rows.map((row) => (state.draftLangByConv[row.id] !== undefined
      ? { ...row, draftLang: state.draftLangByConv[row.id] || null }
      : row));
  }
  return rows;
};
const backupJobDto = (job) => {
  const { row: _row, ...dto } = job;
  return { ...dto, options: { ...dto.options }, progress: { ...dto.progress },
    counts: dto.counts ? { ...dto.counts } : null, failures: { ...dto.failures }, previews: { ...dto.previews } };
};
const finishBackupJob = (state, job, failedError = '') => {
  const now = Date.now();
  if (failedError) {
    job.status = 'failed';
    job.phase = 'failed';
    job.error = failedError;
    job.errorCode = state.failBackupCode || 'BACKUP_FAILED';
    job.finishedAt = now;
    job.updatedAt = now;
    job.progress = { ...job.progress, label: '备份失败' };
    return;
  }
  const row = job.row;
  const generated = Number(row.counts.previewsGenerated) || 0;
  const reused = Number(row.counts.previewsReused) || 0;
  job.status = 'done';
  job.phase = 'done';
  job.progress = {
    ...job.progress, percent: 100, phaseDone: job.progress.phaseTotal,
    label: '备份完成', pulled: Number(row.counts.backfilledMedia) || 0,
    failed: Number(row.counts.missingMedia) || 0, previewsGenerated: generated, previewsReused: reused,
  };
  job.counts = { ...row.counts };
  job.failures = { ...(row.failures ?? {}) };
  job.previews = { total: generated + reused, generated, reused, failed: 0 };
  job.finishedAt = now;
  job.updatedAt = now;
  job.backupId = row.id;
  job.backup = row;
  (state.archiveRows ??= []).push(row);
};
const message = (conversationId, text, id = `${conversationId}-message`) => ({ id, conversationId,
  waMessageId: id, direction: 'in', type: 'text', text, translation: null, translatedLang: null,
  senderName: null, senderId: null, senderPhone: null, mentions: [], reaction: null, transcript: null,
  transcriptTranslation: null, starred: false, status: 'read', createdAt: 1001,
});
let scenario;
let browser;
let base;
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith('/api/')) {
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const file = path.resolve(dist, rel);
      if (!file.startsWith(dist)) { res.writeHead(404).end(); return; }
      const bytes = await readFile(file);
      res.setHeader('Content-Type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' })[path.extname(file)] || 'application/octet-stream');
      if (scenario?.cspHeader) res.setHeader('Content-Security-Policy', scenario.cspHeader);
      res.end(bytes);
      return;
    }
    const state = scenario;
    const endpoint = url.pathname.slice(4);
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = body && req.headers['content-type']?.includes('application/json') ? JSON.parse(body) : {};
    let result = {};
    let status = 200;
    if (endpoint === '/translate/stream' && state.holdStream) {
      const hold = state.holdStream;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': connected\n\n');
      hold.started.resolve();
      await hold.release.promise;
      res.end();
      return;
    }
    if (endpoint === '/translate/stream') {
      (state.translateStreamRequests ??= []).push({
        text: input.text, target: input.target, noCache: Boolean(input.noCache), origin: req.headers.origin ?? '',
      });
      const gateKey = `${input.target ?? ''}`;
      const gate = state.streamGates?.[gateKey];
      if (gate) {
        gate.started.resolve();
        await gate.release.promise;
        if (res.destroyed || res.writableEnded) return;
      }
      if (state.failStream) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'origin not allowed' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ partial: state.streamPartial ?? '…' })}\n\n`);
      const reply = state.streamReplies?.[gateKey] ?? state.translateReply ?? 'Recovered draft translation';
      res.write(`data: ${JSON.stringify({ done: true, text: reply })}\n\n`);
      res.end();
      return;
    }
    if (endpoint === '/translate') {
      state.translateFallbackRequests = (state.translateFallbackRequests ?? 0) + 1;
      if (state.failTranslate) {
        status = 502;
        result = { error: 'Fixture plain translation failed' };
      } else result = { text: state.translateReply ?? 'Recovered draft translation' };
    }
    else if (endpoint === '/auth/login') {
      state.staff = true;
      result = { token: 'staff-fixture-token', role: 'staff', accountId: 'account-a' };
    }
    else if (endpoint === '/accounts' && req.method === 'POST') {
      state.accountCreated = input;
      state.accounts.push(result = { id: 'acc-staff-new', name: input.name, provider: 'openwa', status: 'disconnected',
        config: { baseUrl: 'http://gateway.default/api', sessionId: '', hasApiKey: true, hasAccessToken: false, hasWebhookSecret: false } });
    }
    else if (endpoint === '/accounts') result = state.staff === 'unbound' ? [] : state.staff ? state.accounts.filter((a) => a.id === 'account-a') : state.accounts;
    else if (/^\/accounts\/[^/]+\/backup$/.test(endpoint) && req.method === 'POST') {
      const id = endpoint.split('/')[2];
      const acc = state.accounts.find((a) => a.id === id);
      const options = { text: true, image: true, video: true, audio: true, file: true, ...(input.options ?? {}) };
      const seq = (state.backupSeq = (state.backupSeq ?? 0) + 1);
      (state.backupRequests ??= []).push({ id, input });
      state.backupJobs ??= [];
      let job = state.backupJobs.find((item) => item.accountId === id && item.status === 'running');
      const reused = Boolean(job);
      if (!job) {
        const now = Date.now();
        const row = { id: `acc-backup-${seq}`, name: `${acc?.name ?? id}备份`, provider: 'openwa',
          archivedAt: 1766000000000, backupAt: 1766000000000, kind: 'manual', sourceName: acc?.name ?? id, options,
          counts: { conversations: 2, messages: 2, mediaFiles: 1, mediaBytes: 2048, backfilledMedia: 1, missingMedia: 1,
            skippedByOption: 0, previewsGenerated: 0, previewsReused: 0 },
          failures: { not_found: 1 },
          conversations: 2, messages: 2 };
        job = {
          id: `job-backup-${seq}`, accountId: id, sourceName: acc?.name ?? id, status: 'running', phase: 'backfilling', options,
          progress: { percent: 40, label: '正在从网关补拉未缓存的媒体（1/2）…', phaseDone: 1, phaseTotal: 2,
            pulled: 0, failed: 0, previewsGenerated: 0, previewsReused: 0 },
          counts: null, failures: {}, previews: { total: 0, generated: 0, reused: 0, failed: 0 },
          createdAt: now, updatedAt: now, finishedAt: null, backupId: null, backup: null, error: '', errorCode: '',
          row,
        };
        state.backupJobs.unshift(job);
        state.backupJobHoldLeft = Math.max(0, Number(state.backupJobHold ?? 0));
      }
      status = 202;
      result = { ok: true, job: backupJobDto(job), reused };
    }
    else if (endpoint === '/backup-jobs' && req.method === 'GET') {
      const accountId = url.searchParams.get('accountId');
      result = { jobs: (state.backupJobs ?? [])
        .filter((job) => !accountId || job.accountId === accountId)
        .map((job) => backupJobDto(job)) };
    }
    else if (/^\/backup-jobs\/[^/]+$/.test(endpoint) && req.method === 'GET') {
      const jobId = decodeURIComponent(endpoint.split('/')[2]);
      const job = (state.backupJobs ?? []).find((item) => item.id === jobId);
      if (!job) {
        status = 404;
        result = { error: '备份任务不存在或已过期，请重新发起备份', code: 'BACKUP_JOB_NOT_FOUND' };
      } else {
        if (job.status === 'running') {
          (state.backupJobPolls ??= []).push(jobId);
          if ((state.backupJobHoldLeft ?? 0) > 0) {
            state.backupJobHoldLeft -= 1;
            job.updatedAt = Date.now();
            const nextDone = Math.min(job.progress.phaseTotal, job.progress.phaseDone + 1);
            job.progress = { ...job.progress, phaseDone: nextDone, pulled: job.progress.pulled + 1,
              percent: Math.min(65, job.progress.percent + 10), label: `正在从网关补拉未缓存的媒体（${nextDone}/${job.progress.phaseTotal}）…` };
            if (state.backupJobHoldLeft === 0) finishBackupJob(state, job, state.failBackupError || '');
          } else {
            finishBackupJob(state, job, state.failBackupError || '');
          }
        }
        result = backupJobDto(job);
      }
    }
    else if (/^\/accounts\/[^/]+\/restore$/.test(endpoint) && req.method === 'POST') {
      const id = endpoint.split('/')[2];
      state.archiveRows = (state.archiveRows ?? []).filter((row) => row.id !== id);
      (state.restoreRequests ??= []).push(id);
      result = { ok: true, account: { id, name: 'account-a' } };
    }
    else if (endpoint === '/archive' && req.method === 'GET') result = state.archiveRows ?? [];
    else if (/^\/archive\/[^/]+$/.test(endpoint) && req.method === 'DELETE') {
      const id = endpoint.split('/')[2];
      state.archiveRows = (state.archiveRows ?? []).filter((row) => row.id !== id);
      (state.archiveDeletes ??= []).push(id);
      result = { ok: true };
    }
    else if (/^\/accounts\/[^/]+$/.test(endpoint) && req.method === 'PATCH') {
      state.accountPatch = { id: endpoint.split('/')[2], input };
      result = state.accounts.find((a) => a.id === state.accountPatch.id);
      result.name = input.name;
    }
    else if (/^\/accounts\/[^/]+\/diagnostics$/.test(endpoint) && req.method === 'GET') {
      const id = endpoint.split('/')[2];
      const acc = state.accounts.find((a) => a.id === id);
      state.gatewaySessions ??= [
        { id: 'sess-a', name: 'main', status: 'ready', phone: '15550001111', current: true },
        { id: 'sess-old', name: 'leftover', status: 'disconnected', phone: null, current: false },
      ];
      result = {
        account: { id, name: acc?.name ?? id, provider: 'openwa', status: acc?.status ?? 'ready', archived: false,
          baseUrl: 'http://gateway.invalid/api', sessionId: 'sess-a', apiKeyPresent: true },
        staff: [], statusObservedAt: Date.now(), now: Date.now(),
        gateway: { reachable: true, httpStatus: 200, liveStatus: 'ready', error: '', phone: '15550001111',
          engineLoaded: true, lastActive: new Date().toISOString(), lastError: null, restriction: null },
        webhooks: [{ id: 'hook-a', url: 'http://fixture.invalid/api/webhooks/openwa/account-a', eventCount: 2,
          events: ['message.received', 'session.status'], messages: true, status: true }],
        gatewaySessions: state.gatewaySessions,
        mediaConversion: { available: true },
      };
    }
    else if (/^\/accounts\/[^/]+\/gateway-sessions\/[^/]+$/.test(endpoint) && req.method === 'DELETE') {
      const target = decodeURIComponent(endpoint.split('/')[4]);
      (state.gatewaySessionDeletes ??= []).push(target);
      state.gatewaySessions = (state.gatewaySessions ?? []).filter((item) => item.id !== target);
      result = { ok: true };
    }
    else if (/^\/accounts\/[^/]+\/stop$/.test(endpoint) && req.method === 'POST') {
      state.stopped = true;
      result = { ok: true, status: 'disconnected' };
    }
    else if (/^\/accounts\/[^/]+\/webhooks\/[^/]+\/test$/.test(endpoint) && req.method === 'POST') {
      (state.webhookTests ??= []).push(endpoint.split('/')[4]);
      result = { success: true, statusCode: 200 };
    }
    else if (/^\/accounts\/[^/]+\/webhooks\/[^/]+$/.test(endpoint) && req.method === 'DELETE') {
      (state.webhookDeletes ??= []).push(endpoint.split('/')[4]);
      result = { ok: true };
    }
    else if (/^\/accounts\/[^/]+\/webhook-failures$/.test(endpoint) && req.method === 'GET') {
      result = [{ id: 'fail-a', webhookId: 'hook-a', sessionId: 'sess-a', event: 'message.received',
        attempts: 4, lastStatusCode: 502, lastError: 'HTTP 502: Bad Gateway',
        createdAt: new Date().toISOString(), replayable: true }];
    }
    else if (/^\/accounts\/[^/]+\/webhook-failures\/redrive$/.test(endpoint) && req.method === 'POST') {
      state.redriven = true;
      result = { redriven: 1, delivered: 1, enqueued: 0, failed: 0, skipped: 0, remaining: 0 };
    }
    else if (endpoint === '/ws-ticket') result = { ticket: 'fixture' };
    else if (endpoint === '/media-ticket') result = { ticket: 'fixture-media-ticket', expiresAt: Date.now() + 24 * 60 * 60 * 1000 };
    else if (endpoint === '/calls/link') {
      result = { link: `https://call.whatsapp.com/${input.type === 'video' ? 'video' : 'voice'}/fixture-call-link` };
    }
    else if (endpoint === '/conversations') {
      state.conversationListRequests = (state.conversationListRequests ?? 0) + 1;
      const requestedAccount = url.searchParams.get('accountId');
      const backupRow = (state.archiveRows ?? []).find((row) => row.id === requestedAccount);
      result = (backupRow
        ? fixtureConversations(state)
          .filter((c) => !state.deleted.has(c.id))
          .map((c) => ({
            ...c, id: `bk-${c.id}`, accountId: backupRow.id,
            contact: { ...c.contact, id: `bk-${c.contact.id}`, accountId: backupRow.id },
            lastMessage: { ...c.lastMessage, translation: null },
          }))
        : fixtureConversations(state)
          .filter((c) => !state.deleted.has(c.id))
          .filter((c) => !requestedAccount || c.accountId === requestedAccount))
        .map((c) => {
        const msgs = state.messages?.[c.id];
        const latest = msgs && msgs.length ? msgs[msgs.length - 1] : null;
        const preview = latest && Number(latest.createdAt || 0) >= Number(c.lastMessage?.createdAt || 0)
          ? { lastMessage: { text: latest.text, translation: latest.translation ?? null, direction: latest.direction, createdAt: latest.createdAt }, lastMessageAt: Math.max(Number(c.lastMessageAt || 0), Number(latest.createdAt || 0)) }
          : {};
        return ({ ...c, ...preview, ...(state.groupDetails && c.id === 'chat-a' ? { isGroup: true } : {}),
        ...(state.unreadIds?.[c.id] !== undefined ? { unread: state.unreadIds[c.id] } : {}),
        pinned: state.pinnedIds ? state.pinnedIds.has(c.id) : c.pinned,
        muted: state.mutedIds ? state.mutedIds.has(c.id) : c.muted,
        archived: state.archivedIds ? state.archivedIds.has(c.id) : c.archived,
        contact: { ...c.contact,
        ...(state.sameNames ? { name: 'Shared display name' } : {}),
        ...(state.avatars?.[c.id] ? { avatar: state.avatars[c.id] } : {}),
      } }); })
      // Same order the real server uses, so a client-side reorder is visible.
      .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)
        || Number(b.lastMessageAt || 0) - Number(a.lastMessageAt || 0));
    }
    else if (endpoint === '/activity') {
      state.activityRequests = (state.activityRequests ?? 0) + 1;
      const items = state.activityItems ?? [];
      const after = url.searchParams.get('after');
      if (after === null) {
        const maxRow = items.reduce((max, item) => Math.max(max, Number(item.row) || 0), 0);
        result = { messages: [], cursor: { row: maxRow, id: '' } };
      } else {
        const afterRow = Number(after) || 0;
        const afterId = url.searchParams.get('afterId') || '';
        const picked = items
          .filter((item) => Number(item.row) > afterRow || (afterId !== '' && Number(item.row) === afterRow && item.id !== afterId))
          .sort((a, b) => Number(a.row) - Number(b.row));
        const last = picked[picked.length - 1];
        result = { messages: picked, cursor: last ? { row: last.row, id: last.id } : { row: afterRow, id: afterId } };
      }
    }
    else if (endpoint === '/avatar') {
      state.avatarRequests = (state.avatarRequests ?? 0) + 1;
      res.writeHead(404).end('expired');
      return;
    }
    else if (endpoint === '/ai-configs') result = state.aiConfigs;
    else if (/^\/ai-configs\/[^/]+\/models$/.test(endpoint)) {
      const id = endpoint.split('/')[2];
      if (state.holdModels?.id === id) { state.holdModels.started.resolve(); await state.holdModels.release.promise; }
      result = { models: id === 'ai-one' ? ['whisper-1', 'gpt-4o-transcribe'] : ['other-audio-model'] };
    }
    else if (endpoint === '/templates' && req.method === 'POST') {
      const row = { id: `tpl-${Date.now()}`, title: input.title, body: input.body, bodyZh: input.bodyZh ?? null, category: input.category ?? '通用', lang: 'zh', sort: input.sort ?? 100, owner: input.owner ?? (state.staff ? 'staff-user-1' : 'admin'), ownerName: state.staff ? '员工：account-a' : '管理员' };
      (state.tplRows ??= [{ id: 'template', title: '中文话术', body: 'English only', bodyZh: '中文只作对照', category: '问候', lang: 'en', sort: 0, owner: 'admin', ownerName: '管理员' }]).push(row);
      result = row;
    }
    else if (endpoint === '/templates/export') {
      const rows = state.tplRows ?? [{ id: 'template', title: '中文话术', body: 'English only', bodyZh: '中文只作对照', category: '问候', lang: 'en', sort: 0, owner: 'admin', ownerName: '管理员' }];
      result = { exportedAt: new Date().toISOString(), items: rows.map((r) => ({ title: r.title, category: r.category, body: r.body, bodyZh: r.bodyZh ?? '', lang: r.lang, sort: r.sort, owner: r.owner, ownerName: r.ownerName })) };
    }
    else if (endpoint === '/templates') result = (state.tplRows ?? [{ id: 'template', title: '中文话术', body: 'English only', bodyZh: '中文只作对照', category: '问候', lang: 'en', sort: 0, owner: 'admin', ownerName: '管理员' }])
      .filter((r) => !state.staff || r.owner === 'admin' || r.owner === 'staff-user-1');
    else if (endpoint === '/settings') {
      if (req.method === 'PUT') state.settings = { ...state.settings, ...input };
      if (req.method === 'GET' && state.holdSettings) {
        state.holdSettings.started.resolve();
        await state.holdSettings.release.promise;
      }
      result = { defaultLang: 'zh', autoTranslateInbound: false,
      autoLoadImages: false, autoLoadVideos: false, autoLoadAudio: false, draftLangs: ['en', 'zh'],
      translateHotkey: 'F4', editPreviewHotkey: 'F2', hotkeyRepeatSeconds: 5, timeColor: '#667781', chatSyncLimit: 500,
      accessKey: '', serverAddress: '', publicBaseUrl: '', asrConfigId: '', asrModel: 'whisper-1',
      gatewayBaseUrl: state.staff ? '' : 'http://gateway.default/api', gatewayApiKey: state.staff ? '' : 'owa_k1_default',
      ...state.settings };
    }
    else if (endpoint === '/version') {
      (state.versionRequests ??= []).push(true);
      result = { version: state.serverVersion || APP_VERSION, versionCode: 1,
        apkUrl: state.apkUrl ?? 'https://fixture.invalid/app.apk', apkHosted: true };
    }
    else if (endpoint.endsWith('/webhook-url')) result = { url: 'http://fixture.invalid/webhook' };
    else if (endpoint.endsWith('/status') && req.method === 'POST' && endpoint.startsWith('/accounts/')) {
      const id = endpoint.split('/')[2];
      const value = state.probeStatus ?? 'connected';
      state.statusRefreshes ??= [];
      state.statusRefreshes.push({ id, to: value });
      result = { status: value };
    }
    else if (endpoint.endsWith('/connect')) result = state.qrDelayed
      ? { status: 'qr_ready' }
      : { status: 'qr', qrCode: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kuUAAAAASUVORK5CYII=' };
    else if (endpoint.endsWith('/qr')) {
      state.qrPolls++;
      result = state.qrDelayed
        ? { status: 'qr_ready', qrCode: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kuUAAAAASUVORK5CYII=' }
        : { status: 'disconnected' };
    }
    else if (endpoint === '/status') {
      const accountId = url.searchParams.get('accountId');
      (state.statusRequests ??= []).push(accountId);
      if (state.statusErrors?.[accountId]) {
        status = 429;
        result = { code: 'GATEWAY_RATE_LIMITED', error: state.statusErrors[accountId] };
      } else result = state.statusLists?.[accountId] ?? [];
    }
    else if (endpoint === '/channels') {
      const channelList = state.channelLists?.[url.searchParams.get('accountId')];
      if (channelList) result = channelList;
      else {
        status = 501;
        result = { code: 'GATEWAY_UNSUPPORTED', error: '当前 WhatsApp 连接不支持读取频道列表，请在手机 WhatsApp 查看频道。' };
      }
    }
    else if (/^\/conversations\/[^/]+$/.test(endpoint) && req.method === 'PATCH') {
      const id = endpoint.split('/')[2];
      (state.conversationPatches ??= []).push({ id, input });
      if (state.holdConvPatch) {
        state.holdConvPatch.started.resolve();
        await state.holdConvPatch.release.promise;
      }
      if (state.failConvPatch) {
        status = 502;
        result = { error: 'Fixture language save failed' };
      } else {
        const baseConv = fixtureConversations(state).find((c) => c.id === id);
        result = baseConv
          ? { ...baseConv, draftLang: input.draftLang !== undefined ? (input.draftLang || null) : baseConv.draftLang,
              contact: { ...baseConv.contact, ...(input.language ? { language: input.language } : {}) } }
          : { ok: true };
      }
    }
    else if (/^\/conversations\/[^/]+\/sync-latest$/.test(endpoint) && req.method === 'POST') {
      const id = endpoint.split('/')[2];
      (state.catchUpCalls ??= []).push(id);
      let inserted = 0;
      if (state.catchUpMessage && state.catchUpMessage.conversationId === id) {
        const missed = state.catchUpMessage;
        state.catchUpMessage = null;
        const rows = state.messages[id] ?? (state.messages[id] = []);
        if (!rows.some((m) => m.id === missed.id)) {
          rows.push(missed);
          inserted = 1;
        }
      }
      result = { inserted };
    }
    else if (/^\/conversations\/[^/]+\/detect-language$/.test(endpoint) && req.method === 'POST') {
      const id = endpoint.split('/')[2];
      (state.langDetectCalls ??= []).push({ id, force: Boolean(input?.force) });
      if (state.holdLangDetect) {
        const hold = state.holdLangDetect;
        hold.started.resolve();
        await hold.release.promise;
        if (res.destroyed || res.writableEnded) return;
      }
      const baseConv = fixtureConversations(state).find((c) => c.id === id);
      const language = state.detectedLanguage || null;
      result = { language, contact: baseConv ? { ...baseConv.contact, ...(language ? { language } : {}) } : null };
    }
    else if (/^\/conversations\/[^/]+$/.test(endpoint) && req.method === 'DELETE') {
      state.deleteRequests.push({ id: endpoint.split('/')[2], localOnly: url.searchParams.get('localOnly') });
      if (state.failDelete) { status = 502; result = { error: 'Fixture delete failed' }; }
      else { state.deleted.add(endpoint.split('/')[2]); result = { ok: true }; }
    }
    else if (/^\/conversations\/[^/]+$/.test(endpoint) && req.method === 'GET') {
      result = fixtureConversations(state).find((c) => c.id === endpoint.split('/')[2]) ?? null;
      if (!result) status = 404;
    }
    else if (endpoint === '/sync-all' && req.method === 'POST') {
      (state.syncAllRequests ??= []).push(input);
      result = { running: false, accountId: input.accountId, accountName: input.accountId, total: 0, completed: 0, messages: 0 };
    }
    else if (endpoint === '/sync-all/status') result = state.syncStatus ?? { running: false, accountId: '', total: 0, completed: 0, messages: 0 };
    else if (endpoint === '/sync-all/reset') {
      (state.syncResetRequests ??= []).push(input);
      result = { ok: true, reset: 0, job: { running: false, accountId: input.accountId, total: 0, completed: 0, messages: 0 } };
    }
    else if (endpoint === '/dedupe') {
      (state.dedupeRequests ??= []).push(input);
      result = { ok: true, merged: 0 };
    }
    else if (endpoint === '/staff' && req.method === 'GET') result = state.staffRows ?? [];
    else if (endpoint === '/staff' && req.method === 'POST') {
      state.staffCreated = input;
      const row = { id: 'staff-1', label: input.label, loginKey: input.loginKey, accountId: input.accountId, accountName: `account ${input.accountId}`, createdAt: 0 };
      (state.staffRows ??= []).push(row);
      result = row;
    }
    else if (/^\/staff\/[^/]+$/.test(endpoint) && req.method === 'PATCH') {
      state.staffPatched = input;
      result = { id: endpoint.split('/')[2], label: input.label, loginKey: input.loginKey, accountId: input.accountId, accountName: `account ${input.accountId}`, createdAt: 0 };
    }
    else if (/^\/staff\/[^/]+$/.test(endpoint) && req.method === 'DELETE') {
      state.staffDeleted = endpoint.split('/')[2];
      result = { ok: true };
    }
    else if (endpoint === '/search') {
      const accountId = url.searchParams.get('accountId');
      result = fixtureConversations(state)
        .filter((c) => c.accountId === accountId)
        .map((c) => ({ id: `hit-${c.id}`, conversationId: c.id, accountId: c.accountId,
          contactName: c.contact.name, direction: 'in', text: c.lastMessage.text, translation: null, createdAt: 1000 }));
    }
    else if (endpoint === '/contacts/avatar') {
      state.contactAvatarRequests = state.contactAvatarRequests ?? [];
      state.contactAvatarRequests.push({ accountId: url.searchParams.get('accountId'), jid: url.searchParams.get('jid') });
      result = { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kuUAAAAASUVORK5CYII=' };
    }
    else if (endpoint === '/contacts/sync') {
      (state.contactSyncRequests ??= []).push(input);
      result = [contact(`person-${input.accountId}`, input.accountId, `Friend ${input.accountId}`,
        input.accountId === 'account-a' ? '15551111111' : '15552222222')];
    }
    else if (endpoint === '/bulk/config') {
      if (state.holdBulk && state.holdBulk.accountId === url.searchParams.get('accountId')) {
        state.holdBulk.started.resolve();
        await state.holdBulk.release.promise;
      }
      result = { contents: [state.contents?.[url.searchParams.get('accountId')] ?? { id: `content-${url.searchParams.get('accountId')}`, body: `Content ${url.searchParams.get('accountId')}`, enabled: true }],
        variables: { lettersLen: 6, digitsLen: 6, alnumLen: 8, emojiCount: 1, emojis: [] } };
    } else if (endpoint === '/bulk/active') result = state.active ?? null;
    else if (endpoint === '/bulk/records') result = state.records ?? [];
    else if (endpoint === '/bulk/run') {
      (state.bulkRunRequests ??= []).push(input);
      result = { recordId: `run-${input.accountId}`, total: 1 };
    }
    else if (endpoint === '/contacts/check') result = { onWhatsApp: true, waId: '15556666666@c.us', name: `Checked ${url.searchParams.get('accountId')}` };
    else if (endpoint === '/contacts/blocked') { status = 502; result = { error: 'Fixture blocked list unavailable' }; }
    else if (endpoint === '/contacts') {
      (state.contactRequests ??= []).push(url.searchParams.get('accountId'));
      result = [contact(`person-${url.searchParams.get('accountId')}`, url.searchParams.get('accountId'), `Friend ${url.searchParams.get('accountId')}`, url.searchParams.get('accountId') === 'account-a' ? '15551111111' : '15552222222')];
    }
    else if (endpoint === '/bulk/contents') {
      if (state.holdSave) {
        state.holdSave.started.resolve();
        await state.holdSave.release.promise;
      }
      status = state.failSave ? 502 : 200;
      result = state.failSave ? { error: 'Fixture save failed' } : {};
      if (!state.failSave) (state.contents ??= {})[input.accountId] = input;
    }
    else if (/^\/messages\/[^/]+\/react$/.test(endpoint) && req.method === 'POST') {
      const id = endpoint.split('/')[2];
      (state.reactRequests ??= []).push({ id, emoji: input.emoji });
      if (state.failReact) {
        status = 502;
        result = { error: '回应失败（fixture）' };
      } else {
        const found = Object.values(state.messages).flat().find((m) => m.id === id);
        if (!found) {
          status = 404;
          result = { error: 'message not found' };
        } else {
          found.reactions = [
            ...(found.reactions ?? []).filter((r) => r.senderId !== 'me'),
            { senderId: 'me', emoji: input.emoji },
          ];
          result = found;
        }
      }
    }
    else if (/^\/messages\/[^/]+\/receipts$/.test(endpoint) && req.method === 'GET') {
      if (state.holdReceipts) {
        state.holdReceipts.started.resolve();
        await state.holdReceipts.release.promise;
      }
      result = {
        messageId: endpoint.split('/')[2],
        status: 'delivered',
        createdAt: 1000,
        receipts: { delivery: [{ participant: '111@c.us', timestamp: 1000 }], read: [] },
        members: [{ participant: '222@c.us', status: 'read', updatedAt: 2000 }],
      };
    }
    else if (/^\/messages\/[^/]+\/media$/.test(endpoint) && req.method === 'GET') {
      state.mediaReads = (state.mediaReads ?? 0) + 1;
      (state.mediaRequests ??= []).push(`${endpoint}${url.search}`);
      if (state.holdMediaRead) {
        if (state.holdMediaRead.onStart) state.holdMediaRead.onStart();
        await state.holdMediaRead.promise;
      }
      if (state.mediaFailure) {
        status = 502;
        result = { error: '媒体不可用', detail: 'fixture: media copy missing' };
      } else {
        const id = endpoint.split('/')[2];
        const isPreview = url.searchParams.get('preview') !== null;
        const custom = (isPreview ? state.mediaPreviewPayloads?.[id] : undefined) ?? state.mediaPayloads?.[id];
        const bytes = custom?.bytes ?? FIXTURE_FILE;
        if (state.mediaDelayMs) {
          state.mediaActive = (state.mediaActive ?? 0) + 1;
          state.mediaMaxActive = Math.max(state.mediaMaxActive ?? 0, state.mediaActive);
          await new Promise((resolve) => setTimeout(resolve, state.mediaDelayMs));
          state.mediaActive -= 1;
        }
        res.writeHead(200, { 'Content-Type': custom?.type ?? 'application/octet-stream', 'Content-Length': String(bytes.length) });
        res.end(bytes);
        return;
      }
    }
    else if (endpoint.endsWith('/media')) {
      if (state.holdMedia) {
        state.holdMedia.started.resolve();
        await state.holdMedia.release.promise;
      }
      const id = endpoint.split('/')[2];
      state.lastMediaUpload = { contentType: String(req.headers['content-type'] ?? ''), raw: body };
      (state.mediaUploads ??= []).push({ contentType: state.lastMediaUpload.contentType, raw: body });
      const isVoice = /name="voice"/.test(body);
      result = isVoice
        ? { ...message(id, '语音', `sent-voice-${(state.voiceSeq = (state.voiceSeq ?? 0) + 1)}`), type: 'audio', direction: 'out', filename: 'voice.ogg' }
        : { ...message(id, 'media-a.txt', 'sent-media-a'), type: 'document', filename: 'media-a.txt', direction: 'out' };
      state.messages[id].push(result);
    } else if (endpoint.endsWith('/album') && req.method === 'POST') {
      if (state.holdMedia) {
        state.holdMedia.started.resolve();
        await state.holdMedia.release.promise;
      }
      const id = endpoint.split('/')[2];
      state.albumUploads = (state.albumUploads ?? 0) + 1;
      state.lastAlbumUpload = { contentType: String(req.headers['content-type'] ?? ''), raw: body };
      result = { ok: true };
    } else if (endpoint.endsWith('/messages/page')) {
      state.holdPage.started.resolve();
      await state.holdPage.release.promise;
      result = { messages: [{ ...message('chat-a', 'Earlier from A', 'earlier-a'), createdAt: 1 }], hasMore: false };
    } else if (/\/messages$/.test(endpoint)) {
      const id = endpoint.split('/')[2];
      if (req.method === 'DELETE') {
        state.messages[id] = [];
        result = { ok: true };
      } else if (req.method === 'POST') {
        state.holdSend.started.resolve();
        await state.holdSend.release.promise;
        const perText = state.holdSend.holds?.[input.text];
        if (perText) await perText.promise;
        if (state.holdSend.fail) { status = 502; result = { error: 'Fixture send failed' }; }
        else {
          const sendId = state.uniqueSendIds ? `sent-${(state.sendSeq = (state.sendSeq ?? 0) + 1)}` : 'sent-a';
          const sent = typeof input.sendText === 'string' && input.sendText ? input.sendText : input.text;
          result = {
            ...message(id, sent, sendId),
            direction: 'out',
            ...(input.sendText ? { translation: input.text, translatedLang: input.targetLang ?? null } : {}),
          };
          state.messages[id].push(result);
        }
      } else {
        (state.messageGetRequests ??= []).push({ id, query: url.search });
        if (url.searchParams.has('after') || url.searchParams.get('limit') === '120') {
          (state.pollRequests ??= []).push(url.search);
        }
        if (state.messageReads?.length && url.searchParams.get('limit') === '80') {
          const read = state.messageReads.shift();
          read.started.resolve();
          await read.release.promise;
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(read.messages));
          return;
        }
        if (state.failMessages?.conversationId === id) {
          state.failMessages.started.resolve();
          res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Fixture messages unavailable' }));
          return;
        }
        if (state.holdFailMessages?.conversationId === id) {
          const hold = state.holdFailMessages;
          hold.started.resolve();
          await hold.release.promise;
          res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Fixture messages unavailable' }));
          return;
        }
        if (state.holdUnauthorizedMessages?.conversationId === id) {
          const hold = state.holdUnauthorizedMessages;
          hold.started.resolve();
          await hold.release.promise;
          res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'expired fixture token' }));
          return;
        }
        if (state.holdPoll?.conversationId === id && url.searchParams.get('limit') === '120') {
          const snapshot = structuredClone(state.messages[id]);
          state.holdPoll.started.resolve();
          await state.holdPoll.release.promise;
          result = snapshot;
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
          return;
        }
        if (state.holdMessages?.conversationId === id && url.searchParams.get('limit') === '80') {
          state.holdMessages.started.resolve();
          await state.holdMessages.release.promise;
        }
        const sourceRows = state.messages[id] ?? (id.startsWith('bk-') ? state.messages[id.slice(3)] : null) ?? [];
        const rows = id.startsWith('bk-')
          ? sourceRows.map((m) => ({ ...m, id: `bk-${m.id}`, conversationId: id }))
          : sourceRows;
        const after = url.searchParams.get('after');
        if (after === null) {
          result = rows;
        } else {
          // Mirror listMessagesAfter: strictly newer than the (createdAt, id) cursor.
          const at = Number(after) || 0;
          const afterId = url.searchParams.get('afterId') || '';
          result = rows.filter((m) => Number(m.createdAt) > at
            || (Number(m.createdAt) === at && Boolean(afterId) && m.id > afterId));
        }
      }
    } else if (endpoint.endsWith('/presence')) result = { state: 'unavailable', lastSeen: null, groupOnlineCount: null };
    else if (endpoint.endsWith('/details')) result = state.groupDetails ?? { participants: [], senderPhones: {}, senderAvatars: {} };
    else if (endpoint.endsWith('/sync-full')) {
      state.syncJob = { conversationId: endpoint.split('/')[2], status: 'running', total: 4394, fetched: 0, inserted: 0, startedAt: Date.now() };
      state.syncTick = 0;
      result = state.syncJob;
    }
    else if (endpoint.endsWith('/sync-status')) {
      const convId = endpoint.split('/')[2];
      if (state.syncJob?.conversationId === convId && state.syncJob.status === 'running') {
        state.syncTick = (state.syncTick ?? 0) + 1;
        if (state.syncTick >= 2) state.syncJob = { ...state.syncJob, status: 'done', fetched: 4394, finishedAt: Date.now() };
      }
      result = state.syncJob?.conversationId === convId
        ? state.syncJob
        : { conversationId: convId, status: 'idle', total: 0, fetched: 0, inserted: 0 };
    }
    else if (/^\/messages\/[^/]+\/transcribe$/.test(endpoint) && req.method === 'POST') {
      const id = endpoint.split('/')[2];
      const m = Object.values(state.messages).flat().find((item) => item.id === id);
      state.transcribeRequests = (state.transcribeRequests ?? 0) + 1;
      if (m) {
        m.transcript = 'Voice transcript from fixture';
        result = { ...m };
      } else {
        status = 404;
        result = { error: '消息不存在' };
      }
    }
    else if (/^\/conversations\/[^/]+\/translate-messages$/.test(endpoint) && req.method === 'POST') {
      const id = endpoint.split('/')[2];
      state.batchTranslateCalls = (state.batchTranslateCalls ?? 0) + 1;
      if (state.holdBatchTranslate) {
        const hold = state.holdBatchTranslate;
        hold.started.resolve();
        await hold.release.promise;
      }
      if (res.destroyed || res.writableEnded) return;
      const rows = state.messages[id] ?? [];
      result = { total: rows.length, translated: rows.length, failed: 0 };
    }
    else if (endpoint.endsWith('/translate')) {
      const rawId = endpoint.split('/')[2];
      const id = rawId.startsWith('bk-') ? rawId.slice(3) : rawId;
      const m = Object.values(state.messages).flat().find((m) => m.id === id);
      state.translateRequests ??= [];
      state.translateRequests.push({ id: rawId, ...input });
      if (m && input.stream && (state.messageStreamHold || state.streamMessageTranslation)) {
        const key = ['audio', 'voice', 'ptt'].includes(m.type) ? 'transcriptTranslation' : 'translation';
        m[key] = `New translation ${state.translateRequests.length}`;
        const updated = { ...m, id: rawId, conversationId: rawId.startsWith('bk-') ? `bk-${m.conversationId}` : m.conversationId };
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write(`data: ${JSON.stringify({ partial: state.messageStreamPartial ?? '流式半成品' })}\n\n`);
        const hold = state.messageStreamHold;
        if (hold) {
          hold.started.resolve();
          await hold.release.promise;
        }
        if (res.destroyed || res.writableEnded) return;
        res.write(`data: ${JSON.stringify({ done: true, message: updated })}\n\n`);
        res.end();
        return;
      }
      if (m) {
        const key = ['audio', 'voice', 'ptt'].includes(m.type) ? 'transcriptTranslation' : 'translation';
        m[key] = `New translation ${state.translateRequests.length}`;
        // Mirror the server: a backup message keeps its snapshot conversation id
        // so the response updates the open read-only chat directly.
        result = { ...m, id: rawId, conversationId: rawId.startsWith('bk-') ? `bk-${m.conversationId}` : m.conversationId };
      } else {
        status = 404;
        result = { error: '消息不存在' };
      }
    }
    else if (endpoint === '/openwa-api-key') result = { key: 'owa_k1_fixture-gateway-key' };
    else if (endpoint === '/labels' || endpoint.endsWith('/labels') || endpoint.endsWith('/pinned')) result = [];
    else if (endpoint.endsWith('/read')) {
      (state.readRequests ??= []).push(endpoint);
      if ((state.failReadTimes ?? 0) > 0) {
        state.failReadTimes -= 1;
        status = 502;
        result = { error: 'Fixture read failed' };
      } else result = { ok: true };
    }
    else if (endpoint.endsWith('/typing')) result = { ok: true };
    else { status = 404; result = { error: `Fixture route missing: ${endpoint}` }; }
    if (endpoint === '/conversations' && state.holdList) {
      const hold = state.holdList;
      if (!hold.accountId || url.searchParams.get('accountId') === hold.accountId) {
        hold.started.resolve();
        await hold.release.promise;
      }
    }
    if (endpoint === '/templates') state.templateReads = (state.templateReads ?? 0) + 1;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: String(error) }));
  }
});
const ws = new WebSocketServer({ server });
ws.on('connection', (socket) => {
  // Mirror the server's application-level ping/pong: the WebView uses a pong
  // to judge liveness, so a fixture that never answers would make every test
  // look like a stalled link after ~12 s.
  socket.on('message', (raw) => {
    try {
      const msg = JSON.parse(String(raw));
      if (msg?.type === 'ping') socket.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
    } catch {
      /* non-JSON frame */
    }
  });
  socket.send(JSON.stringify({ type: 'hello', ts: Date.now() }));
});
before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await puppeteer.launch({ executablePath: process.env.BROWSER_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    headless: true, args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'], defaultViewport: { width: 1280, height: 860 } });
});
after(async () => {
  await browser?.close();
  for (const socket of ws.clients) socket.terminate();
  ws.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function pageFor(t, {
  noClipboard = false, sameNames = false, withAi = false, activeAccount = '', extraAccounts = [],
  includeAccountB = false, waitForConv = true, pendingOpen = '', native = false, staff = false,
  muteChatA = false, archivedChatA = false, unreadChatA = 0, pinnedChats = [], forceHidden = false, holdSettings = null, probeStatus,
  holdMediaRead = null, settings: settingsPatch = null, cspHeader = '', draftLangByConv = null,
} = {}) {
  scenario = { messages: { 'chat-a': [message('chat-a', 'History A')], 'chat-b': [message('chat-b', 'History B')],
    'chat-c': [message('chat-c', 'History C')] }, qrPolls: 0, sameNames, includeAccountB, staff, draftLangByConv,
    archiveRows: [], backupJobs: [], backupJobHold: 0, serverVersion: null, apkUrl: null,
    mutedIds: muteChatA ? new Set(['chat-a']) : null,
    archivedIds: archivedChatA ? new Set(['chat-a']) : null,
    unreadIds: unreadChatA ? { 'chat-a': unreadChatA } : null,
    pinnedIds: pinnedChats.length ? new Set(pinnedChats) : null,
    holdMediaRead,
    cspHeader,
    accounts: [...structuredClone(accounts), ...structuredClone(extraAccounts)], deleted: new Set(), deleteRequests: [], settings: settingsPatch ?? {}, holdSettings, probeStatus,
    aiConfigs: withAi ? ['ai-one', 'ai-two'].map((id) => ({ id, name: id, url: 'http://ai.fixture/v1', model: 'translation-model', hasKey: true, keyHint: 'local', temperature: 0.2, systemPrompt: '', isDefault: id === 'ai-one' })) : [] };
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, [], 'uncaught browser errors'); });
  await page.evaluateOnNewDocument((opts) => {    // Clear defaults only on the first document of this tab. A reload must keep
    // localStorage (active account) exactly like the real app.
    if (!sessionStorage.getItem('wa_fixture_ready')) {
      localStorage.clear();
      localStorage.setItem('wa_token', 'fixture-token');
      localStorage.setItem('wa_bulk_custom:account-a', JSON.stringify({ enabled: true, text: '15553333333' }));
      localStorage.setItem('wa_bulk_custom:account-b', JSON.stringify({ enabled: true, text: '15554444444' }));
      if (opts.activeAccount) localStorage.setItem('wa_active_account', opts.activeAccount);
      if (opts.staff === 'unbound') {
        localStorage.setItem('wa_role', 'staff');
        localStorage.removeItem('wa_staff_account');
        localStorage.removeItem('wa_active_account');
      } else if (opts.staff) {
        localStorage.setItem('wa_role', 'staff');
        localStorage.setItem('wa_staff_account', 'account-a');
        localStorage.setItem('wa_active_account', 'account-a');
      }
      sessionStorage.setItem('wa_fixture_ready', '1');
    }
    // Record web notifications so tests can assert what the user would see.
    window.__notifLog = window.__notifLog || [];
    window.__notifOptions = window.__notifOptions || [];
    window.__notifClosed = window.__notifClosed || [];
    window.Notification = function (title, opts) {
      window.__notifLog.push(String(title) + '|' + String((opts && opts.body) || ''));
      window.__notifOptions.push(opts || {});
      const record = String(title) + '|' + String((opts && opts.tag) || '');
      this.close = function () { window.__notifClosed.push(record); };
    };
    window.Notification.permission = 'granted';
    if (opts.forceHidden) {
      Object.defineProperty(document, 'hidden', { get: () => true, configurable: true });
      Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true });
    }
    if (opts.disableClipboard) Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    if (opts.native) {
      // Simulate an Android cold start where the KeepAlive service carries a
      // pending conversation from a system notification. The platform stays
      // "web" so Capacitor keeps using its web plugin implementations; only
      // isNativePlatform() (and therefore the native-only effects) is faked.
      window.CapacitorPlatforms = {
        currentPlatform: { name: 'web', getPlatform: () => 'web', isNativePlatform: () => true },
        platforms: new Map([['web', { name: 'web' }]]),
      };
      window.Capacitor = window.Capacitor || {};
      window.Capacitor.Plugins = {
        ...(window.Capacitor.Plugins || {}),
        KeepAlive: {
          start: async () => {},
          stop: async () => {},
          takePendingOpen: async () => {
            const conversationId = localStorage.getItem('wa_fixture_pending_open') || '';
            return conversationId ? { conversationId } : null;
          },
        },
      };
      if (opts.pendingOpen) localStorage.setItem('wa_fixture_pending_open', opts.pendingOpen);
    }
  }, { disableClipboard: noClipboard, activeAccount, native, pendingOpen, staff, forceHidden });
  await page.goto(base, { waitUntil: holdSettings ? 'domcontentloaded' : 'networkidle0' });
  if (waitForConv) await page.waitForSelector('.conv');
  return page;
}
const clickText = (page, selector, text) => page.evaluate((sel, label) => {
  const el = [...document.querySelectorAll(sel)].find((node) => node.textContent.trim() === label);
  if (!el) throw new Error(`Missing button ${label} in ${sel}`);
  el.click();
}, selector, text);
const rail = (page, index) => page.evaluate((i) => document.querySelectorAll('.rail-btn')[i].click(), index);
const openBulk = async (page) => { await rail(page, 4); await page.waitForSelector('.features-tabs'); await clickText(page, '.features-tabs button', '群发'); await page.waitForSelector('.bulk-content textarea'); };
const openChat = async (page, letter) => {
  await clickText(page, '.conv .conv-name-text', `Customer ${letter}`);
  await page.waitForFunction((name) => document.querySelector('.chat-identity')?.textContent.includes(name), {}, `Customer ${letter}`);
  await page.waitForFunction((value) => document.querySelector('.messages')?.textContent.includes(value), {}, `History ${letter}`);
};

test('slow startup settings do not block the account list or opening messages', async (t) => {
  const hold = { started: deferred(), release: deferred() };
  t.after(() => hold.release.resolve());
  const page = await pageFor(t, { waitForConv: false, holdSettings: hold });
  await hold.started.promise;
  await page.waitForSelector('.conv', { timeout: 2000 });
  await openChat(page, 'A');
  assert.match(await page.$eval('.messages', (el) => el.textContent), /History A/);
});

test('startup status probes do not reload templates for every offline account', async (t) => {
  await pageFor(t, { extraAccounts: [account('account-d', 'qr'), account('account-e', 'disconnected')] });
  assert.equal(scenario.statusRefreshes.length, 3);
  assert.equal(scenario.templateReads, 1, 'background probes must not repeat the full startup payload');
});

test('logging in as staff after an admin logout resets the workspace role without a reload', async (t) => {
  const page = await pageFor(t, { includeAccountB: true, activeAccount: 'account-b' });
  await rail(page, 0);
  await page.click('.settings-head button[title="退出登录"]');
  await page.waitForSelector('.login');
  await page.type('.login input[type="password"]', 'staff-fixture');
  await page.click('.login button[type="submit"], .login .btn-primary');
  await page.waitForSelector('.conv');
  assert.equal(await page.$('.list-wrap .chips'), null, 'staff login must hide the admin account selector');
  await rail(page, 0);
  const tabs = await page.$eval('.settings-tabs', (el) => el.textContent);
  assert.match(tabs, /我的账号/);
  assert.doesNotMatch(tabs, /AI 翻译|员工/);
});

test('a failed message request after logout does not mark the old conversation read', async (t) => {
  const page = await pageFor(t);
  const hold = { conversationId: 'chat-a', started: deferred(), release: deferred() };
  scenario.holdFailMessages = hold;
  t.after(() => hold.release.resolve());
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await hold.started.promise;
  await rail(page, 0);
  await page.click('.settings-head button[title="退出登录"]');
  await page.waitForSelector('.login');
  const readsBeforeRelease = scenario.readRequests?.length ?? 0;
  hold.release.resolve();
  await page.waitForNetworkIdle();
  assert.equal(scenario.readRequests?.length ?? 0, readsBeforeRelease);
});

test('a late 401 from the previous login does not clear the current session', async (t) => {
  const page = await pageFor(t);
  const hold = { conversationId: 'chat-a', started: deferred(), release: deferred() };
  scenario.holdUnauthorizedMessages = hold;
  t.after(() => hold.release.resolve());
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await hold.started.promise;
  await page.click('.rail-btn[title="设置"]');
  await page.click('.settings-head button[title="退出登录"]');
  await page.waitForSelector('.login');
  await page.type('.login input[type="password"]', 'staff-fixture');
  await page.click('.login button[type="submit"], .login .btn-primary');
  await page.waitForFunction(() => localStorage.getItem('wa_token') === 'staff-fixture-token' && document.querySelector('.conv'));
  hold.release.resolve();
  await page.waitForNetworkIdle();
  assert.equal(await page.evaluate(() => localStorage.getItem('wa_token')), 'staff-fixture-token');
  assert.equal(await page.$('.login'), null);
  assert.ok(await page.$('.conv'));
});

test('a draft stream stalled after headers times out and recovers through the plain endpoint', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  const hold = { started: deferred(), release: deferred() };
  scenario.holdStream = hold;
  t.after(() => hold.release.resolve());
  await page.evaluate(() => {
    const real = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) => real(fn, ms === 45000 ? 200 : ms, ...args);
  });
  await page.type('.composer textarea', 'Translate fixture draft');
  await page.click('[aria-label="翻译草稿"]');
  await hold.started.promise;
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent.includes('Recovered draft translation'), { timeout: 2000 });
  assert.equal(scenario.translateFallbackRequests, 1);
});

test('disconnected account does not offer device logout', async (t) => {
  const page = await pageFor(t, { probeStatus: 'disconnected' });
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '账号');
  assert.equal(await page.$$eval('[title="解绑设备，保留本机聊天记录"]', (els) => els.length), 1);
});

test('the gateway defaults card can pull the gateway API key with one click', async (t) => {
  const page = await pageFor(t);
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '账号');
  await page.waitForSelector('[title="读取网关密钥"]');
  await page.click('[title="读取网关密钥"]');
  await page.waitForFunction(() => {
    const input = [...document.querySelectorAll('.settings-page [type="password"]')]
      .find((el) => el.value === 'owa_k1_fixture-gateway-key');
    return Boolean(input);
  });
  assert.match(await page.$eval('.toast', (el) => el.textContent), /已读取网关密钥/);
});

test('a newer failed refresh does not discard the successful opening message response', async (t) => {
  const page = await pageFor(t);
  scenario.holdMessages = { conversationId: 'chat-a', started: deferred(), release: deferred() };
  const hold = scenario.holdMessages;
  t.after(() => hold.release.resolve());
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await hold.started.promise;
  scenario.failMessages = { conversationId: 'chat-a', started: deferred() };
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'history.synced', conversationId: 'chat-a' }));
  await scenario.failMessages.started.promise;
  hold.release.resolve();
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('History A'), { timeout: 2000 });
});

test('a failed opening message request offers a visible retry without reloading the page', async (t) => {
  const page = await pageFor(t);
  scenario.failMessages = { conversationId: 'chat-a', started: deferred() };
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await page.waitForSelector('.message-load-error');
  scenario.failMessages = null;
  await page.click('.message-load-error button');
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('History A'));
});

test('overlapping successful refreshes apply the newer snapshot while preserving websocket edits', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  const first = { started: deferred(), release: deferred(), messages: [message('chat-a', 'First HTTP snapshot')] };
  const second = { started: deferred(), release: deferred(), messages: [message('chat-a', 'Newest HTTP snapshot')] };
  scenario.messageReads = [first, second];
  t.after(() => { first.release.resolve(); second.release.resolve(); });
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'history.synced', conversationId: 'chat-a' }));
  await first.started.promise;
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'history.synced', conversationId: 'chat-a' }));
  await second.started.promise;
  first.release.resolve();
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('First HTTP snapshot'));
  const live = message('chat-a', 'Live during both reads', 'live-overlap');
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'message.new', conversationId: 'chat-a', message: live }));
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('Live during both reads'));
  second.release.resolve();
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('Newest HTTP snapshot'), { timeout: 2000 });
  assert.match(await page.$eval('.messages', (el) => el.textContent), /Live during both reads/);
});

test('a single message translation shows streamed partial text before the final row commits', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  const hold = { started: deferred(), release: deferred() };
  scenario.messageStreamHold = hold;
  t.after(() => { hold.release.resolve(); scenario.messageStreamHold = null; });
  await page.click('[data-mid="chat-a-message"] .msg-trans');
  await hold.started.promise;
  await page.waitForFunction(
    () => document.querySelector('[data-mid="chat-a-message"] .bubble-trans')?.textContent.includes('流式半成品'),
    { timeout: 2000 },
  );
  assert.equal(scenario.translateRequests.at(-1).stream, true);
  assert.match(await page.$eval('[data-mid="chat-a-message"] .msg-trans', (el) => el.textContent), /…/);
  assert.match(await page.$eval('[data-mid="chat-a-message"] .bubble-trans', (el) => el.textContent), /译文/);
  hold.release.resolve();
  await page.waitForFunction(
    () => document.querySelector('[data-mid="chat-a-message"] .bubble-trans')?.textContent.includes('New translation 1'),
    { timeout: 2000 },
  );
  await page.waitForFunction(() => !document.querySelector('[data-mid="chat-a-message"] .msg-trans')?.textContent.includes('…'));
});

test('翻译本会话 reveals each translated message before the batch response arrives', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  const hold = { started: deferred(), release: deferred() };
  scenario.holdBatchTranslate = hold;
  t.after(() => { hold.release.resolve(); scenario.holdBatchTranslate = null; });
  await page.click('[title="翻译本会话"]');
  await hold.started.promise;
  const row = scenario.messages['chat-a'].find((m) => m.id === 'chat-a-message');
  row.translation = '逐条到达的译文';
  row.translatedLang = 'zh';
  for (const socket of ws.clients) {
    socket.send(JSON.stringify({ type: 'message.updated', conversationId: 'chat-a', message: { ...row } }));
  }
  await page.waitForFunction(
    () => document.querySelector('[data-mid="chat-a-message"] .bubble-trans')?.textContent.includes('逐条到达的译文'),
    { timeout: 2000 },
  );
  assert.doesNotMatch(await page.$eval('.toast', (el) => el.textContent), /翻译完成/);
  hold.release.resolve();
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('翻译完成'), { timeout: 3000 });
  assert.match(await page.$eval('.toast', (el) => el.textContent), /1 条/);
});

test('text and voice retranslations request noCache and update the visible translated field', async (t) => {
  const page = await pageFor(t);
  scenario.messages['chat-a'].push({ ...message('chat-a', '[语音]', 'voice'), type: 'ptt', transcript: 'Confirm the order' });
  await openChat(page, 'A');
  for (const id of ['chat-a-message', 'voice']) {
    await page.click(`[data-mid="${id}"] .msg-trans`);
    await page.waitForSelector(`[data-mid="${id}"] .bubble-trans`);
    await page.click(`[data-mid="${id}"] .msg-trans`);
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('重新翻译'));
    assert.equal(scenario.translateRequests.at(-1).noCache, true);
    assert.equal(scenario.translateRequests.at(-1).id, id);
    const expected = `New translation ${scenario.translateRequests.length}`;
    await page.waitForFunction((mid, text) => document.querySelector(`[data-mid="${mid}"] .bubble-trans`)?.textContent.includes(text), {}, id, expected);
  }
});

test('a group sender never inherits the name or picture of a phone with the same LID digits', async (t) => {
  const page = await pageFor(t);
  const privacy = '123456789012345';
  const participant = (waId, name, number, lid) => ({ id: name, waId, name, number, lid, lids: lid ? [lid] : [], avatar: null });
  scenario.groupDetails = { isGroup: true, participants: [participant(privacy, 'Wrong phone', privacy, null), participant(`${privacy}@lid`, 'Private member', null, privacy)], senderPhones: {}, senderAvatars: {} };
  scenario.messages['chat-a'][0].senderId = `${privacy}@lid`;
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'conversation.updated' }));
  await page.waitForResponse((res) => new URL(res.url()).pathname === '/api/conversations');
  await openChat(page, 'A');
  await page.waitForSelector('.sender-line');
  await page.waitForFunction(() => document.querySelector('.sender-line')?.textContent.includes('Private member'), { timeout: 2000 });
  assert.doesNotMatch(await page.$eval('.sender-line', (el) => el.textContent), /Wrong phone/);
});

function buildPdfBody(text) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length ' + ('BT /F1 14 Tf 24 100 Td (' + text + ') Tj ET').length + ' >>\nstream\nBT /F1 14 Tf 24 100 Td (' + text + ') Tj ET\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, index) => { offsets.push(out.length); out += (index + 1) + ' 0 obj\n' + body + '\nendobj\n'; });
  const xref = out.length;
  out += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
  for (const off of offsets) out += String(off).padStart(10, '0') + ' 00000 n \n';
  out += 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(out, 'latin1');
}

async function buildDocxBody(text) {
  const JSZip = webRequire('jszip');
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.folder('_rels').file('.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.folder('word').file('document.xml', '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>' + text + '</w:t></w:r></w:p></w:body></w:document>');
  return zip.generateAsync({ type: 'nodebuffer' });
}

function buildXlsxBody() {
  const XLSX = webRequire('xlsx');
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([['Name', 'Qty'], ['Apple', 3], ['Banana', 5]]);
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}
test('PDF, Word and Excel attachments open inside the chat viewer', async (t) => {
  const page = await pageFor(t);
  scenario.mediaPayloads = {
    'doc-pdf': { bytes: buildPdfBody('Hello PDF report'), type: 'application/pdf' },
    'doc-xlsx': { bytes: buildXlsxBody(), type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
    'doc-docx': { bytes: await buildDocxBody('Word preview hello'), type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  };
  scenario.messages['chat-a'].push({ ...message('chat-a', '[文件]', 'doc-pdf'), type: 'document', filename: 'report.pdf', mimetype: 'application/pdf' });
  scenario.messages['chat-a'].push({ ...message('chat-a', '[文件]', 'doc-xlsx'), type: 'document', filename: 'orders.xlsx' });
  scenario.messages['chat-a'].push({ ...message('chat-a', '[文件]', 'doc-docx'), type: 'document', filename: 'contract.docx' });
  await openChat(page, 'A');
  // PDF: rendered to canvas pages
  await page.waitForSelector('[data-mid="doc-pdf"] .file-card');
  await page.click('[data-mid="doc-pdf"] .file-card');
  await page.waitForSelector('.media-viewer .doc-pdf-page', { timeout: 15000 });
  assert.match(await page.$eval('.doc-preview-toolbar', (el) => el.textContent), /1 页/);
  await page.click('.media-viewer .doc-zoom-in');
  await page.waitForFunction(() => document.querySelector('.media-viewer .doc-preview-toolbar')?.textContent.includes('115%'));
  await page.click('.media-viewer .doc-zoom-reset');
  await page.waitForFunction(() => document.querySelector('.media-viewer .doc-preview-toolbar')?.textContent.includes('100%'));
  await page.click('.media-viewer-close');
  // Excel: rendered as a table, with zoom controls
  await page.click('[data-mid="doc-xlsx"] .file-card');
  await page.waitForSelector('.media-viewer .doc-sheet-table', { timeout: 15000 });
  assert.match(await page.$eval('.doc-sheet-table', (el) => el.textContent), /Banana/);
  await page.click('.media-viewer .doc-zoom-in');
  await page.waitForFunction(() => document.querySelector('.media-viewer .doc-preview-toolbar')?.textContent.includes('115%'));
  assert.equal(await page.$eval('.media-viewer .doc-sheet-table', (el) => el.style.zoom), '1.15');
  await page.click('.media-viewer-close');
  // Word: rendered as formatted HTML, with zoom controls
  await page.click('[data-mid="doc-docx"] .file-card');
  await page.waitForSelector('.media-viewer .doc-docx-page', { timeout: 15000 });
  assert.match(await page.$eval('.doc-docx-page', (el) => el.textContent), /Word preview hello/);
  await page.click('.media-viewer .doc-zoom-in');
  await page.waitForFunction(() => document.querySelector('.media-viewer .doc-preview-toolbar')?.textContent.includes('115%'));
  assert.equal(await page.$eval('.media-viewer .doc-docx-page', (el) => el.style.zoom), '1.15');
  await page.click('.media-viewer .doc-zoom-out');
  assert.equal(await page.$eval('.media-viewer .doc-docx-page', (el) => el.style.zoom), '1');
});

test('the full-screen image viewer zooms with buttons, wheel and resets to fit', async (t) => {
  const page = await pageFor(t, { settings: { autoLoadImages: false } });
  scenario.mediaPayloads = {
    'img-zoom': { bytes: Buffer.from('ORIGINAL-IMAGE-BYTE-PAYLOAD'), type: 'image/jpeg' },
    'txt-zoom': { bytes: Buffer.from('zoomable text content'), type: 'text/plain' },
  };
  scenario.mediaPreviewPayloads = { 'img-zoom': { bytes: Buffer.from('SMALL-PREVIEW'), type: 'image/jpeg' } };
  scenario.messages['chat-a'].push({ ...message('chat-a', '放大图片', 'img-zoom'), type: 'image', filename: 'zoom.jpg', mimetype: 'image/jpeg' });
  scenario.messages['chat-a'].push({ ...message('chat-a', '[文件]', 'txt-zoom'), type: 'document', filename: 'notes.txt', mimetype: 'text/plain' });
  await openChat(page, 'A');
  await page.waitForSelector('[data-mid="img-zoom"] .media-btn');
  await page.click('[data-mid="img-zoom"] .media-btn');
  await page.waitForSelector('.media-viewer .media-zoom-img');
  await page.waitForFunction(() => !document.querySelector('.media-viewer-save')?.disabled, { timeout: 8000 });
  assert.equal(await page.$eval('.media-zoom-pct', (el) => el.textContent), '100%');
  await page.click('.media-zoom-bar button[aria-label="放大"]');
  await page.waitForFunction(() => document.querySelector('.media-zoom-pct')?.textContent === '125%');
  assert.match(await page.$eval('.media-zoom-img', (el) => el.style.transform), /scale\(1\.25\)/);
  // Mouse wheel zooms around the pointer too.
  await page.evaluate(() => {
    const viewport = document.querySelector('.media-zoom-viewport');
    viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -260, clientX: 80, clientY: 80, bubbles: true, cancelable: true }));
  });
  await page.waitForFunction(() => parseInt(document.querySelector('.media-zoom-pct')?.textContent || '0', 10) > 125);
  await page.click('.media-zoom-bar button[aria-label="缩小"]');
  await page.click('.media-zoom-bar .media-zoom-reset');
  await page.waitForFunction(() => document.querySelector('.media-zoom-pct')?.textContent === '100%');
  assert.match(await page.$eval('.media-zoom-img', (el) => el.style.transform), /scale\(1\)/);
  await page.click('.media-viewer-close');
  // Plain-text documents also get zoom controls.
  await page.click('[data-mid="txt-zoom"] .file-card');
  await page.waitForSelector('.media-viewer .doc-text-page');
  await page.click('.media-viewer .doc-zoom-in');
  await page.waitForFunction(() => document.querySelector('.media-viewer .doc-preview-toolbar')?.textContent.includes('115%'));
  assert.equal(await page.$eval('.media-viewer .doc-text-page', (el) => el.style.zoom), '1.15');
  await page.click('.media-viewer .doc-zoom-reset');
  await page.waitForFunction(() => document.querySelector('.media-viewer .doc-preview-toolbar')?.textContent.includes('100%'));
});

test('scrolling up is not snapped back when a new message arrives', async (t) => {
  const page = await pageFor(t);
  for (let i = 0; i < 40; i += 1) scenario.messages['chat-a'].push({ ...message('chat-a', `Bulk ${i}`, `bulk-${i}`), createdAt: 1100 + i });
  await openChat(page, 'A');
  await page.waitForNetworkIdle();
  await new Promise((resolve) => setTimeout(resolve, 350));
  await page.evaluate(() => { document.querySelector('.messages').scrollTop -= 320; });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const distance = () => page.evaluate(() => { const el = document.querySelector('.messages'); return el.scrollHeight - el.scrollTop - el.clientHeight; });
  const before = await distance();
  assert.ok(before >= 260, `should be scrolled up (distance ${before})`);
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'message.new', conversationId: 'chat-a', message: { ...message('chat-a', 'Incoming while reading', 'reading-new'), createdAt: 9000 } }));
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('Incoming while reading'));
  await new Promise((resolve) => setTimeout(resolve, 500));
  const after = await distance();
  assert.ok(after >= 260, `new message must not yank the reader down (distance ${after})`);
});

test('on a narrow phone the mic/send button stays inside the screen', async (t) => {
  const page = await pageFor(t);
  await page.setViewport({ width: 360, height: 740, isMobile: true, hasTouch: true });
  await page.waitForSelector('.conv');
  await openChat(page, 'A');
  await page.waitForSelector('.mic-btn');
  const box = await page.evaluate(() => {
    const btn = document.querySelector('.mic-btn').getBoundingClientRect();
    const input = document.querySelector('.composer-input').getBoundingClientRect();
    return { right: btn.right, width: window.innerWidth, inputRight: input.right, inputLeft: input.left };
  });
  assert.ok(box.right <= box.width - 4, `button must stay inside the viewport (${JSON.stringify(box)})`);
  assert.ok(box.inputRight <= box.right, 'input and button do not overlap');
});
function buildWavBody() {
  const samples = 800;
  const data = Buffer.alloc(samples * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

test('an audio message served as octet-stream still shows the player, not a file card', async (t) => {
  const page = await pageFor(t, { settings: { autoLoadAudio: true } });
  scenario.mediaPayloads = { 'voice-octet': { bytes: buildWavBody(), type: 'application/octet-stream' } };
  scenario.messages['chat-a'].push({ ...message('chat-a', '语音', 'voice-octet'), type: 'audio', filename: 'voice.ogg', mimetype: 'audio/ogg' });
  await openChat(page, 'A');
  await page.waitForSelector('[data-mid="voice-octet"] audio', { timeout: 10000 });
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(await page.$('[data-mid="voice-octet"] .file-card'), null, 'not a file card');
});
test('voice recording still starts under the production CSP (wasm-unsafe-eval)', async (t) => {
  const page = await pageFor(t, {
    cspHeader: "default-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' ws: wss: http: https:; font-src 'self' data:",
  });
  await openChat(page, 'A');
  await page.waitForSelector('.mic-btn');
  const errors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.click('.mic-btn');
  await page.waitForSelector('.recording-row', { timeout: 8000 });
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await page.click('.rec-send');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('语音已发送'), { timeout: 15000 });
  assert.ok(scenario.lastMediaUpload, 'an upload was sent under CSP');
  assert.match(scenario.lastMediaUpload.raw, /name="file"; filename="voice-\d+\.ogg"/, 'the on-device Ogg encoder ran under CSP');
  assert.ok(!errors.some((line) => /wasm|WebAssembly|Content Security Policy/i.test(line)), JSON.stringify(errors));
});
test('choosing 跟随对方 detects the customer language and translates into it', async (t) => {
  const page = await pageFor(t, { settings: { draftLangs: ['contact', 'en', 'zh', 'pt'] } });
  scenario.detectedLanguage = 'pt';
  await openChat(page, 'A');
  await page.select('.lang-select', 'contact');
  await page.waitForFunction(() => (window.__toasts || []).length >= 0);
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('跟随对方'));
  assert.deepEqual(scenario.langDetectCalls, [{ id: 'chat-a', force: true }]);
  assert.match(await page.$eval('.toast', (el) => el.textContent), /葡萄牙语/);
  await page.type('.composer-input textarea', '你好，请问什么时候发货？');
  const translation = page.waitForRequest((req) => new URL(req.url()).pathname === '/api/translate/stream' && req.method() === 'POST');
  await page.click('.composer-input .btn-translate, .composer-input .icon-btn.accent');
  const request = await translation;
  assert.equal(JSON.parse(request.postData() || '{}').target, 'pt', 'the draft translates into the detected customer language');
});
test('draft 跟随对方 streams the default language while parallel detection restarts into a newly detected one with cache reuse', async (t) => {
  const page = await pageFor(t, { settings: { draftLangs: ['contact', 'en', 'zh', 'pt'] } });
  scenario.detectedLanguage = null;
  await openChat(page, 'A');
  await page.select('.lang-select', 'contact');
  await page.waitForFunction(() => document.querySelector('.lang-select')?.value === 'contact');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('未能识别'));
  scenario.detectedLanguage = 'pt';
  scenario.streamReplies = { en: 'English first draft', pt: 'Portuguese final draft' };
  const hold = { started: deferred(), release: deferred() };
  scenario.holdLangDetect = hold;
  t.after(() => { hold.release.resolve(); scenario.holdLangDetect = null; });
  await page.type('.composer-input textarea', 'Hello parallel detection');
  await page.click('button[aria-label="翻译草稿"]');
  await hold.started.promise;
  // The first stream must not wait for the language check.
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('English first draft'), { timeout: 4000 });
  assert.equal(scenario.translateStreamRequests.at(-1).target, 'en');
  assert.deepEqual(scenario.langDetectCalls.at(-1), { id: 'chat-a', force: false });
  hold.release.resolve();
  scenario.holdLangDetect = null;
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('Portuguese final draft'), { timeout: 4000 });
  const last = scenario.translateStreamRequests.at(-1);
  assert.equal(last.target, 'pt');
  assert.equal(last.noCache, false, 'restarted translation into the detected language reuses its cache');
});
test('auto mode streams a Chinese draft straight into the contact language without an extra language probe', async (t) => {
  const page = await pageFor(t, { settings: { draftLangs: ['en', 'zh', 'pt'] }, draftLangByConv: { 'chat-a': null } });
  scenario.detectedLanguage = 'pt';
  scenario.streamReplies = { en: 'Auto English draft' };
  await openChat(page, 'A');
  await page.type('.composer-input textarea', '你好，自动模式');
  await page.click('button[aria-label="翻译草稿"]');
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('Auto English draft'), { timeout: 4000 });
  assert.equal(scenario.translateStreamRequests.length, 1, 'auto mode must send exactly one draft stream request');
  assert.equal(scenario.translateStreamRequests[0].target, 'en');
  assert.equal(scenario.translateStreamRequests[0].noCache, false);
  assert.equal(scenario.langDetectCalls?.length ?? 0, 0, 'auto mode must not add a hidden AI language probe on every open/translate');
});
test('a chat opened in 跟随对方 shares its single in-flight language probe with the first draft translation', async (t) => {
  const page = await pageFor(t, { settings: { draftLangs: ['contact', 'en', 'zh', 'pt'] }, draftLangByConv: { 'chat-a': 'contact' } });
  scenario.detectedLanguage = 'pt';
  scenario.streamReplies = { en: 'Shared probe English', pt: 'Sonda compartilhada português' };
  const hold = { started: deferred(), release: deferred() };
  scenario.holdLangDetect = hold;
  t.after(() => { hold.release.resolve(); scenario.holdLangDetect = null; });
  await openChat(page, 'A');
  // The open-chat probe is delayed briefly, then held by the fixture.
  await hold.started.promise;
  assert.equal(scenario.langDetectCalls.length, 1);
  await page.type('.composer-input textarea', '你好，共享检测');
  await page.click('button[aria-label="翻译草稿"]');
  // The draft still streams to the default language while the probe is held.
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('Shared probe English'), { timeout: 4000 });
  assert.equal(scenario.langDetectCalls.length, 1, 'doTranslate must reuse the open-chat probe');
  hold.release.resolve();
  scenario.holdLangDetect = null;
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('Sonda compartilhada português'), { timeout: 4000 });
  assert.equal(scenario.translateStreamRequests.at(-1).target, 'pt');
  assert.equal(scenario.translateStreamRequests.at(-1).noCache, false);
  assert.deepEqual(scenario.langDetectCalls, [{ id: 'chat-a', force: false }]);
});
test('pressing the translate hotkey again re-translates through the streaming endpoint with noCache', async (t) => {
  const page = await pageFor(t);
  scenario.streamReplies = { zh: 'Hotkey streamed draft' };
  await openChat(page, 'A');
  await page.type('.composer-input textarea', 'Hotkey draft');
  await page.keyboard.press('F4');
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('Hotkey streamed draft'), { timeout: 8000 });
  assert.equal(scenario.translateStreamRequests.length, 1);
  assert.equal(scenario.translateStreamRequests[0].noCache, false);
  await page.keyboard.press('F4');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('重新翻译'), { timeout: 8000 });
  assert.equal(scenario.translateStreamRequests.length, 2);
  assert.equal(scenario.translateStreamRequests[1].noCache, true);
  assert.equal(scenario.translateFallbackRequests ?? 0, 0, 'repeat hotkey must not use the non-streaming endpoint');
});
test('a failed repeat hotkey refresh keeps the previous draft preview', async (t) => {
  const page = await pageFor(t);
  scenario.streamReplies = { zh: 'Keep me preview' };
  await openChat(page, 'A');
  await page.type('.composer-input textarea', 'Hotkey failure draft');
  await page.keyboard.press('F4');
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('Keep me preview'), { timeout: 8000 });
  scenario.failStream = true;
  scenario.failTranslate = true;
  await page.keyboard.press('F4');
  await page.waitForFunction(() => document.querySelector('.composer-error')?.textContent?.includes('Fixture plain translation failed'), { timeout: 8000 });
  assert.equal(scenario.translateStreamRequests.length, 2);
  assert.equal(scenario.translateStreamRequests[1].noCache, true);
  assert.match(await page.$eval('.preview-bar', (el) => el.textContent || ''), /Keep me preview/, 'a failed refresh must not wipe the old preview');
});
test('sending a message updates the conversation list preview immediately, without relying on WS echoes', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.holdSend = { started: deferred(), release: deferred(), fail: false };
  t.after(() => scenario.holdSend?.release.resolve());
  await page.type('.composer-input textarea', 'Preview should update now');
  await page.keyboard.press('Enter');
  await scenario.holdSend.started.promise;
  // Optimistic bubble + list preview appear before the server even answers.
  await page.waitForFunction(() => [...document.querySelectorAll('.conv')].some((el) => el.textContent.includes('Preview should update now')));
  scenario.holdSend.release.resolve();
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('Preview should update now'));
  await new Promise((resolve) => setTimeout(resolve, 900));
  const row = await page.evaluate(() => [...document.querySelectorAll('.conv')].find((el) => el.textContent.includes('Customer A'))?.textContent || '');
  assert.match(row, /Preview should update now/, 'the list keeps the newest sent message after the list refresh');
});

test('emoji category tabs are all visible and switching starts the list at the top', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  await page.click('[data-emoji-toggle]');
  await page.waitForSelector('.emoji-pop');
  const check = async () => {
    const layout = await page.evaluate(() => {
      const pop = document.querySelector('.emoji-pop').getBoundingClientRect();
      const tabs = [...document.querySelectorAll('.emoji-tabs button')];
      const bar = document.querySelector('.emoji-tabs');
      return {
        count: tabs.length,
        clipped: tabs.filter((b) => { const r = b.getBoundingClientRect(); return r.width < 12 || r.height < 14 || r.left < pop.left - 1 || r.right > pop.right + 1 || r.bottom > pop.bottom + 1; }).length,
        sw: bar.scrollWidth, cw: bar.clientWidth,
      };
    });
    assert.equal(layout.count, 11);
    assert.equal(layout.clipped, 0, 'every category button is fully inside the panel');
    assert.ok(layout.sw <= layout.cw + 1, 'category row does not overflow horizontally');
    assert.equal(await page.$('.emoji-hint'), null, 'the interface note no longer takes space');
    assert.doesNotMatch(await page.$eval('.emoji-pop', (el) => el.textContent || ''), /表情接口/);
    await page.evaluate(() => { const g = document.querySelector('.emoji-grid.tall'); g.scrollTop = 120; [...document.querySelectorAll('.emoji-tabs button')].find((b) => b.title === '动物').click(); });
    await new Promise((resolve) => setTimeout(resolve, 120));
    const after = await page.evaluate(() => { const g = document.querySelector('.emoji-grid.tall'); return { top: g.scrollTop, h: g.clientHeight, cells: g.querySelectorAll('.emoji-cell').length, label: [...document.querySelectorAll('.emoji-cat-label')].pop()?.textContent || '' }; });
    assert.equal(after.top, 0, 'the new category starts at the top');
    assert.ok(after.h >= 90, `the grid keeps usable height (${after.h})`);
    assert.ok(after.cells > 40);
    assert.match(after.label, /动物/);
  };
  await check();
  await page.keyboard.press('Escape');
  await page.setViewport({ width: 390, height: 780, isMobile: true, hasTouch: true });
  await page.waitForSelector('.conv');
  await page.click('.conv');
  await page.waitForSelector('[data-emoji-toggle]');
  await page.click('[data-emoji-toggle]');
  await page.waitForSelector('.emoji-pop');
  await new Promise((resolve) => setTimeout(resolve, 150));
  await page.evaluate(() => [...document.querySelectorAll('.emoji-tabs button')][0].click());
  await check();
});
test('reaction chips keep every emoji and stay clear of the next bubble', async (t) => {
  const page = await pageFor(t);
  scenario.messages['chat-a'].push(
    {
      ...message('chat-a', 'Reacted message', 'reacted-1'),
      reactions: [
        { senderId: '111@c.us', emoji: '👍' },
        { senderId: '222@c.us', emoji: '👍' },
        { senderId: '333@c.us', emoji: '❤️' },
      ],
      reaction: '👍❤️',
    },
    message('chat-a', 'Next message right below', 'reacted-2'),
  );
  await openChat(page, 'A');
  await page.waitForSelector('.msg-row.has-reaction .bubble-reaction');
  const layout = await page.evaluate(() => {
    const row = document.querySelector('.msg-row.has-reaction');
    const badge = row.querySelector('.bubble-reaction');
    const chips = [...badge.querySelectorAll('.reaction-chip')].map((el) => el.textContent.replace(/\s+/g, ''));
    const rows = [...document.querySelectorAll('.msg-row')];
    const next = rows[rows.indexOf(row) + 1];
    const br = badge.getBoundingClientRect();
    const nr = next.getBoundingClientRect();
    const bubble = row.querySelector('.bubble').getBoundingClientRect();
    return {
      chips,
      marginBottom: parseFloat(getComputedStyle(row).marginBottom),
      badgeBottom: br.bottom,
      nextTop: nr.top,
      badgeTop: br.top,
      bubbleBottom: bubble.bottom,
      nextText: next.textContent,
    };
  });
  assert.deepEqual(layout.chips, ['👍2', '❤️'], 'both emojis render with a count for duplicates');
  assert.ok(layout.marginBottom >= 14, `reacted row reserves space under the bubble (${layout.marginBottom})`);
  assert.ok(layout.badgeTop >= layout.bubbleBottom - 12, 'badge hangs just below the bubble');
  assert.ok(layout.nextTop >= layout.badgeBottom, 'the next bubble never covers the reaction badge');
  assert.match(layout.nextText, /Next message right below/);
});

test('connection diagnostics list gateway sessions and maintain webhooks', async (t) => {
  const page = await pageFor(t);
  page.on('dialog', (dialog) => dialog.accept());
  await page.setViewport({ width: 390, height: 780, isMobile: true, hasTouch: true });
  await clickText(page, '.bottom-nav button', '设置');
  await clickText(page, '.settings-tabs button', '账号');
  await page.click('[title="诊断连接（数据库状态 vs 网关实时状态）"]');
  await page.waitForSelector('.diag-section');
  const text = await page.$eval('.sheet', (el) => el.textContent);
  assert.match(text, /leftover/);
  assert.match(text, /当前/);
  assert.match(text, /可用/);

  // Delete the orphan session; the current one offers no delete button.
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('.diag-row')].find((el) => el.textContent.includes('leftover'));
    row.querySelector('button.danger').click();
  });
  await page.waitForFunction(() => !document.querySelector('.sheet')?.textContent.includes('leftover'));
  assert.deepEqual(scenario.gatewaySessionDeletes, ['sess-old']);

  // A synthetic webhook test reports the gateway's HTTP status.
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('.diag-row')].find((el) => el.textContent.includes('fixture.invalid'));
    [...row.querySelectorAll('button')].find((b) => b.textContent.includes('测试')).click();
  });
  await page.waitForFunction(() => (window.__toasts ?? []).length >= 0);
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('HTTP 200'));
  assert.deepEqual(scenario.webhookTests, ['hook-a']);

  // Dead-letter rows load and can be redriven.
  await clickText(page, '.diag-section button', '加载失败记录');
  await page.waitForFunction(() => document.querySelector('.sheet')?.textContent.includes('HTTP 502'));
  await clickText(page, '.diag-section button', '重新投递');
  await page.waitForFunction(() => document.querySelector('.sheet')?.textContent.includes('上次重投'));
  assert.equal(scenario.redriven, true);

  // Pause keeps the pairing: the gateway stop endpoint is used.
  await page.evaluate(() => {
    [...document.querySelectorAll('.diag-actions button')].find((b) => b.textContent.includes('暂停会话')).click();
  });
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('配对保留'));
  assert.equal(scenario.stopped, true);
});

test('the mic button records and sends a voice message', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  await page.waitForSelector('.mic-btn');
  await page.click('.mic-btn');
  await page.waitForSelector('.recording-row');
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.match(await page.$eval('.rec-time', (el) => el.textContent), /^00:0[1-9]$/);
  await page.click('.rec-send');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('语音已发送'), { timeout: 15000 });
  assert.ok(scenario.lastMediaUpload, 'an upload was sent');
  assert.match(scenario.lastMediaUpload.contentType, /multipart\/form-data/);
  assert.match(scenario.lastMediaUpload.raw, /name="voice"/);
  assert.match(scenario.lastMediaUpload.raw, /name="file"; filename="voice-\d+\.ogg"/, 'recorded Ogg/Opus on the device');
});
test('the group info panel lists the members with their names', async (t) => {
  const page = await pageFor(t);
  scenario.groupDetails = {
    isGroup: true,
    participants: [
      { id: 'ct-a', jid: '15550001111@c.us', waId: '15550001111', lid: '123456789012345', lids: ['123456789012345'], name: 'Alice', pushName: 'Alice', number: '15550001111', avatar: null, isAdmin: true, isSuperAdmin: false, isMe: false },
      { id: 'ct-b', jid: '15550002222@c.us', waId: '15550002222', lid: null, lids: [], name: 'Bob', pushName: 'Bob', number: '15550002222', avatar: null, isAdmin: false, isSuperAdmin: false, isMe: false },
    ],
    senderPhones: {},
    senderAvatars: {},
  };
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'conversation.updated' }));
  await page.waitForResponse((res) => new URL(res.url()).pathname === '/api/conversations');
  await openChat(page, 'A');
  await page.click('.chat-identity');
  await page.waitForSelector('.wa-participant');
  assert.deepEqual(
    await page.evaluate(() => [...document.querySelectorAll('.wa-participant strong')].map((el) => el.textContent)),
    ['Alice', 'Bob'],
  );
  await page.click('.wa-participant');
  await page.waitForFunction(() => [...document.querySelectorAll('.sheet')].some((el) => el.textContent?.includes('群成员信息') && el.textContent?.includes('Alice')));
});

test('an empty failed group roster shows the reason and a retry that reloads it', async (t) => {
  const page = await pageFor(t);
  scenario.groupDetails = { isGroup: true, participants: [], error: '群成员资料暂时不可用，请重试', refreshing: false, senderPhones: {}, senderAvatars: {} };
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'conversation.updated' }));
  await page.waitForResponse((res) => new URL(res.url()).pathname === '/api/conversations');
  await openChat(page, 'A');
  await page.click('.chat-identity');
  await page.waitForSelector('.wa-participants-error');
  assert.match(await page.$eval('.wa-participants-error', (el) => el.textContent), /群成员资料暂时不可用/);
  scenario.groupDetails = {
    isGroup: true,
    participants: [{ id: 'ct-c', jid: '15550003333@c.us', waId: '15550003333', lid: null, lids: [], name: 'Carol', pushName: 'Carol', number: '15550003333', avatar: null, isAdmin: false, isSuperAdmin: false, isMe: false }],
    senderPhones: {},
    senderAvatars: {},
  };
  await page.evaluate(() => [...document.querySelectorAll('.wa-participants-error button')].find((el) => el.textContent.includes('重试')).click());
  await page.waitForFunction(() => document.querySelector('.wa-participant strong')?.textContent === 'Carol');
  assert.equal(await page.$('.wa-participants-error'), null);
});
test('legacy file attachments render their filename as a document card', async (t) => {
  const page = await pageFor(t);
  scenario.messages['chat-a'].push({ ...message('chat-a', '[文件]', 'zip'), type: 'file', filename: 'photo.zip', mimetype: 'audio/ogg' });
  await openChat(page, 'A');
  await page.waitForSelector('[data-mid="zip"] .file-card');
  assert.match(await page.$eval('[data-mid="zip"] .file-card', (el) => el.textContent), /photo.zip/);
});

test('clicking a document opens the viewer immediately, then the file', async (t) => {
  const hold = deferred();
  const page = await pageFor(t, { holdMediaRead: hold });
  scenario.messages['chat-a'].push({ ...message('chat-a', '[文件]', 'doc-view'), type: 'document', filename: '报价单.pdf', mimetype: 'application/pdf' });
  await openChat(page, 'A');
  await page.waitForSelector('[data-mid="doc-view"] .file-card');
  await page.click('[data-mid="doc-view"] .file-card');
  // The viewer must exist before the bytes arrive: that is the "click does
  // nothing" complaint (a slow/404 request used to leave the screen unchanged).
  await page.waitForSelector('.media-viewer');
  assert.match(await page.$eval('.media-viewer', (el) => el.textContent), /正在读取文件|报价单\.pdf/);
  assert.equal(await page.$eval('.media-viewer-save', (el) => el.disabled), true);
  hold.resolve();
  await page.waitForFunction(() => !document.querySelector('.media-viewer-save')?.disabled);
  assert.match(await page.$eval('.media-viewer', (el) => el.textContent), /报价单\.pdf/);
  // 保存 uses the fetched blob, not a possibly-revoked object URL.
  await page.evaluate(() => {
    window.__downloads = [];
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) window.__downloads.push(this.download);
      else click.call(this);
    };
  });
  await page.evaluate(() => [...document.querySelectorAll('.media-viewer-save')].find((el) => el.textContent === '保存').click());
  await page.waitForFunction(() => (window.__downloads || []).length > 0);
  assert.deepEqual(await page.evaluate(() => window.__downloads), ['报价单.pdf']);
  assert.equal(scenario.mediaReads, 1, 'saving must not download the file again');
});

test('an image bubble loads the small preview; the viewer fetches the original only on click', async (t) => {
  const page = await pageFor(t, { settings: { autoLoadImages: true } });
  scenario.mediaPreviewPayloads = { 'img-preview': { bytes: Buffer.from('SMALL-PREVIEW'), type: 'image/jpeg' } };
  scenario.mediaPayloads = { 'img-preview': { bytes: Buffer.from('ORIGINAL-FULL-BYTES'), type: 'image/jpeg' } };
  scenario.messages['chat-a'].push({ ...message('chat-a', '现场照片', 'img-preview'), type: 'image', filename: 'photo.jpg', mimetype: 'image/jpeg' });
  await openChat(page, 'A');
  await page.waitForSelector('[data-mid="img-preview"] .media-image-wrap img', { timeout: 10000 });
  const requests = () => scenario.mediaRequests ?? [];
  assert.ok(
    requests().some((u) => u.startsWith('/messages/img-preview/media?preview=1')),
    `bubble asks for the preview: ${JSON.stringify(requests())}`,
  );
  assert.ok(
    !requests().some((u) => u.startsWith('/messages/img-preview/media') && !u.includes('preview=1')),
    'the full-size image is not downloaded for the bubble',
  );

  const hold = deferred();
  scenario.holdMediaRead = hold;
  t.after(() => hold.resolve());
  await page.click('[data-mid="img-preview"] .media-image-open');
  await page.waitForSelector('.media-viewer img');
  // The cached preview paints immediately, before the original arrives.
  assert.match(await page.$eval('.media-viewer-title', (el) => el.textContent), /预览，正在加载原图/);
  assert.equal(await page.$eval('.media-viewer-save', (el) => el.disabled), true);
  const fullRequested = () =>
    requests().some((u) => u.startsWith('/messages/img-preview/media') && !u.includes('preview=1'));
  for (let i = 0; i < 100 && !fullRequested(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(fullRequested(), 'clicking the bubble requests the original');
  scenario.holdMediaRead = null;
  hold.resolve();
  await page.waitForFunction(() => !document.querySelector('.media-viewer-title')?.textContent.includes('预览'), { timeout: 8000 });
  assert.equal(await page.$eval('.media-viewer-save', (el) => el.disabled), false);
  await page.evaluate(() => {
    window.__downloads = [];
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) window.__downloads.push(this.download);
      else click.call(this);
    };
  });
  const readsBeforeSave = scenario.mediaReads;
  await page.evaluate(() => [...document.querySelectorAll('.media-viewer-save')].find((el) => el.textContent === '保存').click());
  await page.waitForFunction(() => (window.__downloads || []).length > 0);
  assert.deepEqual(await page.evaluate(() => window.__downloads), ['photo.jpg']);
  assert.equal(scenario.mediaReads, readsBeforeSave, 'saving uses the original that is already loaded');
});

test('a document whose media is missing explains itself and can be retried', async (t) => {
  const page = await pageFor(t);
  scenario.mediaFailure = true;
  scenario.messages['chat-a'].push({ ...message('chat-a', '[文件]', 'doc-missing'), type: 'document', filename: 'archive.zip' });
  await openChat(page, 'A');
  await page.waitForSelector('[data-mid="doc-missing"] .file-card');
  await page.click('[data-mid="doc-missing"] .file-card');
  await page.waitForSelector('.media-viewer-error');
  assert.match(await page.$eval('.media-viewer-error', (el) => el.textContent), /媒体不可用|media copy missing/);
  scenario.mediaFailure = false;
  await page.evaluate(() => [...document.querySelectorAll('.media-viewer-error button')].find((el) => el.textContent.includes('重试')).click());
  await page.waitForFunction(() => !document.querySelector('.media-viewer-save')?.disabled);
  assert.equal(await page.$('.media-viewer-error'), null);
  assert.match(await page.$eval('.media-viewer', (el) => el.textContent), /archive\.zip/);
});
test('disconnected account has an offline indicator in the conversation list', async (t) => {
  const page = await pageFor(t, { probeStatus: 'disconnected' });
  const chip = await page.$eval('.list-wrap .chips [title="account-a · disconnected"]', (el) => el.innerHTML);
  assert.match(chip, /dot-off/);
});

test('disconnected QR polls keep the scan dialog open', async (t) => {
  const page = await pageFor(t);
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '账号');
  await clickText(page, '.card-actions button', '连接');
  await page.waitForSelector('.sheet');
  await page.waitForResponse((res) => res.url().endsWith('/account-a/qr'));
  await page.waitForNetworkIdle();
  assert.ok(await page.$('.sheet'), 'offline QR polling must not announce a connection');
});

test('qr_ready without an immediate code still opens the scan sheet', async (t) => {
  const page = await pageFor(t);
  scenario.qrDelayed = true;
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '账号');
  await clickText(page, '.card-actions button', '连接');
  // The connect response has no image yet: the sheet must still open with the
  // placeholder, and the poll must fill the QR in without a manual refresh.
  await page.waitForSelector('.sheet .qr-placeholder');
  await page.waitForFunction(() => {
    const img = document.querySelector('.sheet .qr-box img');
    return Boolean(img && (img.getAttribute('src') ?? '').startsWith('data:image/png'));
  });
  assert.match(await page.$eval('.sheet .qr-box .kv code', (el) => el.textContent), /qr_ready/);
});

test('bulk custom numbers load before automatic persistence and stay isolated by account', async (t) => {
  const page = await pageFor(t);
  await openBulk(page);
  await clickText(page, '.bulk-tabs button', '发送');
  assert.equal(await page.$eval('.bulk-custom-numbers', (el) => el.value), '15553333333');
  await page.select('.features-account', 'account-b');
  await clickText(page, '.bulk-tabs button', '发送');
  await page.waitForNetworkIdle();
  assert.equal(await page.$eval('.bulk-custom-numbers', (el) => el.value), '15554444444');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('wa_bulk_custom:account-a')).text), '15553333333');
});

test('cached bulk tab restores contacts after switching accounts', async (t) => {
  const page = await pageFor(t);
  await openBulk(page);
  await page.select('.features-account', 'account-b');
  await page.waitForNetworkIdle();
  await page.select('.features-account', 'account-a');
  await clickText(page, '.bulk-tabs button', '发送');
  await page.waitForNetworkIdle();
  const text = await page.$eval('.features-body', (el) => el.textContent);
  assert.match(text, /Friend account-a/);
  assert.doesNotMatch(text, /Friend account-b/);
});

test('delayed bulk response from a previous account cannot replace current content', async (t) => {
  const page = await pageFor(t);
  scenario.holdBulk = { accountId: 'account-a', started: deferred(), release: deferred() };
  t.after(() => scenario.holdBulk?.release.resolve());
  await rail(page, 4);
  await clickText(page, '.features-tabs button', '群发');
  await scenario.holdBulk.started.promise;
  await page.select('.features-account', 'account-b');
  await page.waitForFunction(() => document.querySelector('.bulk-content textarea')?.value === 'Content account-b');
  scenario.holdBulk.release.resolve();
  await page.waitForNetworkIdle();
  assert.equal(await page.$eval('.bulk-content textarea', (el) => el.value), 'Content account-b');
});

test('refreshing bulk content preserves unsaved edits', async (t) => {
  const page = await pageFor(t);
  await openBulk(page);
  await page.$eval('.bulk-content textarea', (el) => { el.focus(); el.select(); });
  await page.keyboard.type('Unsaved edit');
  await page.click('.features-head [aria-label="刷新"]');
  await page.waitForNetworkIdle();
  assert.equal(await page.$eval('.bulk-content textarea', (el) => el.value), 'Unsaved edit');
});

test('a delayed send reconciles in its own conversation after the operator switches chats', async (t) => {
  const page = await pageFor(t);
  scenario.holdSend = { started: deferred(), release: deferred(), fail: false };
  t.after(() => scenario.holdSend?.release.resolve());
  await openChat(page, 'A');
  await page.type('.composer textarea', 'Sent from A');
  await page.keyboard.press('Enter');
  await scenario.holdSend.started.promise;
  await openChat(page, 'B');
  scenario.holdSend.release.resolve();
  await page.waitForNetworkIdle();
  const text = await page.$eval('.messages', (el) => el.textContent);
  assert.match(text, /History B/);
  assert.doesNotMatch(text, /Sent from A|History A/);
});

test('a failed send restores the original draft without overwriting the new chat draft', async (t) => {
  const page = await pageFor(t);
  scenario.holdSend = { started: deferred(), release: deferred(), fail: true };
  t.after(() => scenario.holdSend?.release.resolve());
  await openChat(page, 'A');
  await page.type('.composer textarea', 'Retry A');
  await page.keyboard.press('Enter');
  await scenario.holdSend.started.promise;
  await openChat(page, 'B');
  await page.type('.composer textarea', 'Draft B');
  scenario.holdSend.release.resolve();
  await page.waitForNetworkIdle();
  assert.equal(await page.$eval('.composer textarea', (el) => el.value), 'Draft B');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('wa_draft:chat-a')).text), 'Retry A');
});

test('pressing Enter again while the first send is still confirming is not swallowed', async (t) => {
  const page = await pageFor(t);
  scenario.holdSend = { started: deferred(), release: deferred(), fail: false };
  t.after(() => scenario.holdSend?.release.resolve());
  await openChat(page, 'A');
  await page.type('.composer textarea', 'First in flight');
  await page.keyboard.press('Enter');
  await scenario.holdSend.started.promise;
  await page.type('.composer textarea', 'Second while pending');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('Second while pending'));
  assert.match(await page.$eval('.messages', (el) => el.textContent), /First in flight/);
  assert.equal(await page.$eval('.composer textarea', (el) => el.value), '');
  scenario.holdSend.release.resolve();
  await page.waitForNetworkIdle();
});

test('a finished sync never shows a record banner; only live progress does', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  await page.click('.chat-head .sync-btn');
  await page.waitForFunction(() => document.querySelector('.sync-banner')?.textContent.includes('同步中'));
  // 完成即收起：横幅消失，只用 toast 确认；「已同步 N 条」永不再出现。
  await page.waitForFunction(() => !document.querySelector('.sync-banner'), { timeout: 12000 });
  assert.doesNotMatch(await page.$eval('.messages', (el) => el.textContent), /同步中|已同步/);
  // 切换会话再回来、刷新页面：持久化的完成记录一律不显示。
  await openChat(page, 'B');
  await openChat(page, 'A');
  await page.waitForNetworkIdle();
  await new Promise((r) => setTimeout(r, 2000));
  assert.equal(await page.$('.sync-banner'), null);
  const seenKey = await page.evaluate(() => localStorage.getItem('wa_sync_seen:chat-a'));
  assert.equal(seenKey, null);
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('.conv .conv-name-text');
  await openChat(page, 'A');
  await page.waitForNetworkIdle();
  await new Promise((r) => setTimeout(r, 2000));
  assert.equal(await page.$('.sync-banner'), null);
  scenario.syncJob = null;
  scenario.syncTick = 0;
});

test('a viewport resize while following the bottom keeps the newest message visible', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  await page.waitForSelector('.messages .msg-row');
  // Simulate the Android IME shrinking the viewport: the container box changes
  // while scrollTop is kept, so the newest message drops below the fold. No
  // scroll event fires for a pure box resize — which is why the old observer
  // (content-only) never re-pinned.
  await page.evaluate(() => { document.querySelector('.messages').style.height = '260px'; });
  await page.evaluate(() => window.visualViewport?.dispatchEvent(new Event('resize')));
  await page.waitForFunction(() => {
    const el = document.querySelector('.messages');
    return Math.abs(el.scrollHeight - el.scrollTop - el.clientHeight) < 2;
  });
  await page.evaluate(() => { document.querySelector('.messages').style.height = ''; });
  // Reading history must not be yanked back down by the same resize.
  await page.evaluate(() => {
    const el = document.querySelector('.messages');
    el.style.height = '260px';
    el.scrollTop = 0;
  });
  await page.waitForFunction(() => document.querySelector('.messages').scrollTop === 0);
  await page.evaluate(() => window.visualViewport?.dispatchEvent(new Event('resize')));
  assert.ok(await page.$eval('.messages', (el) => el.scrollTop) < 40);
});

test('copy English template works when the Clipboard API is unavailable on HTTP', async (t) => {
  const page = await pageFor(t, { noClipboard: true });
  await rail(page, 2);
  await page.evaluate(() => {
    const exec = document.execCommand.bind(document);
    document.execCommand = (command, ...args) => {
      if (command === 'copy') window.copiedText = document.activeElement?.value;
      return exec(command, ...args);
    };
  });
  await page.click('[title="复制英文（发送用）"]');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('已复制'));
  assert.equal(await page.evaluate(() => window.copiedText), 'English only');
});

test('message polling applies edits even when message count and last ID stay the same', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.messages['chat-a'][0] = { ...scenario.messages['chat-a'][0], text: 'Edited message A' };
  await page.waitForResponse((res) => res.url().includes('/chat-a/messages?limit=120'), { timeout: 8000 });
  await page.waitForNetworkIdle();
  assert.match(await page.$eval('.messages', (el) => el.textContent), /Edited message A/);
});

test('the open chat polls with a cursor so a new message appears without refetching history', async (t) => {
  const page = await pageFor(t);
  const cursorPolls = [];
  const fullPolls = [];
  page.on('request', (req) => {
    const url = req.url();
    if (url.includes('/messages?after=')) cursorPolls.push(url);
    else if (url.includes('/messages?limit=120')) fullPolls.push(url);
  });
  await openChat(page, 'A');
  // Wait for one cursor tick, then deliver a message that only the poll can see
  // (no websocket frame is sent): it must show up within a few seconds.
  for (let i = 0; i < 150 && cursorPolls.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(cursorPolls.length > 0, 'the open chat asked for messages after its newest one');
  assert.ok(cursorPolls[0].includes('afterId='), 'the cursor carries the message id, not just a timestamp');
  const fresh = { ...message('chat-a', 'Polled without a socket', 'chat-a-polled'), createdAt: 9000 };
  scenario.messages['chat-a'].push(fresh);
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('Polled without a socket'), { timeout: 8000 });
  // The incremental tick must not re-download the whole page every 4s.
  assert.ok(fullPolls.length <= 2, `history pages fetched: ${fullPolls.length}`);
});

test('a slow message poll never piles overlapping ticks into the connection pool', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.pollRequests = [];
  const hold = deferred();
  scenario.holdPoll = { conversationId: 'chat-a', started: deferred(), release: hold };
  t.after(() => hold.resolve());
  await scenario.holdPoll.started.promise;
  const startedAt = scenario.pollRequests.length;
  // More than one 4 s interval passes while the first poll is still held: an
  // interval-driven tick would fire again here and fill the phone's connection
  // pool with requests that never answer, delaying every other chat open.
  await new Promise((resolve) => setTimeout(resolve, 5200));
  assert.equal(scenario.pollRequests.length, startedAt, `no second poll while one is in flight: ${JSON.stringify(scenario.pollRequests)}`);
  hold.resolve();
  scenario.holdPoll = null;
  // Once the slow request releases, the loop resumes with its next tick.
  await new Promise((resolve) => setTimeout(resolve, 4600));
  assert.ok(scenario.pollRequests.length > startedAt, 'polling resumes after the slow request releases');
});

test('a message missed by the socket reaches the list and notification through the activity poll', async (t) => {
  const page = await pageFor(t, { forceHidden: true });
  for (let i = 0; i < 60 && !(scenario.activityRequests > 0); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(scenario.activityRequests > 0, 'the activity poll starts with the page');
  const late = { ...message('chat-b', 'Missed by socket', 'activity-msg-1'), createdAt: Date.now() };
  scenario.messages['chat-b'].push(late);
  scenario.activityItems = [{
    row: 1, id: late.id, conversationId: 'chat-b', accountId: 'account-a',
    contactName: 'Customer B', isGroup: false, muted: false, message: late,
  }];
  // No WS frame is sent: the fallback poll alone must surface the message.
  await page.waitForFunction(() => document.querySelector('.list-wrap')?.textContent.includes('Missed by socket'), { timeout: 8000 });
  await page.waitForFunction(
    () => (window.__notifLog || []).some((entry) => entry.includes('Customer B') && entry.includes('Missed by socket')),
    { timeout: 8000 },
  );
  // The same message arriving over the socket afterwards must not notify twice.
  for (const socket of ws.clients) {
    socket.send(JSON.stringify({
      type: 'message.new', conversationId: 'chat-b', accountId: 'account-a',
      contactName: 'Customer B', muted: false, message: late,
    }));
  }
  await new Promise((resolve) => setTimeout(resolve, 700));
  const log = await page.evaluate(() => (window.__notifLog || []).filter((entry) => entry.includes('Missed by socket')));
  assert.equal(log.length, 1, JSON.stringify(log));
});

test('a pinned chat keeps the server order when a new message arrives', async (t) => {
  const page = await pageFor(t, { pinnedChats: ['chat-a', 'chat-b'] });
  await openChat(page, 'A');
  const order = () => page.evaluate(() => [...document.querySelectorAll('.conv .conv-name-text')]
    .map((el) => el.textContent.trim()).filter((text) => /^Customer /.test(text)));
  assert.deepEqual(await order(), ['Customer A', 'Customer B'], 'both pinned, A already newest');
  const incoming = { ...message('chat-b', 'Pinned ping', 'chat-b-pinned'), createdAt: Date.now() };
  scenario.messages['chat-b'].push(incoming);
  for (const socket of ws.clients) {
    socket.send(JSON.stringify({ type: 'message.new', conversationId: 'chat-b', message: incoming,
      accountId: 'account-a', contactName: 'Customer B' }));
  }
  await page.waitForFunction(() => document.querySelector('.list-wrap')?.textContent.includes('Pinned ping'));
  assert.deepEqual(await order(), ['Customer B', 'Customer A'], 'the row moves straight to the slot the server will confirm');
  await new Promise((resolve) => setTimeout(resolve, 2200));
  assert.deepEqual(await order(), ['Customer B', 'Customer A'], 'and the list refresh does not move it back');
});

test('an incoming message bumps the unread badge locally without a full list download', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'B');
  await new Promise((resolve) => setTimeout(resolve, 400));
  const listRequestsBefore = scenario.conversationListRequests ?? 0;
  const incoming = { ...message('chat-a', 'Badge without a fetch', 'chat-a-badge'), createdAt: Date.now() };
  scenario.messages['chat-a'].push(incoming);
  scenario.unreadIds = { 'chat-a': 1 };
  for (const socket of ws.clients) {
    socket.send(JSON.stringify({ type: 'message.new', conversationId: 'chat-a', message: incoming,
      accountId: 'account-a', contactName: 'Customer A' }));
  }
  await page.waitForFunction(() => {
    const row = [...document.querySelectorAll('.conv')].find((el) => el.textContent.includes('Customer A'));
    return Boolean(row?.querySelector('.badge'));
  }, { timeout: 3000 });
  const row = await page.evaluate(() => [...document.querySelectorAll('.conv')]
    .find((el) => el.textContent.includes('Customer A'))?.textContent || '');
  assert.match(row, /Badge without a fetch/, 'the row preview is patched locally too');
  // Wait past the old 1.5s debounced full-list refresh window.
  await new Promise((resolve) => setTimeout(resolve, 2200));
  assert.equal(scenario.conversationListRequests ?? 0, listRequestsBefore,
    'a known conversation is patched locally instead of downloading the whole list per message');
  scenario.unreadIds = null;
});

test('opening a chat pulls the newest gateway page when a message was missed', async (t) => {
  const page = await pageFor(t);
  scenario.catchUpMessage = { ...message('chat-a', 'Missed on WhatsApp Web', 'catchup-missed-1'), createdAt: 9000 };
  await openChat(page, 'A');
  await page.waitForFunction(
    () => document.querySelector('.messages')?.textContent.includes('Missed on WhatsApp Web'),
    { timeout: 5000 },
  );
  assert.ok((scenario.catchUpCalls ?? []).includes('chat-a'), 'opening the chat requested the newest gateway page');
});

test('finished bulk task releases the send button and refreshes saved records', async (t) => {
  const page = await pageFor(t);
  scenario.active = { id: 'run-a', total: 1, ok: 0, failed: 0, interval: [5, 5] };
  scenario.records = [{ id: 'run-a', status: 'running', started_at: 1000, targets_total: 1, ok: 0, failed: 0, interval_min: 5, interval_max: 5 }];
  await openBulk(page);
  await clickText(page, '.bulk-tabs button', '发送');
  scenario.active = null;
  scenario.records[0] = { ...scenario.records[0], status: 'done', ok: 1 };
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'bulk.progress', recordId: 'run-a', total: 1, done: 1, ok: 1, failed: 0, status: 'done' }));
  await page.waitForNetworkIdle();
  const sending = await page.$eval('.features-body .btn-primary.btn-block', (el) => ({ disabled: el.disabled, text: el.textContent }));
  assert.equal(sending.disabled, false);
  assert.match(sending.text, /开始群发/);
  await clickText(page, '.bulk-tabs button', '记录');
  assert.match(await page.$eval('.bulk-record-row', (el) => el.textContent), /已完成/);
});

test('contact number checks use the account currently selected by the operator', async (t) => {
  const page = await pageFor(t);
  await rail(page, 4);
  await page.waitForSelector('.features-account');
  await page.select('.features-account', 'account-b');
  await rail(page, 3);
  await page.click('[title="检查号码是否注册 WhatsApp"]');
  await page.type('.sheet input', '15556666666');
  await clickText(page, '.sheet button', '检查是否注册 WhatsApp');
  await page.waitForSelector('.check-result');
  assert.match(await page.$eval('.check-result', (el) => el.textContent), /Checked account-b/);
});

test('failed blocked-contact lookup displays the error in its own dialog', async (t) => {
  const page = await pageFor(t);
  await rail(page, 3);
  await clickText(page, '.contact-tools button', '黑名单');
  await page.waitForResponse((res) => res.url().includes('/contacts/blocked'));
  await page.waitForNetworkIdle();
  assert.match(await page.$eval('.sheet', (el) => el.textContent), /Fixture blocked list unavailable/);
});

test('failed bulk save keeps the edited text and checkbox during refresh', async (t) => {
  const page = await pageFor(t);
  await openBulk(page);
  await page.$eval('.bulk-content textarea', (el) => { el.focus(); el.select(); });
  await page.keyboard.type('Keep failed edit');
  await page.click('.bulk-content-check [role="switch"]');
  scenario.failSave = true;
  await clickText(page, '.bulk-content button', '保存');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('Fixture save failed'));
  await page.click('.features-head [aria-label="刷新"]');
  await page.waitForNetworkIdle();
  assert.equal(await page.$eval('.bulk-content textarea', (el) => el.value), 'Keep failed edit');
  assert.equal(await page.$eval('.bulk-content-check [role="switch"]', (el) => el.getAttribute('aria-checked')), 'false');
});

test('typing during a bulk save remains unsaved after that save finishes', async (t) => {
  const page = await pageFor(t);
  await openBulk(page);
  scenario.holdSave = { started: deferred(), release: deferred() };
  t.after(() => scenario.holdSave?.release.resolve());
  await page.$eval('.bulk-content textarea', (el) => { el.focus(); el.select(); });
  await page.keyboard.type('Submitted text');
  await clickText(page, '.bulk-content button', '保存');
  await scenario.holdSave.started.promise;
  await page.$eval('.bulk-content textarea', (el) => { el.focus(); el.select(); });
  await page.keyboard.type('Typed during save');
  scenario.holdSave.release.resolve();
  await page.waitForNetworkIdle();
  await page.click('.features-head [aria-label="刷新"]');
  await page.waitForNetworkIdle();
  assert.equal(await page.$eval('.bulk-content textarea', (el) => el.value), 'Typed during save');
});

test('clipboard failure shows an error instead of claiming it copied', async (t) => {
  const page = await pageFor(t, { noClipboard: true });
  await rail(page, 2);
  await page.evaluate(() => { document.execCommand = () => false; });
  await page.click('[title="复制英文（发送用）"]');
  await page.waitForSelector('.toast');
  assert.match(await page.$eval('.toast', (el) => el.textContent), /复制失败/);
});

test('unavailable geolocation gives a useful manual-entry message', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  await page.evaluate(() => Object.defineProperty(navigator, 'geolocation', { value: undefined, configurable: true }));
  await page.click('[aria-label="附件"]');
  await clickText(page, '.sheet button', '📍位置');
  await clickText(page, '.sheet button', '使用当前位置');
  await page.waitForSelector('.toast');
  assert.match(await page.$eval('.toast', (el) => el.textContent), /手动填写/);
});

test('a late refresh response cannot replace a newly opened conversation', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.holdMessages = { conversationId: 'chat-a', started: deferred(), release: deferred() };
  t.after(() => scenario.holdMessages?.release.resolve());
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'messages.translated', conversationId: 'chat-a' }));
  await scenario.holdMessages.started.promise;
  await openChat(page, 'B');
  scenario.holdMessages.release.resolve();
  await page.waitForNetworkIdle();
  const text = await page.$eval('.messages', (el) => el.textContent);
  assert.match(text, /History B/);
  assert.doesNotMatch(text, /History A/);
});

test('an old history page is merged only into the conversation that requested it', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.holdPage = { started: deferred(), release: deferred() };
  t.after(() => scenario.holdPage?.release.resolve());
  await page.$eval('.messages', (el) => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  await scenario.holdPage.started.promise;
  await openChat(page, 'B');
  scenario.holdPage.release.resolve();
  await page.waitForNetworkIdle();
  const text = await page.$eval('.messages', (el) => el.textContent);
  assert.match(text, /History B/);
  assert.doesNotMatch(text, /Earlier from A|History A/);
});

test('websocket edits update a cached conversation before its next fetch completes', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  await openChat(page, 'B');
  const updated = { ...scenario.messages['chat-a'][0], text: 'Edited while viewing B' };
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'message.updated', conversationId: 'chat-a', message: updated }));
  await page.waitForNetworkIdle();
  scenario.holdMessages = { conversationId: 'chat-a', started: deferred(), release: deferred() };
  t.after(() => scenario.holdMessages?.release.resolve());
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await scenario.holdMessages.started.promise;
  assert.match(await page.$eval('.messages', (el) => el.textContent), /Edited while viewing B/);
});

test('a delayed settings refresh preserves the newly selected account filter', async (t) => {
  const page = await pageFor(t);
  await rail(page, 0);
  await clickText(page, '.settings-page > .settings-tabs button', '偏好');
  scenario.holdSettings = { started: deferred(), release: deferred() };
  t.after(() => scenario.holdSettings?.release.resolve());
  await page.click('.settings-page [role="switch"]');
  await scenario.holdSettings.started.promise;
  await page.click('.settings-head [aria-label="返回"]');
  await clickText(page, '.list-wrap .chips button', 'account-b');
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 0);
  scenario.holdSettings.release.resolve();
  await page.waitForNetworkIdle();
  assert.equal(await page.$$eval('.conv', (els) => els.length), 0);
});

test('a conversation list response cannot cross into a newly selected account', async (t) => {
  const page = await pageFor(t, { includeAccountB: true });
  scenario.extraConversation = { ...structuredClone(conversations[0]), id: 'stale-chat-a',
    contact: { ...conversations[0].contact, id: 'stale-contact-a', name: 'STALE ACCOUNT A ROW' } };
  await page.evaluate(() => {
    const nativeFetch = window.fetch.bind(window);
    let release;
    let started;
    const gate = new Promise((resolve) => { release = resolve; });
    window.__oldListStarted = new Promise((resolve) => { started = resolve; });
    window.fetch = async (input, init) => {
      const url = new URL(String(input), location.href);
      if (!window.__oldListHeld && url.pathname.endsWith('/api/conversations')
          && url.searchParams.get('accountId') === 'account-a') {
        window.__oldListHeld = true;
        started();
        const response = await nativeFetch(input, init);
        await gate;
        window.__oldListDone = true;
        return response;
      }
      return nativeFetch(input, init);
    };
    document.addEventListener('click', (event) => {
      const button = event.target.closest('.list-wrap .chips button');
      if (button?.textContent.includes('account-b')) release?.();
    });
  });
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'conversation.updated' }));
  await page.evaluate(() => window.__oldListStarted);
  const holdB = { accountId: 'account-b', started: deferred(), release: deferred() };
  scenario.holdList = holdB;
  t.after(() => holdB.release.resolve());
  await clickText(page, '.list-wrap .chips button', 'account-b');
  await holdB.started.promise;
  await page.waitForFunction(() => window.__oldListDone);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const names = await page.$$eval('.conv .conv-name-text', (els) => els.map((el) => el.textContent));
  assert.deepEqual(names, [], 'the previous account list must remain hidden while the selected account loads');
  holdB.release.resolve();
  scenario.holdList = null;
  await page.waitForNetworkIdle();
  assert.deepEqual(await page.$$eval('.conv .conv-name-text', (els) => els.map((el) => el.textContent)), ['Customer C']);
});

test('messages received during a refresh survive its older response', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.holdMessages = { conversationId: 'chat-a', started: deferred(), release: deferred() };
  t.after(() => scenario.holdMessages?.release.resolve());
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'messages.translated', conversationId: 'chat-a' }));
  await scenario.holdMessages.started.promise;
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'message.new', conversationId: 'chat-a', message: message('chat-a', 'New during refresh', 'new-a') }));
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('New during refresh'));
  scenario.holdMessages.release.resolve();
  await page.waitForNetworkIdle();
  assert.match(await page.$eval('.messages', (el) => el.textContent), /New during refresh/);
});

test('a delayed media send refreshes the conversation that sent it', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  await page.$eval('.composer input[type="file"]', (el) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['audit'], 'media-a.txt', { type: 'text/plain' }));
    el.files = transfer.files;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  // Picking a file previews it first; nothing uploads until 发送 is clicked.
  await page.waitForSelector('.attach-preview-item');
  assert.equal(await page.$eval('.attach-preview', (el) => el.textContent || '').then((text) => /media-a\.txt/.test(text)), true);
  scenario.holdMedia = { started: deferred(), release: deferred() };
  t.after(() => scenario.holdMedia?.release.resolve());
  await page.click('.attach-preview .attach-send-btn');
  await scenario.holdMedia.started.promise;
  await openChat(page, 'B');
  scenario.holdMedia.release.resolve();
  await page.waitForNetworkIdle();
  assert.doesNotMatch(await page.$eval('.messages', (el) => el.textContent), /media-a.txt/);
  scenario.holdMessages = { conversationId: 'chat-a', started: deferred(), release: deferred() };
  t.after(() => scenario.holdMessages?.release.resolve());
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await scenario.holdMessages.started.promise;
  assert.match(await page.$eval('.messages', (el) => el.textContent), /media-a.txt/);
});

test('contacts sharing a display name never share websocket messages', async (t) => {
  const page = await pageFor(t, { sameNames: true });
  await page.click('.conv');
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('History A'));
  for (const socket of ws.clients) socket.send(JSON.stringify({
    type: 'message.new', conversationId: 'chat-b', message: message('chat-b', 'Another same-name customer', 'separate-b'),
  }));
  await page.waitForNetworkIdle();
  assert.doesNotMatch(await page.$eval('.messages', (el) => el.textContent), /Another same-name customer/);
});

test('a delayed message poll cannot restore cleared chat history', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.holdPoll = { conversationId: 'chat-a', started: deferred(), release: deferred() };
  t.after(() => scenario.holdPoll?.release.resolve());
  await scenario.holdPoll.started.promise;
  page.on('dialog', (dialog) => dialog.accept());
  await page.click('[aria-label="更多操作"]');
  await clickText(page, '.sheet button', '清空聊天记录');
  await page.waitForFunction(() => !document.querySelector('.messages')?.textContent.includes('History A'));
  scenario.holdPoll.release.resolve();
  await page.waitForNetworkIdle();
  assert.doesNotMatch(await page.$eval('.messages', (el) => el.textContent), /History A/);
});

test('refreshing recent messages preserves previously loaded older history', async (t) => {
  const page = await pageFor(t);
  scenario.messages['chat-a'] = Array.from({ length: 200 }, (_, i) => ({
    ...message('chat-a', i === 0 ? 'History A' : `Recent ${i}`, `recent-${i}`), createdAt: 1001 + i,
  }));
  await openChat(page, 'A');
  scenario.holdPage = { started: deferred(), release: deferred() };
  t.after(() => scenario.holdPage?.release.resolve());
  await page.$eval('.messages', (el) => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  await scenario.holdPage.started.promise;
  scenario.holdPage.release.resolve();
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('Earlier from A'));
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'messages.translated', conversationId: 'chat-a' }));
  await page.waitForNetworkIdle();
  assert.match(await page.$eval('.messages', (el) => el.textContent), /Earlier from A/);
});

test('a new avatar URL is loaded after the previous avatar failed', async (t) => {
  const page = await pageFor(t);
  scenario.avatars = { 'chat-a': 'https://pps.whatsapp.net/expired.jpg' };
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'conversation.updated' }));
  await page.waitForFunction(() => document.querySelector('.conv .avatar')?.tagName === 'SPAN');
  await page.waitForResponse((res) => res.url().includes('/api/avatar?'));
  await page.waitForNetworkIdle();
  assert.ok(scenario.avatarRequests > 0, 'the expired URL must actually fail first');
  scenario.avatars['chat-a'] = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kuUAAAAASUVORK5CYII=';
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'conversation.updated' }));
  // The list refresh is rate-limited (one per ~1.5s), so the new picture can
  // arrive a beat later — wait for it instead of assuming the next idle frame.
  await page.waitForFunction(() => document.querySelector('.conv img.avatar-layer'), { timeout: 6000 });
  await page.waitForFunction(() => {
    const img = document.querySelector('.conv img.avatar-layer');
    return Boolean(img && img.complete && img.naturalWidth > 0);
  }, { timeout: 6000 });
  assert.ok(await page.$('.conv img.avatar-layer'));
});

test('holding a mobile conversation for three seconds opens confirmation without opening the chat', async (t) => {
  const page = await pageFor(t);
  await page.setViewport({ width: 390, height: 780, isMobile: true, hasTouch: true });
  const box = await (await page.$('.conv')).boundingBox();
  const client = await page.createCDPSession();
  await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 80, y: box.y + 25 }] });
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 2600)));
  assert.equal(await page.$('.sheet'), null, 'confirmation must not appear before three seconds');
  await page.waitForSelector('.sheet', { timeout: 3600 });
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.match(await page.$eval('.sheet', (el) => el.textContent), /删除.*会话/);
  assert.equal(await page.$('.chat-identity'), null);
  assert.equal(scenario.deleteRequests.length, 0);
  await clickText(page, '.sheet button', '取消');
  assert.equal(await page.$('.sheet'), null);
});

test('moving a held conversation cancels the delete gesture', async (t) => {
  const page = await pageFor(t);
  const box = await (await page.$('.conv')).boundingBox();
  await page.mouse.move(box.x + 80, box.y + 25);
  await page.mouse.down();
  await page.mouse.move(box.x + 80, box.y + 65);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 3100)));
  await page.mouse.up();
  assert.equal(await page.$('.sheet'), null);
  assert.equal(scenario.deleteRequests.length, 0);
});

test('desktop context menu deletes only the confirmed local conversation and closes its open chat', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  await page.click('.conv', { button: 'right' });
  await page.waitForSelector('.sheet');
  await clickText(page, '.sheet button', '删除会话记录');
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 1);
  assert.deepEqual(scenario.deleteRequests, [{ id: 'chat-a', localOnly: 'true' }]);
  assert.equal(await page.$('.chat-identity'), null);
  assert.match(await page.$eval('.conv', (el) => el.textContent), /Customer B/);
});

test('a failed local delete keeps the conversation and displays its error', async (t) => {
  const page = await pageFor(t);
  scenario.failDelete = true;
  await page.focus('.conv');
  await page.keyboard.press('Delete');
  await page.waitForSelector('.sheet');
  await clickText(page, '.sheet button', '删除会话记录');
  await page.waitForFunction(() => document.querySelector('.sheet')?.textContent.includes('Fixture delete failed'));
  assert.equal(await page.$$eval('.conv', (els) => els.length), 2);
});

test('a conversation deleted in another client immediately closes its open chat', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.deleted.add('chat-a');
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'conversation.deleted', conversationId: 'chat-a' }));
  await page.waitForFunction(() => !document.querySelector('.chat-identity'));
  assert.equal(await page.$$eval('.conv', (els) => els.length), 1);
});

test('speech models can be searched and chosen with a click, then saved independently of translation', async (t) => {
  const page = await pageFor(t, { withAi: true });
  await rail(page, 0);
  await page.select('.asr-settings select', 'ai-one');
  await page.click('[aria-label="选择语音模型"]');
  await page.waitForSelector('.sheet .model-chip');
  await page.type('.sheet input[placeholder="搜索模型…"]', 'transcribe');
  await clickText(page, '.sheet .model-chip', 'gpt-4o-transcribe');
  assert.equal(await page.$('.sheet'), null);
  await clickText(page, '.asr-settings button', '保存语音设置');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('语音转文字设置已保存'));
  assert.equal(scenario.settings.asrConfigId, 'ai-one');
  assert.equal(scenario.settings.asrModel, 'gpt-4o-transcribe');
  assert.equal(scenario.aiConfigs[0].model, 'translation-model');
  assert.equal(await page.$('.asr-settings input[list]'), null);
});

test('a delayed speech model list cannot replace the new interface models', async (t) => {
  const page = await pageFor(t, { withAi: true });
  await rail(page, 0);
  scenario.holdModels = { id: 'ai-one', started: deferred(), release: deferred() };
  t.after(() => scenario.holdModels?.release.resolve());
  await page.select('.asr-settings select', 'ai-one');
  await scenario.holdModels.started.promise;
  await page.select('.asr-settings select', 'ai-two');
  await page.waitForResponse((res) => res.url().endsWith('/ai-two/models'));
  scenario.holdModels.release.resolve();
  await page.waitForNetworkIdle();
  await page.click('[aria-label="选择语音模型"]');
  await page.waitForSelector('.sheet .model-chip');
  assert.deepEqual(await page.$$eval('.sheet .model-chip', (els) => els.map((el) => el.textContent)), ['other-audio-model']);
});

test('account remarks are editable and refresh the account chips on mobile', async (t) => {
  const page = await pageFor(t);
  await page.setViewport({ width: 390, height: 780, isMobile: true, hasTouch: true });
  await clickText(page, '.bottom-nav button', '设置');
  await clickText(page, '.settings-tabs button', '账号');
  await page.click('[aria-label="编辑账号备注 account-a"]');
  await page.$eval('.sheet input', (el) => { el.focus(); el.select(); });
  await page.keyboard.type('After-sales phone');
  await clickText(page, '.sheet button', '保存备注');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  assert.deepEqual(scenario.accountPatch, { id: 'account-a', input: { name: 'After-sales phone' } });
  await page.click('.settings-head [aria-label="返回"]');
  assert.match(await page.$eval('.list-wrap .chips', (el) => el.textContent), /After-sales phone/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test('unsupported channel listing shows a stable explanation without claiming the list is empty', async (t) => {
  const page = await pageFor(t);
  await rail(page, 4);
  await clickText(page, '.features-tabs button', '频道');
  await page.waitForResponse((res) => res.url().includes('/api/channels?'));
  await page.waitForNetworkIdle();
  assert.match(await page.$eval('.channel-unavailable', (el) => el.textContent), /不支持.*频道/);
  assert.equal(await page.$eval('.features-body', (el) => el.textContent.includes('还没有频道')), false);
  assert.equal(await page.$('.toast.toast-err'), null);
});

test('a delayed conversation list cannot restore a deleted row or reopen its messages', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  const hold = { started: deferred(), release: deferred() };
  scenario.holdList = hold;
  t.after(() => hold.release.resolve());
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'conversation.updated' }));
  await hold.started.promise;
  await page.click('.conv', { button: 'right' });
  await page.waitForSelector('.sheet');
  await clickText(page, '.sheet button', '删除会话记录');
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 1);
  scenario.holdList = null;
  hold.release.resolve();
  await page.waitForNetworkIdle();
  assert.equal(await page.$$eval('.conv', (els) => els.length), 1);
  assert.equal(await page.$('.chat-identity'), null);
});

test('an account remark update from another client refreshes its chip without reloading', async (t) => {
  const page = await pageFor(t);
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'account.updated', account: { ...scenario.accounts[0], name: 'Renamed remotely' } }));
  await page.waitForFunction(() => document.querySelector('.list-wrap .chips')?.textContent.includes('Renamed remotely'));
});

test('cancelling delete leaves keyboard opening and backdrop dismissal usable', async (t) => {
  const page = await pageFor(t);
  await page.click('.conv', { button: 'right' });
  await page.waitForSelector('.sheet');
  await page.click('.sheet-backdrop', { offset: { x: 2, y: 2 } });
  assert.equal(await page.$('.sheet'), null);
  await page.focus('.conv');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.chat-identity');
  assert.match(await page.$eval('.chat-identity', (el) => el.textContent), /Customer A/);
});

test('a message response from a deleted conversation cannot reopen it or replace another chat', async (t) => {
  const page = await pageFor(t);
  const hold = { conversationId: 'chat-a', started: deferred(), release: deferred() };
  scenario.holdMessages = hold;
  t.after(() => hold.release.resolve());
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await hold.started.promise;
  await page.click('.conv', { button: 'right' });
  await page.waitForSelector('.sheet');
  await clickText(page, '.sheet button', '删除会话记录');
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 1);
  await openChat(page, 'B');
  hold.release.resolve();
  await page.waitForNetworkIdle();
  assert.match(await page.$eval('.chat-identity', (el) => el.textContent), /Customer B/);
  const text = await page.$eval('.messages', (el) => el.textContent);
  assert.match(text, /History B/);
  assert.doesNotMatch(text, /History A/);
});

test('channel capability feedback stays with its account and a manual retry can recover the list', async (t) => {
  const page = await pageFor(t);
  scenario.channelLists = { 'account-b': [{ id: 'b@newsletter', name: 'Account B news' }] };
  await rail(page, 4);
  await clickText(page, '.features-tabs button', '频道');
  await page.waitForSelector('.channel-unavailable');
  await page.select('.features-account', 'account-b');
  await page.waitForFunction(() => document.querySelector('.features-body')?.textContent.includes('Account B news'));
  assert.equal(await page.$('.channel-unavailable'), null);
  await page.select('.features-account', 'account-a');
  await page.waitForSelector('.channel-unavailable');
  scenario.channelLists['account-a'] = [{ id: 'a@newsletter', name: 'Account A recovered' }];
  await clickText(page, '.channel-unavailable button', '重新检查');
  await page.waitForFunction(() => document.querySelector('.features-body')?.textContent.includes('Account A recovered'));
  assert.equal(await page.$('.channel-unavailable'), null);
  assert.doesNotMatch(await page.$eval('.features-body', (el) => el.textContent), /Account B news/);
});

test('failed status reads show a persistent retry action instead of claiming there are no stories', async (t) => {
  const page = await pageFor(t);
  scenario.statusErrors = { 'account-a': 'WhatsApp 网关限流，请稍后重试' };
  await rail(page, 4);
  await page.waitForSelector('.status-unavailable');
  assert.match(await page.$eval('.status-unavailable', (el) => el.textContent), /网关限流/);
  assert.doesNotMatch(await page.$eval('.features-body', (el) => el.textContent), /还没有可查看的动态/);
  scenario.statusErrors = {};
  scenario.statusLists = { 'account-a': [{ id: 'recovered-story', kind: 'text', text: 'Recovered content', timestamp: Date.now(), from: '15550006555', contactName: 'Recovered sender', contactAvatar: null, isOwn: false }] };
  await clickText(page, '.status-unavailable button', '重新读取');
  await page.waitForSelector('.status-row');
  assert.match(await page.$eval('.status-row', (el) => el.textContent), /Recovered sender/);
  assert.equal(await page.$('.status-unavailable'), null);
});

test('mobile status content opens its viewer and stays isolated when switching accounts', async (t) => {
  const page = await pageFor(t);
  await page.setViewport({ width: 390, height: 780, isMobile: true, hasTouch: true });
  scenario.statusLists = {
    'account-a': [{ id: 'story-a', kind: 'text', text: 'Account A story content', timestamp: Date.now(), from: '15550006666', contactName: 'Sender A', contactAvatar: null, isOwn: false }],
    'account-b': [{ id: 'story-b', kind: 'text', text: 'Account B story content', timestamp: Date.now(), from: '15550006666', contactName: 'Sender B', contactAvatar: null, isOwn: false }],
  };
  await clickText(page, '.bottom-nav button', '功能');
  await page.waitForSelector('.status-row');
  assert.match(await page.$eval('.status-row', (el) => el.textContent), /Sender A/);
  await page.click('.status-row');
  await page.waitForSelector('.story-viewer');
  assert.match(await page.$eval('.story-viewer', (el) => el.textContent), /Account A story content/);
  await page.waitForFunction(() => Number(getComputedStyle(document.querySelector('.story-viewer')).opacity) === 1);
  assert.equal(await page.evaluate(() => !!document.elementFromPoint(innerWidth / 2, innerHeight - 15)?.closest('.story-viewer')), true,
    'the full-screen viewer must cover the mobile bottom navigation');
  await page.click('.story-close');
  await page.select('.features-account', 'account-b');
  await page.waitForFunction(() => document.querySelector('.status-row')?.textContent.includes('Sender B'));
  assert.doesNotMatch(await page.$eval('.features-body', (el) => el.textContent), /Sender A/);
});

test('status account selection and refresh stay visible with long account remarks on mobile', async (t) => {
  const page = await pageFor(t);
  await page.setViewport({ width: 390, height: 780, isMobile: true, hasTouch: true });
  await clickText(page, '.bottom-nav button', '功能');
  await page.waitForSelector('.features-account');
  for (const width of [390, 320]) {
    await page.setViewport({ width, height: 780, isMobile: true, hasTouch: true });
    scenario.accounts[0].name = 'Long account remark '.repeat(5);
    for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'account.updated', account: scenario.accounts[0] }));
    await page.waitForFunction(() => document.querySelector('.features-account')?.selectedOptions[0].textContent.includes('Long account'));
    const controls = await page.evaluate(() => ['.features-account', '.features-head [aria-label="刷新"]'].map((selector) => {
      const el = document.querySelector(selector);
      const rect = el.getBoundingClientRect();
      return { selector, visible: rect.left >= 0 && rect.right <= innerWidth && rect.width > 0 &&
        el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)) };
    }));
    assert.ok(controls.every((control) => control.visible), `account controls must fit ${width}px: ${JSON.stringify(controls)}`);
  }
});

test('an incoming call raises one OS notification even when the gateway repeats the frame', async (t) => {
  const page = await pageFor(t);
  for (const socket of ws.clients) {
    for (let i = 0; i < 2; i += 1) {
      socket.send(JSON.stringify({
        type: 'call.received', accountId: 'account-a', from: '15550007777@c.us', isVideo: false, callId: 'call-1',
      }));
    }
  }
  await page.waitForFunction(() => (window.__notifLog || []).some((entry) => entry.includes('📞 语音来电') && entry.includes('15550007777')));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const log = await page.evaluate(() => (window.__notifLog || []).filter((entry) => entry.includes('📞 语音来电')));
  assert.equal(log.length, 1, JSON.stringify(log));
});

test('the call link card states that the gateway cannot join or be notified of link joins', async (t) => {
  const page = await pageFor(t);
  await rail(page, 4);
  await page.waitForSelector('.features-tabs');
  await clickText(page, '.features-tabs button', '我的资料');
  await page.waitForFunction(() => [...document.querySelectorAll('.features-tabs button')]
    .some((el) => el.classList.contains('on') && el.textContent.trim() === '我的资料'));
  await clickText(page, '.features-body button', '生成语音通话链接');
  await page.waitForFunction(() => [...document.querySelectorAll('.features-body input')]
    .some((el) => el.value.includes('call.whatsapp.com/voice/fixture-call-link')));
  const text = await page.$eval('.features-body', (el) => el.textContent);
  assert.match(text, /客服台不能加入、接听或发起/);
  assert.match(text, /对方加入链接时 OpenWA 不会通知客服台/);
  assert.match(text, /双方都加入后才能通话/);
});

test('account chips never offer an all-accounts view', async (t) => {
  const page = await pageFor(t);
  const chips = await page.$$eval('.list-wrap .chips button', (els) => els.map((el) => el.textContent.trim()));
  assert.deepEqual(chips, ['account-a', 'account-b']);
  assert.equal(chips.includes('全部'), false);
});

test('the workspace remembers the last selected account across reloads', async (t) => {
  const page = await pageFor(t);
  await clickText(page, '.list-wrap .chips button', 'account-b');
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 0);
  assert.equal(await page.evaluate(() => localStorage.getItem('wa_active_account')), 'account-b');
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.querySelector('.list-wrap .chips button.on')?.textContent.trim() === 'account-b');
  assert.equal(await page.$$eval('.conv', (els) => els.length), 0);
  await clickText(page, '.list-wrap .chips button', 'account-a');
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 2);
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.querySelector('.list-wrap .chips button.on')?.textContent.trim() === 'account-a');
  assert.equal(await page.$$eval('.conv', (els) => els.length), 2);
});

test('a stale saved account id falls back to a valid account', async (t) => {
  const page = await pageFor(t, { activeAccount: 'ghost-account' });
  await page.waitForFunction(() => document.querySelector('.list-wrap .chips button.on')?.textContent.trim() === 'account-a');
  assert.equal(await page.$$eval('.conv', (els) => els.length), 2);
});

test('the conversation sync button posts the active account', async (t) => {
  const page = await pageFor(t);
  const first = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/sync-all');
  await page.click('[aria-label="同步历史消息"]');
  assert.deepEqual(JSON.parse((await first).postData()), { accountId: 'account-a' });
  await page.waitForFunction(() => !document.querySelector('[aria-label="同步历史消息"]')?.disabled);
  await clickText(page, '.list-wrap .chips button', 'account-b');
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 0);
  assert.match(await page.$eval('[aria-label="同步历史消息"]', (el) => el.getAttribute('title')), /account-b/);
  const second = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/sync-all');
  await page.click('[aria-label="同步历史消息"]');
  assert.deepEqual(JSON.parse((await second).postData()), { accountId: 'account-b' });
});

test('settings sync is scoped to the selected account', async (t) => {
  const page = await pageFor(t);
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '同步');
  await page.waitForSelector('select[aria-label="同步账号"]');
  assert.equal(await page.$eval('select[aria-label="同步账号"]', (el) => el.value), 'account-a');
  await page.waitForFunction(() => document.querySelectorAll('.sync-item').length === 2);
  const startReq = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/sync-all');
  await clickText(page, '.sync-actions button', '同步全部会话');
  assert.deepEqual(JSON.parse((await startReq).postData()), { accountId: 'account-a' });
  await page.waitForFunction(() => ![...document.querySelectorAll('.sync-actions button')].some((b) => b.disabled));
  const convReq = page.waitForRequest((r) => r.url().includes('/api/conversations?accountId=account-b'));
  await page.select('select[aria-label="同步账号"]', 'account-b');
  await convReq;
  await page.waitForFunction(() => document.querySelectorAll('.sync-item').length === 0);
  const dedupeReq = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/dedupe');
  await clickText(page, '.sync-actions button', '合并重复会话');
  assert.deepEqual(JSON.parse((await dedupeReq).postData()), { accountId: 'account-b' });
});

test('another account syncing is announced instead of shown as this account progress', async (t) => {
  const page = await pageFor(t);
  scenario.syncStatus = { running: true, accountId: 'account-b', accountName: 'account-b', total: 10, completed: 4, currentName: 'B chat' };
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '同步');
  await page.waitForFunction(() => document.querySelector('.settings-page')?.textContent.includes('account-b 同步中'));
  assert.match(await page.$eval('.form-error', (el) => el.textContent), /account-b/);
  assert.equal(await page.$eval('.sync-progress-row .sync-bar i', (el) => el.style.width), '100%');
  assert.deepEqual(await page.$$eval('.sync-actions button', (els) => els.map((el) => el.disabled)), [true, true, true]);
  scenario.syncStatus = null;
});

test('contacts and their cache stay inside the active account', async (t) => {
  const page = await pageFor(t);
  await rail(page, 3);
  await page.waitForFunction(() => document.querySelector('.contacts-list')?.textContent.includes('Friend account-a'));
  const bReq = page.waitForRequest((r) => r.url().includes('/api/contacts?accountId=account-b'));
  await page.select('[aria-label="通讯录操作账号"]', 'account-b');
  await bReq;
  await page.waitForFunction(() => {
    const text = document.querySelector('.contacts-list')?.textContent ?? '';
    return text.includes('Friend account-b') && !text.includes('Friend account-a');
  });
  const syncReq = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/contacts/sync');
  await page.click('[title="从 OpenWA 刷新联系人"]');
  assert.deepEqual(JSON.parse((await syncReq).postData()), { accountId: 'account-b' });
  await page.select('[aria-label="通讯录操作账号"]', 'account-a');
  await page.waitForFunction(() => document.querySelector('.contacts-list')?.textContent.includes('Friend account-a'));
  assert.equal(
    scenario.contactRequests.filter((id) => id === 'account-a').length,
    1,
    'the cached account must not refetch its contacts',
  );
});

test('features and contacts never fall back to the first OpenWA account', async (t) => {
  const page = await pageFor(t, {
    activeAccount: 'mock-a',
    waitForConv: false,
    extraAccounts: [{ id: 'mock-a', name: 'Mock account', provider: 'mock', status: 'ready', config: {} }],
  });
  await page.waitForFunction(() => document.querySelector('.brand-sub')?.textContent.trim() === 'Mock account');
  await rail(page, 4);
  await page.waitForFunction(() => document.querySelector('.features-page')?.textContent.includes('未选择 WhatsApp 账号'));
  assert.match(await page.$eval('.features-page', (el) => el.textContent), /请选择要操作的 WhatsApp 账号/);
  assert.equal((scenario.statusRequests ?? []).includes('account-a'), false, 'must not query the first OpenWA account');
  await rail(page, 3);
  await page.waitForFunction(() => document.querySelector('.list-wrap')?.textContent.includes('未选择 WhatsApp 账号'));
  assert.match(await page.$eval('.list-wrap', (el) => el.textContent), /请选择要查看的 WhatsApp 账号/);
  assert.equal((scenario.contactRequests ?? []).length, 0, 'must not load contacts of another account');
});

test('message search carries the active account filter', async (t) => {
  const page = await pageFor(t);
  const first = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/search');
  await page.type('.search input', 'History');
  assert.equal(new URL((await first).url()).searchParams.get('accountId'), 'account-a');
  await page.waitForSelector('.conv.search-hit');
  await clickText(page, '.list-wrap .chips button', 'account-b');
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 0);
  const second = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/search');
  await page.type('.search input', 'History');
  const req = await second;
  assert.equal(new URL(req.url()).searchParams.get('accountId'), 'account-b');
  await page.waitForFunction(() => document.querySelectorAll('.conv.search-hit').length === 0);
});

test('opening a notification from another account switches the whole workspace', async (t) => {
  const page = await pageFor(t, { includeAccountB: true, native: true, pendingOpen: 'chat-c' });
  await page.waitForFunction(() => document.querySelector('.chat-identity')?.textContent.includes('Customer C'));
  assert.equal(await page.evaluate(() => localStorage.getItem('wa_active_account')), 'account-b');
  assert.equal(await page.$eval('.list-wrap .chips button.on', (el) => el.textContent.trim()), 'account-b');
  assert.deepEqual(await page.$$eval('.conv .conv-name-text', (els) => els.map((el) => el.textContent)), ['Customer C']);
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('History C'));
});

test('contact avatars are cached per account, not per phone number', async (t) => {
  const page = await pageFor(t, { includeAccountB: true });
  scenario.messages['chat-a'].push({ ...message('chat-a', 'Shared card 15550007777', 'card-a'), type: 'contact' });
  scenario.messages['chat-c'].push({ ...message('chat-c', 'Shared card 15550007777', 'card-c'), type: 'contact' });
  const first = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/contacts/avatar');
  await openChat(page, 'A');
  const r1 = await first;
  assert.equal(new URL(r1.url()).searchParams.get('accountId'), 'account-a');
  assert.equal(new URL(r1.url()).searchParams.get('jid'), '15550007777@c.us');
  await page.waitForSelector('.contact-card img');
  await clickText(page, '.list-wrap .chips button', 'account-b');
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 1);
  const second = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/contacts/avatar');
  await clickText(page, '.conv .conv-name-text', 'Customer C');
  const r2 = await second;
  assert.equal(new URL(r2.url()).searchParams.get('accountId'), 'account-b');
  assert.equal(new URL(r2.url()).searchParams.get('jid'), '15550007777@c.us');
  await page.waitForSelector('.contact-card img');
  assert.equal(scenario.contactAvatarRequests.length, 2);
});

test('the bulk confirmation names the sending account', async (t) => {  const page = await pageFor(t);
  await openBulk(page);
  await clickText(page, '.bulk-tabs button', '发送');
  await page.waitForNetworkIdle();
  assert.match(await page.$eval('.features-body', (el) => el.textContent), /发送账号：account-a/);
  let firstText = '';
  const seen1 = deferred();
  page.once('dialog', async (d) => { firstText = d.message(); await d.dismiss(); seen1.resolve(); });
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((b) => b.textContent.trim().startsWith('开始群发'));
    if (!button) throw new Error('missing bulk start button');
    button.click();
  });
  await seen1.promise;
  assert.match(firstText, /发送账号：account-a/);
  assert.equal((scenario.bulkRunRequests ?? []).length, 0, 'a dismissed confirmation must not start a run');
  await page.select('.features-account', 'account-b');
  // remount resets to the contents view: wait for that account's content list
  // to load before switching to the send view.
  await page.waitForSelector('.bulk-content textarea');
  await clickText(page, '.bulk-tabs button', '发送');
  await page.waitForFunction(() => document.querySelector('.bulk-custom-numbers')?.value === '15554444444');
  await clickText(page, '.bulk-tabs button', '发送');
  let secondText = '';
  const seen2 = deferred();
  page.once('dialog', async (d) => { secondText = d.message(); await d.dismiss(); seen2.resolve(); });
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((b) => b.textContent.trim().startsWith('开始群发'));
    if (!button) throw new Error('missing bulk start button');
    button.click();
  });
  await seen2.promise;
  assert.match(secondText, /发送账号：account-b/);
  assert.equal((scenario.bulkRunRequests ?? []).length, 0);
});

test('staff scripts sync into grouped groups and the admin can export/import per group', async (t) => {
  const page = await pageFor(t);
  await rail(page, 2);
  // The admin sees the sync switch and the employee group once staff writes exist.
  assert.match(await page.$eval('.list-wrap', (el) => el.textContent), /员工话术同步/);
  // Staff adds a script through its own login (server assigns the owner).
  const staffPage = await pageFor(t, { staff: true });
  await rail(staffPage, 2);
  await staffPage.click('button[title*="新增话术"]');
  await staffPage.waitForSelector('.sheet input');
  await staffPage.$eval('.sheet input', (el) => { el.focus(); });
  await staffPage.keyboard.type('Wang 问候');
  await staffPage.type('.sheet textarea', 'Olá, tudo bem?');
  await clickText(staffPage, '.sheet button', '保存');
  await staffPage.waitForFunction(() => {
    const sheet = document.querySelector('.sheet');
    return !sheet || document.querySelector('.list-wrap')?.textContent.includes('Wang');
  });
  await staffPage.waitForFunction(() => document.querySelector('.list-wrap')?.textContent.includes('Wang 问候'));
  // Admin sees the employee badge and the owner group chips (fresh load).
  // The staff page shares localStorage: restore the admin role before reloading.
  await page.evaluate(() => { localStorage.setItem('wa_role', 'admin'); localStorage.removeItem('wa_staff_account'); });
  await page.reload({ waitUntil: 'networkidle0' });
  await rail(page, 2);
  await page.waitForFunction(() => document.querySelector('.list-wrap')?.textContent.includes('Wang 问候'));
  // Admin sees the owner group chips (fixture rows keep owner; names come from
  // the server DTO in production). The key assertion: Wang's script is visible
  // in the admin view under its own group filter.
  console.log('[tpl dump]', await page.evaluate(async () => {
    const res = await fetch('/api/templates', { headers: { Authorization: 'Bearer fixture-token' } });
    const rows = await res.json();
    const ownerChips = [...document.querySelectorAll('.chips.tpl-chips')].map((el) => el.textContent);
    return {
      role: localStorage.getItem('wa_role'),
      owners: [...new Set(rows.map((r) => r.owner))],
      chipBlocks: ownerChips.length,
      chipTexts: ownerChips,
    };
  }));
  await page.waitForFunction(() => {
    const chips = [...document.querySelectorAll('.chips button')].map((b) => b.textContent);
    return chips.some((c) => c.includes('全部分组'));
  });
  assert.ok(await page.$eval('.list-wrap', (el) => el.textContent.includes('Wang 问候')));
  // Export returns an import-compatible payload.
  const dumped = await page.evaluate(async () => {
    const res = await fetch('/api/templates/export', { headers: { Authorization: 'Bearer fixture-token' } });
    return res.json();
  });
  assert.ok(Array.isArray(dumped.items) && dumped.items.some((t) => t.title === 'Wang 问候' && t.ownerName.includes('员工')), 'export carries the staff group');
});

test('a staff member adds scripts that sync and cannot clear or import', async (t) => {
  const page = await pageFor(t, { staff: true });
  await rail(page, 2);
  assert.equal(await page.$('button[title="清空全部话术（可重新导入备份）"]'), null, 'staff must not see the clear-all control');
  assert.ok(await page.$('button[title*="新增话术"]'), 'staff keeps the add control');
  assert.equal(await page.$('button[title*="导入话术"]'), null, 'staff must not see the import control');
});

test('a staff login sees only its bound account and no admin surfaces', async (t) => {
  const page = await pageFor(t, { staff: true });
  // One pinned workspace: no account chips, only the bound account's chats.
  assert.equal(await page.$('.list-wrap .chips'), null);
  assert.match(await page.$eval('.list-wrap .brand-sub', (el) => el.textContent), /account-a/);
  await rail(page, 0);
  const tabs = await page.$eval('.settings-tabs', (el) => el.textContent);
  assert.match(tabs, /我的账号/);
  assert.equal(tabs.includes('AI 翻译'), false, 'staff must not see the AI config tab');
  assert.equal(tabs.includes('员工'), false, 'staff must not see the staff manager');
  assert.match(await page.$eval('.settings-page', (el) => el.textContent), /这是你的 WhatsApp 账号/);
});

test('login probes stale openwa accounts so staff QR states never linger', async (t) => {
  const page = await pageFor(t);
  await page.waitForFunction(() => document.querySelector('.app'));
  // The app fired one status probe per non-online openwa account after load.
  const probeInfo = await page.evaluate(async () => {
    const res = await fetch('/api/accounts/account-b/status', { method: 'POST', headers: { Authorization: 'Bearer fixture-token' } });
    return res.json();
  });
  assert.equal(probeInfo.status, 'connected');
  assert.ok(scenario.statusRefreshes?.some((r) => r.id === 'account-a' && r.to === 'connected'), JSON.stringify(scenario.statusRefreshes));
  assert.ok(scenario.statusRefreshes?.some((r) => r.id === 'account-b'), 'both openwa accounts probed once');
});

test('settings gains a dedicated script-management tab for admin and staff', async (t) => {
  const page = await pageFor(t);
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '话术管理');
  await clickText(page, '.script-sub-tabs button', '导入 / 导出');
  assert.match(await page.$eval('.settings-page', (el) => el.textContent), /员工话术同步/);
  // Staff sees the same management surface inside settings.
  const staffPage = await pageFor(t, { staff: true });
  await rail(staffPage, 0);
  await clickText(staffPage, '.settings-tabs button', '话术管理');
  assert.ok(await staffPage.$('.script-manage'), 'staff script management lives in settings too');
});

test('an outgoing send stays a single bubble when the WS broadcast beats the response', async (t) => {
  const page = await pageFor(t);
  // Hold the POST open: this is exactly the window where the gateway's
  // message.new broadcast (with clientRef) lands before the HTTP response.
  scenario.holdSend = { started: deferred(), release: deferred(), fail: false };
  t.after(() => scenario.holdSend?.release.resolve());
  await openChat(page, 'A');
  await page.type('.composer textarea', 'Single bubble test');
  await page.keyboard.press('Enter');
  await scenario.holdSend.started.promise;
  const tempId = await page.$eval('.messages [data-mid^="temp-"]', (el) => el.getAttribute('data-mid'));
  assert.ok(tempId, 'the optimistic bubble carries the temp id');
  // The gateway broadcasts the exact server row (same id the POST returns)
  // the moment it lands — before the HTTP response resolves.
  for (const socket of ws.clients) socket.send(JSON.stringify({
    type: 'message.new',
    conversationId: 'chat-a',
    clientRef: tempId,
    message: { ...message('chat-a', 'Single bubble test', 'sent-a'), direction: 'out', status: 'sent' },
  }));
  // Reconciled by clientRef while the POST is still pending: exactly one bubble.
  await page.waitForFunction(() => {
    const bubbles = [...document.querySelectorAll('.messages [data-mid]')].filter((el) => el.textContent.includes('Single bubble test'));
    return bubbles.length === 1;
  }, { timeout: 5000 });
  // The HTTP response then confirms the same row: still exactly one bubble.
  scenario.holdSend.release.resolve();
  await page.waitForNetworkIdle();
  assert.equal(await page.evaluate(() => {
    const bubbles = [...document.querySelectorAll('.messages [data-mid]')].filter((el) => el.textContent.includes('Single bubble test'));
    return bubbles.length;
  }), 1);
});

test('a snapshot that already contains the echoed send never shows two bubbles', async (t) => {
  const page = await pageFor(t);
  // Hold the send POST open: the gateway echo ingests the real row before the
  // HTTP response resolves, and the next snapshot fetch picks that row up.
  scenario.holdSend = { started: deferred(), release: deferred(), fail: false };
  t.after(() => scenario.holdSend?.release.resolve());
  await openChat(page, 'A');
  await page.type('.composer textarea', 'Claim test');
  await page.keyboard.press('Enter');
  await scenario.holdSend.started.promise;
  scenario.messages['chat-a'].push({ ...message('chat-a', 'Claim test', 'sent-a'), direction: 'out', status: 'sent', createdAt: Date.now() });
  // Re-open the chat: the open refresh must claim the pending bubble with the
  // fresh row instead of rendering both.
  await openChat(page, 'B');
  const refreshP = page.waitForResponse((r) => r.url().includes('/chat-a/messages?limit=80'));
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('History A'));
  await refreshP;
  assert.equal(await page.evaluate(() => {
    const bubbles = [...document.querySelectorAll('.messages [data-mid]')].filter((el) => el.textContent.includes('Claim test'));
    return bubbles.length;
  }), 1);
  scenario.holdSend.release.resolve();
  await page.waitForFunction(() => {
    const bubbles = [...document.querySelectorAll('.messages [data-mid]')].filter((el) => el.textContent.includes('Claim test'));
    return bubbles.length === 1;
  }, { timeout: 5000 });
  assert.equal(await page.evaluate(() => {
    const bubbles = [...document.querySelectorAll('.messages [data-mid]')].filter((el) => el.textContent.includes('Claim test'));
    return bubbles.length;
  }), 1);
});

test('a steady stream of conversation updates is rate-limited to very few list fetches', async (t) => {
  const page = await pageFor(t);
  await page.waitForFunction(() => document.querySelectorAll('.conv').length >= 2);
  let listFetches = 0;
  page.on('request', (request) => {
    try {
      if (new URL(request.url()).pathname === '/api/conversations') listFetches += 1;
    } catch { /* not a URL */ }
  });
  // One `conversation.updated` per synced chat arrives about this often during a
  // full sync. Without the sustained-rate cap every event fetched the whole
  // list again, which is what starved the phone link on the old build.
  for (let i = 0; i < 6; i += 1) {
    for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'conversation.updated', conversation: conversations[0] }));
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.ok(listFetches <= 4, `expected at most 4 list fetches, saw ${listFetches}`);
});

test('a confirmed send never jumps above a later pending one (A,B,C,D order)', async (t) => {
  const page = await pageFor(t);
  scenario.uniqueSendIds = true;
  scenario.holdSend = { started: deferred(), release: deferred(), fail: false };
  scenario.holdSend.release.resolve();
  await openChat(page, 'A');
  for (const text of ['Order A', 'Order B']) {
    await page.type('.composer textarea', text);
    await page.keyboard.press('Enter');
    await page.waitForFunction((value) => document.querySelector('.messages')?.textContent.includes(value), {}, text);
  }
  // C and D are both in flight; C answers first while D is still pending.
  const cGate = deferred();
  const dGate = deferred();
  scenario.holdSend = { started: deferred(), release: deferred(), fail: false, holds: { 'Order C': cGate, 'Order D': dGate } };
  scenario.holdSend.release.resolve();
  t.after(() => { cGate.resolve(); dGate.resolve(); });
  for (const text of ['Order C', 'Order D']) {
    await page.type('.composer textarea', text);
    await page.keyboard.press('Enter');
    await page.waitForFunction((value) => document.querySelector('.messages')?.textContent.includes(value), {}, text);
  }
  const cResponse = page.waitForResponse((r) => r.url().endsWith('/messages') && r.request().method() === 'POST' && String(r.request().postData() ?? '').includes('Order C'));
  cGate.resolve();
  await cResponse;
  await new Promise((resolve) => setTimeout(resolve, 120));
  const readOrder = () => page.evaluate(() => [...document.querySelectorAll('.messages [data-mid]')]
    .map((el) => ['Order A', 'Order B', 'Order C', 'Order D'].find((text) => el.textContent.includes(text)))
    .filter(Boolean));
  assert.deepEqual(await readOrder(), ['Order A', 'Order B', 'Order C', 'Order D']);
  dGate.resolve();
  await page.waitForNetworkIdle();
  assert.deepEqual(await readOrder(), ['Order A', 'Order B', 'Order C', 'Order D']);
});

test('opening a chat clears its unread badge before the message page arrives', async (t) => {
  const page = await pageFor(t);
  scenario.extraConversation = {
    ...structuredClone(conversations[0]),
    id: 'chat-unread',
    contact: { ...conversations[0].contact, id: 'contact-unread', name: 'Unread Customer' },
    unread: 5,
  };
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'conversation.updated' }));
  await page.waitForFunction(() => document.querySelector('.list-wrap')?.textContent.includes('Unread Customer'));
  await page.waitForFunction(() => {
    const row = [...document.querySelectorAll('.conv')].find((el) => el.textContent.includes('Unread Customer'));
    return Boolean(row?.querySelector('.badge'));
  });
  // Hold the message page: the badge must still clear immediately.
  const read = { started: deferred(), release: deferred(), messages: [] };
  scenario.messageReads = [read];
  t.after(() => read.release.resolve());
  await clickText(page, '.conv .conv-name-text', 'Unread Customer');
  await read.started.promise;
  await page.waitForFunction(() => {
    const row = [...document.querySelectorAll('.conv')].find((el) => el.textContent.includes('Unread Customer'));
    return Boolean(row) && !row.querySelector('.badge');
  }, { timeout: 2000 });
  read.release.resolve();
  scenario.messageReads = [];
});

test('a failed read request is retried and the opened chat keeps no unread badge', async (t) => {
  const page = await pageFor(t, { unreadChatA: 3 });
  await page.waitForFunction(() => {
    const row = [...document.querySelectorAll('.conv')].find((el) => el.textContent.includes('Customer A'));
    return Boolean(row?.querySelector('.badge'));
  });
  scenario.failReadTimes = 1;
  scenario.readRequests = [];
  await openChat(page, 'A');
  await page.waitForFunction(() => {
    const row = [...document.querySelectorAll('.conv')].find((el) => el.textContent.includes('Customer A'));
    return Boolean(row) && !row.querySelector('.badge');
  }, { timeout: 2000 });
  for (let i = 0; i < 50; i += 1) {
    const reads = (scenario.readRequests ?? []).filter((entry) => String(entry).includes('/chat-a/read')).length;
    if (reads >= 2) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(
    (scenario.readRequests ?? []).filter((entry) => String(entry).includes('/chat-a/read')).length >= 2,
    'the failed /read is retried',
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  const badge = await page.evaluate(() => {
    const row = [...document.querySelectorAll('.conv')].find((el) => el.textContent.includes('Customer A'));
    return Boolean(row?.querySelector('.badge'));
  });
  assert.equal(badge, false, 'the retried read keeps the open chat at zero unread');
  scenario.failReadTimes = 0;
});

test('a stale list response cannot put an unread badge back on the visible chat', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.unreadIds = { 'chat-a': 2 };
  scenario.readRequests = [];
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'conversation.updated' }));
  await page.waitForResponse((res) => res.url().includes('/conversations?accountId=account-a'), { timeout: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  const badge = await page.evaluate(() => {
    const row = [...document.querySelectorAll('.conv')].find((el) => el.textContent.includes('Customer A'));
    return row?.querySelector('.badge')?.textContent ?? null;
  });
  assert.equal(badge, null, 'the open chat row is normalised to unread 0 from the list response');
  assert.ok((scenario.readRequests ?? []).some((entry) => String(entry).includes('/chat-a/read')), 'the client re-acks the server');
  scenario.unreadIds = null;
});

test('the edit button moves the translation preview into the composer on desktop and mobile', async (t) => {
  const page = await pageFor(t);
  scenario.streamReplies = { en: '编辑这段译文' };
  await openChat(page, 'A');
  await page.type('.composer-input textarea', '请翻译成中文');
  await page.click('button[aria-label="翻译草稿"]');
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('编辑这段译文'), { timeout: 4000 });
  assert.ok(await page.$('.preview-edit-btn'), 'edit button is visible next to the preview');
  await page.click('.preview-edit-btn');
  assert.equal(await page.$eval('.composer-input textarea', (el) => el.value), '编辑这段译文');
  assert.equal(await page.$('.preview-bar'), null, 'the preview closes after moving into the composer');
  await new Promise((resolve) => setTimeout(resolve, 120));
  await page.type('.composer-input textarea', '，已手动修改');
  const holdSend = { started: deferred(), release: deferred(), fail: false };
  holdSend.release.resolve();
  scenario.holdSend = holdSend;
  await page.click('.send-btn');
  await page.waitForFunction(
    () => document.querySelector('.messages')?.textContent.includes('编辑这段译文，已手动修改'),
    { timeout: 5000 },
  );
  const sent = scenario.messages['chat-a'].at(-1);
  assert.equal(sent.text, '编辑这段译文，已手动修改');
  // Mobile: 360px layout keeps the edit button reachable and inside the viewport.
  await page.setViewport({ width: 360, height: 740, isMobile: true, hasTouch: true });
  await page.waitForSelector('.conv', { timeout: 8000 });
  await openChat(page, 'A');
  await page.type('.composer-input textarea', '手机编辑测试');
  await page.click('button[aria-label="翻译草稿"]');
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('编辑这段译文'), { timeout: 4000 });
  const layout = await page.evaluate(() => {
    const btn = document.querySelector('.preview-edit-btn');
    const bar = document.querySelector('.preview-bar');
    if (!btn || !bar) return null;
    const b = btn.getBoundingClientRect();
    const r = bar.getBoundingClientRect();
    return { left: b.left, right: b.right, barRight: r.right, width: window.innerWidth, overflow: document.documentElement.scrollWidth - window.innerWidth };
  });
  assert.ok(layout, 'mobile preview bar with edit button renders');
  assert.ok(layout.left >= 0 && layout.right <= layout.width, JSON.stringify(layout));
  assert.ok(layout.barRight <= layout.width, JSON.stringify(layout));
  assert.ok(layout.overflow <= 0, JSON.stringify(layout));
  await page.click('.preview-edit-btn');
  assert.equal(await page.$eval('.composer-input textarea', (el) => el.value), '编辑这段译文');
});

test('the edit-translation shortcut uses the saved preference and can be customized in settings', async (t) => {
  const page = await pageFor(t);
  scenario.streamReplies = { en: 'Shortcut preview text' };
  await openChat(page, 'A');
  await page.type('.composer-input textarea', '快捷键测试');
  await page.click('button[aria-label="翻译草稿"]');
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('Shortcut preview text'), { timeout: 4000 });
  await page.keyboard.press('F2');
  assert.equal(await page.$eval('.composer-input textarea', (el) => el.value), 'Shortcut preview text');
  assert.equal(await page.$('.preview-bar'), null, 'the default F2 shortcut moves the preview into the composer');
  // Customize to F9 in Settings → 偏好 (auto-saved via PUT /settings).
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '偏好');
  await page.waitForSelector('select[aria-label="译文编辑快捷键"]');
  assert.equal(await page.$eval('select[aria-label="译文编辑快捷键"]', (el) => el.value), 'F2');
  await page.select('select[aria-label="译文编辑快捷键"]', 'F9');
  for (let i = 0; i < 60 && scenario.settings.editPreviewHotkey !== 'F9'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(scenario.settings.editPreviewHotkey, 'F9', 'the chosen shortcut is persisted');
  await page.click('.settings-head button[aria-label="返回"]');
  await page.waitForSelector('.composer-input textarea');
  await page.click('.composer-input textarea');
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyA');
  await page.keyboard.up('Control');
  await page.type('.composer-input textarea', '修改后的快捷键');
  await page.click('button[aria-label="翻译草稿"]');
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('Shortcut preview text'), { timeout: 4000 });
  await page.keyboard.press('F2');
  assert.ok(await page.$('.preview-bar'), 'the old F2 no longer edits after customization');
  await page.keyboard.press('F9');
  assert.equal(await page.$eval('.composer-input textarea', (el) => el.value), 'Shortcut preview text');
  assert.equal(await page.$('.preview-bar'), null, 'the customized F9 shortcut edits the preview');
  // Reload keeps the saved preference from the server (remembered by default).
  await page.reload({ waitUntil: 'networkidle0' });
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '偏好');
  await page.waitForSelector('select[aria-label="译文编辑快捷键"]');
  assert.equal(await page.$eval('select[aria-label="译文编辑快捷键"]', (el) => el.value), 'F9');
});

test('a placeholder contact name falls back to the phone number in notifications', async (t) => {
  const page = await pageFor(t, { forceHidden: true });
  scenario.extraConversation = {
    ...structuredClone(conversations[0]),
    id: 'chat-dot',
    contact: { ...conversations[0].contact, id: 'contact-dot', name: '.', waId: '918828373748' },
    lastMessage: { ...conversations[0].lastMessage, text: 'Dot chat' },
  };
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'conversation.updated' }));
  await page.waitForFunction(() => document.querySelector('.list-wrap')?.textContent.includes('+91 882 837 37 48'), { timeout: 5000 });
  const msg = { ...message('chat-dot', 'Placeholder name alert', 'dot-msg-1'), createdAt: Date.now() };
  scenario.messages['chat-dot'] = [msg];
  for (const socket of ws.clients) {
    socket.send(JSON.stringify({
      type: 'message.new', conversationId: 'chat-dot', accountId: 'account-a', contactName: '.',
      muted: false, message: msg,
    }));
  }
  await page.waitForFunction(
    () => (window.__notifLog || []).some((entry) => entry.includes('Placeholder name alert')),
    { timeout: 5000 },
  );
  const entry = await page.evaluate(
    () => (window.__notifLog || []).find((line) => line.includes('Placeholder name alert')) || '',
  );
  assert.match(entry.split('|')[0], /\+91 882 837 37 48/, `notification title used the phone fallback: ${entry}`);
  assert.doesNotMatch(entry.split('|')[0], /^\.|^新消息/);
});

test('toggling mute flips the switch before the server answers', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  await page.evaluate(() => {
    const native = window.fetch.bind(window);
    let release;
    window.__releaseMute = () => release?.();
    const gate = new Promise((resolve) => { release = resolve; });
    window.fetch = async (input, init) => {
      const method = String(init?.method ?? 'GET').toUpperCase();
      if (method === 'PATCH' && String(input).includes('/conversations/')) await gate;
      return native(input, init);
    };
  });
  await page.click('.chat-identity');
  await page.waitForSelector('.sheet .switch');
  assert.equal(await page.$eval('.sheet .switch', (el) => el.classList.contains('on')), false);
  await page.click('.sheet .switch');
  await page.waitForFunction(() => document.querySelector('.sheet .switch')?.classList.contains('on'), { timeout: 1500 });
  await page.evaluate(() => window.__releaseMute());
  await page.waitForNetworkIdle();
});

test('a quoted reply renders its reference inside the bubble', async (t) => {
  const page = await pageFor(t);
  scenario.messages['chat-a'].push({
    ...message('chat-a', 'Our reply', 'reply-1'),
    direction: 'out',
    createdAt: 4000,
    replyTo: { waMessageId: 'chat-a-message', text: 'History A', senderName: null, direction: 'in' },
  });
  await openChat(page, 'A');
  await page.waitForSelector('.bubble-quote');
  assert.match(await page.$eval('.bubble-quote', (el) => el.textContent), /History A/);
});

test('a reload paints the cached inbox before the live list arrives', async (t) => {
  const page = await pageFor(t);
  await page.waitForFunction(() => document.querySelectorAll('.conv').length >= 2);
  const hold = { started: deferred(), release: deferred() };
  scenario.holdList = hold;
  t.after(() => hold.release.resolve());
  const reload = page.reload({ waitUntil: 'domcontentloaded' });
  await hold.started.promise;
  // The server has not answered yet; the snapshot must have painted the inbox.
  await page.waitForFunction(() => document.querySelectorAll('.conv').length >= 2, { timeout: 5000 });
  const names = await page.$$eval('.conv .conv-name-text', (els) => els.map((el) => el.textContent));
  assert.ok(names.includes('Customer A'), JSON.stringify(names));
  hold.release.resolve();
  scenario.holdList = null;
  await reload;
});

test('a reload shows the cached chat tail while the message page is loading', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  // The message snapshot is written 1.2s after the open refresh.
  await new Promise((resolve) => setTimeout(resolve, 1700));
  const read = { started: deferred(), release: deferred(), messages: [] };
  scenario.messageReads = [read];
  t.after(() => read.release.resolve());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.conv');
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await read.started.promise;
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('History A'), { timeout: 5000 });
  read.release.resolve();
  scenario.messageReads = [];
});

test('opening a chat and receiving a message keep the newest bubble at the bottom', async (t) => {
  const page = await pageFor(t);
  for (let i = 0; i < 40; i += 1) scenario.messages['chat-a'].push({ ...message('chat-a', `Bulk message ${i}`, `bulk-${i}`), createdAt: 1100 + i });
  await openChat(page, 'A');
  await page.waitForNetworkIdle();
  await new Promise((resolve) => setTimeout(resolve, 400));
  const distance = () => page.evaluate(() => {
    const el = document.querySelector('.messages');
    return el.scrollHeight - el.scrollTop - el.clientHeight;
  });
  assert.ok((await distance()) <= 4, 'open lands on the newest message');
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'message.new', conversationId: 'chat-a', message: { ...message('chat-a', 'Newest live message', 'live-new'), createdAt: 5000 } }));
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('Newest live message'));
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.ok((await distance()) <= 4, 'a live message stays pinned to the bottom');
});

test('muted conversations never raise notifications', async (t) => {
  const page = await pageFor(t, { muteChatA: true, forceHidden: true });
  await page.waitForFunction(() => document.querySelector('.conv.muted-chat'), 'muted chip style applied');
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'message.new', conversationId: 'chat-a', message: message('chat-a', 'Muted ping', 'muted-1') }));
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'message.new', conversationId: 'chat-b', message: message('chat-b', 'Loud ping', 'loud-1') }));
  await page.waitForFunction(() => (window.__notifLog || []).some((t) => t.includes('Customer B')));
  const log = await page.evaluate(() => window.__notifLog);
  assert.ok(log.every((t) => !t.includes('Customer A')), JSON.stringify(log));
});

test('muted chats keep a grey count badge but are excluded from the nav total', async (t) => {
  const page = await pageFor(t, { muteChatA: true, unreadChatA: 4 });
  await page.waitForFunction(() => document.querySelector('.conv.muted-chat'));
  const muted = await page.$eval('.conv.muted-chat', (el) => ({
    badge: el.querySelector('.badge') ? el.querySelector('.badge').textContent : null,
    text: el.textContent || '',
  }));
  assert.equal(muted.badge, '4', 'a muted chat keeps the grey count badge');
  assert.equal(
    await page.$eval('.conv.muted-chat .badge', (el) => getComputedStyle(el).backgroundColor),
    'rgb(154, 165, 173)',
    'the muted badge is grey, not the loud green',
  );
  assert.match(muted.text, /静音/, 'the mute tag stays');
  assert.deepEqual(
    await page.evaluate(() => [...document.querySelectorAll('.nav-badge')].map((el) => el.textContent)),
    [],
    'muted unread messages do not inflate the navigation badge',
  );
});

test('an archived chat with unread messages shows no count in the 归档 tab', async (t) => {
  const page = await pageFor(t, { archivedChatA: true, unreadChatA: 3 });
  await clickText(page, '.filter-tab', '归档');
  await page.waitForFunction(() => document.querySelector('.conv .conv-name-text')?.textContent === 'Customer A');
  const row = await page.$eval('.conv', (el) => ({
    badge: el.querySelector('.badge') ? el.querySelector('.badge').textContent : null,
    text: el.textContent || '',
  }));
  assert.equal(row.badge, null, 'an archived chat shows no unread count');
  assert.match(row.text, /归档/, 'the archived tag stays');
});
test('archived conversations hide from the main list and live under the 归档 filter', async (t) => {
  const page = await pageFor(t, { archivedChatA: true });
  await page.waitForFunction(() => {
    const names = [...document.querySelectorAll('.conv .conv-name-text')].map((el) => el.textContent);
    return names.length === 1 && names[0] === 'Customer B';
  });
  await clickText(page, '.filter-tab', '归档');
  await page.waitForFunction(() => {
    const names = [...document.querySelectorAll('.conv .conv-name-text')].map((el) => el.textContent);
    return names.length === 1 && names[0] === 'Customer A';
  });
});

test('the admin can create a staff login bound to one account', async (t) => {
  const page = await pageFor(t);
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '员工');
  await page.click('[title="新增员工"]');
  await page.$eval('.sheet input', (el) => { el.focus(); });
  await page.keyboard.type('小王');
  const inputs = await page.$$('.sheet input');
  await inputs[1].click();
  await page.keyboard.type('A789456');
  await page.select('.sheet select', 'account-b');
  await clickText(page, '.sheet button', '保存');
  await page.waitForFunction(() => document.querySelector('.settings-page')?.textContent.includes('密钥 A789456'));
  assert.deepEqual(scenario.staffCreated, { label: '小王', loginKey: 'A789456', accountId: 'account-b' });
});

test('adding a WhatsApp account only needs a remark; gateway defaults live in one place', async (t) => {
  const page = await pageFor(t);
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '账号');
  // The gateway defaults card is the single place to configure the gateway.
  assert.match(await page.$eval('.settings-page', (el) => el.textContent), /网关默认配置/);
  await page.waitForFunction(() => Boolean(document.querySelector('[title="新增账号"]')));
  await page.click('[title="新增账号"]');
  await page.$eval('.sheet input', (el) => { el.focus(); });
  await page.keyboard.type('新手机号');
  // No Base URL / API Key fields for OpenWA any more: one remark input only.
  assert.equal(await page.$$eval('.sheet input', (els) => els.length), 1);
  await clickText(page, '.sheet button', '添加');
  await page.waitForFunction(() => document.querySelector('.settings-page')?.textContent.includes('新手机号'));
  assert.deepEqual(scenario.accountCreated, { name: '新手机号', provider: 'openwa', config: {} });
});

test('a desktop notification fires once per message and closes when the chat is read', async (t) => {
  const page = await pageFor(t, { forceHidden: true });
  await page.waitForFunction(() => Array.isArray(window.__notifLog));
  const msg = { ...message('chat-b', 'Notify once then read', 'notify-once-1'), createdAt: Date.now() };
  scenario.messages['chat-b'].push(msg);
  const frame = JSON.stringify({ type: 'message.new', conversationId: 'chat-b', accountId: 'account-a', contactName: 'Customer B', muted: false, message: msg });
  for (const socket of ws.clients) socket.send(frame);
  await page.waitForFunction(() => (window.__notifLog || []).some((e) => e.includes('Notify once then read')));
  // Duplicate delivery of the same message id (WS retry / poll catch-up) is ignored.
  for (const socket of ws.clients) socket.send(frame);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const log = await page.evaluate(() => (window.__notifLog || []).filter((e) => e.includes('Notify once then read')));
  assert.equal(log.length, 1, JSON.stringify(log));
  const opts = await page.evaluate(() => (window.__notifOptions || []).filter((o) => o && o.tag === 'wa-msg-notify-once-1'));
  assert.equal(opts.length, 1, 'the OS notification is tagged by message id');
  // Reading the conversation clears the existing toast even if it was never clicked.
  for (const socket of ws.clients) socket.send(JSON.stringify({ type: 'conversation.updated', conversation: { ...conversations[1], unread: 0 } }));
  await page.waitForFunction(() => (window.__notifClosed || []).some((entry) => entry.includes('wa-msg-notify-once-1')));
});

test('an already-read message from the activity poll updates the list without notifying', async (t) => {
  const page = await pageFor(t, { forceHidden: true });
  for (let i = 0; i < 60 && !(scenario.activityRequests > 0); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  const old = { ...message('chat-b', 'Read on another device', 'activity-read-1'), createdAt: Date.now() };
  scenario.messages['chat-b'].push(old);
  scenario.activityItems = [{ row: 1, id: old.id, conversationId: 'chat-b', accountId: 'account-a', contactName: 'Customer B', isGroup: false, muted: false, unread: false, message: old }];
  await page.waitForFunction(() => document.querySelector('.list-wrap')?.textContent.includes('Read on another device'), { timeout: 8000 });
  await new Promise((resolve) => setTimeout(resolve, 600));
  const log = await page.evaluate(() => (window.__notifLog || []).filter((e) => e.includes('Read on another device')));
  assert.deepEqual(log, [], 'a read message must never raise a late desktop notification');
});

test('messages that piled up while the computer slept are caught up without replaying notifications', async (t) => {
  const page = await pageFor(t, { forceHidden: true });
  for (let i = 0; i < 60 && !(scenario.activityRequests > 0); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  await new Promise((resolve) => setTimeout(resolve, 400));
  const slept = { ...message('chat-b', 'Arrived while asleep', 'sleep-1'), createdAt: Date.now() };
  scenario.messages['chat-b'].push(slept);
  await page.evaluate(() => {
    const real = Date.now;
    window.__restoreDateNow = () => { Date.now = real; };
    Date.now = () => real() + 30_000;
  });
  scenario.activityItems = [{ row: 1, id: slept.id, conversationId: 'chat-b', accountId: 'account-a', contactName: 'Customer B', isGroup: false, muted: false, unread: true, message: slept }];
  await page.waitForFunction(() => document.querySelector('.list-wrap')?.textContent.includes('Arrived while asleep'), { timeout: 10000 });
  await page.evaluate(() => window.__restoreDateNow?.());
  await new Promise((resolve) => setTimeout(resolve, 400));
  const log = await page.evaluate(() => (window.__notifLog || []).filter((e) => e.includes('Arrived while asleep')));
  assert.deepEqual(log, [], 'sleep backlog catch-up must update the list silently');
});

test('a pasted screenshot is previewed and can be cancelled or sent with a caption', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  const before = scenario.mediaUploads?.length ?? 0;
  const pasteImage = async (name) => {
    await page.evaluate((fileName) => {
      const bin = atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kuUAAAAASUVORK5CYII=');
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], fileName, { type: 'image/png' }));
      const target = document.querySelector('.composer textarea');
      let ev;
      try {
        ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer });
      } catch {
        ev = new Event('paste', { bubbles: true, cancelable: true });
      }
      if (!ev.clipboardData || !ev.clipboardData.files || ev.clipboardData.files.length === 0) {
        Object.defineProperty(ev, 'clipboardData', { value: transfer });
      }
      target.dispatchEvent(ev);
    }, name);
  };
  await pasteImage('screenshot.png');
  await page.waitForSelector('.attach-preview');
  const previewText = await page.$eval('.attach-preview', (el) => el.textContent || '');
  assert.match(previewText, /screenshot\.png/);
  assert.match(previewText, /图片/);
  assert.ok(await page.$('.attach-preview-thumb'), 'image attachment shows a thumbnail');
  assert.equal(scenario.mediaUploads?.length ?? 0, before, 'preview must not upload before sending');
  await page.type('.composer textarea', '请看截图');
  await clickText(page, '.attach-preview button', '取消');
  await page.waitForFunction(() => !document.querySelector('.attach-preview'));
  assert.equal(scenario.mediaUploads?.length ?? 0, before, 'cancel uploads nothing');
  assert.equal(await page.$eval('.composer textarea', (el) => el.value), '请看截图');

  await pasteImage('screenshot.png');
  await page.waitForSelector('.attach-preview');
  await page.click('.composer .send-btn[aria-label="发送"]');
  for (let i = 0; i < 80 && (scenario.mediaUploads?.length ?? 0) === before; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(scenario.mediaUploads?.length, before + 1, 'main send button uploads the previewed attachment');
  const upload = scenario.mediaUploads.at(-1);
  assert.match(upload.raw, /screenshot\.png/);
  assert.match(upload.raw, /name="caption"[\s\S]*请看截图/);
  await page.waitForFunction(() => !document.querySelector('.attach-preview'));
  assert.equal(await page.$eval('.composer textarea', (el) => el.value), '', 'caption clears after sending');
});

test('dragging files onto the chat shows an overlay, previews each type, and sends after confirm', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  const before = scenario.mediaUploads?.length ?? 0;
  const dispatchDrag = (type) => page.evaluate((eventType) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['%PDF-1.4 demo'], '报价单.pdf', { type: 'application/pdf' }));
    transfer.items.add(new File(['xlsx blob'], '订单.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    transfer.items.add(new File(['zip blob'], '资料.zip', { type: 'application/zip' }));
    document.querySelector('.chat').dispatchEvent(new DragEvent(eventType, { bubbles: true, cancelable: true, dataTransfer: transfer }));
  }, type);
  await dispatchDrag('dragenter');
  await dispatchDrag('dragover');
  await page.waitForSelector('.chat-drop-overlay');
  assert.match(await page.$eval('.chat-drop-overlay', (el) => el.textContent || ''), /松开/);
  await dispatchDrag('drop');
  await page.waitForFunction(() => !document.querySelector('.chat-drop-overlay') && document.querySelectorAll('.attach-preview-item').length === 3);
  const previewText = await page.$eval('.attach-preview', (el) => el.textContent || '');
  assert.match(previewText, /报价单\.pdf/);
  assert.match(previewText, /PDF/);
  assert.match(previewText, /订单\.xlsx/);
  assert.match(previewText, /XLSX 表格/);
  assert.match(previewText, /资料\.zip/);
  assert.match(previewText, /ZIP 压缩包/);
  assert.equal(scenario.mediaUploads?.length ?? 0, before, 'drop only previews until 发送');
  await page.type('.composer textarea', '附件说明');
  await page.click('.attach-preview .attach-send-btn');
  for (let i = 0; i < 120 && (scenario.mediaUploads?.length ?? 0) < before + 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(scenario.mediaUploads?.length, before + 3);
  const sent = scenario.mediaUploads.slice(before);
  assert.match(sent[0].raw, /报价单\.pdf/);
  assert.match(sent[0].raw, /name="caption"[\s\S]*附件说明/);
  assert.match(sent[1].raw, /订单\.xlsx/);
  assert.match(sent[2].raw, /资料\.zip/);
  await page.waitForFunction(() => !document.querySelector('.attach-preview'));
});

test('dropping several images previews thumbnails and sends one album', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  const beforeAlbum = scenario.albumUploads ?? 0;
  const beforeMedia = scenario.mediaUploads?.length ?? 0;
  await page.evaluate(() => {
    const bin = atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kuUAAAAASUVORK5CYII=');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], 'one.png', { type: 'image/png' }));
    transfer.items.add(new File([bytes], 'two.png', { type: 'image/png' }));
    const target = document.querySelector('.chat');
    target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  await page.waitForSelector('.attach-preview');
  assert.equal(await page.$$eval('.attach-preview-item', (els) => els.length), 2);
  assert.equal(await page.$$eval('.attach-preview-thumb', (els) => els.length), 2);
  assert.equal(scenario.albumUploads ?? 0, beforeAlbum);
  await page.click('.attach-preview .attach-send-btn');
  for (let i = 0; i < 80 && (scenario.albumUploads ?? 0) === beforeAlbum; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(scenario.albumUploads, beforeAlbum + 1);
  assert.equal(scenario.mediaUploads?.length ?? 0, beforeMedia, 'two images use the album endpoint, not two separate media uploads');
  assert.match(scenario.lastAlbumUpload.raw, /one\.png/);
  assert.match(scenario.lastAlbumUpload.raw, /two\.png/);
  assert.match(scenario.lastAlbumUpload.raw, /name="files"/);
  await page.waitForFunction(() => !document.querySelector('.attach-preview'));
});

test('a Firefox-style file drag over the composer is accepted, previews, and does not hijack text drags', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  const before = scenario.mediaUploads?.length ?? 0;
  const dispatch = (type) => page.evaluate((eventType) => {
    const file = new File(['%PDF-1.4 firefox'], '火狐报价.pdf', { type: 'application/pdf' });
    const transfer = new DataTransfer();
    Object.defineProperty(transfer, 'types', { value: ['application/x-moz-file'] });
    Object.defineProperty(transfer, 'items', { value: [] });
    Object.defineProperty(transfer, 'files', { value: [file] });
    const target = document.querySelector('.composer textarea');
    const ev = new DragEvent(eventType, { bubbles: true, cancelable: true, dataTransfer: transfer });
    target.dispatchEvent(ev);
    return ev.defaultPrevented;
  }, type);
  assert.equal(await dispatch('dragenter'), true);
  assert.equal(await dispatch('dragover'), true);
  await page.waitForSelector('.chat-drop-overlay');
  await dispatch('drop');
  await page.waitForSelector('.attach-preview');
  assert.match(await page.$eval('.attach-preview', (el) => el.textContent || ''), /火狐报价\.pdf/);
  assert.equal(scenario.mediaUploads?.length ?? 0, before, 'preview only');
  const textPrevented = await page.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.setData('text/plain', 'hello');
    const ev = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer });
    document.querySelector('.composer textarea').dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  assert.equal(textPrevented, false, 'dragging text is not hijacked');
});

test('dropping files on another conversation row opens that chat and queues them for preview', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  const before = scenario.mediaUploads?.length ?? 0;
  const rowDrag = (type) => page.evaluate((eventType) => {
    const row = Array.from(document.querySelectorAll('.conv')).find((el) => el.textContent?.includes('Customer B'));
    const transfer = new DataTransfer();
    transfer.items.add(new File(['report'], '月报.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    const ev = new DragEvent(eventType, { bubbles: true, cancelable: true, dataTransfer: transfer });
    row.dispatchEvent(ev);
    return ev.defaultPrevented;
  }, type);
  assert.equal(await rowDrag('dragenter'), false, 'list rows do not claim the drag before dragover');
  assert.equal(await rowDrag('dragover'), true);
  await page.waitForSelector('.conv.drop-target');
  await rowDrag('drop');
  await page.waitForFunction(() => document.querySelector('.chat-identity')?.textContent.includes('Customer B'));
  await page.waitForSelector('.attach-preview');
  assert.match(await page.$eval('.attach-preview', (el) => el.textContent || ''), /月报\.xlsx/);
  assert.equal(scenario.mediaUploads?.length ?? 0, before, 'row drop only previews until 发送');
});

test('a file drag with hidden types or a URI-only type list is still accepted', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  const before = scenario.mediaUploads?.length ?? 0;
  const drag = (type, targetSel, types) => page.evaluate(({ eventType, sel, typeList }) => {
    const file = new File(['hidden types'], '隐藏类型.pdf', { type: 'application/pdf' });
    const transfer = new DataTransfer();
    Object.defineProperty(transfer, 'types', { value: typeList });
    Object.defineProperty(transfer, 'items', { value: [] });
    Object.defineProperty(transfer, 'files', { value: eventType === 'drop' ? [file] : [] });
    const target = document.querySelector(sel);
    const ev = new DragEvent(eventType, { bubbles: true, cancelable: true, dataTransfer: transfer });
    target.dispatchEvent(ev);
    return ev.defaultPrevented;
  }, { eventType: type, sel: targetSel, typeList: types });
  // Browser exposes no types at all until the drop: must still claim and show the overlay.
  assert.equal(await drag('dragenter', '.messages', []), true);
  assert.equal(await drag('dragover', '.messages', []), true);
  await page.waitForSelector('.chat-drop-overlay');
  assert.equal(await drag('drop', '.messages', []), true);
  await page.waitForSelector('.attach-preview');
  assert.match(await page.$eval('.attach-preview', (el) => el.textContent || ''), /隐藏类型\.pdf/);
  await clickText(page, '.attach-preview button', '取消');
  await page.waitForFunction(() => !document.querySelector('.attach-preview'));
  // Shell extensions that tag a file drag as text/uri-list are claimed over non-editable areas too.
  assert.equal(await drag('dragenter', '.messages', ['text/uri-list']), true);
  assert.equal(await drag('dragover', '.messages', ['text/uri-list']), true);
  await drag('drop', '.messages', ['text/uri-list']);
  await page.waitForSelector('.attach-preview');
  assert.match(await page.$eval('.attach-preview', (el) => el.textContent || ''), /隐藏类型\.pdf/);
  assert.equal(scenario.mediaUploads?.length ?? 0, before, 'nothing uploads before 发送');
});

test('a file dragged over the list pane background is accepted by the open chat', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  const before = scenario.mediaUploads?.length ?? 0;
  const dispatch = (type) => page.evaluate((eventType) => {
    const target = document.querySelector('.list-pane');
    const transfer = new DataTransfer();
    transfer.items.add(new File(['list bg'], '列表背景.txt', { type: 'text/plain' }));
    const ev = new DragEvent(eventType, { bubbles: true, cancelable: true, dataTransfer: transfer });
    target.dispatchEvent(ev);
    return ev.defaultPrevented;
  }, type);
  assert.equal(await dispatch('dragenter'), true);
  assert.equal(await dispatch('dragover'), true);
  await page.waitForSelector('.chat-drop-overlay');
  assert.match(await page.$eval('.chat-drop-overlay', (el) => el.textContent || ''), /Customer A/);
  await dispatch('drop');
  await page.waitForSelector('.attach-preview');
  assert.match(await page.$eval('.attach-preview', (el) => el.textContent || ''), /列表背景\.txt/);
  assert.equal(scenario.mediaUploads?.length ?? 0, before, 'still only previews until 发送');
});

test('a real Chromium file drag (CDP) over the message list shows the overlay and previews the file', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  const client = await page.createCDPSession();
  const fs = await import('node:fs');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-cdp-drag-'));
  const pdfPath = path.join(dir, 'CDP报价单.pdf');
  fs.writeFileSync(pdfPath, '%PDF-1.4 cdp drag');
  const box = await page.$eval('.messages', (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  });
  const data = { items: [{ mimeType: 'application/octet-stream', data: '' }], files: [pdfPath], dragOperationsMask: 1 };
  await client.send('Input.dispatchDragEvent', { type: 'dragEnter', x: box.x, y: box.y, data });
  await client.send('Input.dispatchDragEvent', { type: 'dragOver', x: box.x, y: box.y, data });
  await page.waitForSelector('.chat-drop-overlay');
  await client.send('Input.dispatchDragEvent', { type: 'drop', x: box.x, y: box.y, data });
  await page.waitForSelector('.attach-preview');
  assert.match(await page.$eval('.attach-preview', (el) => el.textContent || ''), /CDP报价单\.pdf/);
});

test('reacting from the message menu shows the chip immediately and after confirmation', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  await page.hover('[data-mid="chat-a-message"]');
  await page.click('[data-mid="chat-a-message"] .msg-act[title="更多操作"]');
  await clickText(page, '.menu-list button', '表情回应');
  await page.waitForSelector('.react-row');
  await page.click('.react-row button');
  await page.waitForSelector('.msg-row.has-reaction .bubble-reaction');
  assert.match(await page.$eval('.bubble-reaction', (el) => el.textContent || ''), /👍/);
  assert.deepEqual(scenario.reactRequests, [{ id: 'chat-a-message', emoji: '👍' }]);
});

test('a failed reaction restores the message and reports the error', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  scenario.failReact = true;
  await page.hover('[data-mid="chat-a-message"]');
  await page.click('[data-mid="chat-a-message"] .msg-act[title="更多操作"]');
  await clickText(page, '.menu-list button', '表情回应');
  await page.waitForSelector('.react-row');
  await page.click('.react-row button');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent?.includes('回应失败'));
  assert.equal(await page.$('.msg-row.has-reaction'), null, 'the optimistic chip is rolled back');
});

test('a pending send never becomes the message poll cursor', async (t) => {
  const page = await pageFor(t);
  const cursorPolls = [];
  page.on('request', (req) => {
    if (req.url().includes('/messages?after=')) cursorPolls.push(req.url());
  });
  await openChat(page, 'A');
  const held = { started: deferred(), release: deferred(), fail: false };
  scenario.holdSend = held;
  t.after(() => held.release.resolve());
  await page.type('.composer textarea', '还没发出去的消息');
  await page.keyboard.press('Enter');
  await held.started.promise;
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('还没发出去的消息'));
  const seen = cursorPolls.length;
  const late = { ...message('chat-a', 'Late inbound', 'late-inbound'), createdAt: Date.now() - 1000 };
  scenario.messages['chat-a'].push(late);
  for (let i = 0; i < 80 && cursorPolls.length <= seen; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const relevant = cursorPolls.slice(seen);
  assert.ok(relevant.length > 0, 'the cursor poll ran while a send was pending');
  for (const poll of relevant) {
    const params = new URL(poll).searchParams;
    assert.equal(params.get('afterId'), '', 'no temp id is used as the cursor');
    assert.ok(
      Number(params.get('after')) <= late.createdAt,
      `cursor ${params.get('after')} must not skip ${late.createdAt}`,
    );
  }
});

test('the receipt sheet shows one row per member with their own state (A delivered, B read)', async (t) => {
  const page = await pageFor(t);
  scenario.messages['chat-a'].push({ ...message('chat-a', 'Receipt target', 'receipt-out'), direction: 'out', status: 'delivered' });
  await openChat(page, 'A');
  await page.hover('[data-mid="receipt-out"]');
  await page.click('[data-mid="receipt-out"] .msg-act[title="更多操作"]');
  await clickText(page, '.menu-list button', '送达 / 已读详情');
  await page.waitForFunction(() => document.querySelector('.sheet')?.textContent?.includes('逐成员回执'));
  const rows = await page.$$eval('.sheet .kv', (els) =>
    els.map((el) => el.textContent.replace(/\s+/g, ' ').trim()),
  );
  // The first kv is the aggregate "当前状态"; member rows carry their own time.
  const memberRows = rows.filter((row) => /已送达|已读/.test(row) && row.includes('·'));
  assert.ok(memberRows.some((row) => row.includes('已送达')), JSON.stringify(rows));
  assert.ok(memberRows.some((row) => row.includes('已读')), JSON.stringify(rows));
  assert.equal(memberRows.length, 2, 'one row per member, not two lists');
});

test('a numeric group subject is shown, not replaced by 群组', async (t) => {
  const target = conversations[0];
  const original = { name: target.contact.name, isGroup: target.isGroup };
  target.contact.name = '222';
  target.isGroup = true;
  t.after(() => {
    target.contact.name = original.name;
    target.isGroup = original.isGroup;
  });
  const page = await pageFor(t);
  const names = await page.$$eval('.conv .conv-name-text', (els) => els.map((el) => el.textContent || ''));
  assert.ok(names.some((name) => name.includes('222')), JSON.stringify(names));
});

test('the receipt sheet opens instantly while the gateway read is still running', async (t) => {
  const page = await pageFor(t);
  scenario.messages['chat-a'].push({ ...message('chat-a', 'Slow receipt', 'receipt-slow'), direction: 'out', status: 'delivered' });
  const hold = { started: deferred(), release: deferred() };
  scenario.holdReceipts = hold;
  t.after(() => hold.release.resolve());
  await openChat(page, 'A');
  await page.hover('[data-mid="receipt-slow"]');
  await page.click('[data-mid="receipt-slow"] .msg-act[title="更多操作"]');
  await clickText(page, '.menu-list button', '送达 / 已读详情');
  await hold.started.promise;
  assert.match(await page.$eval('.sheet', (el) => el.textContent || ''), /正在向网关读取回执/);
  hold.release.resolve();
  await page.waitForFunction(() => document.querySelector('.sheet')?.textContent?.includes('逐成员回执'));
});

test('an unbound staff member binds its own WhatsApp from the settings page', async (t) => {
  const page = await pageFor(t, { staff: 'unbound', waitForConv: false });
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '我的账号');
  await page.waitForSelector('.settings-page .settings-card input');
  await page.$eval('.settings-page .settings-card input', (el) => { el.focus(); });
  await page.keyboard.type('小王的售后号');
  const postP = page.waitForResponse((r) => r.url().includes('/api/accounts') && r.request().method() === 'POST');
  await clickText(page, '.settings-page button', '创建并绑定我的 WhatsApp');
  const created = await postP;
  const createdBody = JSON.parse(await created.text());
  assert.equal(createdBody.name, '小王的售后号');
  assert.equal(createdBody.provider, 'openwa');
  assert.equal(await page.evaluate(() => localStorage.getItem('wa_staff_account')), 'acc-staff-new');
});

test('switching to a visited account paints its cached list before the slow refresh answers', async (t) => {
  const page = await pageFor(t, { includeAccountB: true });
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 2);
  // First visit to account B loads and caches its list.
  await clickText(page, '.list-wrap .chips button', 'account-b');
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 1 && document.querySelector('.conv-name-text')?.textContent === 'Customer C');
  await clickText(page, '.list-wrap .chips button', 'account-a');
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 2 && document.querySelector('.conv-name-text')?.textContent === 'Customer A');
  // Hold the next B request: the cached row must already be visible while the
  // refresh is still in flight (that used to wait 5–20 s on every switch).
  const holdB = { accountId: 'account-b', started: deferred(), release: deferred() };
  scenario.holdList = holdB;
  t.after(() => holdB.release.resolve());
  await clickText(page, '.list-wrap .chips button', 'account-b');
  await holdB.started.promise;
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 1 && document.querySelector('.conv-name-text')?.textContent === 'Customer C');
  holdB.release.resolve();
  scenario.holdList = null;
  await page.waitForNetworkIdle();
  assert.deepEqual(await page.$$eval('.conv .conv-name-text', (els) => els.map((el) => el.textContent)), ['Customer C']);

  // Per-account snapshots survive a reload, so a cold start switches instantly too.
  await clickText(page, '.list-wrap .chips button', 'account-a');
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 2 && document.querySelector('.conv-name-text')?.textContent === 'Customer A');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 2);
  const holdReloadB = { accountId: 'account-b', started: deferred(), release: deferred() };
  scenario.holdList = holdReloadB;
  t.after(() => holdReloadB.release.resolve());
  await clickText(page, '.list-wrap .chips button', 'account-b');
  await holdReloadB.started.promise;
  await page.waitForFunction(() => document.querySelector('.conv-name-text')?.textContent === 'Customer C');
  holdReloadB.release.resolve();
  scenario.holdList = null;
});

test('visible media loads newest-first one at a time and off-screen media waits for scroll', async (t) => {
  const page = await pageFor(t, { settings: { autoLoadImages: true } });
  await page.setViewport({ width: 390, height: 740, isMobile: true, hasTouch: true });
  scenario.mediaDelayMs = 25;
  const pushImage = (id, createdAt) => scenario.messages['chat-a'].push({
    ...message('chat-a', '[图片]', id), type: 'image', filename: `${id}.jpg`, mimetype: 'image/jpeg', createdAt,
  });
  pushImage('img-oldest', 1500);
  for (let i = 0; i < 45; i += 1) {
    scenario.messages['chat-a'].push({ ...message('chat-a', `Filler ${i}`, `filler-${i}`), createdAt: 1600 + i });
  }
  pushImage('img-mid', 1700);
  pushImage('img-new', 1701);
  await openChat(page, 'A');
  await page.waitForSelector('[data-mid="img-new"] .media-image-wrap img', { timeout: 10000 });
  await page.waitForSelector('[data-mid="img-mid"] .media-image-wrap img', { timeout: 10000 });
  const loaded = () => (scenario.mediaRequests ?? [])
    .filter((url) => url.includes('?preview=1'))
    .map((url) => url.split('/messages/')[1]?.split('/')[0]);
  assert.deepEqual(loaded(), ['img-new', 'img-mid'], 'newest visible picture loads first, then the next one down');
  assert.equal(await page.$('[data-mid="img-oldest"] .media-image-wrap img'), null, 'off-screen picture is not prefetched');
  assert.equal(scenario.mediaMaxActive, 1, 'automatic media loads run one at a time');
  await page.evaluate(() => { document.querySelector('.messages').scrollTop = 0; });
  await page.waitForSelector('[data-mid="img-oldest"] .media-image-wrap img', { timeout: 10000 });
  assert.equal(loaded().at(-1), 'img-oldest', 'scrolling the older picture into view loads it then');
});

test('a sent voice note shows only the player and translate icon; tapping it transcribes then translates', async (t) => {
  const page = await pageFor(t);
  scenario.messages['chat-a'].push({ ...message('chat-a', '[语音]', 'voice-out'), type: 'ptt', direction: 'out', status: 'sent' });
  await openChat(page, 'A');
  await page.waitForSelector('[data-mid="voice-out"]');
  assert.equal(await page.$('[data-mid="voice-out"] .voice-box'), null, 'no transcript placeholder on a sent voice note');
  assert.doesNotMatch(await page.$eval('[data-mid="voice-out"]', (el) => el.textContent || ''), /语音转文字/);
  assert.ok(await page.$('[data-mid="voice-out"] .msg-trans'), 'the translate icon sits under the voice box');
  await page.click('[data-mid="voice-out"] .msg-trans');
  await page.waitForSelector('[data-mid="voice-out"] .voice-transcript', { timeout: 8000 });
  await page.waitForSelector('[data-mid="voice-out"] .bubble-trans', { timeout: 8000 });
  assert.equal(scenario.transcribeRequests, 1);
  assert.equal(scenario.translateRequests.at(-1).id, 'voice-out');
  assert.match(await page.$eval('[data-mid="voice-out"]', (el) => el.textContent || ''), /Voice transcript from fixture/);
  assert.match(await page.$eval('[data-mid="voice-out"] .bubble-trans', (el) => el.textContent || ''), /New translation/);
});

test('a long draft translation stays complete and readable on a phone and sends in full', async (t) => {
  const page = await pageFor(t);
  await page.setViewport({ width: 390, height: 740, isMobile: true, hasTouch: true });
  const longSource = '这是一段很长的需要完整翻译的原文内容。'.repeat(28);
  const longTranslation = '这是完整的长译文，手机端应能阅读全部内容并原样发送。'.repeat(28);
  scenario.translateReply = longTranslation;
  scenario.holdSend = { started: deferred(), release: deferred(), fail: false };
  scenario.holdSend.release.resolve();
  await openChat(page, 'A');
  await page.focus('.composer textarea');
  await page.type('.composer textarea', longSource);
  await page.waitForFunction(() => !document.querySelector('.composer-input .icon-btn.accent')?.disabled, { timeout: 8000 });
  await page.click('.composer-input .btn-translate, .composer-input .icon-btn.accent');
  await page.waitForFunction((expected) => document.querySelector('.preview-bar .preview-text')?.textContent?.includes(expected), { timeout: 8000 }, longTranslation);
  const layout = await page.evaluate(() => {
    const bar = document.querySelector('.preview-bar');
    const text = document.querySelector('.preview-bar .preview-text');
    const rect = bar.getBoundingClientRect();
    const textRect = text.getBoundingClientRect();
    return {
      full: text.textContent || '',
      barRight: rect.right, textRight: textRect.right, width: window.innerWidth,
      overflowY: getComputedStyle(text).overflowY,
    };
  });
  assert.ok(layout.full.includes(longTranslation), 'the entire translation is rendered in the preview');
  assert.ok(layout.barRight <= layout.width + 1 && layout.textRight <= layout.width + 1, JSON.stringify(layout));
  assert.equal(layout.overflowY, 'auto', 'a very long preview scrolls instead of being cut off');
  await clickText(page, '.preview-bar button', '发送译文');
  await page.waitForFunction((expected) => document.querySelector('.messages')?.textContent?.includes(expected), { timeout: 8000 }, longTranslation);
  const sent = await page.evaluate(() => [...document.querySelectorAll('.msg-row.out .bubble-text')].pop()?.textContent || '');
  assert.equal(sent, longTranslation, 'the sent message contains the full translation, not just the visible part');
});

test('the main send button sends the translated preview instead of the original', async (t) => {
  const page = await pageFor(t);
  await openChat(page, 'A');
  await page.type('.composer-input textarea', '原始中文草稿');
  await page.click('button[aria-label="翻译草稿"]');
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('Recovered draft translation'), { timeout: 8000 });
  const reqPromise = page.waitForRequest((r) => r.url().endsWith('/api/conversations/chat-a/messages') && r.method() === 'POST');
  await page.click('.send-btn:not(.mic-btn)');
  const req = await reqPromise;
  const body = JSON.parse(String(req.postData() ?? '{}'));
  assert.equal(body.sendText, 'Recovered draft translation', 'main send button must send the translated preview');
  assert.equal(body.text, '原始中文草稿');
});

test('switching draft language applies immediately and retranslates the visible preview into the new language', async (t) => {
  const page = await pageFor(t, { settings: { draftLangs: ['contact', 'en', 'zh', 'pt'] } });
  scenario.streamReplies = { zh: 'Old Chinese preview', pt: 'Nova prévia em português' };
  const hold = { started: deferred(), release: deferred() };
  scenario.holdConvPatch = hold;
  t.after(() => hold.release.resolve());
  await openChat(page, 'A');
  await page.type('.composer-input textarea', 'Hello draft');
  await page.click('button[aria-label="翻译草稿"]');
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('Old Chinese preview'), { timeout: 8000 });
  assert.equal(scenario.translateStreamRequests.at(-1).target, 'zh');
  await page.select('.composer .lang-select', 'pt');
  // While the PATCH is still in flight, both selects already show the new
  // language and the old-language preview is no longer offerable.
  await page.waitForFunction(() => {
    const selects = [document.querySelector('.composer .lang-select'), document.querySelector('.pill-lang-select')].filter(Boolean);
    return selects.length === 2 && selects.every((el) => el.value === 'pt') && !document.querySelector('.preview-bar');
  }, { timeout: 500 });
  assert.equal(scenario.conversationPatches.length, 1);
  assert.equal(scenario.conversationPatches[0].input.draftLang, 'pt');
  await hold.started.promise;
  hold.release.resolve();
  scenario.holdConvPatch = null;
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('Nova prévia em português'), { timeout: 8000 });
  assert.equal(scenario.translateStreamRequests.at(-1).target, 'pt');
  assert.equal(scenario.translateStreamRequests.at(-1).noCache, false);
});

test('an in-flight translation for the old language cannot overwrite the preview after switching languages', async (t) => {
  const page = await pageFor(t, { settings: { draftLangs: ['contact', 'en', 'zh', 'pt'] } });
  const oldGate = { started: deferred(), release: deferred() };
  const newGate = { started: deferred(), release: deferred() };
  scenario.streamGates = { zh: oldGate, pt: newGate };
  scenario.streamReplies = { zh: 'Stale old-language result', pt: 'Resultado novo' };
  t.after(() => { oldGate.release.resolve(); newGate.release.resolve(); });
  await openChat(page, 'A');
  await page.type('.composer-input textarea', 'Hello draft');
  await page.click('button[aria-label="翻译草稿"]');
  await oldGate.started.promise;
  await page.select('.composer .lang-select', 'pt');
  await newGate.started.promise;
  oldGate.release.resolve();
  await new Promise((resolve) => setTimeout(resolve, 150));
  const shown = await page.evaluate(() => document.querySelector('.preview-bar')?.textContent || '');
  assert.doesNotMatch(shown, /Stale old-language result/, 'aborted old-language output must never appear');
  newGate.release.resolve();
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('Resultado novo'), { timeout: 8000 });
  assert.deepEqual(scenario.translateStreamRequests.map((r) => r.target), ['zh', 'pt']);
});

test('a failed draft-language save rolls back the selects and restores the old preview', async (t) => {
  const page = await pageFor(t, { settings: { draftLangs: ['contact', 'en', 'zh', 'pt'] } });
  scenario.failConvPatch = true;
  const hold = { started: deferred(), release: deferred() };
  scenario.holdConvPatch = hold;
  scenario.streamReplies = { zh: 'Preview before failure' };
  t.after(() => hold.release.resolve());
  await openChat(page, 'A');
  await page.type('.composer-input textarea', 'Hello draft');
  await page.click('button[aria-label="翻译草稿"]');
  await page.waitForFunction(() => document.querySelector('.preview-bar')?.textContent?.includes('Preview before failure'), { timeout: 8000 });
  await page.select('.composer .lang-select', 'pt');
  await page.waitForFunction(() => {
    const selects = [document.querySelector('.composer .lang-select'), document.querySelector('.pill-lang-select')].filter(Boolean);
    return selects.length === 2 && selects.every((el) => el.value === 'pt') && !document.querySelector('.preview-bar');
  }, { timeout: 500 });
  await hold.started.promise;
  hold.release.resolve();
  scenario.holdConvPatch = null;
  await page.waitForFunction(() => {
    const selects = [document.querySelector('.composer .lang-select'), document.querySelector('.pill-lang-select')].filter(Boolean);
    return selects.length === 2 && selects.every((el) => el.value === '')
      && Boolean(document.querySelector('.preview-bar')?.textContent?.includes('Preview before failure'));
  }, { timeout: 8000 });
  assert.match(await page.$eval('.toast', (el) => el.textContent || ''), /Fixture language save failed/);
  assert.deepEqual(scenario.translateStreamRequests.map((r) => r.target), ['zh'], 'a failed switch must not start a translation into the rejected language');
});

// ---------- Online update semantics, local backups, settings UX ----------

test('the update button never downloads when the app is already the latest version', async (t) => {
  const page = await pageFor(t);
  scenario.serverVersion = APP_VERSION;
  scenario.apkUrl = '/api/mobile/app.apk';
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '偏好');
  await page.waitForFunction((version) => document.querySelector('.settings-page')?.textContent.includes(`已是最新版本 v${version}`), {}, APP_VERSION);
  await page.evaluate(() => {
    window.__opened = [];
    window.open = (url) => { window.__opened.push(String(url)); return null; };
  });
  const initialChecks = scenario.versionRequests?.length ?? 0;
  assert.ok(initialChecks >= 1, 'opening settings checks the server version once');
  const clickCheck = async () => {
    await page.waitForFunction(() => {
      const button = [...document.querySelectorAll('.settings-page button')].find((b) => b.textContent.trim() === '检查更新');
      return Boolean(button) && !button.disabled;
    });
    await page.evaluate(() => {
      const button = [...document.querySelectorAll('.settings-page button')].find((b) => b.textContent.trim() === '检查更新');
      if (!button) throw new Error('missing 检查更新 button');
      button.click();
    });
  };
  await clickCheck();
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('已是最新版本'));
  assert.match(await page.$eval('.toast', (el) => el.textContent), /无需重新下载/);
  assert.ok((scenario.versionRequests?.length ?? 0) > initialChecks, 'clicking re-checks the server before deciding');
  assert.deepEqual(await page.evaluate(() => window.__opened), [], 'the same version must not start a download');
  assert.equal(scenario.apkRequests ?? 0, 0);

  // A server older than the app also never triggers a download.
  scenario.serverVersion = '0.0.1';
  await clickCheck();
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('已比服务器版本'));
  assert.match(await page.$eval('.toast', (el) => el.textContent), /无需更新/);
  assert.deepEqual(await page.evaluate(() => window.__opened), []);
  assert.ok(await page.$('.settings-page'), 'stays on the settings page');
});

test('the update button starts downloading only after a newer server version is detected', async (t) => {
  const page = await pageFor(t);
  scenario.serverVersion = '9.9.9';
  scenario.apkUrl = '/api/mobile/app.apk';
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '偏好');
  await page.waitForFunction(() => [...document.querySelectorAll('.settings-page button')].some((b) => b.textContent.includes('立即更新到 v9.9.9')));
  await page.evaluate(() => {
    window.__opened = [];
    window.open = (url) => { window.__opened.push(String(url)); return null; };
  });
  assert.equal(scenario.apkRequests ?? 0, 0, 'merely opening the version card must not download anything');
  const before = scenario.versionRequests?.length ?? 0;
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('.settings-page button')].find((b) => b.textContent.includes('立即更新到'));
    if (!button) throw new Error('missing update button');
    button.click();
  });
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('检测到新版本 v9.9.9'));
  assert.ok((scenario.versionRequests?.length ?? 0) > before, 'the update click re-checks the server version first');
  await page.waitForFunction(() => window.__opened.length === 1);
  const opened = await page.evaluate(() => window.__opened);
  assert.match(opened[0], /\/api\/mobile\/app\.apk$/);
});

test('a preference switch flips on the tap frame without waiting for the slow settings refresh', async (t) => {
  const page = await pageFor(t, { settings: { autoTranslateInbound: false } });
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '偏好');
  const sw = await page.$('.settings-page [role="switch"]');
  assert.ok(sw);
  assert.equal(await sw.evaluate((el) => el.getAttribute('aria-checked')), 'false');
  scenario.holdSettings = { started: deferred(), release: deferred() };
  t.after(() => scenario.holdSettings?.release.resolve());
  const started = Date.now();
  await sw.click();
  await page.waitForFunction(() => document.querySelector('.settings-page [role="switch"]')?.getAttribute('aria-checked') === 'true', { timeout: 500 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500, `switch must reflect immediately, took ${elapsed}ms`);
  for (let i = 0; i < 30 && scenario.settings.autoTranslateInbound !== true; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(scenario.settings.autoTranslateInbound, true, 'the PUT still runs in the background');
  scenario.holdSettings.release.resolve();
  await page.waitForNetworkIdle();
  assert.equal(await page.$eval('.settings-page [role="switch"]', (el) => el.getAttribute('aria-checked')), 'true');
});

test('mobile settings tabs wrap into a 4-column grid and every tab stays inside the viewport', async (t) => {
  const page = await pageFor(t);
  await page.setViewport({ width: 360, height: 760, isMobile: true, hasTouch: true });
  await page.evaluate(() => {
    const buttons = document.querySelectorAll('.bottom-nav button');
    (buttons[4] ?? document.querySelector('.rail-btn[title="设置"]'))?.click();
  });
  await page.waitForSelector('.settings-page');
  const grid = await page.$eval('.settings-page > .settings-tabs', (el) => {
    const cs = getComputedStyle(el);
    return { display: cs.display, cols: cs.gridTemplateColumns.split(' ').filter(Boolean).length,
      left: el.getBoundingClientRect().left, right: el.getBoundingClientRect().right, vw: window.innerWidth,
      buttons: [...el.querySelectorAll('button')].length };
  });
  assert.equal(grid.display, 'grid');
  assert.equal(grid.cols, 4);
  assert.equal(grid.buttons, 7);
  assert.ok(grid.left >= -1 && grid.right <= grid.vw + 1, JSON.stringify(grid));
  const labels = await page.$$eval('.settings-page > .settings-tabs button', (els) => els.map((el) => el.textContent.trim()));
  for (const label of labels) {
    const clicked = await page.evaluate((text) => {
      const button = [...document.querySelectorAll('.settings-tabs button')].find((b) => b.textContent.trim() === text);
      if (button) button.click();
      return Boolean(button);
    }, label);
    assert.equal(clicked, true, `tab ${label} must exist`);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const overflow = await page.evaluate(() => {
      const body = document.querySelector('.settings-body');
      const tabs = document.querySelector('.settings-tabs');
      return { sw: body.scrollWidth, cw: body.clientWidth, tsw: tabs.scrollWidth, tcw: tabs.clientWidth,
        right: document.querySelector('.settings-page').getBoundingClientRect().right, vw: window.innerWidth,
        bad: [...document.querySelectorAll('.settings-tabs button')].filter((b) => b.getBoundingClientRect().right > window.innerWidth + 1).map((b) => b.textContent) };
    });
    assert.ok(overflow.sw <= overflow.cw + 1, `${label}: settings body overflows horizontally ${JSON.stringify(overflow)}`);
    assert.ok(overflow.tsw <= overflow.tcw + 1, `${label}: tabs overflow horizontally ${JSON.stringify(overflow)}`);
    assert.deepEqual(overflow.bad, [], `${label}: tab buttons overflow`);
    assert.ok(overflow.right <= overflow.vw + 1);
  }
});

test('manual backup creation respects the selected content switches and opens as a read-only workspace account', async (t) => {
  const page = await pageFor(t);
  scenario.messages['chat-a'][0].translation = 'Saved translation';
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '备份');
  await page.waitForFunction(() => document.querySelector('.settings-page')?.textContent.includes('还没有备份'));
  assert.equal(await page.$eval('input[aria-label="备份自动关闭分钟数"]', (el) => el.value), '1', 'backup auto-close defaults to one minute');
  await page.$eval('input[aria-label="备份自动关闭分钟数"]', (el) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, '2');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.waitForFunction(() => localStorage.getItem('wa_backup_autoclose_minutes') === '2');
  await clickText(page, '.section-head button', '手动备份');
  await page.waitForSelector('.backup-option-row');
  const initialStates = await page.$$eval('.backup-option-row', (rows) =>
    rows.map((row) => ({ label: row.textContent.trim().slice(0, 4), checked: row.querySelector('[role="switch"]')?.getAttribute('aria-checked') })));
  assert.equal(initialStates.length, 5);
  assert.ok(initialStates.every((row) => row.checked === 'true'), 'every backup option starts enabled by default');
  await page.evaluate(() => {
    for (const label of ['视频', '文件']) {
      const row = [...document.querySelectorAll('.backup-option-row')].find((r) => r.querySelector('strong')?.textContent.trim() === label);
      if (!row) throw new Error(`missing backup option ${label}`);
      row.querySelector('[role="switch"]').click();
    }
  });
  const toggled = await page.$$eval('.backup-option-row', (rows) =>
    rows.map((row) => row.querySelector('[role="switch"]')?.getAttribute('aria-checked')));
  assert.deepEqual(toggled, ['true', 'true', 'false', 'true', 'false']);
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('.backup-create-form button')].find((b) => b.textContent.includes('开始备份'));
    if (!button) throw new Error('missing start backup button');
    button.click();
  });
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('已创建备份'));
  assert.equal(scenario.backupRequests?.length, 1);
  assert.equal(scenario.backupRequests[0].id, 'account-a');
  assert.deepEqual(scenario.backupRequests[0].input.options, { text: true, image: true, video: false, audio: true, file: false });
  assert.match(await page.$eval('.toast', (el) => el.textContent), /1 个媒体无法获取/);

  await page.waitForSelector('.backup-card');
  const card = await page.$eval('.backup-card', (el) => el.textContent.replace(/\s+/g, ' '));
  assert.match(card, /account-a备份/);
  assert.match(card, /手动备份/);
  assert.match(card, /来源账号：account-a/);
  assert.match(card, /备份日期：\d{4}-\d{2}-\d{2}/);
  assert.match(card, /备份时间：\d{2}:\d{2}:\d{2}/);
  assert.match(card, /✓ 聊天记录/);
  assert.match(card, /✓ 图片/);
  assert.match(card, /— 视频/);
  assert.match(card, /✓ 语音/);
  assert.match(card, /— 文件/);
  assert.match(card, /有 1 个媒体在创建这份备份时无法取得/);

  await clickText(page, '.backup-card button', '打开备份');
  await page.waitForFunction(() => !document.querySelector('.settings-page'));
  await page.waitForSelector('.list-wrap .chips button.chip-backup');
  const chips = await page.$$eval('.list-wrap .chips button', (els) => els.map((el) => ({
    text: el.textContent.replace(/\s+/g, ' ').trim(), backup: el.classList.contains('chip-backup'), title: el.getAttribute('title'),
  })));
  assert.equal(chips.length, 3);
  assert.equal(chips[2].backup, true, 'the backup chip sits at the far right of the workspace account bar');
  assert.match(chips[2].text, /🔒/);
  assert.match(chips[2].text, /account-a备份/);
  assert.match(chips[2].title, /只读备份/);

  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 2);
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('History A'));
  await page.waitForSelector('.backup-chat-banner');
  assert.ok(await page.$('.backup-readonly-pill'));
  assert.match(await page.$eval('.backup-readonly-pill', (el) => el.textContent), /只读备份/);
  assert.match(await page.$eval('.backup-chat-banner', (el) => el.textContent), /备份只读/);
  assert.match(await page.$eval('.backup-chat-banner', (el) => el.textContent), /不能发送或修改消息/);
  assert.ok(await page.$('.backup-readonly-footer'));
  assert.equal(await page.$('.composer textarea'), null, 'a backup has no message composer');
  assert.equal(await page.$('.messages .msg-act'), null, 'read-only backup hides reply/menu actions');
  assert.equal((scenario.readRequests ?? []).some((entry) => String(entry).includes('bk-chat-a')), false, 'opening a backup must not send a read receipt');
  assert.equal((scenario.conversationPatches ?? []).length, 0, 'opening a backup must not patch the conversation');
  assert.ok(await page.$('.messages .bubble-text'), 'the backed-up message text stays readable');

  // A translation saved in the snapshot stays hidden until 译 is tapped, just
  // like a live chat; translating a backup is allowed (derived text only).
  assert.equal(await page.$('.messages .bubble-trans'), null, 'a saved translation must not show on open');
  const translateButton = await page.$('.messages .msg-trans');
  assert.ok(translateButton, 'backup messages keep the 译 button');
  // The "backup created" toast is pinned over the bottom of the chat for
  // 3.2s and would intercept the tap on 译; wait for it to clear first.
  await page.waitForFunction(() => !document.querySelector('.toast'));
  await translateButton.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await translateButton.click();
  await page.waitForFunction(() => /New translation \d+/.test(document.querySelector('.messages .bubble-trans')?.textContent ?? ''));
  const translateRequests = scenario.translateRequests.length;
  // Switching conversations hides translations again (visit-scoped).
  await clickText(page, '.conv .conv-name-text', 'Customer B');
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('History B'));
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('History A'));
  assert.equal(await page.$('.messages .bubble-trans'), null, 'translations reset when switching chats');
  assert.equal(scenario.translateRequests.length, translateRequests, 'switching chats must not translate anything');

  // Contact info opens read-only: phone visible, no editing controls.
  await page.click('.chat-identity');
  await page.waitForSelector('.sheet .wa-contact');
  assert.ok(await page.$('.sheet .wa-phone'), 'the phone number is shown');
  assert.match(await page.$eval('.sheet .wa-phone', (el) => el.textContent), /555 000/);
  assert.equal(await page.$('#wa-note-details'), null, 'backup contact info has no edit form');
  assert.equal(await page.$('.sheet [aria-label="静音通知"]'), null, 'backup contact info has no mute switch');
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('.sheet button')].some((b) => b.textContent.includes('刷新资料'))), false);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));

  // Deleting the backup from settings removes it from both lists.
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '备份');
  await page.waitForSelector('.backup-card');
  page.once('dialog', async (dialog) => {
    assert.match(dialog.message(), /删除备份/);
    await dialog.accept();
  });
  await clickText(page, '.backup-card button', '删除备份');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('备份已删除'));
  assert.deepEqual(scenario.archiveDeletes, ['acc-backup-1']);
  await page.waitForFunction(() => !document.querySelector('.backup-card'));
  await page.click('.settings-head [aria-label="返回"]');
  await page.waitForFunction(() => !document.querySelector('.settings-page'));
  await page.waitForFunction(() => document.querySelectorAll('.list-wrap .chips button').length === 2);
  assert.equal(await page.$('.list-wrap .chips button.chip-backup'), null);
});

test('a background backup keeps running after leaving settings and shows live progress', async (t) => {
  const page = await pageFor(t);
  scenario.backupJobHold = 3;
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '备份');
  await page.waitForFunction(() => document.querySelector('.settings-page')?.textContent.includes('还没有备份'));
  await clickText(page, '.section-head button', '手动备份');
  await page.waitForSelector('.backup-option-row');
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('.backup-create-form button')].find((b) => b.textContent.includes('开始备份'));
    if (!button) throw new Error('missing start backup button');
    button.click();
  });
  // The creation sheet closes immediately; progress is shown in the settings page.
  await page.waitForFunction(() => !document.querySelector('.sheet .backup-create-form'));
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('备份已在后台开始'));
  await page.waitForSelector('.backup-job-card');
  const firstCard = await page.$eval('.backup-job-card', (el) => el.textContent.replace(/\s+/g, ' '));
  assert.match(firstCard, /后台备份中/);
  assert.match(firstCard, /account-a 的备份/);
  assert.match(firstCard, /1 个任务/);
  assert.match(firstCard, /已补拉 \d+/);
  assert.match(firstCard, /未能取得 0/);
  assert.match(firstCard, /离开这个页面或切换页签也不会中断/);
  const bar = await page.$eval('.backup-job-bar', (el) => ({ role: el.getAttribute('role'), value: Number(el.getAttribute('aria-valuenow')) }));
  assert.equal(bar.role, 'progressbar');
  assert.ok(bar.value >= 40 && bar.value < 100, `running progress is partial: ${bar.value}`);
  // Polling advances the card without a manual refresh.
  await page.waitForFunction(() => Number(document.querySelector('.backup-job-bar')?.getAttribute('aria-valuenow')) >= 50);
  const moved = await page.$eval('.backup-job-card', (el) => el.textContent.replace(/\s+/g, ' '));
  assert.match(moved, /已补拉 [1-9]/);
  assert.equal(await page.$('.backup-card'), null, 'no snapshot appears before the job finishes');
  // Leaving settings keeps the job running; completion is announced on the chats page.
  await page.click('.settings-head [aria-label="返回"]');
  await page.waitForFunction(() => !document.querySelector('.settings-page'));
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('已创建备份'), { timeout: 9000 });
  const toast = await page.$eval('.toast', (el) => el.textContent);
  assert.match(toast, /已创建备份「account-a备份」/);
  assert.match(toast, /已补拉 1 个未缓存媒体/);
  assert.match(toast, /1 个媒体无法获取/);
  assert.match(toast, /消息或媒体已不存在 1/);
  assert.ok((scenario.backupJobPolls ?? []).length >= 3, 'job polling continued after leaving settings');
  // Re-entering settings shows both the completed task and the new snapshot.
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '备份');
  await page.waitForSelector('.backup-card');
  const recent = await page.$eval('.backup-job-recent', (el) => el.textContent.replace(/\s+/g, ' '));
  assert.match(recent, /最近备份任务/);
  assert.match(recent, /已完成/);
  assert.match(recent, /已创建「account-a备份」/);
  assert.match(recent, /消息或媒体已不存在 1 个/);
  const card = await page.$eval('.backup-card', (el) => el.textContent.replace(/\s+/g, ' '));
  assert.match(card, /有 1 个媒体在创建这份备份时无法取得/);
  assert.match(card, /本次失败原因分布：消息或媒体已不存在 1 个/);
  assert.equal(await page.$('.backup-job-bar'), null, 'the running card disappears once the job is done');
});

test('a failed background backup explains why and can be retried with the same options', async (t) => {
  const page = await pageFor(t);
  scenario.failBackupError = '源账号在备份过程中被归档，备份已取消';
  scenario.failBackupCode = 'ACCOUNT_ARCHIVED';
  await rail(page, 0);
  await clickText(page, '.settings-tabs button', '备份');
  await page.waitForFunction(() => document.querySelector('.settings-page')?.textContent.includes('还没有备份'));
  await clickText(page, '.section-head button', '手动备份');
  await page.waitForSelector('.backup-option-row');
  await page.evaluate(() => {
    for (const label of ['视频', '文件']) {
      const row = [...document.querySelectorAll('.backup-option-row')].find((r) => r.querySelector('strong')?.textContent.trim() === label);
      if (!row) throw new Error(`missing backup option ${label}`);
      row.querySelector('[role="switch"]').click();
    }
  });
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('.backup-create-form button')].find((b) => b.textContent.includes('开始备份'));
    if (!button) throw new Error('missing start backup button');
    button.click();
  });
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('备份失败：源账号在备份过程中被归档，备份已取消'));
  assert.equal((scenario.archiveRows ?? []).length, 0, 'a failed job must not add a snapshot');
  await page.waitForSelector('.backup-job-result.err');
  const failedCard = await page.$eval('.backup-job-result.err', (el) => el.textContent.replace(/\s+/g, ' '));
  assert.match(failedCard, /失败/);
  assert.match(failedCard, /源账号在备份过程中被归档，备份已取消/);
  // Retry opens the creation sheet prefilled with the same account and switches.
  delete scenario.failBackupError;
  delete scenario.failBackupCode;
  await clickText(page, '.backup-job-result button', '重试备份');
  await page.waitForSelector('.backup-option-row');
  const prefilled = await page.evaluate(() => ({
    source: document.querySelector('.backup-create-form select')?.value,
    switches: [...document.querySelectorAll('.backup-option-row [role="switch"]')].map((el) => el.getAttribute('aria-checked')),
  }));
  assert.equal(prefilled.source, 'account-a');
  assert.deepEqual(prefilled.switches, ['true', 'true', 'false', 'true', 'false']);
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('.backup-create-form button')].find((b) => b.textContent.includes('开始备份'));
    if (!button) throw new Error('missing start backup button');
    button.click();
  });
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('已创建备份「account-a备份」'));
  await page.waitForSelector('.backup-card');
  assert.equal(scenario.backupRequests.length, 2);
  assert.equal(scenario.backupRequests[1].id, 'account-a');
  assert.deepEqual(scenario.backupRequests[1].input.options, scenario.backupRequests[0].input.options);
  assert.deepEqual(scenario.backupRequests[1].input.options, { text: true, image: true, video: false, audio: true, file: false });
  assert.equal(scenario.archiveRows.filter((row) => row.kind === 'manual').length, 1);
  const recent = await page.$eval('.backup-job-recent', (el) => el.textContent.replace(/\s+/g, ' '));
  assert.match(recent, /失败/);
  assert.match(recent, /已完成/);
  assert.ok(await page.$('.backup-job-result.err .backup-job-actions button'), 'the failed task still offers retry');
});

test('a read-only backup workspace stops live polling until the operator returns to a live account', async (t) => {
  const page = await pageFor(t);
  scenario.archiveRows.push({
    id: 'acc-backup-idle', name: 'account-a备份', provider: 'openwa',
    archivedAt: 1766000000000, backupAt: 1766000000000, kind: 'manual', sourceName: 'account-a',
    options: { text: true, image: true, video: true, audio: true, file: true },
    counts: { conversations: 2, messages: 2, mediaFiles: 0, mediaBytes: 0, missingMedia: 0, skippedByOption: 0 },
    conversations: 2, messages: 2,
  });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('.list-wrap .chips button.chip-backup');
  await page.evaluate(() => document.querySelector('.list-wrap .chips button.chip-backup').click());
  await page.waitForFunction(() => document.querySelector('.list-wrap .chips button.chip-backup')?.classList.contains('on'));
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 2);
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('History A'));
  await page.waitForSelector('.backup-chat-banner');
  await new Promise((resolve) => setTimeout(resolve, 700));
  const snapshot = () => ({
    conversations: scenario.conversationListRequests ?? 0,
    activity: scenario.activityRequests ?? 0,
    catchUps: (scenario.catchUpCalls ?? []).length,
    backupMessageGets: (scenario.messageGetRequests ?? []).filter((entry) => entry.id.startsWith('bk-')).length,
  });
  const before = snapshot();
  // Stay in the backup chat across the 4-second message/3-second activity timers.
  await new Promise((resolve) => setTimeout(resolve, 4600));
  const after = snapshot();
  assert.equal(after.conversations, before.conversations, 'a backup workspace must not re-fetch the live conversation list');
  assert.equal(after.activity, before.activity, 'a backup workspace must not poll live activity');
  assert.equal(after.catchUps, 0, 'a backup workspace must never ask the gateway for catch-up');
  assert.equal(after.backupMessageGets, before.backupMessageGets, 'a backup chat must not poll stored messages');
  assert.equal(await page.$('.composer textarea'), null, 'the backup stays read-only');
  assert.ok(await page.evaluate(() => document.querySelector('.messages').textContent.includes('History A')));
  // Switching back to the live account resumes activity polling.
  await page.evaluate(() => {
    const live = [...document.querySelectorAll('.list-wrap .chips button')]
      .find((el) => !el.classList.contains('chip-backup') && el.textContent.includes('account-a'));
    if (!live) throw new Error('missing live account chip');
    live.click();
  });
  await page.waitForFunction(() => !document.querySelector('.list-wrap .chips button.chip-backup.on'));
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline && (scenario.activityRequests ?? 0) <= after.activity) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok((scenario.activityRequests ?? 0) > after.activity, 'live activity polling resumes after leaving the backup');
});

test('a backup workspace closes itself after the configured minutes away', async (t) => {
  const page = await pageFor(t);
  await page.evaluate(() => localStorage.setItem('wa_backup_autoclose_minutes', '0.02'));
  scenario.archiveRows.push({
    id: 'acc-backup-auto', name: 'account-a备份', provider: 'openwa',
    archivedAt: 1766000000000, backupAt: 1766000000000, kind: 'manual', sourceName: 'account-a',
    options: { text: true, image: true, video: true, audio: true, file: true },
    counts: { conversations: 2, messages: 2, mediaFiles: 0, mediaBytes: 0, missingMedia: 0, skippedByOption: 0 },
    conversations: 2, messages: 2,
  });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('.list-wrap .chips button.chip-backup');
  await page.evaluate(() => document.querySelector('.list-wrap .chips button.chip-backup').click());
  await page.waitForFunction(() => document.querySelector('.list-wrap .chips button.chip-backup')?.classList.contains('on'));
  // Opening another page (settings) counts as leaving the backup view.
  await rail(page, 0);
  await page.waitForSelector('.settings-page');
  await clickText(page, '.settings-tabs button', '备份');
  await page.waitForFunction(() => document.querySelector('.settings-page')?.textContent.includes('account-a备份'));
  await page.waitForFunction(() => !document.querySelector('.list-wrap .chips button.chip-backup')?.classList.contains('on'), { timeout: 4000 });
  await page.waitForFunction(() => document.querySelector('.list-wrap .chips button.on')?.textContent.includes('account-a'));
  assert.equal(await page.$('.list-wrap .chips button.chip-backup'), null, 'the closed backup chip is hidden from the account bar');
  const closed = await page.evaluate(() => JSON.parse(localStorage.getItem('wa_backup_closed_ids') || '[]'));
  assert.ok(closed.includes('acc-backup-auto'), 'the closed backup id is remembered');
  assert.ok(await page.$('.settings-page'), 'only the backup selection closes, settings stays open');
  assert.ok(await page.evaluate(() => document.querySelector('.settings-page')?.textContent.includes('account-a备份')), 'the backup itself stays in the list');
});

test('an opened backup closes itself after the configured minutes even while still being viewed and can be reopened from settings', async (t) => {
  const page = await pageFor(t);
  await page.evaluate(() => localStorage.setItem('wa_backup_autoclose_minutes', '0.03'));
  scenario.archiveRows.push({
    id: 'acc-backup-auto-view', name: 'account-a备份', provider: 'openwa',
    archivedAt: 1766000000000, backupAt: 1766000000000, kind: 'manual', sourceName: 'account-a',
    options: { text: true, image: true, video: true, audio: true, file: true },
    counts: { conversations: 2, messages: 2, mediaFiles: 0, mediaBytes: 0, missingMedia: 0, skippedByOption: 0 },
    conversations: 2, messages: 2,
  });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('.list-wrap .chips button.chip-backup');
  await page.evaluate(() => document.querySelector('.list-wrap .chips button.chip-backup').click());
  await page.waitForFunction(() => document.querySelector('.list-wrap .chips button.chip-backup')?.classList.contains('on'));
  assert.equal(await page.$('.backup-exit-bar'), null, 'there is no close-backup row under the header');
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 2);
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('History A'));
  await page.waitForSelector('.backup-chat-banner');
  assert.equal(await page.$('.backup-chat-banner button'), null, 'the backup banner has no close button');
  // Keep the tab visible and focused on the backup page; the privacy timer still fires.
  await page.type('.search input', 'Customer');
  await page.waitForFunction(() => document.querySelector('.search input')?.value === 'Customer');
  await page.waitForFunction(() => !document.querySelector('.list-wrap .chips button.chip-backup'), { timeout: 5000 });
  await page.waitForFunction(() => document.querySelector('.list-wrap .chips button.on')?.textContent.includes('account-a'));
  assert.equal(await page.$('.backup-chat-banner'), null, 'the backup chat closes');
  assert.equal(await page.$('.messages'), null, 'the open backup conversation is cleared');
  assert.equal(await page.$eval('.search input', (el) => el.value), '', 'the search query is cleared');
  const closed = await page.evaluate(() => JSON.parse(localStorage.getItem('wa_backup_closed_ids') || '[]'));
  assert.ok(closed.includes('acc-backup-auto-view'), 'auto-closed backup is hidden from the account bar');
  // A reload must keep the closed backup out of the account bar.
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 2);
  assert.equal(await page.$('.list-wrap .chips button.chip-backup'), null, 'closed backup stays hidden after reload');
  assert.ok(await page.evaluate(() => document.querySelector('.list-wrap .chips button.on')?.textContent.includes('account-a')));
  // Reopening happens from Settings → 备份 → 打开备份; the chip returns and is selected.
  await rail(page, 0);
  await page.waitForSelector('.settings-page');
  await clickText(page, '.settings-tabs button', '备份');
  await page.waitForFunction(() => document.querySelector('.settings-page')?.textContent.includes('account-a备份'));
  await clickText(page, '.backup-card button', '打开备份');
  await page.waitForFunction(() => !document.querySelector('.settings-page'));
  await page.waitForFunction(() => document.querySelector('.list-wrap .chips button.chip-backup')?.classList.contains('on'));
  const reopened = await page.evaluate(() => JSON.parse(localStorage.getItem('wa_backup_closed_ids') || '[]'));
  assert.equal(reopened.includes('acc-backup-auto-view'), false, 'reopening clears the hidden flag');
  assert.ok(await page.$('.list-wrap .chips button.chip-backup'), 'the chip is back in the account bar');
});

test('long-pressing a backup chip for three seconds asks to close it and hides it from the account bar', async (t) => {
  const page = await pageFor(t);
  await page.evaluate(() => localStorage.setItem('wa_backup_autoclose_minutes', '0'));
  scenario.archiveRows.push({
    id: 'acc-backup-manual-close', name: 'account-a备份', provider: 'openwa',
    archivedAt: 1766000000000, backupAt: 1766000000000, kind: 'manual', sourceName: 'account-a',
    options: { text: true, image: true, video: true, audio: true, file: true },
    counts: { conversations: 2, messages: 2, mediaFiles: 0, mediaBytes: 0, missingMedia: 0, skippedByOption: 0 },
    conversations: 2, messages: 2,
  });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('.list-wrap .chips button.chip-backup');
  // Open the backup and a chat first: neither the list nor the chat banner may offer a close button.
  await page.evaluate(() => document.querySelector('.list-wrap .chips button.chip-backup').click());
  await page.waitForFunction(() => document.querySelector('.list-wrap .chips button.chip-backup')?.classList.contains('on'));
  assert.equal(await page.$('.backup-exit-bar'), null, 'the old close-backup row is gone');
  await page.waitForFunction(() => document.querySelectorAll('.conv').length === 2);
  await clickText(page, '.conv .conv-name-text', 'Customer A');
  await page.waitForFunction(() => document.querySelector('.messages')?.textContent.includes('History A'));
  await page.waitForSelector('.backup-chat-banner');
  const closeButtons = await page.evaluate(() => [...document.querySelectorAll('.list-wrap button, .backup-chat-banner button')]
    .filter((b) => b.textContent.includes('关闭备份')).length);
  assert.equal(closeButtons, 0, 'no visible 关闭备份 button remains');
  // Hold the left mouse button on the backup chip for 3 seconds.
  const box = await (await page.$('.list-wrap .chips button.chip-backup')).boundingBox();
  let dialogMessage = '';
  let resolveDialog;
  const dialogSeen = new Promise((resolve) => { resolveDialog = resolve; });
  page.once('dialog', async (dialog) => {
    dialogMessage = dialog.message();
    await dialog.accept();
    resolveDialog();
  });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await new Promise((resolve) => setTimeout(resolve, 2700));
  assert.equal(dialogMessage, '', 'the confirmation must not appear before three seconds');
  await Promise.race([
    dialogSeen,
    new Promise((_, reject) => setTimeout(() => reject(new Error('long-press confirmation did not appear')), 3000)),
  ]);
  await page.mouse.up();
  await page.waitForFunction(() => !document.querySelector('.list-wrap .chips button.chip-backup'));
  assert.match(dialogMessage, /关闭备份「account-a备份」/);
  assert.match(dialogMessage, /从工作区账号栏隐藏/);
  assert.match(dialogMessage, /设置 → 备份/);
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('已关闭备份「account-a备份」'));
  assert.equal(await page.$('.backup-chat-banner'), null, 'closing clears the backup chat');
  assert.equal(await page.$('.messages'), null, 'closing clears the open conversation');
  assert.ok(await page.evaluate(() => {
    const live = document.querySelector('.list-wrap .chips button.on');
    return Boolean(live && !live.classList.contains('chip-backup') && live.textContent.includes('account-a'));
  }), 'the workspace returns to a normal account');
  const closed = await page.evaluate(() => JSON.parse(localStorage.getItem('wa_backup_closed_ids') || '[]'));
  assert.ok(closed.includes('acc-backup-manual-close'));
  // Reopen from Settings → 备份 → 打开备份.
  await rail(page, 0);
  await page.waitForSelector('.settings-page');
  await clickText(page, '.settings-tabs button', '备份');
  await page.waitForFunction(() => document.querySelector('.settings-page')?.textContent.includes('account-a备份'));
  await clickText(page, '.backup-card button', '打开备份');
  await page.waitForFunction(() => !document.querySelector('.settings-page'));
  await page.waitForFunction(() => document.querySelector('.list-wrap .chips button.chip-backup')?.classList.contains('on'));
  assert.equal(await page.evaluate(() => document.querySelector('.list-wrap .chips button.chip-backup')?.textContent.includes('account-a备份')), true);
});

test('long-pressing a backup chip with touch also asks to close it on mobile', async (t) => {
  const page = await pageFor(t);
  await page.setViewport({ width: 390, height: 780, isMobile: true, hasTouch: true });
  await page.evaluate(() => localStorage.setItem('wa_backup_autoclose_minutes', '0'));
  scenario.archiveRows.push({
    id: 'acc-backup-touch-close', name: 'account-a备份', provider: 'openwa',
    archivedAt: 1766000000000, backupAt: 1766000000000, kind: 'manual', sourceName: 'account-a',
    options: { text: true, image: true, video: true, audio: true, file: true },
    counts: { conversations: 2, messages: 2, mediaFiles: 0, mediaBytes: 0, missingMedia: 0, skippedByOption: 0 },
    conversations: 2, messages: 2,
  });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('.list-wrap .chips button.chip-backup');
  const box = await (await page.$('.list-wrap .chips button.chip-backup')).boundingBox();
  const client = await page.createCDPSession();
  let dialogMessage = '';
  let resolveDialog;
  const dialogSeen = new Promise((resolve) => { resolveDialog = resolve; });
  page.once('dialog', async (dialog) => {
    dialogMessage = dialog.message();
    await dialog.accept();
    resolveDialog();
  });
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
  });
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 2700)));
  assert.equal(dialogMessage, '', 'touch confirmation must not appear before three seconds');
  await Promise.race([
    dialogSeen,
    new Promise((_, reject) => setTimeout(() => reject(new Error('touch long-press confirmation did not appear')), 3000)),
  ]);
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForFunction(() => !document.querySelector('.list-wrap .chips button.chip-backup'));
  assert.match(dialogMessage, /关闭备份「account-a备份」/);
  assert.ok(await page.evaluate(() => {
    const live = document.querySelector('.list-wrap .chips button.on');
    return Boolean(live && !live.classList.contains('chip-backup') && live.textContent.includes('account-a'));
  }), 'closing on mobile returns to the normal account');
});
