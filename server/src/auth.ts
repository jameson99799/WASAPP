import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export function checkAccessKey(key: string): boolean {
  return safeEqual(key ?? '', config.accessKey);
}

export function issueToken(): string {
  return createHmac('sha256', config.tokenSecret).update(`wa-crm:${config.accessKey}`).digest('hex');
}

export function verifyToken(token: string | undefined | null): boolean {
  if (!token) return false;
  return safeEqual(token, issueToken());
}
