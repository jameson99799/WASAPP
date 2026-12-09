import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';import { config } from './config.js';
import { getDb } from './db.js';

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** Access key stored in settings (admin-editable) or the .env fallback. */
export function currentAccessKey(): string {
  try {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get('access_key') as
      | { value?: string }
      | undefined;
    if (row?.value) return row.value;
  } catch {
    /* database not ready: fall back to env */
  }
  return config.accessKey;
}

/**
 * Webhook secret: WEBHOOK_SECRET env if set, otherwise a random value generated
 * once and persisted in settings. A webhook secret is mandatory — without one
 * the webhook endpoint is disabled entirely (fail closed).
 */
export function webhookSecret(): string {
  if (config.webhookSecret) return config.webhookSecret;
  try {
    const db = getDb();
    const row = db.prepare("SELECT value FROM settings WHERE key = 'webhook_secret'").get() as
      | { value?: string }
      | undefined;
    if (row?.value) return row.value;
    const generated = randomBytes(24).toString('base64url');
    db.prepare(
      "INSERT INTO settings (key, value) VALUES ('webhook_secret', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(generated);
    return generated;
  } catch {
    return '';
  }
}

export function checkAccessKey(key: string): boolean {
  return safeEqual(key ?? '', currentAccessKey());
}

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function sign(payload: string): string {
  return createHmac('sha256', config.tokenSecret).update(payload).digest('base64url');
}

/**
 * Bearer token: `v2.<randomSessionId>.<expiryMs>.<hmac>`.
 * Random per login (so tokens differ between devices and can't be computed),
 * time-limited (so a leaked token dies in 30 days), and detached from the
 * access key (so changing the key must not sign the operator out of the
 * session they are using to change it).
 */
export function issueToken(): string {
  const sessionId = randomBytes(12).toString('base64url');
  const exp = Date.now() + TOKEN_TTL_MS;
  const sig = sign(`v2.${sessionId}.${exp}`);
  return `v2.${sessionId}.${exp}.${sig}`;
}

export function verifyToken(token: string | undefined | null): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'v2') return false;
  const [, sessionId, expRaw, sig] = parts;
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || exp < Date.now()) return false;
  if (!sessionId || sessionId.length < 8 || sessionId.length > 64) return false;
  return safeEqual(sig, sign(`v2.${sessionId}.${exp}`));
}

/**
 * Short-lived, single-use ticket for the WebSocket handshake.
 *
 * Browsers cannot set headers on a WebSocket, so the bearer token used to ride
 * in the URL and ended up in every access log and proxy trace. A 60-second
 * ticket that is consumed on first use has the same convenience without the
 * long-lived secret in the logs.
 */
const wsTickets = new Map<string, number>();
const WS_TICKET_TTL_MS = 60_000;

export function issueWsTicket(): string {
  const now = Date.now();
  for (const [key, exp] of wsTickets) {
    if (exp < now) wsTickets.delete(key);
  }
  const ticket = randomBytes(18).toString('base64url');
  wsTickets.set(ticket, now + WS_TICKET_TTL_MS);
  return ticket;
}

export function consumeWsTicket(ticket: string | undefined | null): boolean {
  if (!ticket) return false;
  const exp = wsTickets.get(ticket);
  if (exp === undefined) return false;
  wsTickets.delete(ticket);
  return exp > Date.now();
}
