import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { verifyToken } from './auth.js';

/**
 * Small in-process rate limiter for the CRM API.
 *
 * No extra runtime dependency (the server must stay deployable with a plain
 * `git pull`), fixed window per client, and the gateway's webhook deliveries are
 * never throttled: dropping them would lose customer messages.
 *
 * The key is the bearer token when one is present (hashed, never stored raw),
 * so all users behind one nginx proxy get independent buckets even without
 * trust-proxy. Unauthenticated traffic falls back to the socket address; when
 * `trustProxy` is set the first X-Forwarded-For hop is used instead.
 */
export interface RateLimitOptions {
  max?: number;
  windowMs?: number;
  /** @deprecated client IP comes from Fastify's trustProxy configuration now. */
  trustProxy?: boolean;
}

interface Bucket {
  count: number;
  resetAt: number;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

const MAX_BUCKETS = 50_000;

export function createRateLimiter({ max = 1200, windowMs = 60_000 }: RateLimitOptions = {}) {
  const buckets = new Map<string, Bucket>();
  let nextSweep = 0;

  return function hit(key: string, now = Date.now()): RateLimitResult {
    if (now >= nextSweep) {
      for (const [bucketKey, bucket] of buckets) {
        if (bucket.resetAt <= now) buckets.delete(bucketKey);
      }
      // A long-running server with rotating clients must not grow forever even
      // when every bucket is still inside its window.
      if (buckets.size > MAX_BUCKETS) {
        for (const bucketKey of buckets.keys()) {
          buckets.delete(bucketKey);
          if (buckets.size <= MAX_BUCKETS / 2) break;
        }
      }
      nextSweep = now + windowMs;
    }
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    const remaining = Math.max(0, max - bucket.count);
    return {
      allowed: bucket.count <= max,
      limit: max,
      remaining,
      retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
    };
  };
}

function clientKey(headers: Record<string, unknown>, ip: string): string {
  const raw = headers.authorization;
  const value = Array.isArray(raw) ? raw[0] : raw;
  // Only a genuinely signed token gets its own bucket. Hashing arbitrary
  // `Bearer anything` values would let an anonymous client rotate fake tokens
  // and bypass the per-IP limit entirely.
  if (typeof value === 'string' && value.startsWith('Bearer ')) {
    const token = value.slice(7);
    if (verifyToken(token)) return `t:${createHash('sha256').update(token).digest('hex').slice(0, 20)}`;
  }
  return `i:${ip || 'unknown'}`;
}

/** Installs the limiter as an onRequest hook. Static files and webhooks are exempt. */
export function registerRateLimit(app: FastifyInstance, options: RateLimitOptions = {}): void {
  const limiter = createRateLimiter(options);
  app.addHook('onRequest', async (req, reply) => {
    const url = req.raw.url ?? '';
    if (!url.startsWith('/api/') || url.startsWith('/api/webhooks/')) return;
    const key = clientKey(req.headers as Record<string, unknown>, req.ip);
    const result = limiter(key);
    reply.header('X-RateLimit-Limit', String(result.limit));
    reply.header('X-RateLimit-Remaining', String(result.remaining));
    if (!result.allowed) {
      reply.header('Retry-After', String(result.retryAfterSeconds));
      return reply.code(429).send({ error: '请求过于频繁，请稍后再试' });
    }
  });
}
