import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import multipart from '@fastify/multipart';
import zlib from 'node:zlib';
import fs from 'node:fs';
import { config } from './config.js';
import { consumeWsTicket, authContext } from './auth.js';
import { registerRoutes } from './routes.js';
import { registerRateLimit } from './rateLimit.js';
import { registerAuthGuard } from './authGuard.js';
import { ensureWebhooks, recoverInterruptedBulkRuns, restoreSyncJobs, startAccountStatusMonitor, startMaintenance } from './service.js';
import { addClient } from './ws.js';
/**
 * Optional TLS so the service can answer `https://` directly (no nginx, no new
 * dependencies). Plain HTTP to an overseas server is increasingly disrupted on
 * mainland networks (RST injection / throttling per ISP and time of day), which
 * is why operators suddenly need a VPN. Set TLS_CERT_PATH + TLS_KEY_PATH to a
 * real domain's certificate (Let's Encrypt) and the SAME port serves HTTPS.
 */
function httpsOptions() {
    const certPath = process.env.TLS_CERT_PATH ?? '';
    const keyPath = process.env.TLS_KEY_PATH ?? '';
    if (!certPath || !keyPath)
        return undefined;
    try {
        return { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };
    }
    catch (e) {
        console.error(`TLS 证书读取失败（TLS_CERT_PATH=${certPath}, TLS_KEY_PATH=${keyPath}）：${e?.message ?? e}`);
        process.exit(1);
    }
}
const tls = httpsOptions();
// Behind nginx the socket peer is 127.0.0.1 for every client: without
// trustProxy req.ip is shared by everyone and five bad logins from anyone lock
// every account out for 15 minutes. Only trust the proxy hop when the operator
// explicitly declares the deployment (TRUST_PROXY=1 + nginx overwriting XFF).
const trustProxy = process.env.TRUST_PROXY === '1' ? ['127.0.0.1', '::1'] : false;
const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'info' },
    bodyLimit: 30 * 1024 * 1024,
    trustProxy,
    ...(tls ? { https: tls } : {}),
});
// Node closes idle keep-alive connections after 5 s by default, which already
// covers the 3–4 s activity/chat polls. Keeping sockets longer is opt-in: on
// some proxy setups a long server idle timeout interacts badly with the proxy's
// own upstream timeout, and users reported the link feeling slower, so the
// default stays at Node's value. Set HTTP_KEEP_ALIVE_TIMEOUT_MS=65000 to reuse
// connections across longer gaps on a high-RTT link.
const keepAliveMs = Number(process.env.HTTP_KEEP_ALIVE_TIMEOUT_MS);
app.server.keepAliveTimeout = Number.isFinite(keepAliveMs) && keepAliveMs >= 1000 ? keepAliveMs : 5_000;
app.server.headersTimeout = app.server.keepAliveTimeout + 1_000;
// The web app is served from this same origin, so CORS is only needed for
// the Android/iOS WebView (https://localhost / capacitor://localhost) and a
// local dev server. Reflecting any Origin let every website read API answers
// with a stolen token; an explicit allow-list costs nothing.
const extraCorsOrigins = String(process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
const corsOriginAllowed = (origin) => extraCorsOrigins.includes(origin) ||
    /^(capacitor|ionic):\/\/localhost$/i.test(origin) ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
await app.register(cors, {
    origin: (origin, cb) => cb(null, !origin || corsOriginAllowed(origin)),
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
});
// gzip 压缩（不依赖 @fastify/compress —— 服务器部署 git pull 即可，无需 npm install）：
// 只压缩 JSON/文本且 ≥1KB 的响应，媒体二进制和静态资源中的非文本跳过。
// 手机弱网打开会话的载荷因此缩小 ~10-30 倍（详见 docs/TROUBLESHOOTING.md）。
// Brotli 优先：同等质量下比 gzip 再小 15-25%，对跨境弱网首屏是实打实的字节。
app.addHook('onSend', async (request, reply, payload) => {
    const existing = reply.getHeader('content-encoding');
    if (existing && String(existing) !== 'identity')
        return payload;
    const accept = String(request.headers['accept-encoding'] ?? '');
    const type = String(reply.getHeader('content-type') ?? '');
    if (!/(json|text|javascript|xml)/i.test(type))
        return payload;
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload))
        return payload;
    const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    if (raw.length < 1024)
        return payload;
    if (/\bbr\b/.test(accept)) {
        const br = await new Promise((resolve, reject) => zlib.brotliCompress(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }, (err, buf) => (err ? reject(err) : resolve(buf)))).catch(() => null);
        if (br && br.length < raw.length) {
            reply.header('content-encoding', 'br');
            reply.removeHeader('etag');
            reply.header('content-length', br.length);
            return br;
        }
        // Brotli 不可用/无收益时回落 gzip
    }
    if (!/gzip/i.test(accept))
        return payload;
    const gz = await new Promise((resolve, reject) => zlib.gzip(raw, { level: 6 }, (err, buf) => (err ? reject(err) : resolve(buf))));
    // 压缩反而变大时不压
    if (gz.length >= raw.length)
        return payload;
    reply.header('content-encoding', 'gzip');
    reply.removeHeader('etag');
    reply.header('content-length', gz.length);
    return gz;
});
// 慢请求日志：线上"某一步很慢"的排查从这一行开始（journalctl -u wasapp-api | grep slow）。
// 只记 API 路径和耗时，不含查询串/正文，避免泄露访问密钥或会话内容。
app.addHook('onResponse', async (request, reply) => {
    try {
        const url = String(request.raw.url ?? '');
        if (!url.startsWith('/api/'))
            return;
        const elapsed = Number(reply.elapsedTime ?? 0);
        if (elapsed < 1500)
            return;
        const path = url.split('?')[0];
        app.log.warn(`[slow] ${request.method} ${path} ${Math.round(elapsed)}ms status=${reply.statusCode}`);
    }
    catch {
        /* logging must never break a response */
    }
});
await app.register(websocket);
await app.register(multipart, {
    limits: { fileSize: 26 * 1024 * 1024, files: 40 },
});
// Keep the raw JSON body around: OpenWA signs the exact bytes it sent with
// `X-OpenWA-Signature` (HMAC-SHA256), so verifying it needs the pre-parse text.
// Re-serialising the parsed object would not reproduce those bytes.
app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body;
    if (!body || String(body).trim() === '') {
        done(null, {});
        return;
    }
    try {
        done(null, JSON.parse(String(body)));
    }
    catch (error) {
        done(error, undefined);
    }
});
// Throttle the API per client (in-process, no extra dependency). Webhook
// deliveries from the gateway are exempt so inbound messages are never dropped.
// The gateway itself also rate-limits; this protects the CRM from a leaked
// token or a runaway tab hammering it.
registerRateLimit(app, {
    max: Number(process.env.API_RATE_LIMIT_MAX) > 0 ? Number(process.env.API_RATE_LIMIT_MAX) : 1200,
    windowMs: Number(process.env.API_RATE_LIMIT_WINDOW_MS) > 0 ? Number(process.env.API_RATE_LIMIT_WINDOW_MS) : 60_000,
});
// Auth guard: everything under /api except login + webhooks needs a Bearer
// token (or, for URL-based media reads, a short-lived media ticket).
registerAuthGuard(app);
await registerRoutes(app);
// Realtime channel for the app. The handshake uses a single-use ticket (see
// auth.issueWsTicket); the session token is never accepted in the URL.
//
// Auth runs in `preValidation` so a bad/consumed ticket is refused with a real
// 401 before the upgrade. Closing after `open` instead would look like a flaky
// socket to the client and send it into a reconnect loop.
app.get('/ws', {
    websocket: true,
    preValidation: async (req, reply) => {
        const query = req.query ?? {};
        const ticket = typeof query.ticket === 'string' ? query.ticket : undefined;
        const ticketAuth = consumeWsTicket(ticket);
        if (!ticketAuth) {
            return reply.code(401).send({ error: 'unauthorized' });
        }
        req.waAuthToken = ticketAuth.token;
    },
}, (socket, req) => {
    const token = req.waAuthToken;
    addClient(socket, { authContext: () => authContext(token) });
    try {
        socket.send(JSON.stringify({ type: 'hello', ts: Date.now() }));
    }
    catch {
        /* ignore */
    }
    // The browser cannot observe protocol-level pings, so an application ping
    // gets an explicit pong. Without it a half-open socket (still reporting
    // OPEN) looks perfectly healthy, the client never reconnects, and every
    // update silently waits for the HTTP poll — which is exactly the "PC sent,
    // phone took 10+ seconds" symptom on mobile networks.
    socket.on('message', (raw) => {
        try {
            const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
            if (!text.includes('ping'))
                return;
            if (JSON.parse(text)?.type !== 'ping')
                return;
            socket.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        }
        catch {
            /* malformed frame or a socket that just closed */
        }
    });
});
// Serve the built web app if present (same-origin production mode).
if (fs.existsSync(config.webDist)) {
    await app.register(fastifyStatic, {
        root: config.webDist,
        wildcard: true,
        // @fastify/static writes its own Cache-Control AFTER setHeaders (from the
        // send options), overwriting ours with `public, max-age=0`. Disabling it
        // makes setHeaders the single authority. preCompressed serves the .br/.gz
        // siblings the web build generates — static files stream, so the onSend
        // compression hook above can never compress them.
        cacheControl: false,
        preCompressed: true,
        setHeaders: (res, filePath) => {
            const normalized = filePath.replace(/\\/g, '/');
            if (normalized.endsWith('index.html')) {
                res.setHeader('Cache-Control', 'no-store, max-age=0');
            }
            else if (normalized.includes('/assets/')) {
                // Vite 哈希文件名（内容变了名字就变）：一年强缓存。之前没设头时
                // 每次回访都要回源校验（跨境弱网白白多几个 RTT）。
                res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            }
            else {
                // 非哈希文件（pdf worker / encoderWorker / icon / manifest）：文件名
                // 不变，必须回源校验（max-age=0 + ETag），不能吃强缓存。
                res.setHeader('Cache-Control', 'public, max-age=0');
            }
        },
    });
    app.setNotFoundHandler((req, reply) => {
        if ((req.raw.url ?? '').startsWith('/api/')) {
            return reply.code(404).send({ error: 'not found' });
        }
        // A missing hashed asset must be a real 404, not index.html with a JS MIME type.
        if ((req.raw.url ?? '').startsWith('/assets/')) {
            return reply.code(404).send({ error: 'asset not found' });
        }
        return reply.sendFile('index.html');
    });
    app.addHook('onSend', async (req, reply, payload) => {
        const url = req.raw.url ?? '';
        if (url === '/' || url.startsWith('/index.html'))
            reply.header('Cache-Control', 'no-store');
        return payload;
    });
    app.log.info(`serving web build from ${config.webDist}`);
}
// Baseline security headers. The app is same-origin and loads only its own
// bundle, so the policy can stay tight; `data:`/`blob:` cover media previews and
// `ws:`/`wss:` the realtime channel.
app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'SAMEORIGIN');
    reply.header('Referrer-Policy', 'no-referrer');
    // microphone=(self): the voice-message recorder runs on this origin. The
    // old microphone=() made every browser reject getUserMedia with
    // NotAllowedError before any permission prompt could appear.
    reply.header('Permissions-Policy', 'geolocation=(self), microphone=(self), camera=(self)');
    if (!reply.getHeader('Content-Security-Policy')) {
        reply.header('Content-Security-Policy', [
            "default-src 'self'",
            "img-src 'self' data: blob:",
            "media-src 'self' data: blob:",
            "style-src 'self' 'unsafe-inline'",
            "script-src 'self' 'wasm-unsafe-eval'",
            "connect-src 'self' ws: wss:",
            "font-src 'self' data:",
            "frame-ancestors 'self'",
            "base-uri 'self'",
            "form-action 'self'",
        ].join('; '));
    }
    return payload;
});
restoreSyncJobs();
recoverInterruptedBulkRuns();
// Weak/default secrets mean anybody who reads the repo can log in or forge a
// token. Never judge only by host: a loopback listener behind nginx is public.
// Check length + known placeholder values for every non-dev deployment; local
// development on loopback keeps working when both values are the built-in dev defaults.
const loopbackHost = ['127.0.0.1', 'localhost', '::1'].includes(config.host);
const knownWeak = new Set([
    'dev-key',
    'change-me',
    'please-change-me',
    'change-me-to-a-random-string',
    'wa-crm-local-secret-change-me',
    'changeme',
    'secret',
]);
const publicBase = String(config.publicBaseUrl ?? '');
const publicExposed = !loopbackHost ||
    process.env.NODE_ENV === 'production' ||
    process.env.TRUST_PROXY === '1' ||
    Boolean(publicBase && !/^https?:\/\/(127\.|localhost|\[::1\])/i.test(publicBase));
