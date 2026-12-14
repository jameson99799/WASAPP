const clients = new Set();
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const HEARTBEAT_MS = 30_000;
/** Maps a conversationId to its accountId for events that only carry the chat. */
let accountResolver = null;
export function setConversationAccountResolver(fn) {
    accountResolver = fn;
}
/** Best-effort account ownership of a realtime event, for staff scoping. */
function eventAccountId(event) {
    if (typeof event?.accountId === 'string' && event.accountId)
        return event.accountId;
    if (typeof event?.account?.id === 'string' && event.account.id)
        return event.account.id;
    if (typeof event?.conversation?.accountId === 'string' && event.conversation.accountId)
        return event.conversation.accountId;
    if (typeof event?.job?.accountId === 'string' && event.job.accountId)
        return event.job.accountId;
    const conversationId = event?.conversationId ?? event?.job?.conversationId ?? event?.conversation?.id;
    if (typeof conversationId === 'string' && conversationId && accountResolver) {
        try {
            return accountResolver(conversationId);
        }
        catch {
            return null;
        }
    }
    return null;
}
export function addClient(socket, meta = {}) {
    if (meta?.staffAccountId)
        socket.staffAccountId = meta.staffAccountId;
    if (meta.authContext)
        socket.authContext = meta.authContext;
    clients.add(socket);
    socket.isAlive = true;
    socket.on?.('pong', () => {
        socket.isAlive = true;
    });
    socket.on?.('close', () => clients.delete(socket));
    socket.on?.('error', () => clients.delete(socket));
}
function revalidate(client) {
    if (!client.authContext)
        return true;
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
    }
    catch {
        /* failed auth lookup must close the socket */
    }
    clients.delete(client);
    try {
        client.terminate?.();
    }
    catch {
        /* already gone */
    }
    return false;
}
export function broadcast(event) {
    const data = JSON.stringify(event);
    for (const client of clients) {
        if (client.readyState !== 1) {
            clients.delete(client);
            continue;
        }
        if (!revalidate(client))
            continue;
        if (client.staffAccountId !== undefined) {
            // Staff devices never learn about other accounts, not even that an
            // event happened. Unresolvable events are withheld rather than leaked.
            const accountId = eventAccountId(event);
            if (!client.staffAccountId || !accountId || accountId !== client.staffAccountId)
                continue;
        }
        // A client that stopped reading must not grow the process heap. 4 MB of
        // pending frames is far past anything the UI needs; reconnects re-sync.
        if (typeof client.bufferedAmount === 'number' && client.bufferedAmount > MAX_BUFFERED_BYTES) {
            clients.delete(client);
            try {
                client.terminate?.();
            }
            catch {
                /* already gone */
            }
            continue;
        }
        try {
            client.send(data);
        }
        catch {
            clients.delete(client);
        }
    }
}
export function clientCount() {
    return clients.size;
}
/** Pings every socket; anything that missed the previous pong is dropped. */
function heartbeat() {
    for (const client of clients) {
        if (client.readyState !== 1) {
            clients.delete(client);
            continue;
        }
        if (!revalidate(client))
            continue;
        if (client.isAlive === false) {
            clients.delete(client);
            try {
                client.terminate?.();
            }
            catch {
                /* already gone */
            }
            continue;
        }
        client.isAlive = false;
        try {
            client.ping?.();
        }
        catch {
            clients.delete(client);
        }
    }
}
setInterval(heartbeat, HEARTBEAT_MS).unref?.();
