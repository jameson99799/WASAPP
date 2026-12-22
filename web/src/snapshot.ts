import { getToken } from './api';
import type { Account, Conversation, Message } from './types';

/**
 * Boot snapshot (stale-while-revalidate).
 *
 * On a weak mobile link a cold start has to wait for TLS + the account and
 * conversation round trips before the inbox can paint anything; with a 1–2 s
 * RTT that is 5–10 s of blank screen. The last successful payload is kept in
 * localStorage and painted immediately, then the live refresh replaces it a
 * moment later. Message pages of recently opened chats are cached the same way
 * so opening a chat after a restart shows content at once.
 *
 * The snapshot is scoped to the current login (token fingerprint + origin) and
 * the active WhatsApp account, so it can never leak another operator's or
 * account's data. It is cleared on logout/401.
 */

const WORKSPACE_KEY = 'wa_snapshot_v1';
const MESSAGES_KEY = 'wa_msg_snapshot_v1';
const MAX_CONVERSATIONS = 300;
const MAX_WORKSPACE_ACCOUNTS = 6;
const MAX_WORKSPACE_CHARS = 1_500_000;
/**
 * Opening a chat must not depend on a fresh round trip: the operator works
 * through dozens of conversations per shift, and a chat that has no snapshot
 * shows an empty column until the (sometimes very slow) page arrives. 60 recent
 * chats × 60 messages keeps the last few hours of work instant while staying
 * inside the ~5 MB localStorage budget (guarded by MAX_SNAPSHOT_CHARS).
 */
const MAX_MESSAGE_CONVERSATIONS = 60;
const MAX_MESSAGES_PER_CONVERSATION = 60;
const MAX_SNAPSHOT_CHARS = 1_800_000;

interface AccountWorkspaceSnapshot {
  accounts: Account[];
  conversations: Conversation[];
  at: number;
}

interface WorkspaceSnapshots {
  stamp: string;
  /** Keyed by WhatsApp account id so switching accounts is instant too. */
  accounts: Record<string, AccountWorkspaceSnapshot>;
}

/** Legacy single-account snapshot (0.9.95 and earlier). */
interface LegacyWorkspaceSnapshot {
  accountId: string;
  accounts: Account[];
  conversations: Conversation[];
  at: number;
  stamp: string;
}

type MessageSnapshots = Record<string, { at: number; messages: Message[] }>;

/** Cheap fingerprint of the login + server; any change invalidates the cache. */
function stamp(): string {
  const token = getToken();
  if (!token) return '';
  let hash = 0;
  for (let i = 0; i < token.length; i += 1) hash = (hash * 31 + token.charCodeAt(i)) | 0;
  return `${location.origin}|${Math.abs(hash)}`;
}

export function loadWorkspaceSnapshot(accountId: string): { accounts: Account[]; conversations: Conversation[]; at: number } | null {
  if (!accountId) return null;
  try {
    const raw = localStorage.getItem(WORKSPACE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as WorkspaceSnapshots | LegacyWorkspaceSnapshot;
    if (!data || data.stamp !== stamp()) return null;
    if (Array.isArray((data as any).accounts)) {
      // 0.9.95 and earlier stored one account at the top level.
      const legacy = data as LegacyWorkspaceSnapshot;
      if (legacy.accountId !== accountId || !Array.isArray(legacy.conversations)) return null;
      return { accounts: legacy.accounts, conversations: legacy.conversations, at: Number(legacy.at) || 0 };
    }
    const entry = (data as WorkspaceSnapshots).accounts?.[accountId];
    if (!entry || !Array.isArray(entry.accounts) || !Array.isArray(entry.conversations)) return null;
    return { accounts: entry.accounts, conversations: entry.conversations, at: Number(entry.at) || 0 };
  } catch {
    return null;
  }
}

export function saveWorkspaceSnapshot(accountId: string, accounts: Account[], conversations: Conversation[]): void {
  if (!accountId || !stamp()) return;
  try {
    const raw = localStorage.getItem(WORKSPACE_KEY);
    let map: Record<string, AccountWorkspaceSnapshot> = {};
    if (raw) {
      try {
        const data = JSON.parse(raw) as WorkspaceSnapshots & Partial<LegacyWorkspaceSnapshot>;
        if (data?.stamp === stamp()) {
          if (data.accounts && !Array.isArray(data.accounts)) {
            map = data.accounts;
          } else if (Array.isArray(data.accounts) && data.accountId && Array.isArray(data.conversations)) {
            map[data.accountId] = { accounts: data.accounts, conversations: data.conversations, at: Number(data.at) || 0 };
          }
        }
      } catch {
        map = {};
      }
    }
    map[accountId] = { accounts, conversations: conversations.slice(0, MAX_CONVERSATIONS), at: Date.now() };
    // Keep only the most recently visited accounts; trimming the oldest keeps
    // the inbox cache usable instead of hitting QuotaExceededError for all.
    let kept = Object.entries(map)
      .sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0))
      .slice(0, MAX_WORKSPACE_ACCOUNTS);
    const build = () => JSON.stringify({ stamp: stamp(), accounts: Object.fromEntries(kept) } satisfies WorkspaceSnapshots);
    let serialized = build();
    while (kept.length > 1 && serialized.length > MAX_WORKSPACE_CHARS) {
      kept = kept.slice(0, kept.length - 1);
      serialized = build();
    }
    localStorage.setItem(WORKSPACE_KEY, serialized);
  } catch {
    /* quota or storage disabled: the live refresh still works */
  }
}

