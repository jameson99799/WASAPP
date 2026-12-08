import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import multipart from '@fastify/multipart';
import fs from 'node:fs';
import { config } from './config.js';
import { verifyToken } from './auth.js';
import { registerRoutes } from './routes.js';
import { ensureWebhooks, startMaintenance } from './service.js';
import { addClient } from './ws.js';

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' }, bodyLimit: 30 * 1024 * 1024 });

await app.register(cors, {
  origin: true,
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
});
await app.register(websocket);
await app.register(multipart, {
  limits: { fileSize: 26 * 1024 * 1024, files: 40 },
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

// Realtime channel for the app.
app.get('/ws', { websocket: true }, (socket, req) => {
  const query = (req as any).query ?? {};
  if (!verifyToken(typeof query.token === 'string' ? query.token : undefined)) {
    socket.close();
    return;
  }
  addClient(socket);
  try {
    socket.send(JSON.stringify({ type: 'hello', ts: Date.now() }));
  } catch {
    /* ignore */
  }
});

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

await app.listen({ port: config.port, host: config.host });
app.log.info(`WA 客服台 API ready: http://localhost:${config.port}  (access key: ${(config.accessKey ?? '').slice(0, 3)}***)`);
void ensureWebhooks()
  .then((n) => {
    if (n > 0) app.log.info(`webhooks refreshed for ${n} OpenWA account(s)`);
  })
  .catch((e) => app.log.warn(`webhook registration failed: ${e?.message ?? e}`));
startMaintenance();
