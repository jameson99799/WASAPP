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

export interface AuthContext {
  role: 'admin' | 'staff';
  accountId: string | null;
  /** Set for staff tokens so the binding can be resolved live from staff_users. */
  staffUserId: string | null;
}

/**
 * Issue a token for a concrete auth context. Admin tokens and staff tokens
 * both get an auth_sessions row; that row is what scopes every request, and
 * deleting it revokes the device immediately (used when a staff login or its
 * bound account is removed).
 */
export function issueTokenFor(role: 'admin' | 'staff', accountId: string | null = null, staffUserId: string | null = null): string {
  const sessionId = randomBytes(12).toString('base64url');
  const exp = Date.now() + TOKEN_TTL_MS;
  const sig = sign(`v2.${sessionId}.${exp}`);
  try {
    getDb()
      .prepare('INSERT OR REPLACE INTO auth_sessions (session_id, role, account_id, revoked, staff_user_id, created_at) VALUES (?,?,?,?,?,?)')
      .run(sessionId, role, accountId, 0, staffUserId, Date.now());
  } catch {
    /* a failed bookkeeping write must not block login */
  }
  return `v2.${sessionId}.${exp}.${sig}`;
}

/**
 * Resolves the auth context of a verified token. Tokens issued before the
 * staff feature had no row (stateless v2 tokens) and keep admin access; every
 * token issued from now on must still have its row, so removing a staff user
 * (or its account) logs that staff out at once.
 */
export function authContext(token: string | undefined | null): AuthContext | null {
  if (!verifyToken(token)) return null;
  const sessionId = String(token).split('.')[1];
  try {
    const row = getDb().prepare('SELECT role, account_id, revoked, staff_user_id FROM auth_sessions WHERE session_id = ?').get(sessionId) as
      | { role?: string; account_id?: string | null; revoked?: number; staff_user_id?: string | null }
      | undefined;
    if (row) {
      // A revoked row means the staff login (or its account) was deleted:
      // the device is logged out at once.
      if (row.revoked) return null;
      if (row.role === 'staff') {
        // The binding lives in staff_users so an unbound staff member can bind
        // (or an admin can re-bind) without re-issuing the token.
        const staff = row.staff_user_id
          ? getDb().prepare('SELECT id, account_id FROM staff_users WHERE id = ?').get(row.staff_user_id) as
            | { id: string; account_id: string | null }
            | undefined
          : undefined;
        if (!staff) return null;
        return { role: 'staff', accountId: staff.account_id || null, staffUserId: staff.id };
      }
      return { role: 'admin', accountId: row.account_id ?? null, staffUserId: null };
    }
  } catch {
    /* database not ready: fall through to legacy admin */
  }
  return { role: 'admin', accountId: null, staffUserId: null };
}

export function authContextFromRequest(headers: { authorization?: string | string[] | undefined }, queryToken?: unknown): AuthContext | null {
  const header = Array.isArray(headers.authorization) ? headers.authorization[0] : headers.authorization;
  let token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
  if (!token && typeof queryToken === 'string') token = queryToken;
  return authContext(token);
}

/** Revokes every live session of one staff account binding. */
export function revokeStaffSessions(accountId: string): void {
  try {
    getDb().prepare("UPDATE auth_sessions SET revoked = 1 WHERE role = 'staff' AND account_id = ?").run(accountId);
  } catch {
    /* best effort */
  }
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
 * long-lived secret in the logs. Tickets inherit the issuing token's auth
 * context so staff sockets are scoped the same way.
 */
const wsTickets = new Map<string, { exp: number; context: AuthContext }>();
const WS_TICKET_TTL_MS = 60_000;

export function issueWsTicket(token: string | undefined | null): string {
  const now = Date.now();
  for (const [key, value] of wsTickets) {
    if (value.exp < now) wsTickets.delete(key);
  }
  const context = authContext(token) ?? { role: 'admin' as const, accountId: null, staffUserId: null };
  const ticket = randomBytes(18).toString('base64url');
  wsTickets.set(ticket, { exp: now + WS_TICKET_TTL_MS, context });
  return ticket;
}

export function consumeWsTicket(ticket: string | undefined | null): AuthContext | null {
  const entry = typeof ticket === 'string' ? wsTickets.get(ticket) : undefined;
  if (!entry) return null;
  wsTickets.delete(ticket as string);
  return entry.exp > Date.now() ? entry.context : null;
}
