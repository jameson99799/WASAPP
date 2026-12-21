import React from 'react';
import { langLabel } from '../types';
import { avatarSrc } from '../avatar';
import { currentMediaTicket, ensureMediaTicket } from '../mediaTicket';

type P = { size?: number; className?: string };

const svg = (children: React.ReactNode, viewBox = '0 0 24 24') =>
  function Icon({ size = 20, className }: P) {
    return (
      <svg
        width={size}
        height={size}
        viewBox={viewBox}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        aria-hidden="true"
      >
        {children}
      </svg>
    );
  };

export const IconBack = svg(<path d="M15 18l-6-6 6-6" />);
export const IconSend = svg(<><path d="M22 2L11 13" /><path d="M22 2l-7 20-4-9-9-4 20-7z" /></>);
export const IconSpark = svg(<><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" /><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z" /></>);
export const IconSettings = svg(<><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 00.3 1.9l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.9-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.9.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.9 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.9l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.9.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.9-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.9V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z" /></>);
export const IconChat = svg(<path d="M21 11.5a8.4 8.4 0 01-9.4 8.4 8.5 8.5 0 01-3.9-1L3 21l1.7-4.4a8.4 8.4 0 01-1-3.9A8.5 8.5 0 0112 3a8.4 8.4 0 019 8.5z" />);
export const IconContact = svg(<><circle cx="12" cy="9" r="3.4" /><path d="M4.5 20.5a7.5 7.5 0 0115 0" /></>);
export const IconStatus = svg(<><circle cx="12" cy="12" r="8" strokeDasharray="2.4 3.2" /><circle cx="12" cy="12" r="4.4" /></>);
export const IconBook = svg(<><path d="M4 19.5A2.5 2.5 0 016.5 17H20" /><path d="M6.5 2H20v20H6.5A2.5 2.5 0 014 19.5v-15A2.5 2.5 0 016.5 2z" /></>);
export const IconPlus = svg(<><path d="M12 5v14" /><path d="M5 12h14" /></>);
export const IconSearch = svg(<><circle cx="11" cy="11" r="7" /><path d="M21 21l-4.3-4.3" /></>);
export const IconCheck = svg(<path d="M20 6L9 17l-5-5" />);
export const IconChecks = svg(<><path d="M1 12l4 4L15 6" /><path d="M9 16l2 2L22 7" /></>);
export const IconBot = svg(<><rect x="4" y="7" width="16" height="12" rx="3" /><path d="M12 3v4" /><circle cx="9" cy="13" r="1" /><circle cx="15" cy="13" r="1" /><path d="M9 17h6" /></>);
export const IconQr = svg(<><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><path d="M14 14h3v3h-3z" /><path d="M20 14v3" /><path d="M14 20h3" /><path d="M20 20h1" /></>);
export const IconTrash = svg(<><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /><path d="M10 11v6" /><path d="M14 11v6" /></>);
export const IconX = svg(<><path d="M18 6L6 18" /><path d="M6 6l12 12" /></>);
export const IconEdit = svg(<><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4 12.5-12.5z" /></>);
export const IconRefresh = svg(<><path d="M21 12a9 9 0 11-2.6-6.4" /><path d="M21 3v6h-6" /></>);
export const IconChevron = svg(<path d="M9 18l6-6-6-6" />);
export const IconLogout = svg(<><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4" /><path d="M16 17l5-5-5-5" /><path d="M21 12H9" /></>);
export const IconCopy = svg(<><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" /></>);
export const IconGlobe = svg(<><circle cx="12" cy="12" r="9" /><path d="M3 12h18" /><path d="M12 3a15 15 0 010 18 15 15 0 010-18z" /></>);
export const IconZap = svg(<path d="M13 2L3 14h7l-1 8 10-12h-7l1-8z" />);
export const IconPin = svg(<><path d="M12 17v5" /><path d="M9 10.8V4h6v6.8l2 3.2H7l2-3.2z" /></>);
export const IconMic = svg(<><rect x="9" y="2" width="6" height="12" rx="3" /><path d="M5 10a7 7 0 0014 0" /><path d="M12 17v5" /><path d="M8 22h8" /></>);
export const IconLink = svg(<><path d="M10 13a5 5 0 007.5.5l3-3a5 5 0 00-7-7l-1.7 1.7" /><path d="M14 11a5 5 0 00-7.5-.5l-3 3a5 5 0 007 7L12.2 19" /></>);
export const IconPaperclip = svg(<path d="M21.4 11.05l-8.49 8.49a5.5 5.5 0 01-7.78-7.78l8.49-8.49a3.7 3.7 0 015.23 5.23l-8.49 8.49a1.85 1.85 0 01-2.62-2.62l7.78-7.78" />);
export const IconUpload = svg(<><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" /><path d="M17 8l-5-5-5 5" /><path d="M12 3v12" /></>);
export const IconDownload = svg(<><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" /><path d="M7 10l5 5 5-5" /><path d="M12 15V3" /></>);
export const IconTerminal = svg(<><path d="M4 17l6-6-6-6" /><path d="M12 19h8" /></>);
export const IconSearchOff = IconSearch;

export function Avatar({ name, size = 48, src }: { name: string; size?: number; src?: string | null }) {
  const [failedSrc, setFailedSrc] = React.useState<string | null>(null);
  const [ticketReady, setTicketReady] = React.useState(0);
  // On a cold start the media ticket is fetched asynchronously. An <img>
  // rendered before it arrived would 401 and stay broken (memoized lists do not
  // re-render on their own), so each avatar asks for the ticket and retries
  // when it lands. Concurrent calls share one in-flight request.
  React.useEffect(() => {
    if (!src || !/^https?:\/\//i.test(src) || currentMediaTicket()) return undefined;
    let alive = true;
    void ensureMediaTicket().then((ticket) => {
      if (alive && ticket) setTicketReady((n) => n + 1);
    });
    return () => {
      alive = false;
    };
  }, [src]);
  const resolved = avatarSrc(src);
  // Keep the previous picture (or the initials) on screen while a new signed
  // URL loads. Group avatars used to blank for a frame every time the gateway
  // rotated the URL, which looked like the avatar "flashing".
  const [displaySrc, setDisplaySrc] = React.useState<string | null>(resolved);
  const [loadedSrc, setLoadedSrc] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!resolved || resolved === failedSrc) {
      setDisplaySrc(null);
      return undefined;
    }
    if (resolved === displaySrc) return undefined;
    let alive = true;
    const probe = new Image();
    probe.onload = () => {
      if (!alive) return;
      setDisplaySrc(resolved);
      setLoadedSrc(resolved);
    };
    probe.onerror = () => {
      if (alive) setFailedSrc(resolved);
    };
    probe.src = resolved;
    return () => {
      alive = false;
    };
  }, [resolved, failedSrc, displaySrc, ticketReady]);
  const seed = Array.from(name || '?').reduce((a, c) => a + c.charCodeAt(0), 0);
  const hue = seed % 360;
  const hue2 = (hue + 45) % 360;
  const initials = (name || '?').trim().slice(0, 1).toUpperCase() + ((name || '').trim().length > 1 ? (name || '').trim().slice(1, 2) : '');
  return (
    <span
      className="avatar avatar-stack"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.38,
        background: `linear-gradient(135deg, hsl(${hue} 72% 58%), hsl(${hue2} 78% 46%))`,
      }}
    >
      <span className="avatar-initials" aria-hidden={displaySrc && loadedSrc === displaySrc ? true : undefined}>
        {initials}
      </span>
      {displaySrc && displaySrc !== failedSrc && (
        <img
          className="avatar-img avatar-layer"
          src={displaySrc}
          alt={name}
          // The conversation list renders every chat at once: without lazy
          // decoding a long list fired one avatar request per row and starved
          // the phone's six connections, which delayed opening any chat.
          loading="lazy"
          decoding="async"
          style={{ opacity: loadedSrc === displaySrc ? 1 : 0 }}
          onLoad={() => setLoadedSrc(displaySrc)}
          onError={() => setFailedSrc(displaySrc)}
        />
      )}
    </span>
  );
}

export function timeOf(ts: number): string {
  if (!ts) return '--:--';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function listTime(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return timeOf(ts);
  const yesterday = new Date(now.getTime() - 86400000);
  if (d.toDateString() === yesterday.toDateString()) return '昨天';
  if (now.getTime() - ts < 7 * 86400000) return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export function LangPill({ code }: { code: string }) {
  return <span className="pill pill-lang">{code ? code.toUpperCase() : '—'}</span>;
}

export function Sheet({
  open,
  title,
  onClose,
  children,
  tall,
}: {
  open: boolean;
  title?: string;
  onClose: () => void;
  children: React.ReactNode;
  tall?: boolean;
}) {
  // Esc closes every dialog. Only the media viewer used to handle it, so a
  // sheet opened by mistake had to be dismissed with the mouse (or the Android
  // back key). Registered only while open so no idle listener is left behind.
  const backdropPressed = React.useRef(false);
  const sheetRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    backdropPressed.current = false;
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      // Keep Tab inside the dialog: without a trap, keyboard focus walks into
      // the page behind the modal.
      if (event.key !== 'Tab') return;
      const root = sheetRef.current;
      if (!root) return;
      const focusable = Array.from(
        root.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (focusable.length === 0) {
        event.preventDefault();
        root.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (event.shiftKey && (active === first || !root.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !root.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  // Focus moves into the dialog when it opens and back to the trigger when it
  // closes, so keyboard/screen-reader users are not left behind on the page.
  React.useEffect(() => {
    if (!open) return undefined;
    const previous = document.activeElement as HTMLElement | null;
    sheetRef.current?.focus();
    return () => previous?.focus?.();
  }, [open]);
  if (!open) return null;
  return (
    <div className="sheet-backdrop" onPointerDown={(e) => { backdropPressed.current = e.target === e.currentTarget; }} onClick={() => {
      const dismiss = backdropPressed.current;
      backdropPressed.current = false;
      if (dismiss) onClose();
    }}>
      <div
        className={`sheet ${tall ? 'sheet-tall' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={title || '对话框'}
        tabIndex={-1}
        ref={sheetRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet-grab" />
        {title && (
          <div className="sheet-head">
            <h3>{title}</h3>
            <button className="icon-btn" onClick={onClose} aria-label="关闭">
              <IconX />
            </button>
          </div>
        )}
        <div className="sheet-body">{children}</div>
      </div>
    </div>
  );
}

export function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

export { langLabel };
