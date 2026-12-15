import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * WhatsApp voice notes are not just "any Ogg/Opus". Field reports and the
 * OpenWA/Baileys issue trackers show the receiving clients are strict:
 *   - 48 kHz / Lavf-tagged Opus is rejected by WhatsApp mobile ("audio
 *     unavailable" / "file corrupted");
 *   - WhatsApp's own recordings are 16 kHz mono Opus and their OpusTags vendor
 *     string is "WhatsApp".
 * ffmpeg produces a valid stream but with `Lavf<version>` as vendor and 48 kHz.
 * We therefore transcode locally to 16 kHz mono and rewrite the Ogg Opus
 * header pages (sample rate + vendor) with fresh CRC-32 values.
 */

interface OggPage {
  headerType: number;
  granule: bigint;
  serial: number;
  lacing: number[];
  data: Buffer;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let r = i << 24;
    for (let j = 0; j < 8; j += 1) {
      r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0;
    }
    table[i] = r >>> 0;
  }
  return table;
})();

function oggCrc(bytes: Buffer): number {
  let crc = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = (((crc << 8) >>> 0) ^ CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

function parsePages(buf: Buffer): OggPage[] | null {
  const pages: OggPage[] = [];
  let off = 0;
  while (off + 27 <= buf.length) {
    if (buf.toString('ascii', off, off + 4) !== 'OggS') return null;
    const headerType = buf[off + 5];
    const granule = buf.readBigInt64LE(off + 6);
    const serial = buf.readUInt32LE(off + 14);
    const segCount = buf[off + 26];
    if (off + 27 + segCount > buf.length) return null;
    const lacing: number[] = [];
    let size = 0;
    for (let i = 0; i < segCount; i += 1) {
      const value = buf[off + 27 + i];
      lacing.push(value);
      size += value;
    }
    const dataStart = off + 27 + segCount;
    if (dataStart + size > buf.length) return null;
    pages.push({ headerType, granule, serial, lacing, data: Buffer.from(buf.subarray(dataStart, dataStart + size)) });
    off = dataStart + size;
  }
  if (off !== buf.length || pages.length < 3) return null;
  return pages;
}

function buildPage(page: OggPage, seq: number, lacing: number[] = page.lacing, data: Buffer = page.data): Buffer {
  const header = Buffer.alloc(27 + lacing.length);
  header.write('OggS', 0, 'ascii');
  header[4] = 0; // stream structure version
  header[5] = page.headerType;
  header.writeBigInt64LE(page.granule, 6);
  header.writeUInt32LE(page.serial, 14);
  header.writeUInt32LE(seq >>> 0, 18);
  header.writeUInt32LE(0, 22); // CRC placeholder
  header[26] = lacing.length;
  for (let i = 0; i < lacing.length; i += 1) header[27 + i] = lacing[i];
  const full = Buffer.concat([header, data]);
  full.writeUInt32LE(oggCrc(full), 22);
  return full;
}

/** True when the buffer starts with a complete OpusHead packet (Ogg/Opus). */
export function isOggOpus(buf: Buffer): boolean {
  if (buf.length < 36 || buf.toString('ascii', 0, 4) !== 'OggS') return false;
  return buf.includes(Buffer.from('OpusHead'));
}

/**
 * Rewrite an Ogg/Opus stream into the shape WhatsApp clients accept:
 * OpusHead input rate 16000 and OpusTags vendor "WhatsApp" with no comments.
 * Returns the original buffer when the layout is not the standard
 * head/tags/audio page sequence (never corrupts the stream).
 */
export function patchOggOpusForWhatsApp(input: Buffer): Buffer {
  const pages = parsePages(input);
  if (!pages) return input;
  let headPatched = false;
  let tagsPatched = false;
  const out: Buffer[] = [];
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    let { headerType, granule, lacing, data } = page;
    const magic = data.toString('ascii', 0, Math.min(8, data.length));

    if (magic === 'OpusHead' && data.length >= 19) {
      // bytes 12..15: input sample rate (informational; encoders set it to
      // their capture rate, and strict clients expect 16000 for voice notes)
      const patched = Buffer.from(data);
      patched.writeUInt32LE(16000, 12);
      data = patched;
      headPatched = true;
    } else if (magic === 'OpusTags') {
      // Only rewrite when the original page holds exactly this one packet;
      // a tags page that also starts audio packets is left untouched.
      if (lacing.length > 0 && lacing[lacing.length - 1] === 255) return input;
      const vendor = Buffer.from('WhatsApp', 'ascii');
      const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
      tags.write('OpusTags', 0, 'ascii');
      tags.writeUInt32LE(vendor.length, 8);
      vendor.copy(tags, 12);
      tags.writeUInt32LE(0, 12 + vendor.length);
      if (tags.length > 255) return input;
      data = tags;
      lacing = [tags.length];
      granule = 0n;
      headerType = page.headerType & ~0x01; // a complete single packet, no continuation
      tagsPatched = true;
    }
    out.push(buildPage({ headerType, granule, serial: page.serial, lacing, data }, index));
  }
  if (!headPatched || !tagsPatched) return input;
  return Buffer.concat(out);
}

function ffmpegCandidates(): string[] {
  const configured = String(process.env.FFMPEG_PATH ?? '').trim();
  const list = [configured, '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg'].filter(Boolean);
  return Array.from(new Set(list));
}

function runFfmpeg(binary: string, args: string[], timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    let child;
    try {
      child = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch {
      resolve(false);
      return;
    }
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 2000) stderr += String(chunk);
    });
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      finish(false);
    }, timeoutMs);
  });
}

/**
 * Transcode a recording (WebM/MP4/Ogg from any browser) into WhatsApp's native
 * voice shape: Ogg/Opus, mono, 16 kHz input rate, vendor "WhatsApp".
 * Returns null when no usable ffmpeg is present or it fails; the caller then
 * falls back to the gateway transcoder / original bytes.
 */
export async function normalizeVoiceForWhatsApp(input: Buffer): Promise<Buffer | null> {
  if (input.length === 0) return null;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wa-voice-'));
  const inFile = path.join(dir, 'in');
  const outFile = path.join(dir, 'out.ogg');
  try {
    writeFileSync(inFile, input);
    const args = [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', inFile,
      '-vn', '-map', '0:a:0',
      '-c:a', 'libopus', '-b:a', '24k', '-ar', '16000', '-ac', '1', '-application', 'voip',
      '-f', 'ogg', outFile,
    ];
    for (const binary of ffmpegCandidates()) {
      if (binary.includes('/') && !existsSync(binary)) continue;
      const ok = await runFfmpeg(binary, args, 30_000);
      if (!ok || !existsSync(outFile)) continue;
      const raw = readFileSync(outFile);
      if (raw.length === 0) continue;
      const patched = patchOggOpusForWhatsApp(raw);
      return patched;
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
