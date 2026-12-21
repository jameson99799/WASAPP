import { getApiBase, getToken } from './api';

/**
 * Short-lived, media-only credential for URLs the browser loads without
 * headers (<img> avatars, plain download links). The 30-day session token used
 * to be appended to those URLs, which put it into nginx access logs and browser
 * history; this ticket can only read media and is revalidated against the live
 * session server-side, so revoking a login still kills it.
 *
 * Cached in localStorage so links rendered right after a reload keep working;
 * App refreshes it on start, every few hours and when the tab becomes visible.
 */
const STORAGE_KEY = 'wa_media_ticket';

let current: { ticket: string; expiresAt: number } = readStored();
let inflight: Promise<string> | null = null;

function readStored(): { ticket: string; expiresAt: number } {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (parsed && typeof parsed.ticket === 'string' && Number(parsed.expiresAt) > Date.now()) {
      return { ticket: parsed.ticket, expiresAt: Number(parsed.expiresAt) };
    }
  } catch {
    /* corrupted or unavailable storage */
  }
  return { ticket: '', expiresAt: 0 };
}

export function clearMediaTicket(): void {
  current = { ticket: '', expiresAt: 0 };
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* storage unavailable */
  }
}

/** Stores a ticket minted elsewhere (the login response) for immediate use. */
export function adoptMediaTicket(ticket: string, expiresAt: number): void {
  if (!ticket || !(expiresAt > Date.now())) return;
  current = { ticket, expiresAt };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    /* storage unavailable: keep the in-memory copy */
  }
}

/** The ticket usable right now, or '' when it expired / was never minted. */
export function currentMediaTicket(): string {
  return current.expiresAt > Date.now() ? current.ticket : '';
}

/** `&ticket=…` / `?ticket=…` fragment for a URL, empty when no ticket is valid. */
export function mediaTicketQuery(prefix: '?' | '&' = '&'): string {
  const ticket = currentMediaTicket();
  return ticket ? `${prefix}ticket=${encodeURIComponent(ticket)}` : '';
}

export async function ensureMediaTicket(force = false): Promise<string> {
  const token = getToken();
  if (!token) return '';
  if (!force && current.expiresAt > Date.now() + 60_000) return current.ticket;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const res = await fetch(`${getApiBase()}/api/media-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return '';
      const data = (await res.json()) as { ticket?: string; expiresAt?: number };
      const ticket = String(data?.ticket ?? '');
      const expiresAt = Number(data?.expiresAt ?? 0);
      if (ticket && expiresAt > Date.now()) {
        current = { ticket, expiresAt };
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
        } catch {
          /* storage unavailable: keep the in-memory copy */
        }
      }
      return ticket;
    } catch {
      return '';
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}
