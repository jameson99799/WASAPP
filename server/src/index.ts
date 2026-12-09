import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import multipart from '@fastify/multipart';
import compress from '@fastify/compress';
import fs from 'node:fs';
import { config } from './config.js';
import { consumeWsTicket, verifyToken } from './auth.js';
import { registerRoutes } from './routes.js';
import { ensureWebhooks, restoreSyncJobs, startMaintenance } from './service.js';
import { addClient } from './ws.js';

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' }, bodyLimit: 30 * 1024 * 1024 });

await app.register(cors, {
  origin: true,
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
});
// 手机端在弱网下打开一个 800 条消息的会话要传输上 MB 的 JSON（要 10-20 秒）。
// 压缩后体积降到 ~15-25%，加载时间同步下降。阈值以下不压（省 CPU）。
// 注意：不要设置 onUnsupportedEncoding —— 它的返回值会被当成响应体直接发送；
// 无 Accept-Encoding 的客户端走 identity 分支即可。
await app.register(compress, {
  global: true,
  threshold: 1024,
  encodings: ['br', 'gzip'],
});
await app.register(websocket);
await app.register(multipart, {
  limits: { fileSize: 26 * 1024 * 1024, files: 40 },
});

// Keep the raw JSON body around: OpenWA signs the exact bytes it sent with
// `X-OpenWA-Signature` (HMAC-SHA256), so verifying it needs the pre-parse text.
// Re-serialising the parsed object would not reproduce those bytes.
app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  (req as any).rawBody = body;
  if (!body || String(body).trim() === '') {
    done(null, {});
    return;
  }
  try {
    done(null, JSON.parse(String(body)));
  } catch (error) {
    done(error as Error, undefined);
  }
});

// Auth guard: everything under /api except login + webhooks needs a Bearer token.
app.addHook('preHandler', async (req, reply) => {
  const url = req.raw.url ?? '';
  if (!url.startsWith('/api/')) return;
  if (url.startsWith('/api/auth/login') || url.startsWith('/api/webhooks/') || url.startsWith('/api/avatar') || url.startsWith('/api/public-config')) return;
  const auth = req.headers.authorization ?? '';
  let token = auth.startsWith('Bearer ') ? auth.slice(7) : undefined;
  if (!token) {
    const query = (req.query as any) ?? {};
    if (typeof query.token === 'string') token = query.token;
  }
  if (!verifyToken(token)) {
    return reply.code(401).send({ error: 'unauthorized' });
  }
});

await registerRoutes(app);

// Realtime channel for the app. Prefers a single-use ticket (see auth.issueWsTicket)
// and still accepts the legacy `?token=` for older clients.
//
// Auth runs in `preValidation` so a bad/consumed ticket is refused with a real
// 401 before the upgrade. Closing after `open` instead would look like a flaky
// socket to the client and send it into a reconnect loop.
app.get(
  '/ws',
  {
    websocket: true,
    preValidation: async (req, reply) => {
      const query = (req.query as any) ?? {};
      const ticket = typeof query.ticket === 'string' ? query.ticket : undefined;
      const bearer = typeof query.token === 'string' ? query.token : undefined;
      if (!consumeWsTicket(ticket) && !verifyToken(bearer)) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
    },
  },
  (socket, req) => {
  addClient(socket);
  try {
    socket.send(JSON.stringify({ type: 'hello', ts: Date.now() }));
  } catch {
    /* ignore */
  }
  },
);

// Serve the built web app if present (same-origin production mode).
if (fs.existsSync(config.webDist)) {
  await app.register(fastifyStatic, {
    root: config.webDist,
    wildcard: true,
    setHeaders: (res: any, filePath: string) => {
      if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-store, max-age=0');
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
    if (url === '/' || url.startsWith('/index.html')) reply.header('Cache-Control', 'no-store');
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
  reply.header('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  if (!reply.getHeader('Content-Security-Policy')) {
    reply.header(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "img-src 'self' data: blob:",
        "media-src 'self' data: blob:",
        "style-src 'self' 'unsafe-inline'",
        "script-src 'self'",
        "connect-src 'self' ws: wss: http: https:",
        "font-src 'self' data:",
        "frame-ancestors 'self'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join('; '),
    );
  }
  return payload;
});

restoreSyncJobs();

await app.listen({ port: config.port, host: config.host });
app.log.info(`WA 客服台 API ready: http://localhost:${config.port}  (access key: ${(config.accessKey ?? '').slice(0, 3)}***)`);
void ensureWebhooks()
  .then((n) => {
    if (n > 0) app.log.info(`webhooks refreshed for ${n} OpenWA account(s)`);
  })
  .catch((e) => app.log.warn(`webhook registration failed: ${e?.message ?? e}`));
startMaintenance();
