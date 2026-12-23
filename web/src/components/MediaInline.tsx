import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { getApiBase, getToken } from '../api';
import { currentMediaTicket, ensureMediaTicket } from '../mediaTicket';
import type { Message } from '../types';

const cache = new Map<string, { url: string; type: string; blob?: Blob }>();
const failures = new Map<string, string>();
type MediaBlob = { url: string; type: string; blob: Blob };
type PendingMedia = { promise: Promise<MediaBlob>; controller: AbortController; readers: number };
const pending = new Map<string, PendingMedia>();
let active = 0;
let activeAuto = 0;
type QueueJob = { run: () => void; signal: AbortSignal; priority: boolean; order: number };
const queue: QueueJob[] = [];
let pumpScheduled = false;

function sortQueue() {
  // Explicit taps first; automatic loads newest (bottom) first, then backwards.
  queue.sort((a, b) => Number(b.priority) - Number(a.priority) || b.order - a.order);
}

function pumpQueue() {
  sortQueue();
  while (active < 3 && queue.length > 0) {
    sortQueue();
    const job = queue[0];
    // Automatic media loads run strictly one at a time (newest visible first) so
    // the latest bubble finishes before the older ones start. Explicit clicks
    // may use the remaining slots and never wait behind automatic loads.
    if (!job.priority && activeAuto >= 1) break;
    queue.shift();
    active += 1;
    if (!job.priority) activeAuto += 1;
    job.run();
  }
}

function schedulePump() {
  if (pumpScheduled) return;
  pumpScheduled = true;
  // Let every visible bubble of this frame enqueue before picking the first:
  // otherwise the oldest child effect would start before the newest bubbles
  // are even in the queue.
  window.setTimeout(() => {
    pumpScheduled = false;
    pumpQueue();
  }, 0);
}

function schedule<T>(task: () => Promise<T>, signal: AbortSignal, priority = false, order = 0): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = () => {
      const index = queue.indexOf(job);
      if (index >= 0) queue.splice(index, 1);
      reject(signal.reason);
    };
    const job: QueueJob = { signal, priority, order, run: () => {
      const countsAsAuto = !job.priority;
      signal.removeEventListener('abort', cancel);
      task()
        .then(resolve, reject)
        .finally(() => {
          active -= 1;
          if (countsAsAuto) activeAuto -= 1;
          pumpQueue();
        });
    } };
    if (signal.aborted) { reject(signal.reason); return; }
    signal.addEventListener('abort', cancel, { once: true });
    if (priority) queue.unshift(job);
    else queue.push(job);
    if (priority) pumpQueue();
    else schedulePump();
  });
}

const MAX_CACHE_ENTRIES = 40;

// URLs currently rendered by a mounted <MediaInline>. Evicting from the LRU must
// not revoke one of these: the bubble would go blank while the user is looking
// at it. The last component to unmount releases (and then revokes) the URL.
const liveUrls = new Map<string, number>();

function retainMediaUrl(url: string) {
  liveUrls.set(url, (liveUrls.get(url) ?? 0) + 1);
}

function releaseMediaUrl(url: string) {
  const next = (liveUrls.get(url) ?? 0) - 1;
  if (next > 0) {
    liveUrls.set(url, next);
    return;
  }
  liveUrls.delete(url);
  let stillCached = false;
  for (const entry of cache.values()) {
    if (entry.url === url) {
      stillCached = true;
      break;
    }
  }
  if (!stillCached) URL.revokeObjectURL(url);
}

// Insertion-ordered LRU: re-inserting on hit moves the entry to the end, so
// evicting from the front drops the least recently used blobs.
function cachePut(messageId: string, entry: { url: string; type: string }) {
  cache.delete(messageId);
  cache.set(messageId, entry);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    const evicted = cache.get(oldest);
    // Only free blobs that no mounted bubble is showing anymore.
    if (evicted && !liveUrls.has(evicted.url)) URL.revokeObjectURL(evicted.url);
    cache.delete(oldest);
  }
}

export function clearMediaCache() {
  for (const item of pending.values()) item.controller.abort();
  pending.clear();
  for (const item of cache.values()) URL.revokeObjectURL(item.url);
  cache.clear();
  failures.clear();
}

interface Props {
  message: Message;
  auto: boolean;
  onOpen: () => void;
  /** Position in the chat (larger = newer); automatic loads prioritise bottom-up. */
  order?: number;
}

function isImage(type: string) {
  return type === 'image' || type === 'sticker';
}

