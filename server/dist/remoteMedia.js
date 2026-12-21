import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
/**
 * Server-side fetch for images dragged out of another web page. The browser
 * cannot read a cross-origin image itself, so the authenticated CRM server
 * downloads it with strict limits:
 * - http/https only, no embedded credentials, URL length capped
 * - hostname must resolve only to public unicast addresses (SSRF guard), and
 *   the validated address is pinned for the connection so a second DNS answer
 *   cannot redirect the request into the private network
 * - redirects are re-validated (max 3)
 * - raster image content types only, 25MB cap, 20 second total timeout
 */
export const REMOTE_IMAGE_MAX_BYTES = 25 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 20_000;
const ALLOWED_IMAGE_TYPES = new Set([
    'image/jpeg',
    'image/jpg',
    'image/png',
    'image/webp',
    'image/gif',
    'image/bmp',
    'image/avif',
]);
export class RemoteImageError extends Error {
    statusCode;
    constructor(message, statusCode = 400) {
        super(message);
        this.name = 'RemoteImageError';
        this.statusCode = statusCode;
    }
}
export function isPublicAddress(ip) {
    const family = isIP(ip);
    if (family === 4)
        return isPublicIPv4(ip);
    if (family === 6)
        return isPublicIPv6(ip);
    return false;
}
function isPublicIPv4(ip) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
        return false;
    const [a, b, c] = parts;
    if (a === 0 || a === 10 || a === 127)
        return false; // this-network, private, loopback
    if (a === 100 && b >= 64 && b <= 127)
        return false; // carrier-grade NAT
    if (a === 169 && b === 254)
        return false; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31)
        return false; // private
    if (a === 192 && b === 168)
        return false; // private
    if (a === 192 && b === 0 && (c === 0 || c === 2))
        return false; // IETF protocol / TEST-NET-1
    if (a === 198 && (b === 18 || b === 19))
        return false; // benchmarking
    if (a === 198 && b === 51 && c === 100)
        return false; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113)
        return false; // TEST-NET-3
    if (a >= 224)
        return false; // multicast, reserved, broadcast
    return true;
}
function ipv6Groups(ip) {
    let value = ip.split('%')[0].toLowerCase();
    if (value.includes('.')) {
        // Embedded IPv4 tail such as ::ffff:127.0.0.1
        const cut = value.lastIndexOf(':');
        if (cut < 0)
            return null;
        const v4 = value.slice(cut + 1).split('.').map(Number);
        if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
            return null;
        value = `${value.slice(0, cut + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
    }
    const halves = value.split('::');
    if (halves.length > 2)
        return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    if (halves.length === 1 && left.length !== 8)
        return null;
    const fill = 8 - left.length - right.length;
    if (halves.length === 2 && fill < 0)
        return null;
    const raw = [...left, ...Array(halves.length === 2 ? fill : 0).fill('0'), ...right];
    const groups = raw.map((part) => (/^[0-9a-f]{1,4}$/.test(part) ? parseInt(part, 16) : NaN));
    if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g)))
        return null;
    return groups;
}
function isPublicIPv6(ip) {
    const groups = ipv6Groups(ip);
    if (!groups)
        return false;
    // Only global unicast (2000::/3). Loopback, unspecified, IPv4-mapped
    // (::ffff:0:0/96), NAT64 (64:ff9b::/96), ULA and link-local all fall outside.
    if ((groups[0] & 0xe000) !== 0x2000)
        return false;
    if (groups[0] === 0x2001 && groups[1] === 0x0db8)
        return false; // documentation
    if (groups[0] === 0x2001 && groups[1] === 0x0000)
        return false; // Teredo
    if (groups[0] === 0x2002)
        return false; // 6to4
    if (groups[0] === 0x2001 && (groups[1] & 0xfff0) === 0x0010)
        return false; // ORCHID
    if (groups[0] === 0x2001 && (groups[1] & 0xfff0) === 0x0020)
        return false; // ORCHIDv2
    return true;
}
function addressAllowed(ip, allowLoopback) {
    if (allowLoopback) {
        const lower = ip.toLowerCase();
        if (lower === '::1' || lower.startsWith('127.'))
            return isIP(ip) === 4 || isIP(ip) === 6;
    }
    return isPublicAddress(ip);
}
async function resolveTarget(rawUrl, allowLoopback, lookupImpl) {
    if (rawUrl.length > 4096)
        throw new RemoteImageError('图片地址过长');
    let url;
    try {
        url = new URL(rawUrl);
    }
    catch {
        throw new RemoteImageError('图片地址格式不正确');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
        throw new RemoteImageError('只支持 http/https 图片地址');
    if (url.username || url.password)
        throw new RemoteImageError('图片地址不能包含账号密码');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    let addresses;
    if (isIP(host)) {
        addresses = [{ address: host, family: isIP(host) }];
    }
    else if (/^localhost$/i.test(host)) {
        addresses = [{ address: '127.0.0.1', family: 4 }];
    }
    else {
        try {
            addresses = await lookupImpl(host, { all: true, verbatim: true });
        }
        catch {
            throw new RemoteImageError('无法解析图片地址', 502);
        }
    }
    if (!addresses || addresses.length === 0)
        throw new RemoteImageError('无法解析图片地址', 502);
    for (const entry of addresses) {
        if (!addressAllowed(entry.address, allowLoopback))
            throw new RemoteImageError('不允许访问内网地址');
    }
    return { url, addresses };
}
function pinnedLookup(addresses) {
    return ((_hostname, options, callback) => {
        let opts = options;
        let cb = callback;
        if (typeof opts === 'function') {
            cb = opts;
            opts = {};
        }
        if (opts && opts.all)
            cb(null, addresses);
        else
            cb(null, addresses[0].address, addresses[0].family);
    });
}
function requestOnce(target, timeoutMs) {
    return new Promise((resolve, reject) => {
        const options = {
            method: 'GET',
            lookup: pinnedLookup(target.addresses),
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
                Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
                'Accept-Encoding': 'identity',
            },
            timeout: timeoutMs,
        };
        const onResponse = (res) => {
            const status = res.statusCode || 0;
            if ([301, 302, 303, 307, 308].includes(status)) {
                const location = res.headers.location;
                res.resume();
                if (!location) {
                    reject(new RemoteImageError('图片地址重定向无效', 502));
                    return;
                }
                try {
                    resolve({ redirect: new URL(location, target.url).toString() });
                }
                catch {
                    reject(new RemoteImageError('图片地址重定向无效', 502));
                }
                return;
            }
            if (status < 200 || status >= 300) {
                res.resume();
                reject(new RemoteImageError(`图片地址返回 HTTP ${status}`, 502));
                return;
            }
            resolve({ res });
        };
        const req = target.url.protocol === 'https:'
            ? httpsRequest(target.url, options, onResponse)
            : httpRequest(target.url, options, onResponse);
        req.on('timeout', () => req.destroy(new RemoteImageError('获取图片超时', 504)));
        req.on('error', (err) => {
            reject(err instanceof RemoteImageError ? err : new RemoteImageError('无法连接图片地址', 502));
        });
        req.end();
    });
}
function readLimited(res, maxBytes, timeoutMs) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        const finish = (err) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            if (err)
                reject(err);
            else
                resolve(Buffer.concat(chunks));
        };
        const timer = setTimeout(() => {
            const err = new RemoteImageError('获取图片超时', 504);
            finish(err);
            res.destroy();
        }, Math.max(500, timeoutMs));
        res.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
                const err = new RemoteImageError('图片超过 25MB', 413);
                finish(err);
                res.destroy();
                return;
            }
            chunks.push(chunk);
        });
        res.on('end', () => finish());
        res.on('error', () => finish(new RemoteImageError('读取图片失败', 502)));
        res.on('aborted', () => finish(new RemoteImageError('读取图片失败', 502)));
        res.on('close', () => {
            if (!settled && !res.complete)
                finish(new RemoteImageError('读取图片失败', 502));
        });
    });
}
function normalizeContentType(raw) {
    const value = Array.isArray(raw) ? raw[0] : raw || '';
    return value.split(';')[0].trim().toLowerCase();
}
function filenameFor(finalUrl, mimetype) {
    const extension = mimetype === 'image/jpeg' ? 'jpg' : mimetype.split('/')[1] || 'png';
    let base = '';
    try {
        base = decodeURIComponent(finalUrl.pathname.split('/').filter(Boolean).pop() || '');
    }
    catch {
        base = '';
    }
    base = base.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim();
    if (!base)
        base = `web-image-${Date.now()}.${extension}`;
    else if (!/\.[a-z0-9]{2,5}$/i.test(base))
        base = `${base}.${extension}`;
    if (base.length > 100) {
        const dot = base.lastIndexOf('.');
        const suffix = dot > 0 && base.length - dot <= 6 ? base.slice(dot) : '';
        base = base.slice(0, 90 - suffix.length) + suffix;
    }
    return base;
}
export async function fetchRemoteImage(rawUrl, opts = {}) {
    const allowLoopback = Boolean(opts.allowLoopback);
    const maxBytes = opts.maxBytes ?? REMOTE_IMAGE_MAX_BYTES;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const lookupImpl = opts.lookup ?? dnsLookup;
    const deadline = Date.now() + timeoutMs;
    let current = String(rawUrl ?? '').trim();
    if (!current)
        throw new RemoteImageError('缺少图片地址');
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const target = await resolveTarget(current, allowLoopback, lookupImpl);
        const remaining = deadline - Date.now();
        if (remaining <= 0)
            throw new RemoteImageError('获取图片超时', 504);
        const outcome = await requestOnce(target, remaining);
        if ('redirect' in outcome) {
            current = outcome.redirect;
            continue;
        }
        const { res } = outcome;
        const declared = Number(res.headers['content-length'] ?? 0);
        if (Number.isFinite(declared) && declared > maxBytes) {
            res.destroy();
            throw new RemoteImageError('图片超过 25MB', 413);
        }
        const rawType = normalizeContentType(res.headers['content-type']);
        if (!ALLOWED_IMAGE_TYPES.has(rawType)) {
            res.resume();
            throw new RemoteImageError('该地址不是可发送的图片格式（支持 JPG/PNG/WebP/GIF/BMP/AVIF）', 415);
        }
        const buffer = await readLimited(res, maxBytes, Math.max(500, deadline - Date.now()));
        if (buffer.length === 0)
            throw new RemoteImageError('图片内容为空', 502);
        const mimetype = rawType === 'image/jpg' ? 'image/jpeg' : rawType;
        return {
            buffer,
            mimetype,
            filename: filenameFor(target.url, mimetype),
            finalUrl: target.url.href,
        };
    }
    throw new RemoteImageError('图片地址重定向次数过多', 502);
}
