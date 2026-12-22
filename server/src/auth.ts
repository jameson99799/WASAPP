import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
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
 * Legacy stateless admin token helper retained for tests and diagnostics.
 * New sessions are always session-backed (v3): a rowless token can no longer
 * fall back to administrator access after a session row is deleted or never
 * existed (that fallback let anyone holding a guessed TOKEN_SECRET forge admin).
 */
export function issueToken(): string {
  return issueTokenFor('admin', null, null);
}

export interface AuthContext {
  role: 'admin' | 'staff';
  accountId: string | null;
  /** Set for staff tokens so the binding can be resolved live from staff_users. */
  staffUserId: string | null;
}

/**
 * Issue a session-backed token: `v3.<randomSessionId>.<expiryMs>.<hmac>`.
 * Both roles require an auth_sessions row. Missing or revoked rows deny HTTP
 * requests and close sockets at their next broadcast or heartbeat check.
 */
export function issueTokenFor(role: 'admin' | 'staff', accountId: string | null = null, staffUserId: string | null = null): string {
  const sessionId = randomBytes(12).toString('base64url');
  const exp = Date.now() + TOKEN_TTL_MS;
  // v3 requires its session row; rowless v2 tokens remain legacy admin tokens.
  const sig = sign(`v3.${sessionId}.${exp}`);
  getDb()
    .prepare('INSERT INTO auth_sessions (session_id, role, account_id, revoked, staff_user_id, created_at) VALUES (?,?,?,?,?,?)')
    .run(sessionId, role, accountId, 0, staffUserId, Date.now());
  return `v3.${sessionId}.${exp}.${sig}`;
}

/**
 * Validates the signature, expiry and session context. Both v2 and v3 tokens
 * require an auth_sessions row: a rowless v2 token used to fall back to
 * administrator access, so deleting/expiring its row could never revoke it
 * (and a guessed TOKEN_SECRET could mint admin tokens). Fail closed.
 */
export function authContext(token: string | undefined | null): AuthContext | null {
  if (!verifyToken(token)) return null;
  const sessionId = String(token).split('.')[1];
  try {
    const row = getDb().prepare('SELECT role, account_id, revoked, staff_user_id FROM auth_sessions WHERE session_id = ?').get(sessionId) as
      | { role?: string; account_id?: string | null; revoked?: number; staff_user_id?: string | null }
      | undefined;
    if (!row) return null;
    // Revoked sessions no longer authorize requests or socket events.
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
    return row.role === 'admin' ? { role: 'admin', accountId: row.account_id ?? null, staffUserId: null } : null;
  } catch {
    return null;
  }
}

/** Revokes the auth_sessions row behind one token (logout). */
export function revokeSessionToken(token: string | undefined | null): void {
  if (!verifyToken(token)) return;
  const sessionId = String(token).split('.')[1];
  try {
    getDb().prepare('UPDATE auth_sessions SET revoked = 1 WHERE session_id = ?').run(sessionId);
  } catch {
    /* best effort */
  }
}

/** Revokes every admin-role session (logout on all devices). */
export function revokeAllAdminSessions(): number {
  try {
    const res = getDb().prepare("UPDATE auth_sessions SET revoked = 1 WHERE role = 'admin'").run();
    return Number(res.changes ?? 0);
  } catch {
    return 0;
  }
}

/**
 * Short-lived ticket for URL-based reads (avatars, media downloads).
 *
 * `<img src>` and plain download links cannot send an Authorization header, so
 * the long-lived session token used to ride in the URL and land in nginx access
 * logs and browser history. The ticket is signed, scoped to media reads only,
 * and re-checks the live session row on every use: revoking a staff member
 * still kills it immediately.
 */
const MEDIA_TICKET_TTL_MS = 24 * 60 * 60 * 1000;

export function issueMediaTicket(token: string | undefined | null): { ticket: string; expiresAt: number } {
  if (!authContext(token)) throw Object.assign(new Error('unauthorized'), { statusCode: 401 });
  const parts = String(token).split('.');
  const sessionId = parts[1] ?? '';
  let legacy = '0';
  if (parts[0] === 'v2') {
    try {
      const row = getDb().prepare('SELECT 1 AS hit FROM auth_sessions WHERE session_id = ?').get(sessionId);
      if (!row) legacy = '1';
    } catch {
      /* no database row: keep the safer non-legacy value */
    }
  }
  const exp = Date.now() + MEDIA_TICKET_TTL_MS;
  // `legacy` stays in the wire format for compatibility; rowless v2 tickets
  // are rejected outright now (see mediaTicketContext).
  const payload = `mt1.${exp}.${sessionId}.0`;
  return { ticket: `${payload}.${sign(payload)}`, expiresAt: exp };
}

