import { getApiBase } from './api';
import { mediaTicketQuery } from './mediaTicket';

/**
 * WhatsApp avatar/CDN URLs are external and can be http, expired, or blocked by the
 * WebView. Route them through our cached proxy so the phone and browser behave alike.
 */
export function avatarSrc(url: string | null | undefined): string | null {
  const value = String(url ?? '').trim();
  if (!value) return null;
  if (/^(data|blob):/i.test(value)) return value;
  if (value.startsWith('/api/')) return `${getApiBase()}${value}`;
  if (!/^https?:\/\//i.test(value)) return value;
  return `${getApiBase()}/api/avatar?url=${encodeURIComponent(value)}${mediaTicketQuery('&')}`;
}
