import type { AuthContext } from './auth.js';

/**
 * Realtime fan-out.
 *
 * Two properties matter for a long-lived chat socket:
 *  - **No unbounded buffering.** A phone on a bad network stops draining its
 *    socket; `ws` then queues every broadcast in process memory. We drop a
 *    client whose send buffer grows past a limit instead of letting one slow
 *    device grow the heap (the client reconnects and re-syncs).
 *  - **Liveness.** NAT/proxy timeouts kill idle TCP silently. The server pings
 *    and terminates a connection that stopped answering, so the client's
 *    reconnect logic fires instead of the socket staying half-open forever.
 */

interface Client {
  readyState: number;
  bufferedAmount?: number;
  send(data: string): void;
  ping?(): void;
  terminate?(): void;
  close?(): void;
  isAlive?: boolean;
  on?(event: string, handler: () => void): void;
  /** Staff clients only receive events of their own WhatsApp account. */
  staffAccountId?: string;
  authContext?: () => AuthContext | null;
}

const clients = new Set<Client>();

const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const HEARTBEAT_MS = 30_000;

/** Maps a conversationId to its accountId for events that only carry the chat. */
let accountResolver: ((conversationId: string) => string | null) | null = null;

export function setConversationAccountResolver(fn: (conversationId: string) => string | null): void {
  accountResolver = fn;
}

/** Best-effort account ownership of a realtime event, for staff scoping. */
function eventAccountId(event: any): string | null {
  if (typeof event?.accountId === 'string' && event.accountId) return event.accountId;
  if (typeof event?.account?.id === 'string' && event.account.id) return event.account.id;
  if (typeof event?.conversation?.accountId === 'string' && event.conversation.accountId) return event.conversation.accountId;
  if (typeof event?.job?.accountId === 'string' && event.job.accountId) return event.job.accountId;
  const conversationId = event?.conversationId ?? event?.job?.conversationId ?? event?.conversation?.id;
  if (typeof conversationId === 'string' && conversationId && accountResolver) {
    try {
      return accountResolver(conversationId);
    } catch {
      return null;
    }
  }
  return null;
}

export function addClient(socket: Client, meta: { staffAccountId?: string; authContext?: () => AuthContext | null } = {}): void {
  if (meta?.staffAccountId) socket.staffAccountId = meta.staffAccountId;
  if (meta.authContext) socket.authContext = meta.authContext;
  clients.add(socket);
  socket.isAlive = true;
  socket.on?.('pong', () => {
    socket.isAlive = true;
  });
  socket.on?.('close', () => clients.delete(socket));
  socket.on?.('error', () => clients.delete(socket));
}

function revalidate(client: Client): boolean {
  if (!client.authContext) return true;
  // One (or two, for staff) indexed SQLite lookups per event; the instant
  // revocation guarantee is worth it (a rebound/revoked socket must not see
  // even one more event), and the lookup is microseconds.
  try {
    const context = client.authContext();
    if (context) {
      // Empty scope denotes unbound staff; undefined denotes an admin connection.
      client.staffAccountId = context.role === 'staff' ? context.accountId ?? '' : undefined;
      return true;
    }
  } catch {
    /* failed auth lookup must close the socket */
  }
  clients.delete(client);
  try {
    client.terminate?.();
  } catch {
    /* already gone */
  }
  return false;
}

export function broadcast(event: unknown): void {
  const data = JSON.stringify(event);
  for (const client of clients) {
    if (client.readyState !== 1) {
      clients.delete(client);
      continue;
    }
    if (!revalidate(client)) continue;
    if (client.staffAccountId !== undefined) {
      // Staff devices never learn about other accounts, not even that an
      // event happened. Unresolvable events are withheld rather than leaked.
      const accountId = eventAccountId(event);
      if (!client.staffAccountId || !accountId || accountId !== client.staffAccountId) continue;
    }
    // A client that stopped reading must not grow the process heap. 4 MB of
    // pending frames is far past anything the UI needs; reconnects re-sync.
    if (typeof client.bufferedAmount === 'number' && client.bufferedAmount > MAX_BUFFERED_BYTES) {
      clients.delete(client);
      try {
        client.terminate?.();
      } catch {
        /* already gone */
      }
      continue;
    }
    try {
      client.send(data);
    } catch {
      clients.delete(client);
    }
  }
}

export function clientCount(): number {
  return clients.size;
}

/** Pings every socket; anything that missed the previous pong is dropped. */
function heartbeat(): void {
  for (const client of clients) {
    if (client.readyState !== 1) {
      clients.delete(client);
      continue;
    }
    if (!revalidate(client)) continue;
    if (client.isAlive === false) {
      clients.delete(client);
      try {
        client.terminate?.();
      } catch {
        /* already gone */
      }
      continue;
    }
    client.isAlive = false;
    try {
      client.ping?.();
    } catch {
      clients.delete(client);
    }
  }
}

setInterval(heartbeat, HEARTBEAT_MS).unref?.();