export function mediaTicketContext(ticket: string | undefined | null): AuthContext | null {
  if (!ticket) return null;
  const parts = String(ticket).split('.');
  if (parts.length !== 5 || parts[0] !== 'mt1') return null;
  const [, expRaw, sessionId, legacy, sig] = parts;
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || exp < Date.now()) return null;
  if (!safeEqual(sig, sign(`mt1.${expRaw}.${sessionId}.${legacy}`))) return null;
  if (legacy !== '0') return null;
  try {
    const row = getDb().prepare('SELECT role, account_id, revoked, staff_user_id FROM auth_sessions WHERE session_id = ?').get(sessionId) as
      | { role?: string; account_id?: string | null; revoked?: number; staff_user_id?: string | null }
      | undefined;
    if (!row) return null;
    if (row.revoked) return null;
    if (row.role === 'staff') {
      const staff = row.staff_user_id
        ? getDb().prepare('SELECT id, account_id FROM staff_users WHERE id = ?').get(row.staff_user_id) as
          | { id: string; account_id: string | null }
          | undefined
        : undefined;
      if (!staff) return null;
      return { role: 'staff', accountId: staff.account_id || null, staffUserId: staff.id };
    }
    return row.role === 'admin' ? { role: 'admin', accountId: row.account_id ?? null, staffUserId: null } : null;
  } catch {
    return null;
  }
}

export function tokenFromRequest(headers: { authorization?: string | string[] | undefined }): string | undefined {
  const header = Array.isArray(headers.authorization) ? headers.authorization[0] : headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice(7) : undefined;
}

export function authContextFromRequest(headers: { authorization?: string | string[] | undefined }): AuthContext | null {
  return authContext(tokenFromRequest(headers));
}

/** Revokes one staff user's sessions, or all staff sessions for an account. */
export function revokeStaffSessions(accountId: string, staffUserId?: string): void {
  if (staffUserId) getDb().prepare("UPDATE auth_sessions SET revoked = 1 WHERE role = 'staff' AND staff_user_id = ?").run(staffUserId);
  else getDb().prepare("UPDATE auth_sessions SET revoked = 1 WHERE role = 'staff' AND account_id = ?").run(accountId);
}

export function verifyToken(token: string | undefined | null): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 4 || !['v2', 'v3'].includes(parts[0])) return false;
  const [, sessionId, expRaw, sig] = parts;
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || exp < Date.now()) return false;
  if (!sessionId || sessionId.length < 8 || sessionId.length > 64) return false;
  return safeEqual(sig, sign(`${parts[0]}.${sessionId}.${exp}`));
}

/**
 * Short-lived, single-use ticket for the WebSocket handshake.
 *
 * Browsers cannot set headers on a WebSocket, so the bearer token used to ride
 * in the URL and ended up in every access log and proxy trace. A 60-second
 * ticket that is consumed on first use has the same convenience without the
 * long-lived secret in the logs. Consumption revalidates the issuing token
 * so intervening binding changes and revocation take effect before upgrade.
 */
const wsTickets = new Map<string, { exp: number; token: string }>();
const WS_TICKET_TTL_MS = 60_000;

export function issueWsTicket(token: string | undefined | null): string {
  const now = Date.now();
  for (const [key, value] of wsTickets) {
    if (value.exp < now) wsTickets.delete(key);
  }
  if (!authContext(token)) throw Object.assign(new Error('unauthorized'), { statusCode: 401 });
  const ticket = randomBytes(18).toString('base64url');
  wsTickets.set(ticket, { exp: now + WS_TICKET_TTL_MS, token: token! });
  return ticket;
}

export function consumeWsTicket(ticket: string | undefined | null): (AuthContext & { token: string }) | null {
  const entry = typeof ticket === 'string' ? wsTickets.get(ticket) : undefined;
  if (!entry) return null;
  wsTickets.delete(ticket as string);
  const context = entry.exp > Date.now() ? authContext(entry.token) : null;
  return context ? { ...context, token: entry.token } : null;
}
