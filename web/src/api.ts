export const DEFAULT_API_BASE = ((import.meta as any).env?.VITE_API_BASE ?? '').replace(/\/+$/, '');

let apiBase = (localStorage.getItem('wa_api_base') ?? DEFAULT_API_BASE).replace(/\/+$/, '');

export function getApiBase(): string {
  return apiBase;
}

export function setApiBase(next: string): void {
  apiBase = (next ?? '').trim().replace(/\/+$/, '');
  if (apiBase) localStorage.setItem('wa_api_base', apiBase);
  else localStorage.removeItem('wa_api_base');
}

let token = localStorage.getItem('wa_token') ?? '';

export function getToken(): string {
  return token;
}

export function setToken(next: string | null): void {
  token = next ?? '';
  if (next) localStorage.setItem('wa_token', next);
  else localStorage.removeItem('wa_token');
}

/**
 * WebSocket URL. Browsers cannot set an Authorization header on a WebSocket, so
 * the handshake uses a short-lived single-use ticket instead of the bearer
 * token — that keeps the long-lived secret out of proxy/access logs.
 * Falls back to `?token=` if the ticket endpoint is unavailable.
 */
export async function wsUrl(tokenValue: string): Promise<string> {
  let ticket = '';
  try {
    const res = await fetch(`${apiBase}/api/ws-ticket`, {
      method: 'POST',
      headers: tokenValue ? { Authorization: `Bearer ${tokenValue}` } : {},
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) {
      const data = (await res.json()) as { ticket?: string };
      ticket = String(data?.ticket ?? '');
    }
  } catch {
    /* fall back to the token */
  }
  const query = ticket
    ? `ticket=${encodeURIComponent(ticket)}`
    : `token=${encodeURIComponent(tokenValue)}`;
  if (apiBase) {
    const u = new URL(apiBase);
    const proto = u.protocol === 'https:' ? 'wss' : 'ws';
    return `${proto}://${u.host}/ws?${query}`;
  }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}/ws?${query}`;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const hasBody = init.body !== undefined && init.body !== null;
  const tokenAtStart = token;
  let res: Response;
  try {
    res = await fetch(`${apiBase}/api${path}`, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(90_000),
      headers: {
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
        ...(tokenAtStart ? { Authorization: `Bearer ${tokenAtStart}` } : {}),
        ...(init.headers ?? {}),
      },
    });
  } catch (e: any) {
    // A hung request must surface as a retryable error instead of an endless
    // spinner ("正在读取…"): servers behind a proxy can hold connections open.
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      throw Object.assign(new Error('请求超时，请点「重新读取」重试'), { code: 'CLIENT_TIMEOUT' });
    }
    throw Object.assign(new Error('网络连接失败，请检查服务器地址后重试'), { code: 'NETWORK_ERROR' });
  }
  if (res.status === 401) {
    // An expired request from the previous login must not sign out a new
    // session that was established while this response was in flight.
    if (token === tokenAtStart) {
      setToken(null);
      window.dispatchEvent(new Event('wa:unauthorized'));
    }
    throw new Error('登录已失效，请重新输入访问密钥');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error((data as any)?.error || `请求失败（${res.status}）`);
    (err as any).code = (data as any)?.code;
    throw err;
  }
  return data as T;
}

export const get = <T>(path: string, init?: RequestInit) => request<T>(path, init);
export const post = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
export const patch = <T>(path: string, body: unknown) =>
  request<T>(path, { method: 'PATCH', body: JSON.stringify(body) });
export const put = <T>(path: string, body: unknown) =>
  request<T>(path, { method: 'PUT', body: JSON.stringify(body) });
export const del = <T>(path: string) => request<T>(path, { method: 'DELETE' });
