import { createDecipheriv, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

/**
 * OpenWA (Baileys) only serves media it saved to its own store. History rows often have no
 * stored bytes, but the raw WAMessage proto (URL + mediaKey) lives in
 * `baileys_stored_messages`. This module re-downloads and decrypts that media on demand.
 */

interface MediaCandidate {
  kind: 'image' | 'video' | 'audio' | 'document' | 'sticker';
  content: any;
}

const MEDIA_KEYS: Array<[string, MediaCandidate['kind']]> = [
  ['imageMessage', 'image'],
  ['videoMessage', 'video'],
  ['audioMessage', 'audio'],
  ['documentMessage', 'document'],
  ['stickerMessage', 'sticker'],
];

const HKDF_INFO: Record<MediaCandidate['kind'], string> = {
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
  document: 'Document',
  sticker: 'Image',
};

function reviveBuffers(_key: string, value: any) {
  if (value && typeof value === 'object' && value.type === 'Buffer' && value.data != null) {
    try {
      return Array.isArray(value.data) ? Buffer.from(value.data) : Buffer.from(String(value.data), 'base64');
    } catch {
      return value;
    }
  }
  return value;
}

function parseStoredMessage(serialized: string): any {
  try {
    return JSON.parse(serialized, reviveBuffers);
  } catch {
    return null;
  }
}

/** Finds the media content inside wrappers such as ephemeral / view-once / captioned documents. */
function findMedia(node: any, depth = 0): MediaCandidate | null {
  if (!node || typeof node !== 'object' || depth > 6) return null;
  for (const [key, kind] of MEDIA_KEYS) {
    const content = node[key];
    if (content && typeof content === 'object' && (content.url || content.directPath)) {
      return { kind, content };
    }
  }
  for (const wrapper of [
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'documentWithCaptionMessage',
    'editedMessage',
    'deviceSentMessage',
    'albumMessage',
  ]) {
    if (node[wrapper]?.message) {
      const hit = findMedia(node[wrapper].message, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function candidateDbPaths(): string[] {
  const fromEnv = process.env.OPENWA_DB_PATH;
  const cwd = process.cwd();
  return [
    ...(fromEnv ? [path.resolve(fromEnv)] : []),
    ...(config.openwaDbPath ? [path.resolve(config.openwaDbPath)] : []),
    path.resolve(cwd, '../OpenWA/data/openwa.sqlite'),
    path.resolve(cwd, 'OpenWA/data/openwa.sqlite'),
  ];
}

/**
 * One shared read-only handle instead of open/close per query.
 *
 * These helpers are called in loops — `lookupLidPhone` once per message row and
 * once per group participant — so opening the gateway's SQLite file (parse the
 * schema, acquire locks) on every single call turned one chat read into
 * hundreds of opens. Read-only keeps us from ever writing into OpenWA's own
 * database, and SQLite/WAL happily serves concurrent readers.
 */
let cachedDb: { db: DatabaseSync; path: string } | null = null;

function openDb(): { db: DatabaseSync; path: string } | null {
  if (cachedDb) return cachedDb;
  for (const dbPath of candidateDbPaths()) {
    if (!existsSync(dbPath)) continue;
    try {
      cachedDb = { db: new DatabaseSync(dbPath, { readOnly: true }), path: dbPath };
      return cachedDb;
    } catch {
      // A WAL database open read-only still needs write access to the `-shm`
      // sidecar, which fails when the gateway runs as another user. Open it
      // normally but pin the connection to read-only so we can never write into
      // OpenWA's own database.
      try {
        const db = new DatabaseSync(dbPath);
        db.exec('PRAGMA query_only = 1');
        cachedDb = { db, path: dbPath };
        return cachedDb;
      } catch {
        /* try the next candidate */
      }
    }
  }
  return null;
}

/** Drops the cached handle (file replaced, or a query failed). */
function resetDb(): void {
  try {
    cachedDb?.db.close();
  } catch {
    /* ignore */
  }
  cachedDb = null;
}

/** Resolve a short message key to the full serialized id OpenWA stores (for reply/quote). */
export function lookupStoredMessageId(sessionId: string, messageId: string): string | null {
  const id = String(messageId ?? '').trim();
  if (!id || !sessionId) return null;
  const opened = openDb();
  if (!opened) return null;
  try {
    const exact = opened.db
      .prepare('SELECT waMessageId FROM baileys_stored_messages WHERE sessionId = ? AND waMessageId = ? LIMIT 1')
      .get(sessionId, id) as { waMessageId?: string } | undefined;
    if (exact?.waMessageId) return exact.waMessageId;
    const rowByUuid = opened.db
      .prepare('SELECT waMessageId FROM messages WHERE sessionId = ? AND (waMessageId = ? OR id = ?) LIMIT 1')
      .get(sessionId, id, id) as { waMessageId?: string } | undefined;
    if (rowByUuid?.waMessageId) return rowByUuid.waMessageId;
    const short = id.split('_').pop() ?? id;
    if (short.length >= 5) {
      const row = opened.db
        .prepare(
          'SELECT waMessageId FROM baileys_stored_messages WHERE sessionId = ? AND waMessageId LIKE ? ORDER BY createdAt DESC LIMIT 1',
        )
        .get(sessionId, `%${short}`) as { waMessageId?: string } | undefined;
      if (row?.waMessageId) return row.waMessageId;
    }
    return null;
  } catch {
    resetDb();
    return null;
  } finally {
    /* the handle is shared and stays open (see resetDb) */
  }
}

const phoneLidsCache = new Map<string, { value: string[]; at: number }>();

/** All LIDs OpenWA knows for a phone (so LID-authored messages match the participant). */
export function lookupLidsForPhone(phone: string): string[] {
  const digits = String(phone ?? '').replace(/\D/g, '');
  if (!digits) return [];
  const cached = phoneLidsCache.get(digits);
  if (cached && Date.now() - cached.at < LID_CACHE_MS) return cached.value;
  const opened = openDb();
  if (!opened) return [];
  try {
    const rows = opened.db
      .prepare('SELECT lid FROM lid_mappings WHERE phone = ? LIMIT 5')
      .all(digits) as { lid?: string }[];
    const value = rows.map((row) => String(row.lid ?? '').replace(/\D/g, '')).filter(Boolean);
    phoneLidsCache.set(digits, { value, at: Date.now() });
    return value;
  } catch {
    // A failed read usually means the file was replaced under us; drop the
    // handle so the next call reopens it instead of failing forever.
    resetDb();
    return [];
  } finally {
    /* the handle is shared and stays open (see resetDb) */
  }
}

const lidPhoneCache = new Map<string, { value: string | null; at: number }>();
const LID_CACHE_MS = 5 * 60 * 1000;

/** Sender identity from OpenWA's stored Baileys proto (older group rows often lack `author`). */
export function lookupStoredSender(
  sessionId: string,
  messageId: string,
): { participant: string | null; pushName: string | null } | null {
  const lookup = loadStoredMessage(sessionId, [messageId]);
  if (!lookup) return null;
  const message = lookup.message ?? {};
  const key = message.key ?? {};
  const participant = String(key.participant ?? message.participant ?? '');
  const pushName = String(message.pushName ?? message.verifiedBizName ?? '').trim();
  if (!participant && !pushName) return null;
  return { participant: participant || null, pushName: pushName || null };
}

/** Batch variant of {@link lookupStoredSender} (one DB open for a whole chat page). */
export function lookupStoredSenders(
  sessionId: string,
  messageIds: string[],
): Map<string, { participant: string | null; pushName: string | null }> {
  const result = new Map<string, { participant: string | null; pushName: string | null }>();
  const ids = Array.from(new Set(messageIds.filter(Boolean)));
  if (!sessionId || ids.length === 0) return result;
  const opened = openDb();
  if (!opened) return result;
  try {
    const exact = opened.db.prepare(
      'SELECT waMessageId, serializedMessage FROM baileys_stored_messages WHERE sessionId = ? AND waMessageId = ? LIMIT 1',
    );
    const suffix = opened.db.prepare(
      'SELECT waMessageId, serializedMessage FROM baileys_stored_messages WHERE sessionId = ? AND waMessageId LIKE ? ORDER BY createdAt DESC LIMIT 1',
    );
    const rowExact = opened.db.prepare(
      'SELECT waMessageId, author, chatName, metadata FROM messages WHERE sessionId = ? AND waMessageId = ? LIMIT 1',
    );
    const rowSuffix = opened.db.prepare(
      'SELECT waMessageId, author, chatName, metadata FROM messages WHERE sessionId = ? AND waMessageId LIKE ? ORDER BY createdAt DESC LIMIT 1',
    );
    for (const id of ids) {
      let row = exact.get(sessionId, id) as { waMessageId?: string; serializedMessage?: string } | undefined;
      let short = String(id).split('_').pop() ?? '';
      if (!row?.serializedMessage) {
        if (short.length >= 5) {
          row = suffix.get(sessionId, `%${short}`) as { waMessageId?: string; serializedMessage?: string } | undefined;
        }
      }
      if (row?.serializedMessage) {
        const parsed = parseStoredMessage(row.serializedMessage);
        if (parsed) {
          const message = parsed.message ?? parsed;
          const key = parsed.key ?? message.key ?? {};
          const participant = String(key.participant ?? message.participant ?? '');
          const pushName = String(parsed.pushName ?? message.pushName ?? '').trim();
          if (participant || pushName) {
            result.set(id, { participant: participant || null, pushName: pushName || null });
            continue;
          }
        }
      }
      // Fall back to OpenWA's own message row (some legacy rows only have `author` there).
      let metaRow = rowExact.get(sessionId, id) as
        | { author?: string | null; chatName?: string | null; metadata?: string | null }
        | undefined;
      if (!metaRow && short.length >= 5) {
        metaRow = rowSuffix.get(sessionId, `%${short}`) as
          | { author?: string | null; chatName?: string | null; metadata?: string | null }
          | undefined;
      }
      if (!metaRow) continue;
      let participant = String(metaRow.author ?? '');
      if (!participant && metaRow.metadata) {
        try {
          const meta = JSON.parse(metaRow.metadata);
          participant = String(meta?.author ?? meta?.participant ?? meta?.sender ?? '');
        } catch {
          /* ignore */
        }
      }
      const pushName = String(metaRow.chatName ?? '').trim();
      if (participant || (pushName && pushName !== '?')) {
        result.set(id, { participant: participant || null, pushName: pushName && pushName !== '?' ? pushName : null });
      }
    }
    return result;
  } catch {
    resetDb();
    return result;
  } finally {
    /* the handle is shared and stays open (see resetDb) */
  }
}

/** lid -> E.164 phone from OpenWA's persisted mapping table (best effort). */
export function lookupLidPhone(lid: string): string | null {
  const digits = String(lid ?? '').replace(/\D/g, '');
  if (!digits) return null;
  const cached = lidPhoneCache.get(digits);
  if (cached && Date.now() - cached.at < LID_CACHE_MS) return cached.value;
  const opened = openDb();
  if (!opened) return null;
  try {
    const row = opened.db
      .prepare('SELECT phone FROM lid_mappings WHERE lid = ? LIMIT 1')
      .get(digits) as { phone?: string | null } | undefined;
    const phone = String(row?.phone ?? '').replace(/\D/g, '');
    const value = phone || null;
    lidPhoneCache.set(digits, { value, at: Date.now() });
    return value;
  } catch {
    resetDb();
    return null;
  } finally {
    /* the handle is shared and stays open (see resetDb) */
  }
}

interface StoredLookup {
  message: any;
  id: string;
  path: string;
}

function loadStoredMessage(sessionId: string, messageIds: string[], shortIds: string[] = []): StoredLookup | null {
  const opened = openDb();
  if (!opened) return null;
  try {
    const exact = opened.db.prepare(
      'SELECT waMessageId, serializedMessage FROM baileys_stored_messages WHERE sessionId = ? AND waMessageId = ? ORDER BY createdAt DESC LIMIT 1',
    );
    for (const id of messageIds) {
      if (!id) continue;
      const row = exact.get(sessionId, id) as { waMessageId?: string; serializedMessage?: string } | undefined;
      if (row?.serializedMessage) {
        const parsed = parseStoredMessage(row.serializedMessage);
        if (parsed) return { message: parsed, id: String(row.waMessageId ?? id), path: opened.path };
      }
    }
    // WhatsApp ids differ by the `true_<chat>_` prefix; the trailing key id is stable.
    const suffix = opened.db.prepare(
      "SELECT waMessageId, serializedMessage FROM baileys_stored_messages WHERE sessionId = ? AND waMessageId LIKE ? ORDER BY createdAt DESC LIMIT 5",
    );
    for (const short of [...shortIds, ...messageIds.map((id) => String(id).split('_').pop() ?? '')]) {
      if (!short || short.length < 5) continue;
      const rows = suffix.all(sessionId, `%${short}`) as { waMessageId?: string; serializedMessage?: string }[];
      for (const row of rows) {
        if (!row.serializedMessage) continue;
        const parsed = parseStoredMessage(row.serializedMessage);
        if (parsed) return { message: parsed, id: String(row.waMessageId ?? short), path: opened.path };
      }
    }
    return null;
  } catch {
    resetDb();
    return null;
  } finally {
    /* the handle is shared and stays open (see resetDb) */
  }
}

function deriveKey(mediaKey: Buffer, kind: MediaCandidate['kind']) {
  const expanded = Buffer.from(hkdfSync('sha256', mediaKey, Buffer.alloc(32), Buffer.from(`WhatsApp ${HKDF_INFO[kind]} Keys`), 112));
  return {
    iv: expanded.subarray(0, 16),
    cipherKey: expanded.subarray(16, 48),
    macKey: expanded.subarray(48, 80),
  };
}

async function downloadAndDecrypt(candidate: MediaCandidate): Promise<{ bytes: Buffer; contentType: string }> {
  const { content, kind } = candidate;
  const directPath = String(content.directPath || '');
  if (!content.url && (!directPath.startsWith('/') || directPath.startsWith('//') || directPath.includes('\\'))) {
    throw new Error('这条消息没有可下载的媒体地址');
  }
  const url = new URL(String(content.url || `https://mmg.whatsapp.net${directPath}`));
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      !(url.hostname === 'whatsapp.net' || url.hostname.endsWith('.whatsapp.net'))) {
    throw new Error('媒体地址不是 WhatsApp CDN');
  }
  if (!content.mediaKey) throw new Error('这条消息缺少媒体密钥');
  const mediaKey = Buffer.isBuffer(content.mediaKey)
    ? content.mediaKey
    : typeof content.mediaKey === 'string' ? Buffer.from(content.mediaKey, 'base64') : Buffer.from(content.mediaKey);
  if (mediaKey.length !== 32) throw new Error('媒体密钥长度错误');
  const { iv, cipherKey, macKey } = deriveKey(mediaKey, kind);

  const res = await fetch(url.toString(), {
    headers: {
      Origin: 'https://web.whatsapp.com',
      Referer: 'https://web.whatsapp.com/',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`WhatsApp 媒体地址返回 ${res.status}`);
  const encrypted = Buffer.from(await res.arrayBuffer());
  if (encrypted.length <= 10) throw new Error('媒体数据为空');

  const body = encrypted.subarray(0, encrypted.length - 10);
  const mac = encrypted.subarray(encrypted.length - 10);
  const expected = createHmac('sha256', macKey).update(iv).update(body).digest();
  if (!timingSafeEqual(expected.subarray(0, 10), mac)) throw new Error('媒体校验失败（链接可能已过期）');

  const decipher = createDecipheriv('aes-256-cbc', cipherKey, iv);
  const bytes = Buffer.concat([decipher.update(body), decipher.final()]);
  const contentType = String(content.mimetype || (kind === 'audio' ? 'audio/ogg' : 'application/octet-stream'));
  return { bytes, contentType };
}

export function trimMediaCaches(): void {
  for (const map of [phoneLidsCache, lidPhoneCache, recoveryFailures]) {
    if (map.size <= 5000) continue;
    const drop = map.size - 4000;
    let removed = 0;
    for (const key of map.keys()) {
      map.delete(key);
      removed += 1;
      if (removed >= drop) break;
    }
  }
}

const recoveryFailures = new Map<string, number>();
const RECOVERY_FAILURE_TTL = 10 * 60 * 1000;

/**
 * Best-effort recovery of media OpenWA never stored. Returns null when the OpenWA database is
 * unreachable, the message was evicted, or WhatsApp’s media URL has expired.
 */
export async function recoverOpenwaMedia(
  sessionId: string,
  messageIds: string[],
  createdAt?: number,
): Promise<{ bytes: Buffer; contentType: string } | null> {
  if (!sessionId) return null;
  // WhatsApp media links expire; retrying a week-old message only stalls the chat for seconds.
  if (createdAt && Date.now() - createdAt > 7 * 86400000) return null;
  const marker = JSON.stringify([sessionId, messageIds[0] ?? '']);
  const failedAt = recoveryFailures.get(marker);
  if (failedAt && Date.now() - failedAt < RECOVERY_FAILURE_TTL) return null;
  const lookup = loadStoredMessage(sessionId, messageIds.filter(Boolean));
  if (!lookup) {
    console.info(`[media-recover] no stored message for ${messageIds[0] ?? ''}`);
    recoveryFailures.set(marker, Date.now());
    return null;
  }
  const candidate = findMedia(lookup.message?.message ?? lookup.message);
  if (!candidate) {
    console.info(`[media-recover] stored ${lookup.id} has no media content`);
    recoveryFailures.set(marker, Date.now());
    return null;
  }
  try {
    return await downloadAndDecrypt(candidate);
  } catch (error: any) {
    // Journal-friendly line: explains why a fallback recovery produced no bytes.
    console.warn(`[media-recover] ${candidate.kind} ${lookup.id}: ${error?.message ?? String(error)}`);
    recoveryFailures.set(marker, Date.now());
    return null;
  }
}

/** Diagnostic payload for the media-debug route. */
export function diagnoseOpenwaMedia(sessionId: string, messageIds: string[]) {
  const paths = candidateDbPaths().map((candidate) => ({ path: candidate, exists: existsSync(candidate) }));
  const lookup = loadStoredMessage(sessionId, messageIds.filter(Boolean));
  const candidate = lookup ? findMedia(lookup.message?.message ?? lookup.message) : null;
  let urlHost = '';
  try {
    urlHost = candidate?.content?.url ? new URL(String(candidate.content.url)).host : '';
  } catch {
    urlHost = '';
  }
  return {
    dbPaths: paths,
    storedFound: Boolean(lookup),
    storedId: lookup?.id ?? null,
    dbUsed: lookup?.path ?? null,
    messageKeys: lookup ? Object.keys(lookup.message?.message ?? lookup.message ?? {}).slice(0, 30) : [],
    mediaKind: candidate?.kind ?? null,
    hasUrl: Boolean(candidate?.content?.url),
    hasMediaKey: Boolean(candidate?.content?.mediaKey),
    urlHost,
  };
}
