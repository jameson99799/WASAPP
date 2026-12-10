import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { getApiBase, getToken } from '../api';
import type { Message } from '../types';

const cache = new Map<string, { url: string; type: string; blob?: Blob }>();
const failures = new Map<string, string>();
const pending = new Map<string, Promise<{ url: string; type: string }>>();
let active = 0;
const queue: Array<() => void> = [];

function pumpQueue() {
  while (active < 2 && queue.length > 0) {
    const job = queue.shift();
    if (!job) break;
    active += 1;
    job();
  }
}

function schedule<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    queue.push(() => {
      task()
        .then(resolve, reject)
        .finally(() => {
          active -= 1;
          pumpQueue();
        });
    });
    pumpQueue();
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
  for (const item of cache.values()) URL.revokeObjectURL(item.url);
  cache.clear();
  failures.clear();
}

interface Props {
  message: Message;
  auto: boolean;
  onOpen: () => void;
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

export async function fetchMediaBlob(messageId: string): Promise<{ url: string; type: string; blob: Blob }> {
  const cached = cache.get(messageId);
  if (cached) return cached as { url: string; type: string; blob: Blob };
  const inflight = pending.get(messageId);
  if (inflight) return inflight as Promise<{ url: string; type: string; blob: Blob }>;
  const task = schedule(async () => {
    const res = await fetch(`${getApiBase()}/api/messages/${messageId}/media`, {
      headers: { Authorization: `Bearer ${getToken()}` },
      // A hung fetch would hold one of the two concurrency slots forever and
      // stall every queued medium behind it.
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      let detail = '媒体不可用';
      try {
        const payload = await res.json();
        detail = [payload.error, payload.detail].filter(Boolean).join('；') || detail;
      } catch {
        detail = (await res.text().catch(() => '')) || detail;
      }
      failures.set(messageId, detail);
      throw new Error(detail);
    }
    const blob = await res.blob();
    const entry = { url: URL.createObjectURL(blob), type: blob.type || 'application/octet-stream', blob };
    cachePut(messageId, entry);
    failures.delete(messageId);
    return entry;
  });
  pending.set(messageId, task);
  try {
    return await task;
  } finally {
    pending.delete(messageId);
  }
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

export function MediaInline({ message, auto, onOpen }: Props) {
  const wantedImage = isImage(message.type);
  const wantedVideo = isVideo(message.type);
  const wantedAudio = isAudio(message.type) && !looksLikeDocument(message);
  const hostRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [media, setMedia] = useState<{ url: string; type: string } | null>(
    cache.get(message.id) ?? null,
  );
  const [error, setError] = useState<string>(failures.get(message.id) ?? '');
  const [loading, setLoading] = useState(false);
  // 播放中的音频/视频滚出可视区后自动暂停（也覆盖切换会话/向上翻历史）。
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);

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
      { rootMargin: '240px' },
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
    if (!auto || !visible || media || loading) return;
    if (!wantedImage && !wantedVideo && !wantedAudio) return;
    setLoading(true);
    fetchMediaBlob(message.id)
      .then(setMedia)
      .catch((e: any) => setError(e?.message ?? '媒体不可用'))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [message.id, auto, visible]);

  // Hold the blob URL for as long as this bubble renders it.
  useEffect(() => {
    const url = media?.url;
    if (!url) return;
    retainMediaUrl(url);
    return () => releaseMediaUrl(url);
  }, [media?.url]);

  let body: ReactNode;
  // OpenWA/Baileys sometimes labels documents as voice notes. When the actual
  // bytes say otherwise, trust the bytes and fall back to the file card.
  const audioMislabel = wantedAudio && media ? !/^audio\//i.test(media.type) : false;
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
    body = media && !audioMislabel ? (
      <audio ref={audioRef} className="media-audio" src={media.url} controls preload="metadata" />
    ) : media && audioMislabel ? (
      // The bytes are a document (gateway mislabel) — show the file card.
      <FileCard message={message} error={error} onOpen={onOpen} />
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
