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
}

const clients = new Set<Client>();

const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const HEARTBEAT_MS = 30_000;

export function addClient(socket: Client): void {
  clients.add(socket);
  socket.isAlive = true;
  socket.on?.('pong', () => {
    socket.isAlive = true;
  });
  socket.on?.('close', () => clients.delete(socket));
  socket.on?.('error', () => clients.delete(socket));
}

export function broadcast(event: unknown): void {
  const data = JSON.stringify(event);
  for (const client of clients) {
    if (client.readyState !== 1) {
      clients.delete(client);
      continue;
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
