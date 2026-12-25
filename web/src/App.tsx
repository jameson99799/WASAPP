import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { del, get, getApiBase, getToken, patch, post, setToken, wsUrl } from './api';
import type { Account, AiConfig, ArchiveRow, BackupJob, ChatTemplate, Conversation, Message, SettingsInfo } from './types';
import { Login } from './components/Login';
import { ConversationList } from './components/ConversationList';
import type { SearchHit } from './components/ConversationList';
import { Chat } from './components/Chat';
import { Settings } from './components/Settings';
import { Templates } from './components/Templates';
import { Features } from './components/Features';
import { Contacts } from './components/Contacts';
import { clearMediaCache } from './components/MediaInline';
import { clearSnapshots, loadMessageSnapshot, loadWorkspaceSnapshot, removeConversationFromSnapshots, saveMessageSnapshot, saveWorkspaceSnapshot } from './snapshot';
import { humanizeMessageText } from './messageText';
import { contactTitle, usableName } from './contact';
import { clearMediaTicket, ensureMediaTicket } from './mediaTicket';
import { Avatar, IconBook, IconChat, IconContact, IconSettings, IconSpark } from './components/ui';
import type { ContactListItem } from './types';

type Tab = 'chats' | 'templates' | 'contacts' | 'features';

/** The Android foreground service owns notifications while the app is hidden. */
let keepAliveRunning = false;

/**
 * Message ids already announced on this browser profile. The same message can
 * reach the page over both the WebSocket and the activity poll, or be replayed
 * after a reconnect/refresh; a customer message must only alert once.
 */
const DESKTOP_NOTIFIED_KEY = 'wa_desktop_notified_v1';

function desktopAlreadyNotified(seed: string): boolean {
  try {
    const raw = localStorage.getItem(DESKTOP_NOTIFIED_KEY);
    if (!raw) return false;
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) && list.includes(seed);
  } catch {
    return false;
  }
}

function rememberDesktopNotified(seed: string): void {
  try {
    const raw = localStorage.getItem(DESKTOP_NOTIFIED_KEY);
    let list: string[] = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) list = parsed.filter((item): item is string => typeof item === 'string');
      } catch {
        list = [];
      }
    }
    if (list.includes(seed)) return;
    list.push(seed);
    if (list.length > 300) list = list.slice(-300);
    localStorage.setItem(DESKTOP_NOTIFIED_KEY, JSON.stringify(list));
  } catch {
    /* storage disabled: in-memory dedupe still applies within this page */
  }
}

function clearDesktopNotified(): void {
  try {
    localStorage.removeItem(DESKTOP_NOTIFIED_KEY);
  } catch {
    /* ignore */
  }
}

async function refreshKeepAliveRunning(): Promise<void> {
  try {
    const { Capacitor } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) { keepAliveRunning = false; return; }
    const plugin = (Capacitor as any).Plugins?.KeepAlive;
    if (!plugin?.isRunning) { keepAliveRunning = false; return; }
    const result = await plugin.isRunning();
    keepAliveRunning = Boolean(result?.running);
  } catch {
    keepAliveRunning = false;
  }
}

/** Chronological order; unsent (pending) bubbles always stay at the bottom.
 *  Client and server clocks are not guaranteed to agree, but an unsent message
 *  was composed last, so it must never jump above a confirmed one. */
function sortMessages(list: Message[]): Message[] {
  return list.sort((a, b) => {
    const ap = a.status === 'pending' ? 1 : 0;
    const bp = b.status === 'pending' ? 1 : 0;
    if (ap !== bp) return ap - bp;
    return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
  });
}

/** Content equality ignoring the client-only React key. */
function sameMessagePayload(a: Message, b: Message): boolean {
  if (a === b) return true;
  if (a.clientKey !== b.clientKey) {
    const { clientKey: _a, ...restA } = a;
    const { clientKey: _b, ...restB } = b;
    return JSON.stringify(restA) === JSON.stringify(restB);
  }
  return JSON.stringify(a) === JSON.stringify(b);
}
function withExistingKey(message: Message, existing: Message | undefined): Message {
  if (!existing) return message;
  const key = message.clientKey || existing.clientKey;
  return key ? { ...message, clientKey: key } : message;
}

/** Adds one confirmed message at its chronological position (pending stay last). */
function insertMessageSorted(list: Message[], message: Message): Message[] {
  if (list.some((m) => m.id === message.id)) {
    return list.map((m) => (m.id === message.id ? message : m));
  }
  if (message.status === 'pending') return [...list, message];
  let index = list.findIndex((m) => m.status === 'pending' || m.createdAt > message.createdAt);
  if (index < 0) index = list.length;
  const next = list.slice();
  next.splice(index, 0, message);
  return next;
}

function sameConversation(a: Conversation, b: Conversation): boolean {
  if (a.id === b.id) return true;
  if (a.accountId !== b.accountId || a.isGroup !== b.isGroup) return false;
  if (a.contact.id === b.contact.id) return true;
  const ad = a.contact.waId.replace(/\D/g, '');
  const bd = b.contact.waId.replace(/\D/g, '');
  // Display names and matching phone suffixes are not customer identities.
  return Boolean(ad && bd && ad === bd);
}

/** Same order the server returns (pinned first, then newest activity).
 *  Applying it locally keeps an optimistic row from jumping to a slot the next
 *  list refresh immediately undoes — the "pinned chat flashes and comes back"
 *  glitch came from inserting pinned rows at a hand-computed index. */
function sortConversations(list: Conversation[]): Conversation[] {
  return list
    .slice()
    .sort(
      (a, b) =>
        (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) ||
        Number(b.lastMessageAt || 0) - Number(a.lastMessageAt || 0),
    );
}

/** Persisted workspace account: every list and write action is scoped to it. */
const ACTIVE_ACCOUNT_KEY = 'wa_active_account';
/** Minutes before an opened backup view closes itself (0 = never close). */
const BACKUP_AUTOCLOSE_KEY = 'wa_backup_autoclose_minutes';
/** Backup snapshot ids currently hidden from the workspace account bar. */
const BACKUP_CLOSED_KEY = 'wa_backup_closed_ids';
/** Backup job ids whose completion toast was already shown on this profile. */
const BACKUP_TOASTED_KEY = 'wa_backup_toasted_jobs';

const BACKUP_FAILURE_LABELS: Record<string, string> = {
  not_found: '消息或媒体已不存在',
  rate_limited: '网关限流',
  gateway_error: '网关或网络异常',
  timeout: '拉取超时',
  source_unavailable: '源账号未连接或已不可用',
  not_supported: '账号类型不支持媒体下载',
  unavailable: '消息缺少可下载的媒体',
  unknown: '其他原因',
};

function backupFailureText(reason: string): string {
  return BACKUP_FAILURE_LABELS[reason] ?? reason;
}

