import { createHmac, timingSafeEqual } from 'node:crypto';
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

export function checkAccessKey(key: string): boolean {
  return safeEqual(key ?? '', currentAccessKey());
}

export function issueToken(): string {
  // Deliberately not derived from the access key: changing the key must not sign the
  // operator out of the session they are using to change it.
  return createHmac('sha256', config.tokenSecret).update('wa-crm-session-v2').digest('hex');
}

export function verifyToken(token: string | undefined | null): boolean {
  if (!token) return false;
  return safeEqual(token, issueToken());
}
