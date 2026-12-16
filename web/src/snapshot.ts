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

interface WorkspaceSnapshot {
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
    const data = JSON.parse(raw) as WorkspaceSnapshot;
    if (!data || data.stamp !== stamp() || data.accountId !== accountId) return null;
    if (!Array.isArray(data.accounts) || !Array.isArray(data.conversations)) return null;
    return { accounts: data.accounts, conversations: data.conversations, at: Number(data.at) || 0 };
  } catch {
    return null;
  }
}

export function saveWorkspaceSnapshot(accountId: string, accounts: Account[], conversations: Conversation[]): void {
  if (!accountId || !stamp()) return;
  try {
    localStorage.setItem(WORKSPACE_KEY, JSON.stringify({
      accountId,
      accounts,
      conversations: conversations.slice(0, MAX_CONVERSATIONS),
      at: Date.now(),
      stamp: stamp(),
    } satisfies WorkspaceSnapshot));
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
