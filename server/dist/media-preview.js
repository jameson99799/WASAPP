import { spawn } from 'node:child_process';
import { existsSync, statSync, unlinkSync } from 'node:fs';
/**
 * Inline previews for stored pictures.
 *
 * A photo in a chat is 1–3 MB. Over a China → US link that is 10–30 s of the
 * operator's bandwidth for a 300 px bubble, and while those bytes stream in the
 * messages of the next chat queue behind them. ffmpeg (already a dependency of
 * voice normalisation) turns the stored file into a 960 px JPEG of 40–80 KB in
 * tens of milliseconds, so the bubble paints at once and the original is only
 * downloaded when the operator opens the viewer.
 *
 * Everything here is best effort: a missing ffmpeg or an undecodable file makes
 * the caller serve the original bytes, so no message ever gets *less* media than
 * before.
 */
/** Wide enough for a phone bubble at 2x; larger only wastes the link again. */
const PREVIEW_MAX_EDGE = 960;
const PREVIEW_QUALITY = 6;
/** Below this the "preview" would be a broken image, not a thumbnail. */
const PREVIEW_MIN_BYTES = 512;
const PREVIEW_TIMEOUT_MS = 12_000;
/**
 * ffmpeg reports the same picture every time, but a burst of twenty bubbles must
 * not spawn twenty decoders on a small cloud box.
 */
const PREVIEW_CONCURRENCY = 2;
function ffmpegCandidates() {
    const configured = String(process.env.FFMPEG_PATH ?? '').trim();
    const list = [configured, '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg'].filter(Boolean);
    return Array.from(new Set(list));
}
function runFfmpeg(binary, args, timeoutMs) {
    return new Promise((resolve) => {
        let settled = false;
        let timer;
        let child;
        const finish = (ok) => {
            if (settled)
                return;
            settled = true;
            if (timer)
                clearTimeout(timer);
            resolve(ok);
        };
        try {
            child = spawn(binary, args, { stdio: ['ignore', 'ignore', 'ignore'] });
        }
        catch {
            finish(false);
            return;
        }
        timer = setTimeout(() => {
            try {
                child?.kill('SIGKILL');
            }
            catch {
                /* already gone */
            }
            finish(false);
        }, timeoutMs);
        child.once('error', () => finish(false));
        child.once('close', (code) => finish(code === 0));
    });
}
let active = 0;
const waiting = [];
async function withPreviewSlot(task) {
    if (active >= PREVIEW_CONCURRENCY) {
        await new Promise((resolve) => waiting.push(resolve));
    }
    active += 1;
    try {
        return await task();
    }
    finally {
        active -= 1;
        waiting.shift()?.();
    }
}
function readable(path, minBytes = PREVIEW_MIN_BYTES) {
    try {
        return existsSync(path) && statSync(path).size >= minBytes;
    }
    catch {
        return false;
    }
}
/**
 * Downscales one stored picture into `out`. Returns false when ffmpeg cannot
 * decode the file (HEIC, a corrupt download) or is not installed at all.
 */
export async function writeImagePreview(src, out) {
    if (!existsSync(src))
        return false;
    return withPreviewSlot(async () => {
        for (const binary of ffmpegCandidates()) {
            if (binary.includes('/') && !existsSync(binary))
                continue;
            // No shell: ffmpeg's own parser strips the quotes around the expression,
            // and `min()` protects small pictures from being upscaled.
            const args = [
                '-y', '-hide_banner', '-loglevel', 'error',
                '-i', src,
                '-frames:v', '1',
                '-vf', `scale='min(${PREVIEW_MAX_EDGE},iw)':-2`,
                '-q:v', String(PREVIEW_QUALITY),
                '-f', 'mjpeg', out,
            ];
            const ok = await runFfmpeg(binary, args, PREVIEW_TIMEOUT_MS);
            if (ok && readable(out))
                return true;
            try {
                if (existsSync(out))
                    unlinkSync(out);
            }
            catch {
                /* the next candidate overwrites it anyway */
            }
        }
        return false;
    });
}
/** True when a written preview is complete enough to serve. */
export function previewReady(path) {
    return readable(path);
}