export function loadMessageSnapshot(conversationId: string): { messages: Message[]; at: number } | null {
  if (!conversationId) return null;
  try {
    const raw = localStorage.getItem(MESSAGES_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as MessageSnapshots;
    const entry = data?.[conversationId];
    if (!entry || !Array.isArray(entry.messages) || entry.messages.length === 0) return null;
    return { messages: entry.messages, at: Number(entry.at) || 0 };
  } catch {
    return null;
  }
}

export function saveMessageSnapshot(conversationId: string, messages: Message[]): void {
  if (!conversationId || !stamp()) return;
  const visible = messages.filter((m) => m.status !== 'pending').slice(-MAX_MESSAGES_PER_CONVERSATION);
  if (visible.length === 0) return;
  try {
    const raw = localStorage.getItem(MESSAGES_KEY);
    let data: MessageSnapshots = {};
    if (raw) {
      try { data = JSON.parse(raw) as MessageSnapshots; } catch { data = {}; }
    }
    data[conversationId] = { at: Date.now(), messages: visible };
    let kept = Object.entries(data)
      .sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0))
      .slice(0, MAX_MESSAGE_CONVERSATIONS);
    let serialized = JSON.stringify(Object.fromEntries(kept));
    // localStorage has a hard per-origin quota; when translations push the
    // payload over the line, drop the oldest chats rather than throwing away the
    // whole cache on QuotaExceededError.
    while (kept.length > 1 && serialized.length > MAX_SNAPSHOT_CHARS) {
      kept = kept.slice(0, kept.length - 1);
      serialized = JSON.stringify(Object.fromEntries(kept));
    }
    localStorage.setItem(MESSAGES_KEY, serialized);
  } catch {
    /* quota or storage disabled */
  }
}

export function clearSnapshots(): void {
  try { localStorage.removeItem(WORKSPACE_KEY); } catch { /* ignore */ }
  try { localStorage.removeItem(MESSAGES_KEY); } catch { /* ignore */ }
}

/** Removes one deleted conversation from every local cache (list, messages, draft). */
export function removeConversationFromSnapshots(conversationId: string): void {
  if (!conversationId) return;
  try {
    const raw = localStorage.getItem(WORKSPACE_KEY);
    if (raw) {
      const data = JSON.parse(raw) as WorkspaceSnapshots;
      if (data?.accounts && !Array.isArray(data.accounts)) {
        let changed = false;
        for (const [accountId, entry] of Object.entries(data.accounts)) {
          if (!entry || !Array.isArray(entry.conversations)) continue;
          const filtered = entry.conversations.filter((c) => c.id !== conversationId);
          if (filtered.length !== entry.conversations.length) {
            data.accounts[accountId] = { ...entry, conversations: filtered };
            changed = true;
          }
        }
        if (changed) localStorage.setItem(WORKSPACE_KEY, JSON.stringify(data));
      }
    }
  } catch {
    /* ignore malformed snapshot */
  }
  try {
    const raw = localStorage.getItem(MESSAGES_KEY);
    if (raw) {
      const data = JSON.parse(raw) as MessageSnapshots;
      if (data && Object.prototype.hasOwnProperty.call(data, conversationId)) {
        delete data[conversationId];
        localStorage.setItem(MESSAGES_KEY, JSON.stringify(data));
      }
    }
  } catch {
    /* ignore */
  }
  try {
    localStorage.removeItem(`wa_draft:${conversationId}`);
  } catch {
    /* ignore */
  }
}
