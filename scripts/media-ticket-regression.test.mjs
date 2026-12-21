// Media tickets replace the session token in URL-based reads (<img>, <a>).
// node --test scripts/media-ticket-regression.test.mjs
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const temp = path.join(process.env.LOCALAPPDATA || process.cwd(), 'Temp', 'opencode');
mkdirSync(temp, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(temp, 'wa-media-ticket-'));
process.env.SEED_DEMO = '0';
process.env.ACCESS_KEY = 'media-ticket-key';
process.env.TOKEN_SECRET = 'media-ticket-secret';
process.env.WEBHOOK_SECRET = 'media-ticket-webhook';

const require = (await import('node:module')).createRequire(new URL('../server/package.json', import.meta.url));
const app = require('fastify')();
const { registerRoutes } = await import('../server/dist/routes.js');
const { registerAuthGuard } = await import('../server/dist/authGuard.js');
const { mediaTicketContext } = await import('../server/dist/auth.js');
const { getDb } = await import('../server/dist/db.js');
registerAuthGuard(app);
registerRoutes(app);
const db = getDb();

after(async () => {
  await app.close();
  db.close();
});

const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { key: 'media-ticket-key' } });
const loginBody = login.json();
const token = loginBody.token;
const bearer = { authorization: `Bearer ${token}` };

test('a media ticket is issued for a live session and never grants send access', async () => {
  // Login hands the app a ticket immediately, so the first render after login
  // can build avatar URLs without an extra round-trip.
  assert.match(loginBody.mediaTicket?.ticket ?? '', /^mt1\./);
  assert.equal(mediaTicketContext(loginBody.mediaTicket.ticket)?.role, 'admin');
  const res = await app.inject({ method: 'POST', url: '/api/media-ticket', headers: bearer });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.match(body.ticket, /^mt1\./);
  assert.ok(body.expiresAt > Date.now());
  assert.equal(mediaTicketContext(body.ticket)?.role, 'admin');
  // Tampering with any signed part is rejected.
  assert.equal(mediaTicketContext(body.ticket.replace(/^mt1\.(\d+)\./, 'mt1.9$1.')), null);
  assert.equal(mediaTicketContext('mt1.garbage'), null);
  assert.equal(mediaTicketContext(''), null);
});

test('the long-lived token is no longer accepted from the query string', async () => {
  const encoded = encodeURIComponent(token);
  const list = await app.inject({ method: 'GET', url: `/api/conversations?token=${encoded}` });
  assert.equal(list.statusCode, 401);
  const media = await app.inject({ method: 'GET', url: `/api/messages/nope/media?token=${encoded}` });
  assert.equal(media.statusCode, 401);
  const avatar = await app.inject({
    method: 'GET',
    url: `/api/avatar?url=${encodeURIComponent('https://example.com/a.png')}&token=${encoded}`,
  });
  assert.equal(avatar.statusCode, 401);
});

test('a media ticket is accepted on media reads only', async () => {
  const { ticket } = (await app.inject({ method: 'POST', url: '/api/media-ticket', headers: bearer })).json();
  const encoded = encodeURIComponent(ticket);
  // The guard accepts the ticket on the media route; the unknown id is a 404, not 401.
  const media = await app.inject({ method: 'GET', url: `/api/messages/nope/media?ticket=${encoded}` });
  assert.notEqual(media.statusCode, 401, media.body);
  // Any other API route keeps requiring the bearer token.
  const list = await app.inject({ method: 'GET', url: `/api/conversations?ticket=${encoded}` });
  assert.equal(list.statusCode, 401);
});

test('revoking the login kills its media ticket immediately', async () => {
  const res = await app.inject({ method: 'POST', url: '/api/media-ticket', headers: bearer });
  const { ticket } = res.json();
  assert.ok(mediaTicketContext(ticket));
  const sessionId = token.split('.')[1];
  db.prepare('UPDATE auth_sessions SET revoked = 1 WHERE session_id = ?').run(sessionId);
  assert.equal(mediaTicketContext(ticket), null);
});