function loadClosedBackupIds(): string[] {
  try {
    const raw = localStorage.getItem(BACKUP_CLOSED_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function loadToastedBackupJobs(): Set<string> {
  try {
    const raw = localStorage.getItem(BACKUP_TOASTED_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

function persistToastedBackupJobs(ids: Set<string>): void {
  try {
    localStorage.setItem(BACKUP_TOASTED_KEY, JSON.stringify([...ids].slice(-200)));
  } catch {
    /* storage disabled: the in-memory set still prevents duplicates */
  }
}

function backupDoneToast(job: BackupJob): string {
  const name = job.backup?.name || `${job.sourceName || '账号'}备份`;
  const counts = job.counts ?? job.backup?.counts ?? null;
  const pulled = Number(counts?.backfilledMedia ?? job.progress?.pulled ?? 0) || 0;
  const missing = Number(counts?.missingMedia ?? job.progress?.failed ?? 0) || 0;
  const generated = Number(counts?.previewsGenerated ?? job.previews?.generated ?? 0) || 0;
  const reasons = Object.entries(job.failures ?? {})
    .map(([reason, count]) => [reason, Number(count) || 0] as const)
    .filter(([, count]) => count > 0);
  let text = `已创建备份「${name}」`;
  if (pulled > 0) text += `（已补拉 ${pulled} 个未缓存媒体）`;
  if (missing > 0) {
    const reasonText = reasons.length > 0
      ? `：${reasons.map(([reason, count]) => `${backupFailureText(reason)} ${count}`).join('、')}`
      : '';
    text += `（${missing} 个媒体无法获取，未包含${reasonText}）`;
  }
  if (generated > 0) text += `（已预生成 ${generated} 个缩略图）`;
  return text;
}
/** First paint window. Rendering 200 bubbles was slow on a phone; older
 * messages load on scroll-up, so 80 keeps opening a chat near-instant. */
const MESSAGE_PAGE_LIMIT = 80;
/** Role of the current login: 'admin' sees everything, 'staff' is bound to one
 * WhatsApp account the admin assigned (server enforces; UI follows). */
export type LoginRole = 'admin' | 'staff';

export function currentLoginRole(): LoginRole {
  return localStorage.getItem('wa_role') === 'staff' ? 'staff' : 'admin';
}

export function currentStaffAccountId(): string {
  return currentLoginRole() === 'staff' ? localStorage.getItem('wa_staff_account') ?? '' : '';
}

function resolveActiveAccount(list: Account[], current: string): string {
  const staffAccount = currentStaffAccountId();
  // A staff workspace is pinned to its bound account, always.
  if (staffAccount) return list.some((a) => a.id === staffAccount) ? staffAccount : '';
  const ids = new Set(list.map((a) => a.id));
  if (current && ids.has(current)) return current;
  const saved = localStorage.getItem(ACTIVE_ACCOUNT_KEY) ?? '';
  if (saved && ids.has(saved)) return saved;
  return (list.find((a) => a.provider === 'openwa') ?? list[0])?.id ?? '';
}

const EMPTY_ACCOUNT_CONFIG: Account['config'] = {
  baseUrl: '', sessionId: '', phoneNumberId: '', apiVersion: '',
  hasApiKey: false, hasAccessToken: false, hasWebhookSecret: false,
};

/** Archived accounts are shown in the workspace chips so a backup opens like a
 *  normal account; the server enforces read-only for every mutation. */
function backupToAccount(row: ArchiveRow): Account {
  return {
    id: row.id,
    name: row.name,
    provider: row.provider || 'openwa',
    status: 'archived',
    config: { ...EMPTY_ACCOUNT_CONFIG },
    archived: true,
    backupAt: row.backupAt ?? row.archivedAt ?? null,
    sourceName: row.sourceName ?? row.name,
  };
}

const DEFAULT_SETTINGS: SettingsInfo = {
  defaultLang: 'zh', autoTranslateInbound: true, asrConfigId: '', asrModel: 'whisper-1',
  autoLoadImages: false, autoLoadVideos: false, autoLoadAudio: false,
  draftLangs: ['contact', 'en', 'zh', 'pt', 'es', 'ar'], timeColor: '#667781',
  chatSyncLimit: 500, translateHotkey: 'F4', editPreviewHotkey: 'F2', hotkeyRepeatSeconds: 5,
  accessKey: '', serverAddress: '', publicBaseUrl: '',
};

export default function App() {
  const [token, setTokenState] = useState<string>(getToken());
  // Paint the last known inbox immediately (stale-while-revalidate): on a
  // slow mobile link the live payload can take several seconds.
  const bootSnapshot = useMemo(
    () => loadWorkspaceSnapshot(localStorage.getItem(ACTIVE_ACCOUNT_KEY) ?? ''),
    [],
  );
  const [accounts, setAccounts] = useState<Account[]>(bootSnapshot?.accounts ?? []);
  /** Read-only backup snapshots, appended to the workspace chips (admin only). */
  const [archivedAccounts, setArchivedAccounts] = useState<Account[]>([]);
  const archivedAccountsRef = useRef<Account[]>([]);
  /** Closed backups stay in Settings → 备份 but are hidden from the account bar. */
  const [closedBackupIds, setClosedBackupIds] = useState<string[]>(() => loadClosedBackupIds());
  const closedBackupIdsRef = useRef<string[]>(closedBackupIds);
  const closedBackupSet = useMemo(() => new Set(closedBackupIds), [closedBackupIds]);
  const [conversations, setConversations] = useState<Conversation[]>(bootSnapshot?.conversations ?? []);
  const [activeAccount, setActiveAccount] = useState(() => localStorage.getItem(ACTIVE_ACCOUNT_KEY) ?? '');
  const [activeConv, setActiveConv] = useState<Conversation | null>(null);
  /** Files dropped on a conversation row, handed to Chat once that conversation opens. */
  const [incomingFiles, setIncomingFiles] = useState<{ convId: string; files: File[]; ticket: number } | null>(null);
  const incomingTicketRef = useRef(0);
  const [messages, setMessages] = useState<Message[]>([]);
  const [messageLoad, setMessageLoad] = useState({ id: '', loading: false, error: '' });
  const [aiConfigs, setAiConfigs] = useState<AiConfig[]>([]);
  const [templates, setTemplates] = useState<ChatTemplate[]>([]);
  const [settings, setSettings] = useState<SettingsInfo>(DEFAULT_SETTINGS);
  const [tab, setTab] = useState<Tab>('chats');
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** Minutes before an opened backup view closes itself; 0 disables it. */
  const [backupAutoClose, setBackupAutoClose] = useState(() => {
    const raw = localStorage.getItem(BACKUP_AUTOCLOSE_KEY);
    const n = Number(raw);
    return raw === null || !Number.isFinite(n) ? 1 : Math.max(0, Math.min(120, n));
  });
  const changeBackupAutoClose = useCallback((next: number) => {
    const value = Math.max(0, Math.min(120, Math.trunc(Number(next)) || 0));
    setBackupAutoClose(value);
    localStorage.setItem(BACKUP_AUTOCLOSE_KEY, String(value));
  }, []);
  const [role, setRole] = useState<LoginRole>(() => currentLoginRole());

  useEffect(() => {
    archivedAccountsRef.current = archivedAccounts;
  }, [archivedAccounts]);
  const archivedIds = useMemo(() => new Set(archivedAccounts.map((a) => a.id)), [archivedAccounts]);
  /** Viewing a backup snapshot: chats and media stay readable, writes are off. */
  const readOnlyWorkspace = Boolean(activeAccount && archivedIds.has(activeAccount));
  // Realtime loops are created once, so they read the read-only state from a ref.
  const readOnlyRef = useRef(false);
  readOnlyRef.current = readOnlyWorkspace;
  const workspaceAccounts = useMemo(
    () => [...accounts, ...archivedAccounts.filter((a) => !closedBackupSet.has(a.id))],
    [accounts, archivedAccounts, closedBackupSet],
  );
  const isArchivedWorkspace = useCallback(
    (id?: string | null) => Boolean(id && archivedAccountsRef.current.some((a) => a.id === id)),
    [],
  );

  /**
   * Staff self-binding: after the staff member creates their WhatsApp account,
   * the workspace must follow it immediately (localStorage + state). Passing
   * an empty id unbinds (staff-side "delete"): the workspace empties out.
   */
  const bindStaffAccount = useCallback((accountId: string) => {
    const next = String(accountId ?? '');
    if (next) {
      localStorage.setItem('wa_staff_account', next);
      localStorage.setItem('wa_active_account', next);
    } else {
      localStorage.removeItem('wa_staff_account');
      localStorage.removeItem('wa_active_account');
    }
    accountRef.current = next;
    listRequestRef.current++;
    conversationsRef.current = [];
    setActiveAccount(next);
    setConversations([]);
    openRequestRef.current++;
    activeRef.current = null;
    messagesRef.current = [];
    setActiveConv(null);
    setMessages([]);
    setQuery('');
    setSearchResults([]);
  }, []);
  const settingsOpenRef = useRef(false);
  settingsOpenRef.current = settingsOpen;
  // Read receipts must know whether the chat pane (not just the app) is on
  // screen; the socket handler is created once, so it reads a ref.
  const tabRef = useRef<Tab>('chats');
  tabRef.current = tab;

  /** Bottom-nav page switch: also closes the full-screen settings overlay. */
  function switchTab(next: Tab) {
    setTab(next);
    setSettingsOpen(false);
  }

  // Android 硬件返回键：先让最上层的弹层消费（媒体查看器、菜单、Sheet…），
  // 再关设置页/回到会话列表，最后才是退出应用。
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let handle: { remove: () => Promise<void> } | null = null;
    void CapApp.addListener('backButton', () => {
      for (const fn of Array.from(backHandlers.current).reverse()) {
        try {
          if (fn()) return;
        } catch {
          /* fall through to the next level */
        }
      }
      if (settingsOpenRef.current) {
        setSettingsOpen(false);
        return;
      }
      if (activeRef.current) {
        setActiveConv(null);
        setTab('chats');
        return;
      }
      void CapApp.exitApp();
    }).then((h) => {
      handle = h;
    });
    return () => {
      void handle?.remove().catch(() => {});
    };
  }, []);

  // 点击系统通知 → 打开对应的会话（应用在后台或被杀时都会触发）。
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let handle: { remove: () => Promise<void> } | null = null;
    void (async () => {
      try {
        const { LocalNotifications } = await import('@capacitor/local-notifications');
        const listener = await LocalNotifications.addListener(
          'localNotificationActionPerformed',
          (action: any) => {
            const conversationId = String(action?.notification?.extra?.conversationId ?? '');
            if (!conversationId) return;
            void (async () => {
              try {
                const known = conversationsRef.current.find((c) => c.id === conversationId);
                const conv = known ?? (await get<Conversation>(`/conversations/${conversationId}`));
                await openConversation(conv);
              } catch {
                showToast('err', '会话不存在或已删除');
              }
            })();
          },
        );
        handle = listener as unknown as { remove: () => Promise<void> };
      } catch {
        /* plugin unavailable */
      }
    })();
    return () => {
      void handle?.remove().catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 电脑端桌面通知的点击直达（浏览器 Notification 的 onclick 派发该事件）。
  useEffect(() => {
    if (!token) return;
    const onOpen = (event: Event) => {
      const conversationId = String((event as CustomEvent).detail?.conversationId ?? '');
      if (!conversationId) return;
      void (async () => {
        try {
          const known = conversationsRef.current.find((c) => c.id === conversationId);
          const conv = known ?? (await get<Conversation>(`/conversations/${conversationId}`));
          await openConversation(conv);
        } catch {
          showToast('err', '会话不存在或已删除');
        }
      })();
    };
    window.addEventListener('wa-open-conversation', onOpen);
    return () => window.removeEventListener('wa-open-conversation', onOpen);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  // 原生保活服务通知（App 进程被杀后由系统重建的服务发出）的点击直达：
  // 冷启动与每次回到前台都取一次待打开的会话。
  useEffect(() => {
    if (!Capacitor.isNativePlatform() || !token) return;
    let cancelled = false;
    const take = async () => {
      try {
        const plugin = (Capacitor as any).Plugins?.KeepAlive;
        if (!plugin?.takePendingOpen) return;
        const res = await plugin.takePendingOpen();
        const conversationId = String(res?.conversationId ?? '');
        if (cancelled || !conversationId) return;
        const known = conversationsRef.current.find((c) => c.id === conversationId);
        const conv = known ?? (await get<Conversation>(`/conversations/${conversationId}`));
        await openConversation(conv);
      } catch {
        /* ignore */
      }
    };
    void take();
    const listener = CapApp.addListener('appStateChange', (state: any) => {
      if (state?.isActive) void take();
    });
    return () => {
      cancelled = true;
      void (listener as any)?.remove?.().catch?.(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);
  const [query, setQuery] = useState('');
  const [syncing, setSyncing] = useState(false);
  const syncAllTimerRef = useRef(0);
  const [searchResults, setSearchResults] = useState<SearchHit[]>([]);
  const [typing, setTyping] = useState<{ conversationId: string; at: number } | null>(null);
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  /** Background manual-backup tasks tracked globally so leaving settings keeps them alive. */
  const [backupJobs, setBackupJobs] = useState<BackupJob[]>([]);
  const backupJobsRef = useRef<BackupJob[]>([]);
  const backupToastedRef = useRef<Set<string>>(loadToastedBackupJobs());
  const backupTrackedRunningRef = useRef<Set<string>>(new Set());
  const [backupRefreshKey, setBackupRefreshKey] = useState(0);
  // Bumped when a fresh media ticket arrives so avatar URLs re-render with it.
  const [, setMediaTicketTick] = useState(0);
  const [listWidth, setListWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('wa-crm-list-width'));
    return Number.isFinite(saved) && saved >= 300 ? Math.min(saved, 620) : 384;
  });
  const activeRef = useRef<Conversation | null>(null);
  const openRequestRef = useRef(0);
  const conversationsRef = useRef<Conversation[]>([]);
  const messagesRef = useRef<Message[]>([]);
  const messagesCache = useRef<Map<string, Message[]>>(new Map());
  const messageRequests = useRef(new Map<string, { issued: number; applied: number }>());
  const messageSnapshots = useRef(new WeakSet<Message>());
  const listRequestRef = useRef(0);
  const workspaceRefreshRef = useRef(0);
  const deletedConversationIds = useRef(new Set<string>());
  /** In-memory per-account conversation lists so switching accounts paints instantly. */
  const conversationListCache = useRef<Map<string, Conversation[]>>(new Map());
  const listRefreshTimer = useRef<number | null>(null);
  const messageSnapshotTimer = useRef<number | null>(null);
  const messageSnapshotIdle = useRef<number | null>(null);
  const listSnapshotAt = useRef(0);
  const accountRef = useRef('');
  const accountsRef = useRef<Account[]>([]);
  const toastTimer = useRef<number | null>(null);
  // Android hardware back: components (chat overlays, sheets…) can register a
  // handler that returns true when it consumed the event; otherwise we fall
  // back to closing settings / the conversation, and finally exit the app.
  const backHandlers = useRef<Set<() => boolean>>(new Set());
  const registerBack = useCallback((fn: () => boolean) => {
    backHandlers.current.add(fn);
    return () => {
      backHandlers.current.delete(fn);
    };
  }, []);

  const showToast = useCallback((kind: 'ok' | 'err', text: string) => {
    setToast({ kind, text });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  // Mint and refresh the media-only URL ticket (avatars, download links). The
  // long-lived session token must never be appended to a URL again.
  useEffect(() => {
    if (!token) return undefined;
    let alive = true;
    const refresh = () => {
      void ensureMediaTicket().then((ticket) => {
        if (alive && ticket) setMediaTicketTick((n) => n + 1);
      });
    };
    refresh();
    const timer = window.setInterval(refresh, 6 * 60 * 60 * 1000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [token]);

  /** Desktop notifications currently on screen, grouped by conversation. */
  const desktopNotificationsRef = useRef<Map<string, Notification[]>>(new Map());
  const dismissConversationNotifications = useCallback((conversationId: string) => {
    if (!conversationId) return;
    const list = desktopNotificationsRef.current.get(conversationId);
    if (!list || list.length === 0) return;
    desktopNotificationsRef.current.delete(conversationId);
    for (const notification of list) {
      try {
        notification.close();
      } catch {
        /* already dismissed */
      }
    }
  }, []);
  const dismissAllConversationNotifications = useCallback(() => {
    for (const list of desktopNotificationsRef.current.values()) {
      for (const notification of list) {
        try {
          notification.close();
        } catch {
          /* already dismissed */
        }
      }
    }
    desktopNotificationsRef.current.clear();
  }, []);

  /**
   * Switching accounts closes the open chat and clears its messages: a chat
   * pane must never keep showing another account's conversation.
   */
  const selectAccount = useCallback((id: string) => {
    // Staff workspaces are pinned to their bound account; there is nothing to
    // switch (the server also refuses foreign account ids). An empty staff
    // binding (after "解除绑定") lets the admin-style fallback run again.
    if (currentStaffAccountId()) return;
    const next = String(id ?? '');
    // Remember the list we are leaving (including optimistic preview updates)
    // so switching back paints immediately while the refresh runs.
    if (accountRef.current && conversationsRef.current.length > 0) {
      conversationListCache.current.set(accountRef.current, conversationsRef.current);
    }
    accountRef.current = next;
    // Invalidate the previous request: its response must never overwrite the
    // newly selected account.
    listRequestRef.current++;
    // Switching accounts used to clear the list to blank and wait 5–20 s for a
    // full list over the cross-border link on every switch. Paint that account's
    // cached list at once; the live refresh replaces it in the background.
    const cachedList = next
      ? (conversationListCache.current.get(next) ?? loadWorkspaceSnapshot(next)?.conversations ?? [])
      : [];
    const visibleCached = cachedList.filter(
      (c) => c.accountId === next && !deletedConversationIds.current.has(c.id),
    );
    if (visibleCached.length > 0) conversationListCache.current.set(next, visibleCached);
    conversationsRef.current = visibleCached;
    if (next) localStorage.setItem(ACTIVE_ACCOUNT_KEY, next);
    else localStorage.removeItem(ACTIVE_ACCOUNT_KEY);
    setActiveAccount(next);
    setConversations(visibleCached);
    openRequestRef.current++;
    activeRef.current = null;
    messagesRef.current = [];
    setActiveConv(null);
    setMessages([]);
    setMessageLoad({ id: '', loading: false, error: '' });
    setTyping(null);
    setQuery('');
    setSearchResults([]);
  }, []);

  const discardConversation = useCallback((id: string) => {
    deletedConversationIds.current.add(id);
    listRequestRef.current++;
    messagesCache.current.delete(id);
    messageRequests.current.delete(id);
    removeConversationFromSnapshots(id);
    conversationsRef.current = conversationsRef.current.filter((c) => c.id !== id);
    setConversations((prev) => prev.filter((c) => c.id !== id));
    setSearchResults((prev) => prev.filter((hit) => hit.conversationId !== id));
    if (activeRef.current?.id === id) {
      openRequestRef.current++;
      activeRef.current = null;
      messagesRef.current = [];
      setActiveConv(null);
      setMessages([]);
      setTyping(null);
    }
  }, []);

  async function deleteLocalConversation(conv: Conversation) {
    await del(`/conversations/${encodeURIComponent(conv.id)}?localOnly=true`);
    discardConversation(conv.id);
    showToast('ok', '会话记录已删除');
  }

/** True when a refresh would not change the visible list (identity-preserving). */
function sameConversationList(a: Conversation[], b: Conversation[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (
      x.id !== y.id || x.unread !== y.unread || x.pinned !== y.pinned || x.muted !== y.muted ||
      x.archived !== y.archived || x.isGroup !== y.isGroup || x.lastMessageAt !== y.lastMessageAt ||
      x.syncStatus !== y.syncStatus || x.syncFetched !== y.syncFetched || x.syncTotal !== y.syncTotal ||
      x.draftLang !== y.draftLang || x.targetLang !== y.targetLang ||
      x.contact?.name !== y.contact?.name || x.contact?.avatar !== y.contact?.avatar ||
      x.contact?.note !== y.contact?.note || x.contact?.pushName !== y.contact?.pushName ||
      x.contact?.about !== y.contact?.about || x.contact?.verifiedName !== y.contact?.verifiedName ||
      x.contact?.isBusiness !== y.contact?.isBusiness || x.contact?.isMyContact !== y.contact?.isMyContact ||
      x.contact?.lid !== y.contact?.lid || x.contact?.username !== y.contact?.username ||
      x.contact?.id !== y.contact?.id || x.contact?.waId !== y.contact?.waId ||
      x.contact?.language !== y.contact?.language ||
      x.lastMessage?.text !== y.lastMessage?.text || x.lastMessage?.translation !== y.lastMessage?.translation ||
      x.lastMessage?.direction !== y.lastMessage?.direction || x.lastMessage?.createdAt !== y.lastMessage?.createdAt
    ) {
      return false;
    }
  }
  return true;
}

  /** Applies a conversation DTO locally so toggles feel instant. */
  function applyConversationUpdate(updated: Conversation) {
    setConversations((prev) => {
      const next = prev.some((c) => c.id === updated.id)
        ? sortConversations(prev.map((c) => (c.id === updated.id ? updated : c)))
        : prev;
      return sameConversationList(prev, next) ? prev : next;
    });
    if (conversationsRef.current.some((c) => c.id === updated.id)) {
      conversationsRef.current = conversationsRef.current.map((c) => (c.id === updated.id ? updated : c));
    }
    if (activeRef.current?.id === updated.id) {
      activeRef.current = updated;
      setActiveConv(updated);
    }
  }

  const listFetchRef = useRef<{ filter: string; promise: Promise<Conversation[]> } | null>(null);
  const refreshConversations = useCallback(async (acc?: string, opts?: { fresh?: boolean }) => {
    const filter = acc === undefined ? accountRef.current : acc;
    // Never request the whole database: an empty filter would merge accounts.
    if (!filter) {
      listRequestRef.current++;
      setConversations([]);
      return [];
    }
    // Boot fires this twice (workspace refresh + the account effect) and a sync
    // burst can queue more. Join the request already on the wire instead of
    // downloading the same list again on a slow link.
    const inflight = listFetchRef.current;
    if (inflight && inflight.filter === filter) {
      if (!opts?.fresh) return inflight.promise;
      // A realtime event arrived while this list was already on the wire: that
      // response was built before the event, so waiting for it would drop the
      // update (the list stayed stale until the next unrelated refresh).
      await inflight.promise.catch(() => {});
      if (listFetchRef.current === inflight) listFetchRef.current = null;
      return refreshConversations(filter, { fresh: false });
    }
    const promise = loadConversationList(filter);
    listFetchRef.current = { filter, promise };
    void promise.finally(() => {
      if (listFetchRef.current?.promise === promise) listFetchRef.current = null;
    }).catch(() => {});
    return promise;
  }, []);

  const loadConversationList = useCallback(async (filter: string): Promise<Conversation[]> => {
    const requestId = ++listRequestRef.current;
    const tokenAtStart = getToken();
    const list = await get<Conversation[]>(`/conversations?accountId=${encodeURIComponent(filter)}`);
    // Discard stale responses: with WS events, polling and manual refreshes all
    // calling in, an older response must never overwrite a newer list.
    if (requestId !== listRequestRef.current || getToken() !== tokenAtStart || filter !== accountRef.current) return list;
    let nextList = list.filter((c) => !deletedConversationIds.current.has(c.id));
    // The chat on screen is read the moment it is visible. A list response
    // built just before our /read reached the server must never paint an unread
    // badge back onto the open chat; normalize it locally and re-ack so the
    // server converges.
    const activeVisible = activeRef.current;
    if (
      activeVisible &&
      !document.hidden &&
      tabRef.current === 'chats' &&
      !settingsOpenRef.current &&
      !isArchivedWorkspace(activeVisible.accountId)
    ) {
      const activeRow = nextList.find((c) => c.id === activeVisible.id);
      if (activeRow && Number(activeRow.unread) > 0) {
        nextList = nextList.map((c) => (c.id === activeVisible.id ? { ...c, unread: 0 } : c));
        sendReadReceipt(activeVisible.id, 0, false);
      }
    }
    conversationListCache.current.set(filter, nextList);
    // A sync storm fires this several times a second; a payload that changes
    // nothing must not re-render every row (hundreds on a busy account).
    const changed = !sameConversationList(conversationsRef.current, nextList);
    setConversations((prev) => (sameConversationList(prev, nextList) ? prev : nextList));
    // Persisting the boot snapshot is a synchronous localStorage write; only do
    // it when something actually changed (or every 10s for timestamp freshness).
    if (changed || Date.now() - listSnapshotAt.current > 10_000) {
      listSnapshotAt.current = Date.now();
      saveWorkspaceSnapshot(filter, accountsRef.current, nextList);
    }
    const current = activeRef.current;
    if (current) {
      const exact = nextList.find((c) => c.id === current.id);
      if (exact) {
        // Keep the same object when only unrelated list rows changed; Chat
        // is memoised around this prop and replacing it re-rendered every bubble.
        setActiveConv((prev) => (prev && sameConversationList([prev], [exact]) ? prev : exact));
        // Use the list's last-message marker as a trigger: if it is newer than the chat pane,
        // pull the newest page immediately (covers missed websocket message.new frames).
        const listLast = exact.lastMessage?.createdAt ?? 0;
        const chatLast = messagesRef.current[messagesRef.current.length - 1]?.createdAt ?? 0;
        if (listLast > chatLast) {
          void refreshConversationMessages(exact.id).catch(() => {});
        }
      } else {
        // A duplicate conversation was merged: follow the surviving row with the same contact.
        const twin = nextList.find(
          (c) =>
            c.accountId === current.accountId &&
            c.isGroup === current.isGroup &&
            (sameConversation(c, current) ||
              c.contact.id === current.contact.id ||
              c.contact.waId === current.contact.waId),
        );
        if (twin) {
          activeRef.current = twin;
          setActiveConv(twin);
          void refreshConversationMessages(twin.id).catch(() => {});
        } else {
          setActiveConv((prev) => (prev ? nextList.find((c) => c.id === prev.id) ?? prev : prev));
        }
      }
    }
    return nextList;
  }, []);

  /** Bounded per-conversation cache: keep the newest 800, evict whole
   * conversations LRU-style past 50 so a night of messages can't grow it. */
  const cacheMessages = useCallback((id: string, list: Message[]) => {
    // 3000 when the chat is open: "load earlier" appends to the front, and a
    // trim to the newest 800 would immediately throw those older pages away.
    // Background chats only need a screenful, so they are trimmed hard: 50 x
    // 3000 message objects kept ~150k rows in memory on a low-end phone.
    const limit = id === activeRef.current?.id ? 3000 : 800;
    const trimmed = list.length > limit ? list.slice(-limit) : list;
    const cache = messagesCache.current;
    cache.delete(id);
    cache.set(id, trimmed);
    while (cache.size > 25) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
      messageRequests.current.delete(oldest);
    }
  }, []);

  /** WS bursts (typing storms, sync progress) must not fire a full list reload
   * per event — trailing-debounce them AND cap the sustained rate. A full sync
   * emits one event per chat; without the cap the list endpoint stays in
   * flight and competes with the chat the operator is reading on a phone. */
  const lastListRefreshAt = useRef(0);
  const debouncedRefreshList = useCallback(() => {
    if (listRefreshTimer.current) window.clearTimeout(listRefreshTimer.current);
    const since = Date.now() - lastListRefreshAt.current;
    const wait = Math.max(400, 1500 - since);
    listRefreshTimer.current = window.setTimeout(() => {
      listRefreshTimer.current = null;
      lastListRefreshAt.current = Date.now();
      void refreshConversations(undefined, { fresh: true }).catch(() => {});
    }, wait);
  }, [refreshConversations]);

  /** True only when the chat pane is actually on screen (not behind Settings). */
  const isChatVisibleForRead = useCallback((conversationId: string) =>
    !document.hidden && tabRef.current === 'chats' && !settingsOpenRef.current && activeRef.current?.id === conversationId,
  []);

  const readReceiptTimer = useRef(0);
  const readRetryTimers = useRef<Map<string, number>>(new Map());
  /**
   * Sends the read acknowledgement and retries a failed POST while the chat is
   * still open. The server clears its local unread/read_rowid synchronously;
   * without a retry a single lost request left the row unread on the next list
   * sync (the badge "came back" a few seconds after opening the chat).
   */
  function sendReadReceipt(conversationId: string, attempt = 0, skipVisibility = false) {
    if (!conversationId || readOnlyRef.current) return;
    if (isArchivedWorkspace(activeRef.current?.accountId)) return;
    if (!skipVisibility && !isChatVisibleForRead(conversationId)) return;
    if (attempt === 0) dismissConversationNotifications(conversationId);
    const tokenAtStart = getToken();
    void post(`/conversations/${conversationId}/read`)
      .then(() => {
        if (getToken() !== tokenAtStart) return;
        const current = conversationsRef.current.find((c) => c.id === conversationId);
        if (current && Number(current.unread) > 0 && (skipVisibility || isChatVisibleForRead(conversationId))) {
          applyConversationUpdate({ ...current, unread: 0 });
        }
      })
      .catch(() => {
        if (getToken() !== tokenAtStart || attempt >= 3) return;
        const stillVisible = skipVisibility
          ? activeRef.current?.id === conversationId && !document.hidden
          : isChatVisibleForRead(conversationId);
        if (!stillVisible) return;
        const existing = readRetryTimers.current.get(conversationId);
        if (existing) window.clearTimeout(existing);
        const timer = window.setTimeout(() => {
          readRetryTimers.current.delete(conversationId);
          sendReadReceipt(conversationId, attempt + 1, skipVisibility);
        }, 700 * (attempt + 1));
        readRetryTimers.current.set(conversationId, timer);
      });
  }
  /** Acknowledges the open chat shortly after it shows an inbound message, so
   *  the badge never climbs while the operator is looking at the conversation. */
  const scheduleReadReceipt = useCallback((conversationId: string) => {
    if (readReceiptTimer.current) window.clearTimeout(readReceiptTimer.current);
    readReceiptTimer.current = window.setTimeout(() => {
      readReceiptTimer.current = 0;
      // Settings (or another tab/fullscreen overlay) may have covered the chat
      // while the timer was pending: sendReadReceipt re-checks visibility and
      // never marks the customer as read unseen.
      sendReadReceipt(conversationId);
    }, 300);
  }, [isChatVisibleForRead, isArchivedWorkspace]);

  async function refreshConversationMessages(id: string) {
    if (deletedConversationIds.current.has(id)) return;
    const requests = messageRequests.current.get(id) ?? { issued: 0, applied: 0 };
    messageRequests.current.set(id, requests);
    const request = ++requests.issued;
    const baseline = new Map((activeRef.current?.id === id ? messagesRef.current : messagesCache.current.get(id) ?? []).map((m) => [m.id, m]));
    const tokenAtStart = getToken();
    if (activeRef.current?.id === id) setMessageLoad({ id, loading: true, error: '' });
    // Two attempts: a stalled first request is the usual failure on a China → US
    // link, and a smaller page often gets through while the operator is still
    // looking at the cached tail of the chat instead of an error.
    const attempt = async (limit: number, budgetMs: number) => {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), budgetMs);
      try {
        const page = await get<Message[]>(`/conversations/${id}/messages?limit=${limit}`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!Array.isArray(page)) throw new Error('消息数据无效，请重试');
        return page;
      } finally {
        window.clearTimeout(timeout);
      }
    };
    let list: Message[];
    try {
      try {
        list = await attempt(MESSAGE_PAGE_LIMIT, 20_000);
      } catch (first: any) {
        if (first?.code !== 'CLIENT_TIMEOUT') throw first;
        list = await attempt(40, 15_000);
      }
    } catch (e: any) {
      if (messageRequests.current.get(id) === requests && request === requests.issued && request > requests.applied && activeRef.current?.id === id && getToken() === tokenAtStart) {
        setMessageLoad({
          id,
          loading: false,
          error: e?.code === 'CLIENT_TIMEOUT' ? '网络较慢，消息加载超时，请点「重新读取」重试' : e.message || '消息加载失败',
        });
      }
      throw e;
    }
    // A later failure must not invalidate this successful snapshot. Only a
    // newer successfully applied response (or deletion/logout) can supersede it.
    if (messageRequests.current.get(id) !== requests || request <= requests.applied || getToken() !== tokenAtStart) return;
    requests.applied = request;
    for (const message of list) messageSnapshots.current.add(message);
    updateConversationMessages(id, (current) => {
      const currentById = new Map(current.map((m) => [m.id, m]));
      const fresh = new Map(list.map((m) => [m.id, m]));
      const currentIds = new Set(current.map((m) => m.id));
      const olderThanWindow = list.length >= MESSAGE_PAGE_LIMIT ? list[0].createdAt : -Infinity;
      // A response is a snapshot taken before later WS edits, new messages or
      // optimistic sends. Preserve those changes when applying that snapshot.
      // A fetch snapshot may already contain the real row of a send whose
      // POST response is still in flight (the gateway echo ingests it first).
      // Preserving the pending bubble next to that row rendered two bubbles
      // that only merged when the response finally resolved. Let each fresh
      // out-row (one that was absent from the pre-request baseline) claim its
      // pending bubble by identical text — at most one row per bubble, so a
      // quick double-send of the same text keeps both bubbles.
      const claimed = new Set<string>();
      for (const m of current) {
        const editedDuringRequest = baseline.get(m.id) !== m && !messageSnapshots.current.has(m);
        if (editedDuringRequest || m.status === 'pending' || m.createdAt < olderThanWindow) {
          if (m.status === 'pending' && m.direction === 'out') {
            const match = list.find(
              (r) => !claimed.has(r.id) && !baseline.has(r.id)
                && r.direction === 'out' && r.status !== 'pending' && r.text === m.text,
            );
            if (match) {
              claimed.add(match.id);
              continue;
            }
          }
          fresh.set(m.id, m);
        }
      }
      for (const id of baseline.keys()) if (!currentIds.has(id)) fresh.delete(id);
      // Keep the previous object identity for rows whose content did not
      // change: opening/refreshing a chat used to replace every message object,
      // re-rendering all bubbles (visible flicker/jank on long chats). Also
      // preserve the client-only React key so a reconciled send does not remount.
      for (const [mid, nextMessage] of fresh) {
        const old = currentById.get(mid);
        if (!old) continue;
        const keyed = withExistingKey(nextMessage, old);
        fresh.set(mid, sameMessagePayload(old, keyed) ? old : keyed);
      }
      const sorted = sortMessages(Array.from(fresh.values()));
      if (sorted.length === current.length && sorted.every((m, index) => m === current[index])) return current;
      return sorted;
    });
    if (activeRef.current?.id === id) setMessageLoad({ id, loading: false, error: '' });
  }

  const refreshActiveMessages = useCallback(async (conversationId?: string) => {
    const id = conversationId ?? activeRef.current?.id;
    if (id) await refreshConversationMessages(id);
  }, []);

  // Lightweight gateway catch-up for the conversation currently on screen:
  // pulls only the newest gateway page (fast lane, throttled server-side) so a
  // late/lost webhook or a message sent from WhatsApp Web/phone still lands
  // within seconds. Silent: history ingestion never creates unread/notifies.
  const latestCatchUpAtRef = useRef<Map<string, number>>(new Map());
  const latestCatchUpBusyRef = useRef<Set<string>>(new Set());
  function updateConversationLastMessagePreview(message: Message) {
    const apply = (list: Conversation[]) => {
      const index = list.findIndex((c) => c.id === message.conversationId);
      if (index < 0) return list;
      const current = list[index];
      const last = current.lastMessage;
      if (!last) return list;
      if (last.createdAt && message.createdAt && last.createdAt !== message.createdAt) return list;
      if (
        last.text === message.text &&
        (last.translation ?? null) === (message.translation ?? null) &&
        last.direction === message.direction
      ) return list;
      const updated: Conversation = {
        ...current,
        lastMessage: {
          ...last,
          text: message.text,
          translation: message.translation ?? null,
          direction: message.direction,
        },
      };
      const next = list.slice();
      next[index] = updated;
      return next;
    };
    const nextRef = apply(conversationsRef.current);
    if (nextRef !== conversationsRef.current) conversationsRef.current = nextRef;
    setConversations((prev) => apply(prev));
  }

  const refreshAll = useCallback(async () => {
    const refreshId = ++workspaceRefreshRef.current;
    const tokenAtStart = getToken();
    const current = () => refreshId === workspaceRefreshRef.current && tokenAtStart === getToken();
    // Settings and a large template library must not hold the inbox behind a
    // Promise.all barrier. Apply each independent payload as soon as it arrives.
    const extras = Promise.allSettled([
      get<AiConfig[]>('/ai-configs').then((v) => { if (current()) setAiConfigs(v); }),
      get<ChatTemplate[]>('/templates').then((v) => { if (current()) setTemplates(v); }),
      get<SettingsInfo>('/settings').then((v) => { if (current()) setSettings(v); }),
    ]);
    const [accs, archiveRows] = await Promise.all([
      get<Account[]>('/accounts'),
      get<ArchiveRow[]>('/archive').catch(() => [] as ArchiveRow[]),
    ]);
    if (!current()) return;
    const backups = (Array.isArray(archiveRows) ? archiveRows : []).map(backupToAccount);
    setArchivedAccounts(backups);
    archivedAccountsRef.current = backups;
    setAccounts(accs);
    accountsRef.current = accs;
    // A closed backup must stay out of the workspace after a refresh/reload;
    // fall back to a normal account until the operator reopens it in settings.
    const visibleBackups = backups.filter((b) => !closedBackupIdsRef.current.includes(b.id));
    const next = resolveActiveAccount([...accs, ...visibleBackups], accountRef.current);
    if (next !== accountRef.current) {
      accountRef.current = next;
      setActiveAccount(next);
      // The previous account (or a deleted one) must not leave its chat open.
      openRequestRef.current++;
      activeRef.current = null;
      messagesRef.current = [];
      setActiveConv(null);
      setMessages([]);
      setQuery('');
      setSearchResults([]);
    }
    if (next) localStorage.setItem(ACTIVE_ACCOUNT_KEY, next);
    else localStorage.removeItem(ACTIVE_ACCOUNT_KEY);
    // Reuse the single-flight list loader: the account effect also calls it on
    // boot/switch, and a second raw GET here downloaded the whole list twice.
    if (next) {
      await refreshConversations(next);
    } else if (current()) {
      conversationsRef.current = [];
      setConversations([]);
    }
    const results = await extras;
    if (current()) {
      const failed = results.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    }
  }, []);

  /**
   * Announces a finished background backup once per profile: success refreshes
   * the workspace (the snapshot becomes a read-only account chip) and the
   * backup list; failure keeps the reason visible with a retry.
   */
  const announceBackupJob = useCallback((job: BackupJob) => {
    if (!job || (job.status !== 'done' && job.status !== 'failed')) return;
    if (backupToastedRef.current.has(job.id)) return;
    const finishedAt = Number(job.finishedAt ?? 0);
    const recent = finishedAt > 0 && Date.now() - finishedAt < 10 * 60_000;
    // Jobs that finished long ago in another session are only listed, not toasted.
    if (!recent && !backupTrackedRunningRef.current.has(job.id)) return;
    backupToastedRef.current.add(job.id);
    persistToastedBackupJobs(backupToastedRef.current);
    backupTrackedRunningRef.current.delete(job.id);
    setBackupRefreshKey((n) => n + 1);
    if (job.status === 'done') {
      showToast('ok', backupDoneToast(job));
      void refreshAll().catch(() => {});
    } else {
      showToast('err', `备份失败：${job.error || '未知错误'}`);
    }
  }, [showToast, refreshAll]);

  const applyBackupJob = useCallback((incoming: BackupJob | null | undefined) => {
    if (!incoming?.id) return;
    const prev = backupJobsRef.current;
    const existing = prev.find((job) => job.id === incoming.id);
    if (existing) {
      if (existing.status !== 'running' && incoming.status === 'running') return;
      if (Number(incoming.updatedAt || 0) < Number(existing.updatedAt || 0)) return;
      const merged: BackupJob = existing.status !== 'running'
        ? { ...incoming, status: existing.status, phase: existing.phase }
        : incoming;
      if (JSON.stringify(existing) === JSON.stringify(merged)) {
        if (merged.status === 'running') backupTrackedRunningRef.current.add(merged.id);
        return;
      }
      const next = prev.map((job) => (job.id === incoming.id ? merged : job));
      backupJobsRef.current = next;
      setBackupJobs(next);
      if (merged.status === 'running') backupTrackedRunningRef.current.add(merged.id);
      else announceBackupJob(merged);
      return;
    }
    const next = [incoming, ...prev].slice(0, 30);
    backupJobsRef.current = next;
    setBackupJobs(next);
    if (incoming.status === 'running') backupTrackedRunningRef.current.add(incoming.id);
    else announceBackupJob(incoming);
  }, [announceBackupJob]);

  /** The server lost the job (restart/restart-expiry): surface it as failed. */
  const markBackupJobLost = useCallback((jobId: string) => {
    const prev = backupJobsRef.current;
    const existing = prev.find((job) => job.id === jobId);
    if (!existing || existing.status !== 'running') return;
    const now = Date.now();
    const lost: BackupJob = {
      ...existing,
      status: 'failed',
      phase: 'failed',
      error: '备份任务不存在或已过期（服务器可能已重启），请重新发起备份',
      errorCode: 'BACKUP_JOB_NOT_FOUND',
      finishedAt: now,
      updatedAt: now,
      progress: { ...existing.progress, label: '备份失败' },
    };
    const next = prev.map((job) => (job.id === jobId ? lost : job));
    backupJobsRef.current = next;
    setBackupJobs(next);
    announceBackupJob(lost);
  }, [announceBackupJob]);

  const onBackupJobStarted = useCallback((job: BackupJob) => {
    if (job?.status === 'running') backupTrackedRunningRef.current.add(job.id);
    applyBackupJob(job);
  }, [applyBackupJob]);

  const onBackupJobsSync = useCallback((jobs: BackupJob[]) => {
    // Apply oldest first so the newest snapshot wins when timestamps tie.
    for (const job of [...(jobs ?? [])].reverse()) applyBackupJob(job);
  }, [applyBackupJob]);

  // Pick up running/recent backup jobs for this login (survives a page reload).
  useEffect(() => {
    if (!token) {
      backupJobsRef.current = [];
      backupTrackedRunningRef.current.clear();
      setBackupJobs([]);
      return undefined;
    }
    let cancelled = false;
    const tokenAtStart = token;
    void (async () => {
      try {
        const res = await get<{ jobs?: BackupJob[] }>('/backup-jobs');
        if (cancelled || getToken() !== tokenAtStart) return;
        onBackupJobsSync(res?.jobs ?? []);
      } catch {
        /* best effort; the backup settings tab retries when opened */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, onBackupJobsSync]);

  const runningBackupIds = useMemo(
    () => backupJobs.filter((job) => job.status === 'running').map((job) => job.id),
    [backupJobs],
  );
  const runningBackupKey = runningBackupIds.join(',');

  // Poll only jobs that are still running, from any page/tab of the app.
  useEffect(() => {
    if (!token || runningBackupKey === '') return undefined;
    let cancelled = false;
    let busy = false;
    const tick = async () => {
      if (cancelled || busy) return;
      busy = true;
      try {
        for (const jobId of runningBackupKey.split(',')) {
          if (cancelled || getToken() !== token) return;
          try {
            const job = await get<BackupJob>(`/backup-jobs/${encodeURIComponent(jobId)}`);
            if (!cancelled) applyBackupJob(job);
          } catch (e: any) {
            if (!cancelled && e?.code === 'BACKUP_JOB_NOT_FOUND') {
              if (backupJobsRef.current.some((item) => item.id === jobId && item.status === 'running')) {
                markBackupJobLost(jobId);
              }
            }
          }
        }
      } finally {
        busy = false;
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, runningBackupKey, applyBackupJob, markBackupJobLost]);

  useEffect(() => {
    activeRef.current = activeConv;
  }, [activeConv]);

  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  /** Timestamp of the last frame the socket actually delivered. `readyState`
   *  stays OPEN on a half-open connection, so this is the only honest signal
   *  that the socket is still carrying events. */
  const lastWsFrameRef = useRef(0);
  const lastFullPollRef = useRef(0);
  async function syncConversationLatest(id?: string | null, opts: { force?: boolean } = {}) {
    const conversationId = String(id ?? '');
    if (!conversationId || readOnlyRef.current) return;
    const conv = conversationsRef.current.find((c) => c.id === conversationId)
      ?? (activeRef.current?.id === conversationId ? activeRef.current : null);
    if (!conv || isArchivedWorkspace(conv.accountId)) return;
    const now = Date.now();
    const last = latestCatchUpAtRef.current.get(conversationId) ?? 0;
    // A healthy socket means webhooks are arriving instantly, so a periodic
    // 8s reconcile is plenty; when the socket goes silent, catch up on every
    // 4s active-chat tick alongside the local cursor poll.
    const interval = opts.force ? 0 : (now - lastWsFrameRef.current > 8000 ? 4000 : 8000);
    if (!opts.force && now - last < interval) return;
    if (latestCatchUpBusyRef.current.has(conversationId)) return;
    latestCatchUpBusyRef.current.add(conversationId);
    latestCatchUpAtRef.current.set(conversationId, now);
    if (latestCatchUpAtRef.current.size > 200) {
      for (const [key, at] of latestCatchUpAtRef.current) {
        if (now - at > 5 * 60_000) latestCatchUpAtRef.current.delete(key);
      }
    }
    try {
      const result = await post<{ inserted?: number }>(`/conversations/${conversationId}/sync-latest`, {});
      if (Number(result?.inserted) > 0) {
        if (activeRef.current?.id === conversationId) {
          void refreshActiveMessages(conversationId).catch(() => {});
        }
        void refreshConversations(undefined, { fresh: true }).catch(() => {});
      }
    } catch {
      /* best-effort: live webhook + local polling still work */
    } finally {
      latestCatchUpBusyRef.current.delete(conversationId);
    }
  }
  useEffect(() => {
    if (!activeConv) return;
    let cancelled = false;
    // One tick at a time. An interval that keeps firing while its previous
    // request is still in flight (a stalled cross-border connection) fills the
    // browser's per-host connection pool with requests that never answer, and
    // then *everything* else — including opening another chat — queues behind
    // them. That is what made a chat take 20–50 s to appear while the list was
    // already up to date.
    let busy = false;
    let inflight: AbortController | null = null;
    const tick = async () => {
      // Backup snapshots are immutable local copies; nothing can arrive and
      // polling them only kept the connection busy while scrolling.
      if (readOnlyRef.current) return;
      if (document.hidden || busy) return;
      const conversationId = activeConv.id;
      // Best-effort newest-page catch-up (self-throttled; no await so the local
      // cursor poll and rendering are never held hostage by the gateway).
      void syncConversationLatest(conversationId);
      const current = messagesRef.current;
      // Pending rows are client-side bubbles with a local clock and a temp id;
      // using one as the cursor could skip real messages (its createdAt may be
      // ahead of the server's, and it sorts last). Cursor from the newest
      // confirmed row instead.
      const confirmed = current.filter((m) => m.status !== 'pending');
      const newest = confirmed.length > 0 ? confirmed[confirmed.length - 1] : null;
      // New messages only need the cursor query below. A full page is still
      // pulled every 12s so edits, reactions and deletions reconcile.
      const full = !newest || Date.now() - lastFullPollRef.current >= 12_000;
      busy = true;
      const controller = new AbortController();
      inflight = controller;
      // Hard budget per tick: a poll that hangs must release its socket within
      // 8 s instead of waiting out the 90 s default.
      const timer = window.setTimeout(() => controller.abort(), 8_000);
      try {
        if (full) {
          lastFullPollRef.current = Date.now();
          const baseline = new Map(current.map((m) => [m.id, m]));
          const latest = await get<Message[]>(`/conversations/${conversationId}/messages?limit=120`, { signal: controller.signal });
          if (cancelled || activeRef.current?.id !== conversationId) return;
          updateConversationMessages(conversationId, (prev) => {
            const map = new Map(prev.map((m) => [m.id, m]));
            let changed = false;
            for (const message of latest) {
              const known = map.get(message.id);
              if (!known && baseline.has(message.id)) continue;
              if (known && known !== baseline.get(message.id)) continue;
              if (known && sameMessagePayload(known, message)) continue;
              map.set(message.id, withExistingKey(message, known));
              changed = true;
            }
            if (!changed) return prev;
            return sortMessages(Array.from(map.values()));
          });
          setMessageLoad({ id: conversationId, loading: false, error: '' });
          return;
        }
        // Cursor poll: a few hundred bytes, so a new message lands within a few
        // seconds even when the phone's socket is dead — without re-downloading
        // the whole chat every tick. The cursor rewinds two seconds and drops
        // afterId so a message sharing (or slightly preceding) the boundary
        // millisecond is fetched again rather than skipped; ids are deduped.
        const after = Math.max(0, newest!.createdAt - 2000);
        const added = await get<Message[]>(
          `/conversations/${conversationId}/messages?after=${after}&afterId=&limit=200`,
          { signal: controller.signal },
        );
        if (cancelled || activeRef.current?.id !== conversationId || !Array.isArray(added) || added.length === 0) return;
        updateConversationMessages(conversationId, (prev) => {
          let next = prev;
          for (const message of added) {
            const existing = next.findIndex((m) => m.id === message.id);
            if (existing >= 0) {
              const known = next[existing];
              if (sameMessagePayload(known, message)) continue;
              next = next.slice();
              next[existing] = withExistingKey(message, known);
              continue;
            }
            // The send POST resolves after its gateway echo, so the poll can
            // see the confirmed row first: fold it into the optimistic bubble
            // instead of rendering two.
            if (message.direction === 'out') {
              const pending = next.findIndex(
                (m) => m.status === 'pending' && m.direction === 'out' && m.text === message.text,
              );
              if (pending >= 0) {
                next = next.slice();
                next[pending] = message;
                continue;
              }
            }
            next = insertMessageSorted(next, message);
          }
          return next;
        });
      } catch {
        /* transient poll failure */
      } finally {
        window.clearTimeout(timer);
        if (inflight === controller) inflight = null;
        busy = false;
      }
    };
    // 4s instead of 6s: the cursor request is tiny and this is the only path
    // that still works when the socket is half-open.
    const timer = window.setInterval(tick, 4000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      inflight?.abort();
    };
  }, [activeConv?.id]);

  useEffect(() => {
    accountRef.current = activeAccount;
  }, [activeAccount]);

  useEffect(() => {
    accountsRef.current = accounts;
  }, [accounts]);

  // Privacy: a backup snapshot should not stay in front of the next person.
  // Opening it arms a timer; when it fires (even while the operator is still
  // looking at the backup), the backup is closed: hidden from the account bar
  // and the workspace switches back to a normal account. It stays in
  // Settings → 备份 where「打开备份」can show it again.
  const rememberClosedBackups = useCallback((ids: string[]) => {
    closedBackupIdsRef.current = ids;
    setClosedBackupIds(ids);
    try {
      if (ids.length > 0) localStorage.setItem(BACKUP_CLOSED_KEY, JSON.stringify(ids));
      else localStorage.removeItem(BACKUP_CLOSED_KEY);
    } catch {
      /* storage disabled: in-memory state still hides it */
    }
  }, []);

  const hideBackup = useCallback((id: string) => {
    if (!id || closedBackupIdsRef.current.includes(id)) return;
    rememberClosedBackups([...closedBackupIdsRef.current, id]);
  }, [rememberClosedBackups]);

  const reopenBackup = useCallback((id: string) => {
    if (!id || !closedBackupIdsRef.current.includes(id)) return;
    rememberClosedBackups(closedBackupIdsRef.current.filter((entry) => entry !== id));
  }, [rememberClosedBackups]);

  const leaveBackup = useCallback((id: string) => {
    const fallback = accountsRef.current.find((a) => !archivedAccountsRef.current.some((b) => b.id === a.id));
    if (accountRef.current === id) selectAccount(fallback?.id ?? '');
  }, [selectAccount]);

  const closeActiveBackup = useCallback((id: string) => {
    hideBackup(id);
    leaveBackup(id);
  }, [hideBackup, leaveBackup]);

  const closeBackup = useCallback((id: string) => {
    const backup = archivedAccountsRef.current.find((a) => a.id === id);
    if (!backup) return;
    if (!window.confirm(
      `关闭备份「${backup.name}」？\n\n关闭后它会从工作区账号栏隐藏，备份数据不会被删除；需要再次查看时，请到「设置 → 备份」点「打开备份」。`,
    )) return;
    hideBackup(id);
    leaveBackup(id);
    showToast('ok', `已关闭备份「${backup.name}」，可在设置 → 备份中重新打开`);
  }, [hideBackup, leaveBackup, showToast]);

  useEffect(() => {
    if (!readOnlyWorkspace || !backupAutoClose) return undefined;
    const id = activeAccount;
    const timer = window.setTimeout(() => {
      closeActiveBackup(id);
    }, backupAutoClose * 60_000);
    return () => window.clearTimeout(timer);
  }, [readOnlyWorkspace, activeAccount, backupAutoClose, closeActiveBackup]);

  // Desktop browsers need an explicit permission grant; the app used to be
  // silent until the operator found 设置 → 通知. Ask on the first click after
  // login (a user gesture, so Chrome shows the prompt) and explain a denial.
  useEffect(() => {
    if (!token) return;
    if (Capacitor.isNativePlatform()) return;
    if (typeof Notification === 'undefined') return;
    if (Notification.permission === 'denied') {
      showToast('err', '浏览器通知已被拒绝：请点地址栏左侧的站点设置 → 通知 → 允许，然后刷新页面');
      return;
    }
    if (Notification.permission !== 'default') return;
    const ask = () => {
      document.removeEventListener('pointerdown', ask);
      void Notification.requestPermission()
        .then((permission) => {
          if (permission === 'granted') {
            new Notification('WA 客服台', { body: '通知已开启，收到新消息时会在桌面右下角提醒。', icon: '/icon.svg' });
            showToast('ok', '桌面通知已开启');
          } else if (permission === 'denied') {
            showToast('err', '浏览器通知被拒绝：请在站点设置里允许通知');
          }
        })
        .catch(() => {});
    };
    document.addEventListener('pointerdown', ask, { once: true });
    return () => document.removeEventListener('pointerdown', ask);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  useEffect(() => {
    const onVisibility = () => void refreshKeepAliveRunning();
    document.addEventListener('visibilitychange', onVisibility);
    void refreshKeepAliveRunning();
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  useEffect(() => {
    const onUnauthorized = () => {
      setTokenState('');
      clearSessionArtifacts(true);
    };
    window.addEventListener('wa:unauthorized', onUnauthorized);
    return () => window.removeEventListener('wa:unauthorized', onUnauthorized);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 把静音会话清单同步给 Android 前台服务：进程被杀后由原生服务弹通知，
  // 服务需要知道哪些会话被静音才不会弹。
  const mutedKey = useMemo(
    () => conversations.filter((c) => c.muted).map((c) => c.id).join(','),
    [conversations],
  );
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    void (async () => {
      try {
        const plugin = (Capacitor as any).Plugins?.KeepAlive;
        if (!plugin?.setMutedConversations) return;
        await plugin.setMutedConversations({ ids: mutedKey });
      } catch {
        /* plugin unavailable */
      }
    })();
  }, [mutedKey]);

  useEffect(() => {
    if (!token) return;
    void refreshAll().catch((e) => showToast('err', e.message));
    // 登录后启动 Android 前台保活服务：进程不被杀，WebSocket 持续在线，
    // 后台也能继续收到新消息通知（像微信一样）；退出登录时停止。
    void setKeepAlive(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  // 登录后把「等待扫码/连接中」的账号状态刷新一遍：员工扫码成功那一刻如果
  // 轮询已停止（或用了配对码），账号状态可能停在 qr——管理员登录时应看到真实状态。
  const statusProbeDone = useRef(false);
  useEffect(() => {
    statusProbeDone.current = false;
  }, [token]);
  const isOnlineAccount = useCallback((status: string) =>
    /^(connected|ready|authenticated|online|open)$/i.test((status || '').trim()), []);
  useEffect(() => {
    if (!token || statusProbeDone.current || accounts.length === 0) return;
    const stale = accounts.filter((a) => a.provider === 'openwa' && !isOnlineAccount(a.status));
    if (stale.length === 0) return;
    statusProbeDone.current = true;
    for (const a of stale) {
      const tokenAtStart = getToken();
      void post<{ status: string }>(`/accounts/${a.id}/status`)
        .then((result) => {
          if (getToken() !== tokenAtStart) return;
          setAccounts((prev) => prev.map((item) => item.id === a.id ? { ...item, status: result.status } : item));
        })
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts, token]);

  useEffect(() => {
    if (!token) return;
    void refreshConversations().catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeAccount, token]);

  useEffect(() => {
    const q = query.trim();
    if (!q || !activeAccount) {
      setSearchResults([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const results = await get<SearchHit[]>(
          `/search?q=${encodeURIComponent(q)}&accountId=${encodeURIComponent(activeAccount)}`,
        );
        // A slower response for an older query must not replace newer results.
        if (!cancelled) setSearchResults(results.filter((hit) => !deletedConversationIds.current.has(hit.conversationId)));
      } catch {
        if (!cancelled) setSearchResults([]);
      }
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, activeAccount]);

  // Realtime channel: a WebSocket for instant frames plus a tiny HTTP activity
  // poll. On a direct China → US link the socket often stalls silently (no
  // close event, no frames); the poll keeps incoming messages, list previews
  // and notifications flowing within seconds even while the socket is
  // half-open, and the socket itself reconnects on a much shorter budget.
  useEffect(() => {
    if (!token) return;
    let closed = false;
    let socket: WebSocket | null = null;
    let retry: number | null = null;
    let connectTimer: number | null = null;
    let connectSeq = 0;
    let backoff = 1000;
    let activityCursor: { row: number; id: string } | null = null;
    let activityBusy = false;
    let activityEpoch = 0;
    let staleListBusy = false;
    let hiddenWhileActive = false;
    let lastActivityOkAt = 0;
    const seenRealtimeIds = new Set<string>();
    const rememberRealtimeId = (id: string) => {
      if (!id) return;
      seenRealtimeIds.add(id);
      while (seenRealtimeIds.size > 500) {
        const first = seenRealtimeIds.values().next().value;
        if (first === undefined) break;
        seenRealtimeIds.delete(first);
      }
    };

    /** Applies one realtime event; also fed by the HTTP activity fallback. */
    const handleRealtimeEvent = (evt: any) => {
      // While an operator reads a read-only backup snapshot, live traffic must
      // not churn its conversation list or pop notifications over it; the
      // normal workspace catches up via refreshConversations on return.
      if (readOnlyRef.current) return;
      if (evt.type === 'message.new' || evt.type === 'message.updated') {
        const msg: Message = evt.message;
        const active = activeRef.current;
        const target = conversationsRef.current.find((c) => c.id === evt.conversationId);
        const knownConversation = Boolean(target);
        const msgAccount = String(evt.accountId ?? target?.accountId ?? '');
        // A message on another account is invisible in the current workspace,
        // so notify even when the window is focused.
        const otherAccount = Boolean(msgAccount) && msgAccount !== accountRef.current;
        const belongsToActive =
          Boolean(active) && (active!.id === evt.conversationId || (target ? sameConversation(active!, target) : false));
        const conversationId = belongsToActive && active ? active.id : evt.conversationId;
        const scopedMessage = msg.conversationId === conversationId ? msg : { ...msg, conversationId };
        if (evt.type === 'message.new') updateConversationPreview(scopedMessage, { bumpUnread: (evt as any).read !== true });
        else updateConversationLastMessagePreview(scopedMessage);
        if (belongsToActive || messagesCache.current.has(conversationId)) {
          updateConversationMessages(conversationId, (prev) => {
            if (evt.type === 'message.updated') {
              let changed = false;
              const next = prev.map((m) => {
                if (m.id !== msg.id) return m;
                if (sameMessagePayload(m, scopedMessage)) return m;
                changed = true;
                return withExistingKey(scopedMessage, m);
              });
              return changed ? next : prev;
            }
            // The server broadcasts the send the moment it lands, which races
            // ahead of the HTTP response: reconcile the optimistic bubble by
            // the clientRef (temp id) instead of showing two bubbles. Keep the
            // optimistic bubble's React key so the DOM node is reused (no flash).
            const clientRef = String((evt as any).clientRef ?? '');
            if (clientRef) {
              const pendingIndex = prev.findIndex((m) => m.id === clientRef);
              if (pendingIndex >= 0) {
                const next = [...prev];
                next[pendingIndex] = withExistingKey(scopedMessage, prev[pendingIndex]);
                return next;
              }
            }
            // Webhook-driven sends carry no clientRef: fall back to matching
            // the pending optimistic bubble by direction + identical text.
            if (msg.direction === 'out') {
              const pendingIndex = prev.findIndex(
                (m) => m.status === 'pending' && m.direction === 'out' && m.text === msg.text && (m.waMessageId == null),
              );
              if (pendingIndex >= 0) {
                const next = [...prev];
                next[pendingIndex] = withExistingKey(scopedMessage, prev[pendingIndex]);
                return next;
              }
            }
            const existingIndex = prev.findIndex((m) => m.id === msg.id);
            if (existingIndex >= 0) {
              const existingRow = prev[existingIndex];
              if (sameMessagePayload(existingRow, scopedMessage) && existingRow.clientKey === scopedMessage.clientKey) return prev;
              const next = [...prev];
              next[existingIndex] = withExistingKey(scopedMessage, existingRow);
              return next;
            }
            return insertMessageSorted(prev, scopedMessage);
          });
        }
        // The preview/unread changes were already applied locally above (and
        // the server follows with a full conversation.updated snapshot), so a
        // full conversation-list download is only needed when this is a brand
        // new/unknown conversation. Avoiding one list fetch per message keeps
        // slow links and big inboxes responsive.
        const needsListFetch = !knownConversation && !otherAccount;
        if (evt.type === 'message.new' && msg.direction !== 'out') {
          // The chat is on screen, so acknowledge it right away: otherwise the
          // unread badge climbs while the operator is reading the conversation.
          if (isChatVisibleForRead(conversationId)) {
            scheduleReadReceipt(conversationId);
          }
          const conv = conversationsRef.current.find((c) => c.id === evt.conversationId);
          // The frame carries the mute state, so a conversation muted from
          // another device is respected even before the list refresh lands.
          const muted = Boolean((evt as any).muted ?? conv?.muted);
          if (muted) {
            if (needsListFetch) debouncedRefreshList();
            return;
          }
          // Catch-up/backlog or already-read rows from the HTTP poll update the
          // list and chat but must not alert again.
          if ((evt as any).silent) {
            if (needsListFetch) debouncedRefreshList();
            return;
          }
          // A chat that is currently open and visible is being read right now
          // (the read receipt is scheduled above): never pop a notification for
          // it, even if the browser window is not the focused one.
          const viewingChat = isChatVisibleForRead(conversationId);
          if (!otherAccount && ((!document.hidden && document.hasFocus()) || viewingChat)) {
            if (needsListFetch) debouncedRefreshList();
            return;
          }
          const contactName = usableName(evt.contactName)
            ? String(evt.contactName)
            : conv
              ? (contactTitle(conv.contact, conv.isGroup) || '新消息')
              : '新消息';
          const account = accountsRef.current.find((a) => a.id === (evt.accountId ?? conv?.accountId));
          const title = accountsRef.current.length > 1 && account ? `${contactName} · ${account.name}` : contactName;
          notify(
            title,
            humanizeMessageText(msg.translation || msg.text),
            { seed: msg.id, conversationId: evt.conversationId },
          );
        }
        if (needsListFetch) debouncedRefreshList();
      } else if (evt.type === 'conversation.deleted') {
        discardConversation(String(evt.conversationId));
      } else if (evt.type === 'conversation.updated') {
        // The frame carries the whole row (unread, pin, mute, archive), so a
        // read on the PC clears this device's badge immediately instead of
        // after the next list download. While this chat is the one on screen
        // it cannot be unread, so never flash a badge on it.
        const snapshot = (evt as any).conversation as Conversation | undefined;
        const knownRow = Boolean(snapshot?.id) && conversationsRef.current.some((c) => c.id === snapshot!.id);
        if (snapshot?.id) {
          if (Number(snapshot.unread) === 0) dismissConversationNotifications(snapshot.id);
          const viewing = isChatVisibleForRead(snapshot.id);
          applyConversationUpdate(viewing ? { ...snapshot, unread: 0 } : snapshot);
          // A message arrived while the chat is visibly open: the broadcast
          // still carries the server's transient unread count. Acknowledge it
          // promptly so the badge cannot flash back and the next list response
          // reads 0 from the server.
          if (viewing && Number(snapshot.unread) > 0) scheduleReadReceipt(snapshot.id);
        }
        // Older servers/events without a row payload still reconcile; a known
        // row was fully applied above, an unknown row needs one fetch.
        if (!snapshot?.id || (!knownRow && snapshot.accountId === accountRef.current)) debouncedRefreshList();
      } else if (evt.type === 'history.synced' || evt.type === 'messages.translated') {
        debouncedRefreshList();
        const evtConv = String((evt as any).conversationId ?? '');
        const activeId = activeRef.current?.id ?? '';
        if (!evtConv || !activeId || evtConv === activeId) {
          void refreshActiveMessages().catch(() => {});
        }
      } else if (evt.type === 'sync.progress') {
        debouncedRefreshList();
        if (evt.job?.status === 'done' && activeRef.current?.id === evt.job.conversationId) {
          void refreshActiveMessages().catch(() => {});
        }
      } else if (evt.type === 'sync.all') {
        debouncedRefreshList();
        if (evt.job && !evt.job.running) {
          notify('同步完成', `${evt.job.completed ?? 0} 个会话 / ${evt.job.messages ?? 0} 条消息`);
        }
      } else if (evt.type === 'chat.typing' || evt.type === 'presence') {
        // presence is the canonical channel (routes broadcasts it); chat.typing
        // remains for older servers mid-upgrade.
        const state = String(evt.state ?? '').toLowerCase();
        if (state === 'paused' || state === 'available' || state === 'unavailable') {
          setTyping(null);
        } else if (/typing|composing|recording/.test(state)) {
          const current = { conversationId: String(evt.conversationId), at: Date.now() };
          setTyping(current);
          window.setTimeout(() => {
            setTyping((prev) =>
              prev && prev.conversationId === current.conversationId && Date.now() - prev.at >= 3900 ? null : prev,
            );
          }, 4000);
        }
      } else if (evt.type === 'account.updated') {
        // session.status / session.disconnected webhooks: keep the account chip
        // honest without waiting for a full reload.
        setAccounts((prev) =>
          prev.map((a) => (a.id === (evt.accountId ?? evt.account?.id) ? { ...a, ...(evt.account ?? {}), status: String(evt.status ?? evt.account?.status ?? a.status) } : a)),
        );
      } else if (evt.type === 'account.restriction') {
        showToast(
          evt.active ? 'err' : 'ok',
          evt.active
            ? `WhatsApp 对该账号有限制：${evt.kind || ''} ${evt.code || ''}`.trim()
            : 'WhatsApp 对账号的限制已解除',
        );
      } else if (evt.type === 'account.reconnect') {
        showToast('err', `账号反复重连（第 ${evt.attempts ?? 0} 次），请检查网关或网络`);
      } else if (evt.type === 'call.received') {
        const caller = String(evt.from ?? '').replace(/@(c\.us|lid|s\.whatsapp\.net)$/i, '') || '未知号码';
        const kind = evt.isVideo ? '视频' : '语音';
        const callId = String(evt.callId ?? '');
        // OpenWA's call.received is the only call signal the gateway exposes
        // (no answer/join API): at least make the phone ring unmistakably.
        notify(`📞 ${kind}来电`, caller, { seed: `call:${callId || `${caller}:${Date.now()}`}` });
        showToast('ok', `📞 ${kind}来电：${caller}（需在手机上接听）`);
      } else if (evt.type === 'call.ended') {
        const outcome = String(evt.outcome ?? '');
        showToast('ok', outcome === 'rejected' ? '已拒接的来电结束' : outcome === 'missed' ? '未接来电' : '来电已结束');
      } else if (evt.type === 'group.join_request') {
        showToast('ok', '有新的入群申请');
      } else if (evt.type === 'translate.error') {
        showToast('err', `翻译失败：${evt.error}`);
      }
    };

    const clearRetry = () => {
      if (retry) window.clearTimeout(retry);
      retry = null;
    };
    const clearConnectTimer = () => {
      if (connectTimer) window.clearTimeout(connectTimer);
      connectTimer = null;
    };
    const dropSocket = () => {
      const old = socket;
      socket = null;
      if (!old) return;
      old.onopen = null;
      old.onmessage = null;
      old.onclose = null;
      old.onerror = null;
      try {
        old.close();
      } catch {
        /* ignore */
      }
    };
    const scheduleReconnect = () => {
      if (closed || retry) return;
      const wait = backoff;
      // Short cap (8 s): on a lossy direct cross-border link a fresh TCP/TLS
      // connection is often healthy long before a 30 s backoff would retry.
      backoff = Math.min(Math.ceil(backoff * 1.6), 8000);
      retry = window.setTimeout(() => {
        retry = null;
        connect();
      }, wait);
    };
    const reconnectNow = () => {
      if (closed) return;
      connectSeq += 1;
      clearRetry();
      clearConnectTimer();
      dropSocket();
      connect();
    };

    const attach = (ws: WebSocket) => {
      ws.onopen = () => {
        if (closed || socket !== ws) return;
        clearConnectTimer();
        lastWsFrameRef.current = Date.now();
        backoff = 1000;
        // Catch up on everything missed while the socket was down.
        // Backup snapshots do not need live catch-up polling.
        if (!readOnlyRef.current) {
          void refreshConversations().catch(() => {});
          void refreshActiveMessages().catch(() => {});
          void syncConversationLatest(activeRef.current?.id);
        }
      };
      ws.onmessage = (event) => {
        if (closed || socket !== ws || getToken() !== token) return;
        lastWsFrameRef.current = Date.now();
        let evt: any;
        try {
          evt = JSON.parse(event.data);
        } catch {
          return;
        }
        // 面板（如群发日志）通过 window 事件订阅原始 WS 消息，与 App 内部处理解耦。
        window.dispatchEvent(new CustomEvent('wa-ws', { detail: evt }));
        if (evt.type === 'message.new' && evt.message?.id) {
          // WS and the activity poll may both deliver one message; whichever
          // arrives first applies it and notifies once.
          if (seenRealtimeIds.has(evt.message.id)) return;
          rememberRealtimeId(String(evt.message.id));
        }
        handleRealtimeEvent(evt);
      };
      ws.onclose = () => {
        if (closed || socket !== ws) return;
        socket = null;
        clearConnectTimer();
        scheduleReconnect();
      };
      ws.onerror = () => {
        if (closed || socket !== ws) return;
        // Some browsers leave the socket CONNECTING/OPEN after a network reset;
        // replace it instead of waiting for a browser-level timeout.
        dropSocket();
        scheduleReconnect();
      };
    };

    const connect = () => {
      if (closed) return;
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
      const seq = ++connectSeq;
      void wsUrl(token)
        .then((url) => {
          if (closed || seq !== connectSeq) return;
          dropSocket();
          const ws = new WebSocket(url);
          socket = ws;
          attach(ws);
          clearConnectTimer();
          // A SYN/TLS handshake can hang far longer than a request timeout on a
          // lossy route; open a fresh connection instead of waiting for the
          // browser's handshake timeout.
          connectTimer = window.setTimeout(() => {
            if (closed || socket !== ws || ws.readyState !== WebSocket.CONNECTING) return;
            dropSocket();
            scheduleReconnect();
          }, 8000);
        })
        .catch(() => {
          if (closed || seq !== connectSeq) return;
          scheduleReconnect();
        });
    };

    // HTTP fallback poll: only new inbound messages since the last ingestion
    // cursor. It runs regardless of socket state, so a silently half-open
    // socket costs seconds rather than the 40+ s old liveness probe.
    const pollActivity = async () => {
      // No activity polling in a read-only backup workspace: it is a snapshot,
      // and the live workspace refreshes when the operator selects it again.
      if (closed || activityBusy || readOnlyRef.current) return;
      activityBusy = true;
      const epoch = activityEpoch;
      try {
        const query = activityCursor
          ? `?after=${activityCursor.row}&afterId=${encodeURIComponent(activityCursor.id)}`
          : '';
        const data = await get<{ messages?: any[]; cursor?: { row?: number; id?: string } }>(`/activity${query}`, {
          cache: 'no-store',
          signal: AbortSignal.timeout(5000),
        });
        if (closed || epoch !== activityEpoch || getToken() !== token) return;
        const now = Date.now();
        // Returning from sleep / a long network gap: what piled up while this
        // page was not running is caught up silently. Otherwise every reopen
        // re-announced already-read messages as if they just arrived.
        const backlog = lastActivityOkAt > 0 && now - lastActivityOkAt > 15_000;
        lastActivityOkAt = now;
        const cursor = data?.cursor;
        if (cursor && Number.isFinite(Number(cursor.row))) {
          activityCursor = { row: Number(cursor.row), id: String(cursor.id ?? '') };
        }
        for (const item of data?.messages ?? []) {
          const message = item?.message;
          if (!message?.id) continue;
          const messageId = String(message.id);
          if (seenRealtimeIds.has(messageId)) continue;
          rememberRealtimeId(messageId);
          handleRealtimeEvent({
            type: 'message.new',
            conversationId: item.conversationId ?? message.conversationId,
            accountId: item.accountId,
            contactName: item.contactName,
            isGroup: Boolean(item.isGroup),
            muted: Boolean(item.muted),
            unread: item.unread,
            read: item.unread === false,
            silent: backlog || item.unread === false,
            message,
          });
        }
        // While the socket is silent, reconcile the rest of the list too
        // (read/mute/archive/translation changes arrive as other events).
        if (Date.now() - lastWsFrameRef.current > 10_000 && !staleListBusy) {
          staleListBusy = true;
          void refreshConversations().catch(() => {}).finally(() => {
            staleListBusy = false;
          });
        }
      } catch {
        /* transient poll failure: the next tick retries */
      } finally {
        activityBusy = false;
      }
    };
    const resetActivity = () => {
      activityEpoch += 1;
      activityCursor = null;
      void pollActivity();
    };
    const activityTimer = window.setInterval(() => void pollActivity(), 3000);
    // Low-frequency safety net for a single lost conversation.updated frame:
    // per-message events patch the list locally now, so a full list download
    // every 45s is enough instead of one per incoming message.
    const listReconcileTimer = window.setInterval(() => {
      if (closed || readOnlyRef.current || document.hidden) return;
      void refreshConversations().catch(() => {});
    }, 45_000);

    // Keep NAT/proxy timeouts from silently dropping the idle socket, and use
    // the pong as a liveness probe. 5 s ping + 12 s silence threshold: a
    // half-open socket on a direct cross-border link is replaced in ~12 s
    // instead of the old ~45 s, and the HTTP poll covers the gap.
    const ping = window.setInterval(() => {
      if (closed || !socket || socket.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastWsFrameRef.current > 12_000) {
        reconnectNow();
        return;
      }
      try {
        socket.send(JSON.stringify({ type: 'ping' }));
      } catch {
        /* next tick retries */
      }
    }, 5000);
    // React immediately when the network comes back instead of waiting out the backoff.
    const onOnline = () => {
      if (closed) return;
      resetActivity();
      reconnectNow();
    };
    window.addEventListener('online', onOnline);
    // Phones suspend the WebView while backgrounded; when the operator comes
    // back the old socket may be half-open until the server times it out.
    // Wake up immediately: refresh the list and reconnect if needed.
    const wake = () => {
      if (closed || document.hidden) return;
      if (!readOnlyRef.current) {
        void refreshConversations().catch(() => {});
        void pollActivity();
        void syncConversationLatest(activeRef.current?.id);
      }
      // Back from the background: a socket that stayed OPEN but went silent is
      // dead (the phone suspended the WebView). Rebuild it now instead of
      // waiting for the ping timeout to notice.
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) && Date.now() - lastWsFrameRef.current > 8000) {
        reconnectNow();
        return;
      }
      if (!socket || socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
        reconnectNow();
      }
    };
    const onVisibility = () => {
      if (document.hidden) {
        hiddenWhileActive = true;
        return;
      }
      if (!hiddenWhileActive) return;
      hiddenWhileActive = false;
      // On Android the foreground service owns notifications while the WebView
      // is in the background; replaying everything it already announced would
      // duplicate notifications. Start the poll from a fresh baseline instead.
      if (Capacitor.isNativePlatform()) resetActivity();
    };
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    window.addEventListener('pageshow', wake);

    connect();
    void pollActivity();
    return () => {
      closed = true;
      if (retry) window.clearTimeout(retry);
      clearConnectTimer();
      window.clearInterval(ping);
      window.clearInterval(activityTimer);
      window.clearInterval(listReconcileTimer);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
      window.removeEventListener('pageshow', wake);
      dropSocket();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);
  function queueFilesForConversation(conv: Conversation, files: File[]) {
    if (!conv || files.length === 0) return;
    incomingTicketRef.current += 1;
    setIncomingFiles({ convId: conv.id, files, ticket: incomingTicketRef.current });
    // Already-open conversation stays mounted: just queue the preview without reloading its messages.
    if (activeRef.current?.id !== conv.id) void openConversation(conv);
  }
  async function openConversation(conv: Conversation) {
    if (deletedConversationIds.current.has(conv.id)) return;
    // A notification (or a deep link) may belong to another account. Switch the
    // whole workspace first so the list, contacts and features follow the chat.
    if (conv.accountId && conv.accountId !== accountRef.current) {
      selectAccount(conv.accountId);
    }
    const requestId = ++openRequestRef.current;
    const tokenAtStart = getToken();
    activeRef.current = conv;
    setActiveConv(conv);
    setTab('chats');
    // Opening the chat reads it: clear its desktop notifications immediately so
    // an unclicked toast never lingers as a stale alert.
    dismissConversationNotifications(conv.id);
    let cached = messagesCache.current.get(conv.id);
    if (!cached) {
      // A restart empties the in-memory cache; the persisted tail of the last
      // opened chats makes the chat visible while the refresh is in flight.
      const saved = loadMessageSnapshot(conv.id);
      if (saved && saved.messages.length > 0) {
        cached = saved.messages;
        messagesCache.current.set(conv.id, cached);
      }
    }
    messagesRef.current = cached ?? [];
    setMessages(cached ?? []);
    setMessageLoad({ id: conv.id, loading: true, error: '' });
    // Pull the newest gateway page in parallel with the local load: if a
    // webhook was late/missed (or the message was sent from WhatsApp Web /
    // the phone), the chat fills in without a manual "同步历史".
    void syncConversationLatest(conv.id, { force: true });
    // The unread badge must clear the moment the chat opens, not after the
    // message page downloads (that used to be several seconds on a phone link).
    if (conv.unread > 0 && !isArchivedWorkspace(conv.accountId)) {
      applyConversationUpdate({ ...conv, unread: 0 });
      sendReadReceipt(conv.id, 0, true);
    }
    try {
      // 80 recent messages is the first paint window; older pages load on
      // scroll-up ("load earlier"). 200 bubbles were slow to render on a phone
      // and the payload was not the bottleneck.
      await refreshConversationMessages(conv.id);
      if (requestId !== openRequestRef.current) return;
    } catch (e: any) {
      if (requestId === openRequestRef.current) showToast('err', e.message);
    }
  }

  async function openSearchHit(hit: SearchHit) {
    try {
      const conv = await get<Conversation>(`/conversations/${hit.conversationId}`);
      await openConversation(conv);
      setQuery('');
    } catch (e: any) {
      showToast('err', e.message);
    }
  }

  async function openContactItem(item: ContactListItem) {
    try {
      const conv = item.conversationId
        ? await get<Conversation>(`/conversations/${item.conversationId}`)
        : await post<Conversation>('/conversations', {
            accountId: item.accountId,
            waId: item.waId,
            name: item.name,
            isGroup: item.isGroup,
          });
      await openConversation(conv);
      await refreshConversations();
    } catch (e: any) {
      showToast('err', e.message);
    }
  }

  function updateConversationMessages(id: string, update: (messages: Message[]) => Message[]) {
    if (deletedConversationIds.current.has(id)) return;
    const visible = activeRef.current?.id === id;
    const current = visible ? messagesRef.current : messagesCache.current.get(id) ?? [];
    const scoped = current.every((m) => m.conversationId === id) ? current : current.filter((m) => m.conversationId === id);
    const next = update(scoped);
    if (next === current) return;
    cacheMessages(id, next);
    if (visible) {
      messagesRef.current = next;
      setMessages(next);
      scheduleMessageSnapshot(id, next);
    }
  }

  function scheduleMessageSnapshot(id: string, list: Message[]) {
    if (messageSnapshotTimer.current) window.clearTimeout(messageSnapshotTimer.current);
    messageSnapshotTimer.current = window.setTimeout(() => {
      messageSnapshotTimer.current = null;
      // localStorage holds up to ~1.8 MB of recent chats; parsing and
      // re-serializing that synchronously every time a message changes caused
      // visible frame drops while scrolling a long chat. Defer it to idle time.
      const run = () => {
        messageSnapshotIdle.current = null;
        saveMessageSnapshot(id, list);
      };
      const ric = (window as any).requestIdleCallback as ((cb: () => void, opts?: { timeout: number }) => number) | undefined;
      if (typeof ric === 'function') {
        const cic = (window as any).cancelIdleCallback as ((handle: number) => void) | undefined;
        if (messageSnapshotIdle.current != null && typeof cic === 'function') cic(messageSnapshotIdle.current);
        messageSnapshotIdle.current = ric(run, { timeout: 2000 });
      } else {
        run();
      }
    }, 1200);
  }

  /**
   * Reflects a message in the conversation list row right away (preview text,
   * direction, time, ordering) instead of waiting for the next full list
   * refresh. On phones the WebView socket can be suspended while the native
   * keep-alive service owns notifications; without this the list stayed on the
   * previous message for up to a minute even though the send had succeeded.
   */
  function updateConversationPreview(message: Message, opts: { bumpUnread?: boolean } = {}) {
    const apply = (list: Conversation[]) => {
      const index = list.findIndex((c) => c.id === message.conversationId);
      if (index < 0) return list;
      const current = list[index];
      const incomingAt = Number(message.createdAt) || Date.now();
      const currentLastAt = Number(current.lastMessage?.createdAt ?? 0);
      // Never let a late/older confirmation move the preview backwards.
      if (current.lastMessage && incomingAt < currentLastAt && message.direction !== 'out') return list;
      const viewing = isChatVisibleForRead(current.id);
      const updated: Conversation = {
        ...current,
        lastMessage: {
          text: message.text,
          translation: message.translation ?? null,
          direction: message.direction,
          createdAt: incomingAt,
        },
        lastMessageAt: Math.max(Number(current.lastMessageAt ?? 0), incomingAt),
        // Incoming message on a chat the operator is not looking at: bump the
        // badge here, together with the notification, instead of waiting for a
        // full list download (that wait is why the badge lagged on a phone).
        // A message the server already reports as read (read on another
        // device / silent backlog) must not raise a phantom unread badge.
        unread:
          message.direction === 'in' && !viewing && opts.bumpUnread !== false
            ? Math.max(0, Number(current.unread) || 0) + 1
            : current.unread,
      };
      const next = list.slice();
      next[index] = updated;
      // Same order as the server: a pinned row stays where the next refresh
      // will put it instead of flashing to a different slot and back.
      return sortConversations(next);
    };
    const nextRef = apply(conversationsRef.current);
    if (nextRef !== conversationsRef.current) conversationsRef.current = nextRef;
    setConversations((prev) => apply(prev));
  }

  function onSent(message: Message) {
    updateConversationMessages(message.conversationId, (prev) => prev.some((m) => m.id === message.id) ? prev : [...prev, message]);
    updateConversationPreview(message);
    debouncedRefreshList();
  }

  function onMessageUpdated(message: Message) {
    updateConversationMessages(message.conversationId, (prev) => prev.map((m) => (m.id === message.id ? message : m)));
  }

  /**
   * Optimistic send reconciliation: swap the pending bubble for the server row
   * IN PLACE. Removing the temp and appending the confirmed row put it after
   * every message sent later while it was still in flight (A,B,C then D looked
   * like A,B,D,C until the next refresh sorted the list again).
   */
  function onReplaceMessage(tempId: string, message: Message) {
    updateConversationMessages(message.conversationId, (prev) => {
      const index = prev.findIndex((m) => m.id === tempId);
      if (index >= 0) {
        const next = prev.slice();
        next[index] = withExistingKey(message, prev[index]);
        const duplicate = next.findIndex((m, i) => i !== index && (m.id === message.id || (message.waMessageId && m.waMessageId === message.waMessageId && m.id !== message.id)));
        if (duplicate >= 0) next.splice(duplicate, 1);
        return next;
      }
      const existingIndex = prev.findIndex((m) => m.id === message.id);
      if (existingIndex >= 0) {
        const existingRow = prev[existingIndex];
        if (sameMessagePayload(existingRow, message) && existingRow.clientKey === message.clientKey) return prev;
        return prev.map((m) => (m.id === message.id ? withExistingKey(message, existingRow) : m));
      }
      // The echo replaced the temp bubble under yet another server row id; the
      // temp id survives as clientKey, so the HTTP answer updates that row
      // instead of appending a second bubble.
      const keyedIndex = prev.findIndex((m) => m.clientKey === tempId);
      if (keyedIndex >= 0) {
        const existingRow = prev[keyedIndex];
        if (sameMessagePayload(existingRow, message)) return prev;
        const next = prev.slice();
        next[keyedIndex] = { ...message, clientKey: tempId };
        return next;
      }
      // Defensive: if the HTTP answer arrives after the echo already replaced
      // the temp bubble (or the temp was lost), never leave a second bubble.
      if (message.direction === 'out') {
        const pendingIndex = prev.findIndex(
          (m) => m.status === 'pending' && m.direction === 'out' && m.text === message.text,
        );
        if (pendingIndex >= 0) {
          const next = prev.slice();
          next[pendingIndex] = withExistingKey(message, prev[pendingIndex]);
          return next;
        }
      }
      return insertMessageSorted(prev, message);
    });
    // The server has stored the message by now: show it in the list preview
    // immediately, then reconcile the full list in the background (this is the
    // path that makes the phone list update instantly even without a WS echo).
    updateConversationPreview(message);
    debouncedRefreshList();
  }

  function onDiscardMessage(tempId: string, conversationId: string) {
    updateConversationMessages(conversationId, (prev) => prev.filter((m) => m.id !== tempId));
    // A failed send removes the optimistic preview too; pull the server truth.
    debouncedRefreshList();
  }

  /** Infinite scroll-up: one older page, merged into the chat. */
  const loadEarlier = useCallback(async () => {
    const conv = activeRef.current;
    const first = messagesRef.current[0];
    if (!conv || !first) return { added: 0, hasMore: false };
    const tokenAtStart = getToken();
    const res = await get<{ messages: Message[]; hasMore: boolean }>(
      `/conversations/${conv.id}/messages/page?before=${first.createdAt}&beforeId=${encodeURIComponent(first.id)}&limit=60`,
    );
    if (getToken() !== tokenAtStart) return { added: 0, hasMore: false };
    if (!res.messages || res.messages.length === 0) return { added: 0, hasMore: false };
    updateConversationMessages(conv.id, (prev) => {
      const map = new Map<string, Message>();
      for (const m of res.messages) map.set(m.id, m);
      for (const m of prev) map.set(m.id, m);
      const merged = Array.from(map.values()).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      return merged;
    });
    return { added: res.messages.length, hasMore: res.hasMore };
  }, [cacheMessages]);

  async function simulate() {
    try {
      const samples = [
        'Olá! Vocês têm esse produto em estoque?',
        'Hi, can you ship to the UK this month?',
        'Wie hoch ist der Mindestbestellwert?',
        'Apakah harga sudah termasuk ongkir?',
      ];
      const text = samples[Math.floor(Math.random() * samples.length)];
      await post('/dev/simulate', { text });
      showToast('ok', '已模拟一条客户消息');
    } catch (e: any) {
      showToast('err', e.message);
    }
  }

  async function syncAll() {
    if (syncing) return;
    const accountId = accountRef.current;
    if (isArchivedWorkspace(accountId)) {
      showToast('err', '备份只读，不能同步');
      return;
    }
    const account = accountsRef.current.find((a) => a.id === accountId);
    if (!accountId || account?.provider !== 'openwa') {
      showToast('err', '请先选择要同步的 WhatsApp 账号');
      return;
    }
    setSyncing(true);
    try {
      await post('/sync-all', { accountId });
      showToast('ok', `开始同步「${account.name}」的未完成会话…`);
      if (syncAllTimerRef.current) window.clearInterval(syncAllTimerRef.current);
      const tokenAtStart = getToken();
      const timer = window.setInterval(async () => {
        if (getToken() !== tokenAtStart) {
          window.clearInterval(timer);
          syncAllTimerRef.current = 0;
          setSyncing(false);
          return;
        }
        try {
          const status = await get<any>(`/sync-all/status?accountId=${encodeURIComponent(accountId)}`);
          if (!status.running) {
            window.clearInterval(timer);
            syncAllTimerRef.current = 0;
            setSyncing(false);
            if (status.accountId && status.accountId !== accountId) return;
            if (accountRef.current === accountId) await refreshConversations();
            showToast('ok', `同步完成：${status.completed ?? 0}/${status.total ?? 0} 个会话，${status.messages ?? 0} 条消息`);
            notify('同步完成', `${status.completed ?? 0} 个会话 / ${status.messages ?? 0} 条消息`);
          }
        } catch (e: any) {
          // 401 clears the token and stops the loop on the next tick; other
          // transient errors keep polling.
          if (e?.code === 'UNAUTHORIZED' || /登录已失效/.test(String(e?.message ?? ''))) {
            window.clearInterval(timer);
            syncAllTimerRef.current = 0;
            setSyncing(false);
          }
        }
      }, 1500);
      syncAllTimerRef.current = timer;
    } catch (e: any) {
      setSyncing(false);
      showToast('err', e.message);
    }
  }

  function notify(title: string, body: string, opts?: { seed?: string; conversationId?: string }) {
    // With the foreground service alive, the native side raises the background
    // notification from the same WS frame. Posting here too would duplicate it
    // (including incoming calls, which now use call:<id> seeds).
    if (keepAliveRunning && document.hidden && (opts?.conversationId || opts?.seed?.startsWith('call:'))) return;
    // One alert per call/message: a duplicate WS frame, an activity-poll
    // catch-up, a reload or a second tab must not pop the same alert again.
    const dedupe = Boolean(opts?.seed);
    if (dedupe) {
      const seed = String(opts?.seed);
      if (desktopAlreadyNotified(seed)) return;
      rememberDesktopNotified(seed);
    }
    try {
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const notification = new Notification(title, {
          body,
          icon: '/icon.svg',
          // Reusing the message id as the OS tag replaces a duplicate silently
          // instead of showing a second toast for the same message.
          tag: opts?.seed ? `wa-msg-${opts.seed}` : undefined,
          data: opts?.conversationId ? { conversationId: opts.conversationId } : undefined,
        });
        if (opts?.conversationId) {
          const conversationId = opts.conversationId;
          const map = desktopNotificationsRef.current;
          const list = map.get(conversationId) ?? [];
          list.push(notification);
          if (list.length > 20) list.shift();
          map.set(conversationId, list);
          notification.onclose = () => {
            const current = map.get(conversationId);
            if (!current) return;
            const index = current.indexOf(notification);
            if (index >= 0) current.splice(index, 1);
            if (current.length === 0) map.delete(conversationId);
          };
        }
        // Clicking the desktop toast must land on the conversation, like the
        // native Android notification does.
        notification.onclick = () => {
          window.focus();
          if (opts?.conversationId) {
            window.dispatchEvent(new CustomEvent('wa-open-conversation', { detail: { conversationId: opts.conversationId } }));
          }
          notification.close();
        };
      } else if (document.hidden) {
        showToast('ok', `${title}：${body}`);
      }
    } catch {
      /* ignore */
    }
    void notifyNative(title, body, opts);
  }

  /** 稳定的通知 ID：同一消息重复通知时覆盖自己，不同消息不会互相顶掉。 */
  function notificationId(seed: string): number {
    let hash = 0;
    for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) | 0;
    return Math.abs(hash) % 2147483646 + 1;
  }

  function cleanNotifyBody(body: string): string {
    // 错误码/异常堆栈/控制字符都不应该出现在通知栏。
    return String(body ?? '')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 280);
  }

  async function notifyNative(title: string, body: string, opts?: { seed?: string; conversationId?: string }) {
    try {
      const { Capacitor } = await import('@capacitor/core');
      if (!Capacitor.isNativePlatform()) return;
      const { LocalNotifications } = await import('@capacitor/local-notifications');
      await LocalNotifications.createChannel({
        id: 'wa-messages-v2',
        name: '新消息',
        description: '收到 WhatsApp 新消息时提醒',
        importance: 4,
        visibility: 1,
        vibration: true,
        lights: true,
        lightColor: '#5b5bd6',
        sound: 'default',
      }).catch(() => {});
      await LocalNotifications.schedule({
        notifications: [
          {
            id: notificationId(opts?.seed ?? `${title}-${body}`),
            title: String(title ?? '新消息').slice(0, 60),
            body: cleanNotifyBody(body),
            channelId: 'wa-messages-v2',
            smallIcon: 'ic_stat_wa',
            iconColor: '#5b5bd6',
            sound: 'default',
            group: 'wa-messages',
            // 点通知直达对应会话
            extra: opts?.conversationId ? { conversationId: opts.conversationId } : {},
          } as any,
        ],
      });
    } catch {
      /* plugin unavailable on web */
    }
  }

  /** Android 前台保活服务（自定义 KeepAlive 插件）：后台继续收消息。 */
  async function setKeepAlive(on: boolean) {
    try {
      const { Capacitor } = await import('@capacitor/core');
      if (!Capacitor.isNativePlatform()) return;
      const plugin = (Capacitor as any).Plugins?.KeepAlive;
      if (!plugin) return;
      // 把服务器地址和令牌交给原生：进程被杀、服务被系统重建、手机重启后都要用它重连。
      if (on) await plugin.start({ serverUrl: getApiBase(), token: getToken() }).catch(() => {});
      if (on) await refreshKeepAliveRunning();
      else await plugin.stop().catch(() => {});
      if (on) {
        // Android 13+ needs runtime POST_NOTIFICATIONS permission; without it
        // both LocalNotifications and the foreground service silently drop
        // every alert. Ask right after login (user gesture) and report refusal.
        try {
          const { LocalNotifications } = await import('@capacitor/local-notifications');
          const state = await LocalNotifications.checkPermissions();
          if (state.display !== 'granted') {
            const asked = await LocalNotifications.requestPermissions();
            if (asked.display !== 'granted') {
              showToast('err', '未授予通知权限：请在系统设置 → 应用 → 通知中允许，否则收不到新消息提醒');
            }
          }
        } catch {
          /* plugin unavailable in browser */
        }
      }
    } catch {
      /* ignore */
    }
  }

  function clearWorkspace() {
    listRequestRef.current++;
    workspaceRefreshRef.current++;
    openRequestRef.current++;
    if (listRefreshTimer.current) window.clearTimeout(listRefreshTimer.current);
    listRefreshTimer.current = null;
    if (readReceiptTimer.current) window.clearTimeout(readReceiptTimer.current);
    readReceiptTimer.current = 0;
    if (messageSnapshotTimer.current) window.clearTimeout(messageSnapshotTimer.current);
    messageSnapshotTimer.current = null;
    if (messageSnapshotIdle.current != null) {
      (window as any).cancelIdleCallback?.(messageSnapshotIdle.current);
      messageSnapshotIdle.current = null;
    }
    if (syncAllTimerRef.current) window.clearInterval(syncAllTimerRef.current);
    syncAllTimerRef.current = 0;
    setSyncing(false);
    activeRef.current = null;
    accountRef.current = '';
    accountsRef.current = [];
    conversationsRef.current = [];
    messagesRef.current = [];
    messageRequests.current.clear();
    deletedConversationIds.current.clear();
    setArchivedAccounts([]);
    archivedAccountsRef.current = [];
    setAccounts([]);
    setConversations([]);
    setActiveAccount('');
    setActiveConv(null);
    setMessages([]);
    setAiConfigs([]);
    setTemplates([]);
    setSettings(DEFAULT_SETTINGS);
    setToast(null);
    setMessageLoad({ id: '', loading: false, error: '' });
    setTyping(null);
    setQuery('');
    setSearchResults([]);
    messagesCache.current.clear();
    conversationListCache.current.clear();
    dismissAllConversationNotifications();
    clearDesktopNotified();
    clearMediaCache();
    clearSnapshots();
    // Shared-device hygiene: drafts and custom bulk numbers from the previous
    // operator must not survive logout/401, nor should the old role/account keys.
    try {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith('wa_draft:') || key.startsWith('wa_bulk_custom:')) localStorage.removeItem(key);
      }
      localStorage.removeItem('wa_role');
      localStorage.removeItem('wa_staff_account');
      localStorage.removeItem('wa_active_account');
      localStorage.removeItem('wa-crm-list-width');
    } catch {
      /* storage unavailable */
    }
    if (Capacitor.isNativePlatform()) {
      void import('@capacitor/local-notifications')
        .then(({ LocalNotifications }) => LocalNotifications.removeAllDeliveredNotifications())
        .catch(() => {});
    }
    setSettingsOpen(false);
    setTab('chats');
  }

  /** Everything that must disappear when the login ends (logout or 401). */
  function clearSessionArtifacts(stopNative: boolean) {
    if (stopNative) void setKeepAlive(false).catch(() => {});
    clearMediaTicket();
    clearWorkspace();
  }

  function logout() {
    const tokenNow = getToken();
    // Revoke the server-side session before forgetting the token so a copy of
    // an old token cannot keep reading media or revive KeepAlive.
    if (tokenNow) {
      const base = getApiBase();
      void fetch(`${base}/api/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenNow}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    }
    clearSessionArtifacts(true);
    setToken(null);
    setTokenState('');
  }

  /** Admin: revoke every administrator session (lost laptop / shared browser). */
  async function logoutAllDevices() {
    try {
      await post('/auth/logout-all');
      logout();
    } catch (e: any) {
      showToast('err', e.message);
    }
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter(
      (c) =>
        c.contact.name.toLowerCase().includes(q) ||
        c.lastMessage?.text.toLowerCase().includes(q) ||
        c.lastMessage?.translation?.toLowerCase().includes(q),
    );
  }, [conversations, query]);

  // WhatsApp's own unread totals skip muted conversations (they still show a
  // grey count on their own row) and archived ones live outside the inbox.
  const unreadTotal = useMemo(
    () => conversations.reduce((n, c) => n + (c.muted || c.archived ? 0 : c.unread), 0),
    [conversations],
  );
  const canSimulate = useMemo(() => accounts.some((a) => a.provider === 'mock'), [accounts]);

  function startResize(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = listWidth;
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent) => {
      const next = Math.max(300, Math.min(620, startWidth + (e.clientX - startX)));
      setListWidth(next);
    };
    const up = (e: PointerEvent) => {
      const next = Math.max(300, Math.min(620, startWidth + (e.clientX - startX)));
      setListWidth(next);
      localStorage.setItem('wa-crm-list-width', String(next));
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  if (!token) {
    return <Login onLogin={() => { setRole(currentLoginRole()); setTokenState(getToken()); }} />;
  }

  return (
    <div
      className={[
        'app',
        activeConv ? 'chat-open' : '',
        tab === 'features' ? 'feature-open' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="shell" style={{ '--list-width': `${listWidth}px` } as CSSProperties}>
        <nav className="rail" aria-label="主功能">
          <button className="rail-btn" title="设置" aria-label="设置" onClick={() => setSettingsOpen(true)}>
            <span
              style={{
                width: 28,
                height: 28,
                borderRadius: '50%',
                background: 'var(--wa-green-soft)',
                color: 'var(--wa-green-dark)',
                display: 'grid',
                placeItems: 'center',
                fontSize: 12,
                fontWeight: 700,
              }}
            >
              WA
            </span>
          </button>
          <button
            className={`rail-btn ${tab === 'chats' ? 'on' : ''}`}
            title="会话"
            aria-label="会话"
            onClick={() => setTab('chats')}
          >
            <IconChat size={22} />
            {unreadTotal > 0 && <i className="nav-badge">{unreadTotal > 99 ? '99+' : unreadTotal}</i>}
          </button>
          <button
            className={`rail-btn ${tab === 'templates' ? 'on' : ''}`}
            title="话术模板"
            aria-label="话术模板"
            onClick={() => setTab('templates')}
          >
            <IconBook size={22} />
          </button>
          <button
            className={`rail-btn ${tab === 'contacts' ? 'on' : ''}`}
            title="联系人"
            aria-label="联系人"
            onClick={() => setTab('contacts')}
          >
            <IconContact size={22} />
          </button>
          <button
            className={`rail-btn ${tab === 'features' ? 'on' : ''}`}
            title="功能"
            aria-label="功能"
            onClick={() => setTab('features')}
          >
            <IconSpark size={22} />
          </button>
          <div className="rail-spacer" />
          <button className="rail-btn" title="设置" aria-label="设置" onClick={() => setSettingsOpen(true)}>
            <IconSettings size={22} />
          </button>
        </nav>

        <aside className="list-pane">
          {tab === 'chats' ? (
            <ConversationList
              conversations={filtered}
              accounts={workspaceAccounts}
              activeAccount={activeAccount}
              activeId={activeConv?.id ?? null}
              query={query}
              searchResults={searchResults}
              onAccountChange={selectAccount}
              onQuery={setQuery}
              onSelect={openConversation}
              onOpenHit={openSearchHit}
              onOpenSettings={() => setSettingsOpen(true)}
              onSimulate={simulate}
              onSyncAll={syncAll}
              syncing={syncing}
              canSimulate={canSimulate && !readOnlyWorkspace}
              readOnly={readOnlyWorkspace}
              onRequestCloseBackup={closeBackup}
              timeColor={settings.timeColor}
              onDeleteConversation={deleteLocalConversation}
              onDropFiles={queueFilesForConversation}
              registerBack={registerBack}
              onCreatedConversation={async (conv) => {
                await refreshConversations();
                await openConversation(conv);
              }}
            />
          ) : tab === 'templates' ? (
            <Templates templates={templates} onRefresh={refreshAll} onToast={showToast} role={role} staffTemplatesSync={settings.staffTemplatesSync ?? true} />
          ) : tab === 'contacts' ? (
            <Contacts
              accounts={accounts}
              activeAccount={activeAccount}
              onAccountChange={selectAccount}
              onOpen={openContactItem}
              onOpenConversationFromCheck={async (conv) => {
                await refreshConversations();
                await openConversation(conv);
              }}
            />
          ) : (
            <ConversationList
              conversations={conversations}
              accounts={workspaceAccounts}
              activeAccount={activeAccount}
              activeId={activeConv?.id ?? null}
              query={query}
              searchResults={searchResults}
              onAccountChange={selectAccount}
              onQuery={setQuery}
              onSelect={openConversation}
              onOpenHit={openSearchHit}
              onOpenSettings={() => setSettingsOpen(true)}
              onSimulate={simulate}
              onSyncAll={syncAll}
              syncing={syncing}
              canSimulate={canSimulate && !readOnlyWorkspace}
              readOnly={readOnlyWorkspace}
              onRequestCloseBackup={closeBackup}
              timeColor={settings.timeColor}
              onDeleteConversation={deleteLocalConversation}
              onDropFiles={queueFilesForConversation}
              registerBack={registerBack}
              onCreatedConversation={async (conv) => {
                await refreshConversations();
                await openConversation(conv);
              }}
            />
          )}

          <div className="pane-resizer" onPointerDown={startResize} title="拖动调整会话栏宽度" />
        </aside>        <main className="chat-pane">
          {tab === 'features' ? (
            <Features
              accounts={accounts}
              conversations={conversations}
              activeAccount={activeAccount}
              onAccountChange={selectAccount}
              onClose={() => setTab('chats')}
              onToast={showToast}
              registerBack={registerBack}
            />
          ) : activeConv ? (
            <Chat
              key={activeConv.id}
              conversation={activeConv}
              messages={messages}
              messagesLoading={messageLoad.id === activeConv.id && messageLoad.loading}
              messagesError={messageLoad.id === activeConv.id ? messageLoad.error : ''}
              templates={templates}
              conversations={conversations}
              settings={settings}
              typing={typing?.conversationId === activeConv.id}
              onBack={() => setActiveConv(null)}
              onSent={onSent}
              onReplaceMessage={onReplaceMessage}
              onDiscardMessage={onDiscardMessage}
              onMessageUpdated={onMessageUpdated}
              onRefreshMessages={() => refreshActiveMessages(activeConv.id)}
              onConversationUpdated={async (updated) => {
                applyConversationUpdate(updated);
              }}
              onConversationDeleted={async () => {
                discardConversation(activeConv.id);
                await refreshConversations();
              }}
              onPinToggle={async () => {
                try {
                  const updated = await patch<Conversation>(`/conversations/${activeConv.id}`, {
                    pinned: !activeConv.pinned,
                  });
                  if (activeRef.current?.id === updated.id) setActiveConv(updated);
                  await refreshConversations();
                } catch (e: any) {
                  showToast('err', e.message);
                }
              }}
              onToast={showToast}
              onLoadEarlier={loadEarlier}
              onOpenConversation={openConversation}
              incomingFiles={incomingFiles && incomingFiles.convId === activeConv.id ? { files: incomingFiles.files, ticket: incomingFiles.ticket } : null}
              onIncomingFilesConsumed={() => setIncomingFiles((cur) => (cur && cur.convId === activeConv.id ? null : cur))}
              registerBack={registerBack}
              readOnly={readOnlyWorkspace}
            />
          ) : (
            <div className="empty-chat">
              <div className="empty-chat-art">
                <IconChat size={44} />
              </div>
              <h3>选择一个会话开始</h3>
              <p className="muted">客户消息会自动翻译成你的语言，回复时可一键译成客户语言。</p>
            </div>
          )}
        </main>
      </div>

      {/* 底部导航放在 shell 外层：手机上进入会话/功能页时 list-pane 会被隐藏，
          放在里面的导航会一起消失。挂在 .app 根部保证任何页面都看得到，
          并浮在设置全屏页之上；切换页签时顺带关掉设置页。 */}
      <nav className="bottom-nav" aria-label="底部导航">
        <button className={tab === 'chats' && !settingsOpen ? 'on' : ''} onClick={() => switchTab('chats')}>
          <IconChat size={20} />
          <span>会话</span>
          {unreadTotal > 0 && <i className="nav-badge">{unreadTotal > 99 ? '99+' : unreadTotal}</i>}
        </button>
        <button className={tab === 'templates' && !settingsOpen ? 'on' : ''} onClick={() => switchTab('templates')}>
          <IconBook size={20} />
          <span>话术</span>
        </button>
        <button className={tab === 'contacts' && !settingsOpen ? 'on' : ''} onClick={() => switchTab('contacts')}>
          <IconContact size={20} />
          <span>联系人</span>
        </button>
        <button className={tab === 'features' && !settingsOpen ? 'on' : ''} onClick={() => switchTab('features')}>
          <IconSpark size={20} />
          <span>功能</span>
        </button>
        <button className={settingsOpen ? 'on' : ''} onClick={() => setSettingsOpen((open) => !open)}>
          <IconSettings size={20} />
          <span>设置</span>
        </button>
      </nav>

      {settingsOpen && (
        <Settings
          accounts={accounts}
          aiConfigs={aiConfigs}
          settings={settings}
          templates={templates}
          role={role}
          activeAccount={activeAccount}
          onAccountChange={selectAccount}
          onOpenBackup={(id) => {
            reopenBackup(id);
            setSettingsOpen(false);
            selectAccount(id);
          }}
          backupAutoClose={backupAutoClose}
          onBackupAutoCloseChange={changeBackupAutoClose}
          backupJobs={backupJobs}
          backupRefreshKey={backupRefreshKey}
          onBackupJobStarted={onBackupJobStarted}
          onBackupJobsSync={onBackupJobsSync}
          onStaffBound={bindStaffAccount}
          onClose={() => setSettingsOpen(false)}
          onRefresh={refreshAll}
          onLogout={logout}
          onLogoutAll={logoutAllDevices}
          onToast={showToast}
          registerBack={registerBack}
        />
      )}

      {toast && <div className={`toast ${toast.kind}`}>{toast.text}</div>}
    </div>
  );
}