function isVideo(type: string) {
  return type === 'video';
}

function isAudio(type: string) {
  return type === 'audio' || type === 'voice' || type === 'ptt';
}

const AUDIO_EXT = /\.(ogg|oga|opus|mp3|m4a|aac|wav|amr|webm|flac|mpeg|mpga)$/i;
const ANY_EXT = /\.[A-Za-z0-9]{1,8}$/;

/** A document mislabelled as audio by the gateway, judged by name first. */
function looksLikeDocument(message: Message): boolean {
  if (!isAudio(message.type)) return false;
  const name = String(message.filename ?? '').trim();
  if (name) return !AUDIO_EXT.test(name) && ANY_EXT.test(name);
  const mime = String(message.mimetype ?? '');
  if (mime) return !/^audio\//i.test(mime);
  return false;
}

/** What the message should be rendered as, regardless of a wrong MIME type. */
export function mediaKind(message: Message): 'image' | 'video' | 'audio' | 'file' {
  if (isImage(message.type)) return 'image';
  if (isVideo(message.type)) return 'video';
  if (isAudio(message.type) && !looksLikeDocument(message)) return 'audio';
  return 'file';
}

/** Extension from the stored filename, e.g. "报表.xlsx" -> "xlsx". */
function extOf(name: string | null | undefined): string {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(String(name ?? ''));
  return match ? match[1].toLowerCase() : '';
}

export async function fetchMediaBlob(
  messageId: string,
  options: { signal?: AbortSignal; timeoutMs?: number; order?: number } = {},
): Promise<MediaBlob> {
  return fetchMedia(messageId, 'full', options);
}

/**
 * The inline bubble's copy of a picture: the server downscales the stored file
 * to a 960 px JPEG, so a chat screen costs ~0.4 MB instead of 10–30 MB of
 * cross-border downloads (which used to make the next chat open slowly too).
 */
export async function fetchMediaPreview(
  messageId: string,
  options: { signal?: AbortSignal; timeoutMs?: number; order?: number } = {},
): Promise<MediaBlob> {
  return fetchMedia(messageId, 'preview', options);
}

/** Whatever is already in memory for a message: the original wins over a preview. */
export function cachedMedia(messageId: string): MediaBlob | null {
  return (cache.get(messageId) ?? cache.get(previewKey(messageId))) as MediaBlob | null;
}

/**
 * The preview URL, when it is already in memory. The viewer shows it while the
 * original downloads, but never lets it be saved as if it were the original.
 */
export function cachedMediaPreview(messageId: string): MediaBlob | null {
  return (cache.get(previewKey(messageId)) ?? null) as MediaBlob | null;
}

function previewKey(messageId: string): string {
  return `${messageId}:preview`;
}

