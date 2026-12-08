import { createDecipheriv, createHmac, hkdfSync } from 'node:crypto';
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
    '/home/ubuntu/WASAPP/OpenWA/data/openwa.sqlite',
  ];
}

function loadStoredMessage(sessionId: string, messageIds: string[]): any {
  for (const dbPath of candidateDbPaths()) {
    if (!existsSync(dbPath)) continue;
    let db: DatabaseSync | null = null;
    try {
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
      } catch {
        // Some SQLite/WAL combinations refuse read-only opens; reading still does not write.
        db = new DatabaseSync(dbPath);
      }
      const statement = db.prepare(
        'SELECT serializedMessage FROM baileys_stored_messages WHERE sessionId = ? AND waMessageId = ? ORDER BY createdAt DESC LIMIT 1',
      );
      for (const id of messageIds) {
        if (!id) continue;
        const row = statement.get(sessionId, id) as { serializedMessage?: string } | undefined;
        if (row?.serializedMessage) {
          const parsed = parseStoredMessage(row.serializedMessage);
          if (parsed) return parsed;
        }
      }
    } catch {
      /* wrong path / PostgreSQL / schema mismatch: try the next candidate */
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }
  return null;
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
  if (!content.url) throw new Error('这条消息没有可下载的媒体地址');
  if (!content.mediaKey) throw new Error('这条消息缺少媒体密钥');
  const mediaKey = Buffer.isBuffer(content.mediaKey) ? content.mediaKey : Buffer.from(content.mediaKey);
  const { iv, cipherKey, macKey } = deriveKey(mediaKey, kind);

  const res = await fetch(String(content.url), {
    headers: {
      Origin: 'https://web.whatsapp.com',
      Referer: 'https://web.whatsapp.com/',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    },
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`WhatsApp 媒体地址返回 ${res.status}`);
  const encrypted = Buffer.from(await res.arrayBuffer());
  if (encrypted.length <= 10) throw new Error('媒体数据为空');

  const body = encrypted.subarray(0, encrypted.length - 10);
  const mac = encrypted.subarray(encrypted.length - 10);
  const expected = createHmac('sha256', macKey).update(body).digest();
  if (!expected.subarray(0, 10).equals(mac)) throw new Error('媒体校验失败（链接可能已过期）');

  const decipher = createDecipheriv('aes-256-cbc', cipherKey, iv);
  const bytes = Buffer.concat([decipher.update(body), decipher.final()]);
  const contentType = String(content.mimetype || (kind === 'audio' ? 'audio/ogg' : 'application/octet-stream'));
  return { bytes, contentType };
}

/**
 * Best-effort recovery of media OpenWA never stored. Returns null when the OpenWA database is
 * unreachable, the message was evicted, or WhatsApp’s media URL has expired.
 */
export async function recoverOpenwaMedia(
  sessionId: string,
  messageIds: string[],
): Promise<{ bytes: Buffer; contentType: string } | null> {
  if (!sessionId) return null;
  let stored: any = null;
  try {
    stored = loadStoredMessage(sessionId, messageIds.filter(Boolean));
  } catch {
    return null;
  }
  if (!stored) return null;
  const candidate = findMedia(stored?.message ?? stored);
  if (!candidate) return null;
  try {
    return await downloadAndDecrypt(candidate);
  } catch (error: any) {
    // Journal-friendly line: explains why a fallback recovery produced no bytes.
    console.warn(`[media-recover] ${candidate.kind}: ${error?.message ?? String(error)}`);
    return null;
  }
}