const weakAccess = config.accessKey.length < 16 || knownWeak.has(config.accessKey);
const weakToken = config.tokenSecret.length < 32 || knownWeak.has(config.tokenSecret);
if (publicExposed && (weakAccess || weakToken)) {
    app.log.error(`拒绝启动：访问密钥须至少 16 位、TOKEN_SECRET 须至少 32 位且不能使用示例/默认值（ACCESS_KEY=${weakAccess ? '太短或默认' : 'ok'}，TOKEN_SECRET=${weakToken ? '太短或默认' : 'ok'}）。请在 .env 或 systemd 环境变量里设置随机强密钥（openssl rand -hex 24），或仅在本地开发设置 ALLOW_DEV_SECRETS=1。`);
    process.exit(1);
}
await app.listen({ port: config.port, host: config.host });
app.log.info(`WA 客服台 API ready: ${tls ? 'https' : 'http'}://localhost:${config.port}`);
void ensureWebhooks()
    .then((n) => {
    if (n > 0)
        app.log.info(`webhooks refreshed for ${n} OpenWA account(s)`);
})
    .catch((e) => app.log.warn(`webhook registration failed: ${e?.message ?? e}`));
startMaintenance();
// Keep the account status honest even when no client reads the account list:
// a gateway restart or a silent reconnect otherwise leaves the UI "offline"
// while messages keep arriving. One cheap probe per account per minute.
startAccountStatusMonitor();
