import { createHash } from 'node:crypto';
import { verifyToken } from './auth.js';
const MAX_BUCKETS = 50_000;
export function createRateLimiter({ max = 1200, windowMs = 60_000 } = {}) {
    const buckets = new Map();
    let nextSweep = 0;
    return function hit(key, now = Date.now()) {
        if (now >= nextSweep) {
            for (const [bucketKey, bucket] of buckets) {
                if (bucket.resetAt <= now)
                    buckets.delete(bucketKey);
            }
            // A long-running server with rotating clients must not grow forever even
            // when every bucket is still inside its window.
            if (buckets.size > MAX_BUCKETS) {
                for (const bucketKey of buckets.keys()) {
                    buckets.delete(bucketKey);
                    if (buckets.size <= MAX_BUCKETS / 2)
                        break;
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
function clientKey(headers, ip) {
    const raw = headers.authorization;
    const value = Array.isArray(raw) ? raw[0] : raw;
    // Only a genuinely signed token gets its own bucket. Hashing arbitrary
    // `Bearer anything` values would let an anonymous client rotate fake tokens
    // and bypass the per-IP limit entirely.
    if (typeof value === 'string' && value.startsWith('Bearer ')) {
        const token = value.slice(7);
        if (verifyToken(token))
            return `t:${createHash('sha256').update(token).digest('hex').slice(0, 20)}`;
    }
    return `i:${ip || 'unknown'}`;
}
/** Installs the limiter as an onRequest hook. Static files and webhooks are exempt. */
export function registerRateLimit(app, options = {}) {
    const limiter = createRateLimiter(options);
    app.addHook('onRequest', async (req, reply) => {
        const url = req.raw.url ?? '';
        if (!url.startsWith('/api/') || url.startsWith('/api/webhooks/'))
            return;
        const key = clientKey(req.headers, req.ip);
        const result = limiter(key);
        reply.header('X-RateLimit-Limit', String(result.limit));
        reply.header('X-RateLimit-Remaining', String(result.remaining));
        if (!result.allowed) {
            reply.header('Retry-After', String(result.retryAfterSeconds));
            return reply.code(429).send({ error: '请求过于频繁，请稍后再试' });
        }
    });
}