async function fetchMedia(
  messageId: string,
  variant: 'full' | 'preview',
  options: { signal?: AbortSignal; timeoutMs?: number; order?: number } = {},
): Promise<MediaBlob> {
  const key = variant === 'preview' ? previewKey(messageId) : messageId;
  options.signal?.throwIfAborted();
  const cached = cache.get(key);
  if (cached) return cached as { url: string; type: string; blob: Blob };
  let inflight = pending.get(key);
  const existing = inflight;
  if (existing && !options.signal) {
    const signal = existing.controller.signal;
    const index = queue.findIndex((job) => job.signal === signal);
    if (index >= 0) {
      queue[index].priority = true;
      pumpQueue();
    }
  }
  if (!inflight || inflight.controller.signal.aborted) {
    const controller = new AbortController();
    const apiBase = getApiBase();
    const token = getToken();
    const task = schedule(async () => {
      // Fetch by short-lived media ticket in the URL instead of an Authorization
      // header: the browser/WebView HTTP cache is allowed to store this
      // immutable media response across reloads, so reopening a chat serves
      // pictures from disk instead of crossing the network again. Long-lived
      // login tokens still never enter a URL.
      let ticket = currentMediaTicket();
      if (!ticket && token) {
        ticket = await ensureMediaTicket().catch(() => '');
      }
      const suffix = variant === 'preview' ? '?preview=1' : '';
      const query = ticket ? `${suffix}${suffix ? '&' : '?'}ticket=${encodeURIComponent(ticket)}` : suffix;
      const headers: Record<string, string> = {};
      if (!ticket && token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${apiBase}/api/messages/${messageId}/media${query}`, {
        headers,
        cache: 'default',
        // The timeout covers the response body as well as its headers.
        // An explicit click may wait for a CDN recovery (30 s + queue); the
        // automatic thumbnail load keeps the short timeout.
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(options.timeoutMs ?? 45_000)]),
      });
      if (!res.ok) {
        let detail = '媒体不可用';
        try {
          const payload = await res.json();
          detail = [payload.error, payload.detail].filter(Boolean).join('；') || detail;
        } catch {
          detail = (await res.text().catch(() => '')) || detail;
        }
        controller.signal.throwIfAborted();
        failures.set(messageId, detail);
        throw new Error(detail);
      }
      const blob = await res.blob();
      controller.signal.throwIfAborted();
      const entry = { url: URL.createObjectURL(blob), type: blob.type || 'application/octet-stream', blob };
      cachePut(key, entry);
      failures.delete(messageId);
      return entry;
    }, controller.signal, !options.signal, options.order ?? 0);
    const request: PendingMedia = { promise: task, controller, readers: 0 };
    request.promise = task.finally(() => {
      if (pending.get(key) === request) pending.delete(key);
    });
    pending.set(key, request);
    inflight = request;
  }
  const request = inflight;
  request.readers += 1;
  return new Promise<MediaBlob>((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return false;
      settled = true;
      options.signal?.removeEventListener('abort', cancel);
      request.readers -= 1;
      return true;
    };
    const cancel = () => {
      if (!finish()) return;
      reject(options.signal?.reason);
      if (request.readers === 0) request.controller.abort();
    };
    options.signal?.addEventListener('abort', cancel, { once: true });
    request.promise.then(
      (value) => { if (finish()) resolve(value); },
      (error) => { if (finish()) reject(error); },
    );
  });
}

/** Placeholder texts like "[文件]"/"[已删除]" are not usable file names. */
function displayName(message: Message): string {
  if (message.filename) return message.filename;
  const text = String(message.text ?? '');
  if (/^\[[^\]]{1,12}\]$/.test(text) || !text) return '文件';
  return text;
}

/** WhatsApp-style document card: coloured file-type square, name, kind, download. */
function FileCard({ message, error, onOpen }: { message: Message; error: string; onOpen: () => void }) {
  const name = displayName(message);
  const ext = extOf(name).toUpperCase();
  const kind = ext ? `${ext} 文件` : '文件';
  return (
    <button className={`file-card ${error ? 'media-btn-error' : ''}`} onClick={onOpen} title={error || '点击查看/下载'}>
      <span className="file-card-icon">{ext.slice(0, 4) || '📄'}</span>
      <span className="file-card-main">
        <span className="file-card-name">{name}</span>
        <span className="file-card-kind">{error || kind}</span>
      </span>
      <span className="file-card-dl" aria-hidden="true">⬇</span>
    </button>
  );
}

export function MediaInline({ message, auto, onOpen, order = 0 }: Props) {
  const wantedImage = isImage(message.type);
  const wantedVideo = isVideo(message.type);
  const wantedAudio = isAudio(message.type) && !looksLikeDocument(message);
  const hostRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [media, setMedia] = useState<{ url: string; type: string } | null>(
    cachedMedia(message.id),
  );
  const [error, setError] = useState<string>(failures.get(message.id) ?? '');
  const [loading, setLoading] = useState(false);
  const [playFailed, setPlayFailed] = useState(false);
  // 播放中的音频/视频滚出可视区后自动暂停（也覆盖切换会话/向上翻历史）。
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const loadStartedRef = useRef(false);
  const loadAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        // Bidirectional: leaving the viewport must also be reported, otherwise
        // a playing voice note keeps sounding after the user scrolls away.
        setVisible(entries.some((entry) => entry.isIntersecting));
      },
      // Only what is actually on screen: no off-screen prefetch. Scrolling to
      // an older bubble is what queues it, newest visible bubbles go first.
      { rootMargin: '0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Out of sight → stop playback (pause, so returning resumes where it was).
  useEffect(() => {
    if (visible) return;
    videoRef.current?.pause();
    audioRef.current?.pause();
  }, [visible]);

  useEffect(() => {
    if (!auto || !visible) return;
    if (media || loadStartedRef.current) return;
    if (!wantedImage && !wantedVideo && !wantedAudio) return;
    // Start once, while the bubble first becomes visible. Do not abort/restart
    // when a late image layout briefly toggles visibility: that used to fire a
    // second preview request for the same picture and made scrolling jittery.
    loadStartedRef.current = true;
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    // Pictures ask for the downscaled preview; the original is only downloaded
    // when the operator opens the viewer. Video and voice notes still need their
    // real bytes to play inline.
    const load = wantedImage ? fetchMediaPreview : fetchMediaBlob;
    load(message.id, { signal: controller.signal, order })
      .then((entry) => { if (!controller.signal.aborted) setMedia(entry); })
      .catch((e: any) => { if (!controller.signal.aborted) setError(e?.message ?? '媒体不可用'); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    // Visibility is intentionally only a start condition; unmount aborts below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [message.id, auto, visible]);

  useEffect(() => () => {
    loadAbortRef.current?.abort();
  }, []);

  // Hold the blob URL for as long as this bubble renders it.
  useEffect(() => {
    setPlayFailed(false);
  }, [media?.url]);

  useEffect(() => {
    const url = media?.url;
    if (!url) return;
    retainMediaUrl(url);
    return () => releaseMediaUrl(url);
  }, [media?.url]);

  let body: ReactNode;
  // OpenWA/Baileys sometimes labels documents as voice notes. A recording can
  // also arrive with a video/webm or application/octet-stream content type while
  // being perfectly playable audio — those must keep the player, not a file
  // card. Only a real document container is a mislabel.
  const audioContainer = /^(audio\/|application\/ogg$|video\/webm$|video\/mp4$|video\/quicktime$)/i;
  const audioMislabel =
    wantedAudio && media ? !audioContainer.test(media.type) && media.type !== 'application/octet-stream' : false;
  const audioBroken = Boolean(wantedAudio && media && (audioMislabel || playFailed));
  // Documents never fetch a blob here, but openMedia() does — its blob sits in
  // the shared cache keyed by message id. Rendering by "media is present"
  // turned every clicked document into an <audio> after revisiting the chat,
  // so the element kind is decided by the message type first, always.
  const pending = wantedVideo
    ? '加载视频…'
    : wantedAudio
      ? '加载语音…'
      : '加载图片…';
  if (wantedImage) {
    body = media ? (
      <div className="media-image-wrap">
        <img className="media-inline" src={media.url} alt={message.text || '图片'} loading="lazy" />
        <button className="media-image-open" onClick={onOpen} title="点击放大" aria-label="放大图片" />
      </div>
    ) : loading ? (
      <div className="media-inline-loading"><span className="spinner small" /><span>{pending}</span></div>
    ) : auto && !visible ? (
      <span className="media-pending" />
    ) : (
      <button className={`media-btn ${error ? 'media-btn-error' : ''}`} onClick={onOpen} title={error || undefined}>
        {error ? '图片不可用，点击重试' : '查看 / 下载图片'}
      </button>
    );
  } else if (wantedVideo) {
    body = media ? (
      <div className="media-inline-wrap">
        <video ref={videoRef} className="media-inline" src={media.url} controls playsInline preload="metadata" />
        <button className="media-inline-open" onClick={onOpen}>全屏</button>
      </div>
    ) : loading ? (
      <div className="media-inline-loading"><span className="spinner small" /><span>{pending}</span></div>
    ) : auto && !visible ? (
      <span className="media-pending" />
    ) : (
      <button className={`media-btn ${error ? 'media-btn-error' : ''}`} onClick={onOpen} title={error || undefined}>
        {error ? '视频不可用，点击重试' : '查看 / 下载视频'}
      </button>
    );
  } else if (wantedAudio) {
    body = media && !audioBroken ? (
      <audio
        ref={audioRef}
        className="media-audio"
        src={media.url}
        controls
        preload="metadata"
        onError={() => setPlayFailed(true)}
      />
    ) : media && audioBroken ? (
      // A real document mislabelled as voice, or bytes this browser cannot
      // decode — offer the file card (open/save) instead of a dead player.
      <FileCard
        message={message}
        error={audioMislabel ? error : '无法在浏览器播放，可点击保存后用其他应用打开'}
        onOpen={onOpen}
      />
    ) : loading ? (
      <div className="media-inline-loading"><span className="spinner small" /><span>{pending}</span></div>
    ) : auto && !visible ? (
      <span className="media-pending" />
    ) : (
      <button className={`media-btn ${error ? 'media-btn-error' : ''}`} onClick={onOpen} title={error || undefined}>
        {error ? '语音不可用，点击重试' : '播放语音'}
      </button>
    );
  } else {
    // Documents always render as a file card, whether or not a blob is
    // already cached for this message by an earlier "open" click.
    body = <FileCard message={message} error={error} onOpen={onOpen} />;
  }

  return (
    <div ref={hostRef} className="media-inline-host">
      {body}
    </div>
  );
}
