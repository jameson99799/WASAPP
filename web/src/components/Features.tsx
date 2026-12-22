import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { del, get, getApiBase, getToken, post, put } from '../api';
import { mediaTicketQuery } from '../mediaTicket';
import type { Account, Conversation } from '../types';
import { formatPhone } from '../contact';
import { Avatar, Field, Sheet } from './ui';
import { emojiCatalog } from './EmojiPicker';
import { copyToClipboard } from '../clipboard';

interface Props {
  accounts: Account[];
  conversations: Conversation[];
  activeAccount: string;
  onAccountChange: (id: string) => void;
  onClose: () => void;
  onToast: (kind: 'ok' | 'err', text: string) => void;
  /** Android hardware back: register a handler that returns true when it consumed the event. */
  registerBack?: (handler: () => boolean) => () => void;
}

type Tab = 'status' | 'channels' | 'catalog' | 'labels' | 'bulk' | 'profile';

/** 群发内容里可插入的变量（服务端按次渲染，每个接收人独立生成随机值）。 */
const BULK_TOKENS = [
  { token: '{{日期}}', label: '日期' },
  { token: '{{日期时间}}', label: '日期+时间' },
  { token: '{{字母}}', label: '随机字母' },
  { token: '{{数字}}', label: '随机数字' },
  { token: '{{组合}}', label: '随机组合' },
  { token: '{{表情}}', label: '随机表情' },
] as const;

/** One tab's fetched data, kept so re-opening a tab paints instantly. */
interface FeatureData {
  statuses?: any[];
  channels?: any[];
  channelUnavailable?: string;
  catalog?: { info: any; products: any[] };
  labels?: any[];
  bulk?: { contents?: any[]; variables?: any; contacts?: any[]; active?: any; records?: any[] };
  profile?: { name: string; status: string };
}
const FEATURE_TTL = 60_000;
/** Statuses are 24h stories: a longer cache with silent revalidation keeps the
 * tab instant and keeps gateway read traffic low. */
const STATUS_TTL_MS = 5 * 60_000;
const featureCache = new Map<string, { at: number; data: FeatureData }>();

/** WhatsApp-ish label palette (index matches OpenWA's 0–19 colour code). */
const LABEL_COLORS = [
  '#e57373', '#f06292', '#ba68c8', '#9575cd', '#7986cb',
  '#64b5f6', '#4fc3f7', '#4dd0e1', '#4db6ac', '#81c784',
  '#aed581', '#dce775', '#ffd54f', '#ffb74d', '#ff8a65',
  '#a1887f', '#e0e0e0', '#90a4ae', '#f48fb1', '#ce93d8',
];

function labelColor(code: unknown): string {
  const n = Math.max(0, Math.min(19, Math.trunc(Number(code) || 0)));
  return LABEL_COLORS[n];
}

/** White text disappears on the pale yellow/green label colours. */
function labelInk(hex: string): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return '#fff';
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.62 ? '#111b21' : '#fff';
}

/** OpenWA mixes epoch seconds and milliseconds depending on the field. */
function tsMs(value: unknown): number {
  const n = Number(value) || 0;
  if (!n) return 0;
  return n < 1e12 ? n * 1000 : n;
}

function timeText(value: unknown): string {
  const at = tsMs(value);
  return at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '';
}

/** WhatsApp 动态的相对时间（几分钟前 / 几小时前 / 今天 14:30）。 */
function statusTime(value: unknown): string {
  const at = tsMs(value);
  if (!at) return '';
  const diff = Date.now() - at;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return new Date(at).toLocaleString('zh-CN', { hour12: false });
}

function typeLabel(type: unknown): string {
  const t = String(type || 'text').toLowerCase();
  return (
    {
      text: '文字',
      image: '图片',
      video: '视频',
      voice: '语音',
      audio: '语音',
      document: '文件',
      sticker: '贴纸',
    } as Record<string, string>
  )[t] || t;
}

export function Features(props: Props) {
  const [tab, setTab] = useState<Tab>('status');
  const accountId = props.accounts.find((a) => a.provider === 'openwa' && a.id === props.activeAccount)?.id ?? '';
  if (!accountId) {
    const openwa = props.accounts.filter((a) => a.provider === 'openwa');
    return (
      <div className="features-page">
        <header className="features-head">
          <button className="icon-btn only-mobile" onClick={props.onClose} aria-label="返回">
            ←
          </button>
          <div className="features-title">
            <h1>WhatsApp 功能</h1>
            <span className="brand-sub">未选择 WhatsApp 账号</span>
          </div>
        </header>
        <div className="feature-empty">
          <p>{openwa.length > 0 ? '请选择要操作的 WhatsApp 账号' : '还没有 OpenWA 账号'}</p>
          <span className="muted">
            {openwa.length > 0
              ? '动态、频道、商品、标签、群发和资料都按账号独立，不会混用其他账号。'
              : '请先在设置 → 账号里添加并扫码登录。'}
          </span>
          {openwa.length > 0 && (
            <select
              className="input"
              aria-label="选择功能账号"
              value=""
              onChange={(e) => props.onAccountChange(e.target.value)}
            >
              <option value="" disabled>选择账号</option>
              {openwa.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          )}
        </div>
      </div>
    );
  }
  // Every form, selection and in-flight update belongs to one account instance.
  return <AccountFeatures key={accountId} {...props} tab={tab} setTab={setTab} />;
}

function readBulkCustom(accountId: string): { enabled: boolean; text: string } {
  try {
    const saved = JSON.parse(localStorage.getItem(`wa_bulk_custom:${accountId}`) || '{}');
    return { enabled: saved?.enabled === true, text: typeof saved?.text === 'string' ? saved.text : '' };
  } catch {
    return { enabled: false, text: '' };
  }
}

function AccountFeatures({ accounts, conversations, activeAccount, onAccountChange, onClose, onToast, registerBack, tab, setTab }: Props & { tab: Tab; setTab: (tab: Tab) => void }) {
  const openwa = accounts.filter((a) => a.provider === 'openwa');
  const accountId = activeAccount;
  const accountConversations = conversations.filter((c) => c.accountId === accountId);
  const accountName = accounts.find((a) => a.id === accountId)?.name ?? '';

  const chatIdOf = (conv: Conversation | undefined, fallback: string): string => {
    const raw = String(conv?.contact?.waId ?? '').trim();
    if (!raw) return fallback;
    if (raw.includes('@')) return raw;
    if (!conv?.isGroup) {
      const lid = String(conv?.contact?.lid ?? '').trim();
      if (lid && lid === raw) return `${raw}@lid`;
    }
    return `${raw}@${conv?.isGroup ? 'g.us' : 'c.us'}`;
  };

  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);

  // status
  const [statuses, setStatuses] = useState<any[]>([]);
  const [statusError, setStatusError] = useState('');
  const [statusText, setStatusText] = useState('');
  const [statusKind, setStatusKind] = useState<'image' | 'video' | 'voice'>('image');
  const statusFileRef = useRef<HTMLInputElement>(null);

  // channels
  const [channels, setChannels] = useState<any[]>([]);
  const [channelUnavailable, setChannelUnavailable] = useState('');
  const [channelForm, setChannelForm] = useState({ name: '', description: '' });
  const [inviteCode, setInviteCode] = useState('');
  const [channelView, setChannelView] = useState<{ name: string; messages: any[] } | null>(null);

  // catalog
  const [catalog, setCatalog] = useState<any>(null);
  const [products, setProducts] = useState<any[]>([]);
  const [targetConversation, setTargetConversation] = useState('');


  // local labels
  const [labels, setLabels] = useState<any[]>([]);
  const [labelForm, setLabelForm] = useState({ id: '', name: '', color: 0 });
  const [assignLabel, setAssignLabel] = useState<any>(null);
  const [assigned, setAssigned] = useState<Set<string>>(new Set());
  const [assignBusy, setAssignBusy] = useState(false);
  const [labelSearch, setLabelSearch] = useState('');

  // bulk（新版：内容 / 变量 / 发送 / 记录 / 日志）
  type BulkView = 'contents' | 'variables' | 'send' | 'records' | 'log';
  const [bulkView, setBulkView] = useState<BulkView>('contents');
  const [bulkContents, setBulkContents] = useState<any[]>([]);
  const [bulkVars, setBulkVars] = useState<any>({ lettersLen: 6, digitsLen: 6, alnumLen: 8, emojiCount: 1, emojis: [] });
  const [bulkEmojiInput, setBulkEmojiInput] = useState('');
  const [bulkTargets, setBulkTargets] = useState<string[]>([]);
  const [bulkSearch, setBulkSearch] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkInterval, setBulkInterval] = useState<[number, number]>([5, 500]);
  const [bulkActive, setBulkActive] = useState<any>(null);
  const [bulkRecords, setBulkRecords] = useState<any[]>([]);
  const [bulkRecordDetail, setBulkRecordDetail] = useState<{ record: any; items: any[] } | null>(null);
  const [bulkLog, setBulkLog] = useState<{ level: string; text: string; at: number }[]>([]);
  const [bulkCountdown, setBulkCountdown] = useState<any>(null);
  const [countdownTick, setCountdownTick] = useState(0);
  // 自定义号码（不在通讯录里的号码也能群发）：每行一个号码 + 是否启用
  const [savedCustom] = useState(() => readBulkCustom(accountId));
  const [bulkCustomEnabled, setBulkCustomEnabled] = useState(savedCustom.enabled);
  const [bulkCustomText, setBulkCustomText] = useState(savedCustom.text);
  const bulkCustomKey = `wa_bulk_custom:${accountId}`;
  // 通讯录全量（689 个好友）：群发可从通讯录勾选（没有会话的联系人走号码直发）
  const [bulkContacts, setBulkContacts] = useState<any[]>([]);
  const [bulkContactTargets, setBulkContactTargets] = useState<string[]>([]);
  const [bulkContactSearch, setBulkContactSearch] = useState('');
  const bulkMediaInputRef = useRef<HTMLInputElement>(null);
  const bulkMediaTargetRef = useRef<any>(null);
  const bulkActiveIdRef = useRef<string | null>(null);
  if (bulkActive?.id) bulkActiveIdRef.current = bulkActive.id;

  // profile
  const [profile, setProfile] = useState({ name: '', status: '' });
  const [presenceOn, setPresenceOn] = useState(true);
  const [callLink, setCallLink] = useState('');
  const [profileSaving, setProfileSaving] = useState(false);
  const avatarRef = useRef<HTMLInputElement>(null);

  /**
   * 动态/频道/商品要请求 OpenWA 网关，可能要好几秒。打开页面先用上一次的
   * 结果立即渲染（stale-while-revalidate），60 秒内不重复请求；手动点刷新
   * 才强制拉取。否则每次切到功能页都要白等网关。
   */
  const cacheKey = `${accountId}:${tab}`;
  const loadRequestRef = useRef(0);

  useEffect(() => () => { loadRequestRef.current++; }, []);

  function mergeBulkContents(contents: any[]) {
    setBulkContents((prev) => contents.map((item) => {
      const local = prev.find((p) => p.id === item.id);
      return local && bulkDirtyRef.current.has(item.id) ? { ...item, body: local.body, enabled: local.enabled } : item;
    }));
  }

  function applyData(current: Tab, data: FeatureData) {
    if (current === 'status' && data.statuses) setStatuses(data.statuses);
    else if (current === 'channels') {
      setChannels(data.channels ?? []);
      setChannelUnavailable(data.channelUnavailable ?? '');
    }
    else if (current === 'catalog' && data.catalog) {
      setCatalog(data.catalog.info);
      setProducts(data.catalog.products);
    } else if (current === 'labels' && data.labels) setLabels(data.labels);
    else if (current === 'bulk' && data.bulk) {
      mergeBulkContents(Array.isArray(data.bulk.contents) ? data.bulk.contents : []);
      if (data.bulk.variables) setBulkVars(data.bulk.variables);
      if (data.bulk.contacts) setBulkContacts(data.bulk.contacts);
      if (data.bulk.records) setBulkRecords(data.bulk.records);
      if ('active' in data.bulk) setBulkActive(data.bulk.active ?? null);
    } else if (current === 'profile' && data.profile) setProfile(data.profile);
  }

  async function load(opts: { force?: boolean; background?: boolean } = {}) {
    if (!accountId) return;
    const requestId = ++loadRequestRef.current;
    const { force = false, background = false } = opts;
    const key = cacheKey;
    // Statuses change slowly (stories live for 24h) and the gateway rate-limits
    // reads, so the status tab keeps a 5-minute cache and refreshes silently:
    // stale content stays visible, no spinner, no extra gateway traffic.
    const ttl = tab === 'status' ? STATUS_TTL_MS : FEATURE_TTL;
    let silentRefresh = false;
    if (!force) {
      const cached = featureCache.get(key);
      if (cached) {
        applyData(tab, cached.data);
        if (Date.now() - cached.at < ttl) {
          setLoading(false);
          return;
        }
        // Cache is stale but present: keep showing it while we revalidate.
        silentRefresh = tab === 'status';
      }
    }
    if (!background && !silentRefresh) setLoading(true);
    if (tab === 'status' && !silentRefresh) setStatusError('');
    try {
      const data: FeatureData = {};
      if (tab === 'status') {
        const list = await get<any[]>(`/status?accountId=${encodeURIComponent(accountId)}`);
        data.statuses = (Array.isArray(list) ? list : [])
          .slice()
          .sort((a, b) => tsMs(b.timestamp) - tsMs(a.timestamp));
      } else if (tab === 'channels') {
        try {
          const list = await get<any[]>(`/channels?accountId=${encodeURIComponent(accountId)}`);
          data.channels = Array.isArray(list) ? list : [];
        } catch (e: any) {
          if (e.code !== 'GATEWAY_UNSUPPORTED') throw e;
          data.channels = [];
          data.channelUnavailable = e.message;
        }
      } else if (tab === 'catalog') {
        // OpenWA only exposes this session's own business catalog; there is
        // no API for another merchant's catalog.
        const [info, list] = await Promise.all([
          get<any>(`/catalog?accountId=${encodeURIComponent(accountId)}`).catch((e: any) => { throw e; }),
          get<any[]>(`/catalog/products?accountId=${encodeURIComponent(accountId)}`),
        ]);
        data.catalog = { info, products: Array.isArray(list) ? list : [] };
      } else if (tab === 'labels') {
        const list = await get<any[]>(`/local-labels?accountId=${encodeURIComponent(accountId)}`);
        data.labels = Array.isArray(list) ? list : [];
      } else if (tab === 'bulk') {
        const cfg = await get<any>(`/bulk/config?accountId=${encodeURIComponent(accountId)}`);
        const [active, records, contacts] = await Promise.all([
          get<any>(`/bulk/active?accountId=${encodeURIComponent(accountId)}`).catch(() => null),
          get<any[]>(`/bulk/records?accountId=${encodeURIComponent(accountId)}&limit=50`).catch(() => []),
          get<any[]>(`/contacts?accountId=${encodeURIComponent(accountId)}`).catch(() => []),
        ]);
        data.bulk = { ...cfg, active: active ?? null, records: Array.isArray(records) ? records : [],
          contacts: (Array.isArray(contacts) ? contacts : [])
            .filter((c: any) => !c.isGroup)
            .filter((c: any, index: number, all: any[]) => {
              const digits = String(c.waId ?? '').replace(/\D/g, '');
              return digits && all.findIndex((x) => String(x.waId ?? '').replace(/\D/g, '') === digits) === index;
            }),
        };
      } else if (tab === 'profile') {
        const stored = await get<{ name: string; status: string }>(
          `/profile?accountId=${encodeURIComponent(accountId)}`,
        );
        data.profile = { name: stored?.name ?? '', status: stored?.status ?? '' };
      }
      if (requestId !== loadRequestRef.current) return;
      featureCache.set(key, { at: Date.now(), data });
      applyData(tab, data);
    } catch (e: any) {
      if (requestId === loadRequestRef.current) {
        if (tab === 'status') {
          // A silent refresh keeps the previous list on screen; only the first
          // load of this tab surfaces the error card with a retry button.
          if (silentRefresh) return;
          setStatusError(e.message || '动态读取失败，请稍后重试');
        }
        else onToast('err', e.message);
      }
    } finally {
      if (!background && requestId === loadRequestRef.current) setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    return () => { loadRequestRef.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, accountId]);

  /* ------------------------------------------------ WhatsApp 式动态查看 --- */
  const [story, setStory] = useState<{ key: string; items: any[]; index: number } | null>(null);

  const myStatuses = statuses.filter((s) => s.isOwn);
  const groupedStatuses = useMemo(() => {
    const map = new Map<string, any[]>();
    for (const s of statuses) {
      if (s.isOwn) continue;
      const key = s.from || s.contactName || s.id;
      const list = map.get(key) ?? [];
      list.push(s);
      map.set(key, list);
    }
    return Array.from(map.entries())
      .map(([key, items]) => ({ key, items, latest: Math.max(...items.map((i) => tsMs(i.timestamp))) }))
      .sort((a, b) => b.latest - a.latest);
  }, [statuses]);

  const storyItem = story ? story.items[story.index] ?? null : null;
  const [storyMediaError, setStoryMediaError] = useState(false);

  // 换标签页/账号时关闭查看器，避免盖在别的页签上。
  useEffect(() => {
    setStory(null);
  }, [tab, accountId]);

  // 切换到下一条时重置媒体加载错误状态
  useEffect(() => {
    setStoryMediaError(false);
  }, [story?.key, story?.index]);

  // 文字/图片自动 5 秒下一条；视频/语音由播放结束事件驱动（onEnded）。
  useEffect(() => {
    if (!story || !storyItem) return;
    if (storyItem.kind === 'video' || storyItem.kind === 'voice') return;
    const timer = window.setTimeout(() => {
      setStory((prev) =>
        prev ? (prev.index + 1 < prev.items.length ? { ...prev, index: prev.index + 1 } : null) : null,
      );
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [story?.key, story?.index, storyItem?.id]);

  // 安卓返回键：先关动态查看器。
  const storyRef = useRef(story);
  storyRef.current = story;
  useEffect(() => {
    if (!registerBack) return;
    return registerBack(() => {
      if (storyRef.current) {
        setStory(null);
        return true;
      }
      return false;
    });
  }, [registerBack]);

  /* ------------------------------------------------------------- status --- */

  /** 选中的待发布媒体文件（发布时和文字一起提交：文字成为图片/视频的说明）。 */
  const [statusFile, setStatusFile] = useState<File | null>(null);

  function pickStatusFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) return onToast('err', '文件不能超过 25MB');
    if (statusKind === 'voice' && !file.type.startsWith('audio/')) return onToast('err', '语音动态需要音频文件');
    if (statusKind === 'image' && !file.type.startsWith('image/')) return onToast('err', '图片动态需要图片文件');
    if (statusKind === 'video' && !file.type.startsWith('video/')) return onToast('err', '视频动态需要视频文件');
    setStatusFile(file);
  }

  async function publishStatus() {
    if (!accountId) return;
    const caption = statusText.trim();
    if (!statusFile && !caption) return;
    setBusy(true);
    try {
      if (statusFile) {
        const base64 = await readBase64(statusFile);
        await post('/status/media', {
          accountId,
          kind: statusKind,
          base64,
          mimetype: statusFile.type,
          caption, // 只发媒体时为空字符串；有文字时成为说明
        });
      } else {
        await post('/status/text', { accountId, text: caption });
      }
      setStatusText('');
      setStatusFile(null);
      onToast('ok', '动态已发布');
      await load({ force: true });
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setBusy(false);
    }
  }

  function readBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
      reader.onerror = () => reject(reader.error ?? new Error('读取失败'));
      reader.readAsDataURL(file);
    });
  }

  async function deleteStatus(status: any) {
    if (!window.confirm('删除这条动态？')) return;
    try {
      await del(`/status/${encodeURIComponent(status.id)}?accountId=${encodeURIComponent(accountId)}`);
      onToast('ok', '动态已删除');
      await load({ force: true });
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  function statusMediaUrl(status: any): string {
    return `${getApiBase()}/api/status/${encodeURIComponent(status.id)}/media?accountId=${encodeURIComponent(
      accountId,
    )}${mediaTicketQuery('&')}`;
  }

  /* ----------------------------------------------------------- channels --- */

  async function createChannel() {
    if (!channelForm.name.trim() || !accountId) return;
    try {
      await post('/channels', { accountId, ...channelForm });
      setChannelForm({ name: '', description: '' });
      onToast('ok', '频道已创建');
      await load({ force: true });
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function subscribeChannel() {
    if (!inviteCode.trim() || !accountId) return;
    // Accept a full https://whatsapp.com/channel/<code> link as well as a bare code.
    const code = inviteCode.trim().replace(/^.*whatsapp\.com\/channel\//i, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
    if (!code) return;
    try {
      await post('/channels/subscribe', { accountId, inviteCode: code });
      setInviteCode('');
      onToast('ok', '已关注频道');
      await load({ force: true });
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function muteChannel(channel: any) {
    const muted = Boolean(channel?.muted);
    try {
      await post(`/channels/${encodeURIComponent(channel.id)}/mute`, { accountId, mute: !muted });
      onToast('ok', muted ? '已取消静音' : '已静音频道');
      await load({ force: true });
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  /** Owned channel: POST /delete. Someone else's: DELETE = unsubscribe. */
  async function removeChannel(channel: any) {
    const owned = Boolean(channel?.owned || channel?.isOwner || channel?.owner || channel?.role === 'owner');
    const prompt = owned ? `删除自己创建的频道「${channel.name}」？` : `取消关注频道「${channel.name}」？`;
    if (!window.confirm(prompt)) return;
    try {
      if (owned) {
        // Owned channel: POST /channels/:id/delete. A DELETE is "unsubscribe".
        await del(`/channels/${encodeURIComponent(channel.id)}?accountId=${encodeURIComponent(accountId)}`);
      } else {
        await del(`/channels/${encodeURIComponent(channel.id)}/unsubscribe?accountId=${encodeURIComponent(accountId)}`);
      }
      onToast('ok', owned ? '频道已删除' : '已取消关注');
      await load({ force: true });
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function openChannel(channel: any) {
    try {
      const messages = await get<any[]>(
        `/channels/${encodeURIComponent(channel.id)}/messages?accountId=${encodeURIComponent(accountId)}`,
      );
      setChannelView({ name: channel.name, messages: Array.isArray(messages) ? messages : [] });
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  /* ------------------------------------------------------------ catalog --- */

  async function sendProduct(product: any) {
    if (!targetConversation) {
      onToast('err', '请先选择要发送到的会话');
      return;
    }
    try {
      await post(`/conversations/${targetConversation}/product`, { productId: product.id });
      onToast('ok', '商品已发送');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  /* ------------------------------------------------------------- labels --- */

  async function saveLabel() {
    if (!labelForm.name.trim() || !accountId) {
      onToast('err', '请填写标签名称');
      return;
    }
    try {
      if (labelForm.id) {
        await put(`/local-labels/${encodeURIComponent(labelForm.id)}`, {
          accountId,
          name: labelForm.name.trim(),
          color: labelForm.color,
        });
      } else {
        await post('/local-labels', { accountId, name: labelForm.name.trim(), color: labelForm.color });
      }
      setLabelForm({ id: '', name: '', color: 0 });
      onToast('ok', '标签已保存');
      await load({ force: true });
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function deleteLabel(label: any) {
    if (!window.confirm(`删除标签「${label.name}」？已分配的会话会解除该标签。`)) return;
    try {
      await del(`/local-labels/${encodeURIComponent(label.id)}?accountId=${encodeURIComponent(accountId)}`);
      if (labelForm.id === label.id) setLabelForm({ id: '', name: '', color: 0 });
      onToast('ok', '标签已删除');
      await load({ force: true });
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function openAssign(label: any) {
    setAssignLabel(label);
    setAssignBusy(true);
    setLabelSearch('');
    try {
      const ids = await get<string[]>(
        `/local-labels/${encodeURIComponent(label.id)}/conversations?accountId=${encodeURIComponent(accountId)}`,
      );
      setAssigned(new Set(Array.isArray(ids) ? ids : []));
    } catch (e: any) {
      setAssigned(new Set());
      onToast('err', e.message);
    } finally {
      setAssignBusy(false);
    }
  }

  async function toggleAssigned(conv: Conversation, on: boolean) {
    if (!assignLabel) return;
    // Optimistic: the checkbox should react immediately even on a slow gateway.
    setAssigned((prev) => {
      const next = new Set(prev);
      if (on) next.add(conv.id);
      else next.delete(conv.id);
      return next;
    });
    try {
      if (on) {
        await post(`/conversations/${conv.id}/local-labels`, { labelId: assignLabel.id });
      } else {
        await del(
          `/conversations/${conv.id}/local-labels/${encodeURIComponent(assignLabel.id)}`,
        );
      }
      setLabels((prev) =>
        prev.map((label) =>
          label.id === assignLabel.id
            ? { ...label, count: Math.max(0, Number(label.count || 0) + (on ? 1 : -1)) }
            : label,
        ),
      );
    } catch (e: any) {
      setAssigned((prev) => {
        const next = new Set(prev);
        if (on) next.delete(conv.id);
        else next.add(conv.id);
        return next;
      });
      onToast('err', e.message);
    }
  }

  const labelChats = useMemo(
    () =>
      accountConversations.filter((c) => {
        const q = labelSearch.trim().toLowerCase();
        if (!q) return true;
        return `${c.contact?.name ?? ''} ${c.contact?.waId ?? ''}`.toLowerCase().includes(q);
      }),
    [accountConversations, labelSearch],
  );

  /* --------------------------------------------------------------- bulk --- */

  const bulkVisible = useMemo(
    () =>
      accountConversations.filter((c) => {
        const q = bulkSearch.trim().toLowerCase();
        if (!q) return true;
        return `${c.contact?.name ?? ''} ${c.contact?.waId ?? ''}`.toLowerCase().includes(q);
      }),
    [accountConversations, bulkSearch],
  );

  const selectedVisible = bulkVisible.filter((c) => bulkTargets.includes(c.id)).length;

  function toggleBulk(id: string, on: boolean) {
    setBulkTargets((prev) => (on ? Array.from(new Set([...prev, id])) : prev.filter((x) => x !== id)));
  }

  function selectAllBulk() {
    setBulkTargets((prev) => Array.from(new Set([...prev, ...bulkVisible.map((c) => c.id)])));
  }

  function clearBulk() {
    setBulkTargets([]);
  }

  async function refreshBulkConfig() {
    try {
      const cfg = await get<any>(`/bulk/config?accountId=${encodeURIComponent(accountId)}`);
      const server = Array.isArray(cfg?.contents) ? cfg.contents : [];
      if (cfg?.variables) setBulkVars(cfg.variables);
      // 有正在编辑（未保存）的内容时，保留本地正文，避免刷新把输入闪掉。
      mergeBulkContents(server);
      featureCache.set(`${accountId}:bulk`, { at: Date.now(), data: { bulk: {
        ...featureCache.get(`${accountId}:bulk`)?.data.bulk, ...cfg,
      } } });
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function addBulkContent() {
    setBulkBusy(true);
    try {
      await put('/bulk/contents', { accountId, body: '', enabled: true });
      await refreshBulkConfig();
      setBulkView('contents');
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setBulkBusy(false);
    }
  }

  async function persistBulkContent(item: any, extra: Record<string, unknown> = {}) {
    setBulkBusy(true);
    try {
      await put('/bulk/contents', {
        accountId,
        id: item.id,
        body: item.body ?? '',
        enabled: item.enabled !== false,
        ...extra,
      });
      await refreshBulkConfig();
      return true;
    } catch (e: any) {
      onToast('err', e.message);
      return false;
    } finally {
      setBulkBusy(false);
    }
  }

  async function removeBulkContent(item: any) {
    if (!window.confirm('删除这条内容？')) return;
    setBulkBusy(true);
    try {
      await del(`/bulk/contents/${encodeURIComponent(item.id)}?accountId=${encodeURIComponent(accountId)}`);
      bulkDirtyRef.current.delete(item.id);
      bulkEditVersions.current.delete(item.id);
      await refreshBulkConfig();
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setBulkBusy(false);
    }
  }

  // 变量插入：按当前光标位置插入（而不是追加到末尾）。
  // 保存改为手动（每条内容一个“保存”按钮），不再自动保存/闪烁。
  const bulkTextareaRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());
  const bulkDirtyRef = useRef<Set<string>>(new Set());
  const bulkEditVersions = useRef<Map<string, number>>(new Map());

  function markBulkDirty(contentId: string) {
    bulkDirtyRef.current.add(contentId);
    bulkEditVersions.current.set(contentId, (bulkEditVersions.current.get(contentId) ?? 0) + 1);
  }

  function updateBulkBody(contentId: string, body: string) {
    markBulkDirty(contentId);
    setBulkContents((prev) => prev.map((c) => (c.id === contentId ? { ...c, body } : c)));
  }

  /** 显式保存某条内容（保存按钮）：提交当前正文与启用状态。 */
  async function saveBulkContent(item: any) {
    const current = bulkContents.find((c) => c.id === item.id) ?? item;
    const editVersion = bulkEditVersions.current.get(item.id);
    if (await persistBulkContent(current) && editVersion === bulkEditVersions.current.get(item.id)) {
      bulkDirtyRef.current.delete(item.id);
    }
  }

  function insertBulkToken(contentId: string, token: string) {
    const el = bulkTextareaRefs.current.get(contentId);
    const current = bulkContents.find((c) => c.id === contentId);
    if (!current) return;
    const value = el ? el.value : current.body ?? '';
    const pos = el ? (el.selectionStart ?? value.length) : value.length;
    const newBody = `${value.slice(0, pos)}${token}${value.slice(pos)}`;
    const newPos = pos + token.length;
    updateBulkBody(contentId, newBody);
    // 等受控组件刷新后恢复焦点与光标位置
    window.setTimeout(() => {
      const node = bulkTextareaRefs.current.get(contentId);
      if (node) {
        node.focus();
        node.setSelectionRange(newPos, newPos);
      }
    }, 0);
  }

  async function attachBulkMedia(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !bulkMediaTargetRef.current) return;
    if (!/^(image|video)\//.test(file.type)) {
      onToast('err', '群发媒体只支持图片或视频');
      return;
    }
    try {
      const target = bulkMediaTargetRef.current;
      const current = bulkContents.find((c) => c.id === target.id) ?? target;
      const form = new FormData();
      form.append('accountId', accountId);
      if (target.id) form.append('id', target.id);
      form.append('body', current.body ?? '');
      form.append('enabled', current.enabled === false ? 'false' : 'true');
      form.append('file', file, file.name || 'media');
      setBulkBusy(true);
      const res = await fetch(`${getApiBase()}/api/bulk/contents/media`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}` },
        body: form,
        signal: AbortSignal.timeout(120_000),
      });
      let payload: any = null;
      try {
        payload = await res.json();
      } catch {
        /* empty body */
      }
      if (!res.ok) throw new Error(String(payload?.error ?? '媒体上传失败'));
      await refreshBulkConfig();
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setBulkBusy(false);
    }
  }

  async function saveBulkVariables() {
    setBulkBusy(true);
    try {
      const saved = await put<any>('/bulk/variables', { accountId, ...bulkVars });
      setBulkVars(saved);
      onToast('ok', '变量设置已保存');
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setBulkBusy(false);
    }
  }

  /** 从 WhatsApp 表情面板批量选择表情加入表情库。 */
  const [bulkEmojiPickerOpen, setBulkEmojiPickerOpen] = useState(false);
  const [bulkEmojiPicked, setBulkEmojiPicked] = useState<Set<string>>(new Set());
  const [bulkEmojiSearch, setBulkEmojiSearch] = useState('');
  const [bulkEmojiCat, setBulkEmojiCat] = useState('');
  const emojiCatalogData = useMemo(() => emojiCatalog(), []);
  const bulkEmojiChoices = useMemo(() => {
    const q = bulkEmojiSearch.trim().toLowerCase();
    const cat = bulkEmojiCat || emojiCatalogData[0]?.id;
    const list = q
      ? emojiCatalogData.flatMap((c) => c.emojis)
      : emojiCatalogData.find((c) => c.id === cat)?.emojis ?? [];
    return q ? list.filter((em) => em.includes(q)).slice(0, 200) : list;
  }, [emojiCatalogData, bulkEmojiSearch, bulkEmojiCat]);

  function toggleBulkEmojiPick(em: string) {
    setBulkEmojiPicked((prev) => {
      const next = new Set(prev);
      if (next.has(em)) next.delete(em);
      else next.add(em);
      return next;
    });
  }

  function addPickedEmojis() {
    const additions = Array.from(bulkEmojiPicked).filter((em) => !(bulkVars.emojis ?? []).includes(em));
    setBulkEmojiPicked(new Set());
    if (additions.length === 0) {
      setBulkEmojiPickerOpen(false);
      return;
    }
    setBulkVars((prev: any) => ({ ...prev, emojis: [...(prev.emojis ?? []), ...additions] }));
    setBulkEmojiPickerOpen(false);
    // 保存交给统一的变量保存按钮（即时生效也行）
    void (async () => {
      try {
        const saved = await put<any>('/bulk/variables', {
          accountId,
          ...bulkVars,
          emojis: [...(bulkVars.emojis ?? []), ...additions],
        });
        setBulkVars(saved);
        onToast('ok', `已添加 ${additions.length} 个表情`);
      } catch (e: any) {
        onToast('err', e.message);
      }
    })();
  }

  function addBulkEmoji() {
    const value = Array.from(bulkEmojiInput.trim())[0] ?? '';
    if (!value) return;
    if (bulkVars.emojis.includes(value)) {
      setBulkEmojiInput('');
      return;
    }
    setBulkVars((prev: any) => ({ ...prev, emojis: [...(prev.emojis ?? []), value] }));
    setBulkEmojiInput('');
  }

  function removeBulkEmoji(index: number) {
    setBulkVars((prev: any) => ({ ...prev, emojis: (prev.emojis ?? []).filter((_: string, i: number) => i !== index) }));
  }

  const bulkCustomCount = useMemo(
    () =>
      bulkCustomEnabled
        ? bulkCustomText
            .split('\n')
            .map((line) => line.replace(/\D/g, ''))
            .filter((d) => /^\d{7,20}$/.test(d)).length
        : 0,
    [bulkCustomEnabled, bulkCustomText],
  );

  /** 已勾选会话覆盖的号码：通讯录里这些联系人不再重复加入。 */
  const convCoveredDigits = useMemo(
    () =>
      new Set(
        bulkTargets.map((id) => {
          const conv = accountConversations.find((c) => c.id === id);
          return String(conv?.contact?.waId ?? '').replace(/\D/g, '');
        }),
      ),
    [bulkTargets, accountConversations],
  );

  const bulkContactVisible = useMemo(() => {
    const q = bulkContactSearch.trim().toLowerCase();
    return bulkContacts.filter((c) => {
      if (!q) return true;
      return `${c.name ?? ''} ${c.waId ?? ''}`.toLowerCase().includes(q);
    });
  }, [bulkContacts, bulkContactSearch]);

  /** 通讯录勾选但会话列表没覆盖到的联系人（走号码直发）。 */
  const extraContactTargets = useMemo(
    () =>
      bulkContactTargets.filter((digits) => !convCoveredDigits.has(digits)),
    [bulkContactTargets, convCoveredDigits],
  );

  function toggleBulkContact(digits: string, on: boolean) {
    setBulkContactTargets((prev) => (on ? Array.from(new Set([...prev, digits])) : prev.filter((x) => x !== digits)));
  }

  function selectAllBulkContacts() {
    setBulkContactTargets((prev) =>
      Array.from(new Set([...prev, ...bulkContactVisible.map((c) => String(c.waId ?? '').replace(/\D/g, ''))])),
    );
  }

  function clearBulkContacts() {
    setBulkContactTargets([]);
  }

  async function startBulkRun() {
    if (bulkDirtyRef.current.size > 0) {
      onToast('err', '有未保存的群发内容，请先保存再开始发送');
      return;
    }
    const enabled = bulkContents.filter((c) => c.enabled !== false);
    if (enabled.length === 0) {
      onToast('err', '请先在「内容」里添加并勾选内容');
      return;
    }
    const customCount = bulkCustomCount + extraContactTargets.length;
    if (bulkTargets.length === 0 && customCount === 0) {
      onToast('err', '请先勾选要群发的会话/联系人，或启用自定义号码');
      return;
    }
    if (bulkCustomEnabled && bulkCustomCount === 0) {
      onToast('err', '自定义号码已启用，但没有一行有效号码');
      return;
    }
    // 发送顺序：通讯录勾选的联系人（含无会话的号码）→ 自定义号码。
    // 通讯录里已被勾选会话覆盖的号码不重复发送。
    const contactNameMap: Record<string, string> = {};
    for (const digits of extraContactTargets) {
      const contact = bulkContacts.find((c) => String(c.waId ?? '').replace(/\D/g, '') === digits);
      if (contact?.name) contactNameMap[digits] = contact.name;
    }
    const customNumbers = [
      ...extraContactTargets,
      ...(bulkCustomEnabled
        ? bulkCustomText
            .split('\n')
            .map((line) => line.replace(/\D/g, ''))
            .filter((d) => /^\d{7,20}$/.test(d))
        : []),
    ];
    const confirmed = window.confirm(
      `发送账号：${accountName}\n\n` +
        `即将依次发送：会话 ${bulkTargets.length} 人 + 通讯录联系人 ${extraContactTargets.length} 人 + 自定义号码 ${bulkCustomCount} 个` +
        `（内容 ${enabled.length} 条轮流，间隔 ${bulkInterval[0]}-${bulkInterval[1]} 秒随机）。\n\n` +
        '群发是 WhatsApp 风控重点，建议只发给同意接收的客户。\n\n确定继续？',
    );
    if (!confirmed) return;
    setBulkBusy(true);
    try {
      const res = await post<any>('/bulk/run', {
        accountId,
        conversationIds: bulkTargets,
        contentIds: enabled.map((c) => c.id),
        customNumbers,
        customNames: contactNameMap,
        intervalMin: bulkInterval[0],
        intervalMax: bulkInterval[1],
      });
      setBulkActive({
        id: res.recordId,
        total: res.total,
        ok: 0,
        failed: 0,
        interval: [bulkInterval[0], bulkInterval[1]],
      });
      setBulkLog([]);
      setBulkCountdown(null);
      setBulkView('log');
      onToast('ok', `群发已开始（共 ${res.total} 个接收人）`);
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setBulkBusy(false);
    }
  }

  async function stopBulkRun() {
    if (!bulkActive) return;
    setBulkBusy(true);
    try {
      await post('/bulk/stop', { accountId, recordId: bulkActive.id });
      setBulkActive((prev: any) => prev ? { ...prev, stopping: true } : prev);
      setBulkCountdown(null);
      onToast('ok', '已请求停止，正在等待当前发送完成…');
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setBulkBusy(false);
    }
  }

  async function openBulkRecord(record: any) {
    try {
      const detail = await get<any>(`/bulk/records/${encodeURIComponent(record.id)}?accountId=${encodeURIComponent(accountId)}`);
      setBulkRecordDetail(detail);
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  // 自定义号码列表自动保存到本机（每个账号一份）
  useEffect(() => {
    try {
      localStorage.setItem(bulkCustomKey, JSON.stringify({ enabled: bulkCustomEnabled, text: bulkCustomText }));
    } catch {
      /* ignore */
    }
  }, [bulkCustomEnabled, bulkCustomText, bulkCustomKey]);

  // 群发实时日志/进度：通过 window 上的 WS 事件订阅（App 分发）。
  async function refreshBulkRuntime() {
    const [active, records] = await Promise.all([
      get<any>(`/bulk/active?accountId=${encodeURIComponent(accountId)}`),
      get<any[]>(`/bulk/records?accountId=${encodeURIComponent(accountId)}&limit=50`),
    ]);
    setBulkActive(active ?? null);
    setBulkRecords(Array.isArray(records) ? records : []);
    const cached = featureCache.get(`${accountId}:bulk`);
    if (cached?.data.bulk) cached.data.bulk = { ...cached.data.bulk, active, records };
  }

  useEffect(() => {
    if (tab !== 'bulk') return;
    let pending = false;
    const timer = window.setInterval(async () => {
      if (pending || document.hidden) return;
      pending = true;
      try { await refreshBulkRuntime(); } catch { /* retry on the next tick */ }
      finally { pending = false; }
    }, 3000);
    return () => window.clearInterval(timer);
  }, [tab, accountId]);

  useEffect(() => {
    const handler = (e: Event) => {
      const evt = (e as CustomEvent).detail;
      if (!evt || typeof evt !== 'object') return;
      if (evt.type === 'bulk.log' && evt.recordId === bulkActiveIdRef.current) {
        setBulkLog((prev) => [...prev.slice(-400), { level: String(evt.level ?? 'info'), text: String(evt.text ?? ''), at: Number(evt.at ?? Date.now()) }]);
      } else if (evt.type === 'bulk.countdown' && evt.recordId === bulkActiveIdRef.current) {
        setBulkCountdown({
          seconds: Number(evt.seconds ?? 0),
          at: Number(evt.at ?? Date.now()),
          nextName: String(evt.nextName ?? ''),
          nextChat: String(evt.nextChat ?? ''),
          nextText: String(evt.nextText ?? ''),
        });
      } else if (evt.type === 'bulk.progress') {
        setBulkActive((prev: any) =>
          prev && prev.id === evt.recordId ? { ...prev, ok: evt.ok, failed: evt.failed, total: evt.total, done: evt.done, status: evt.status } : prev,
        );
        if (evt.status && evt.status !== 'running' && evt.recordId === bulkActiveIdRef.current) {
          setBulkActive((prev: any) => (prev && prev.id === evt.recordId ? null : prev));
          setBulkCountdown(null);
          void refreshBulkConfig().catch(() => {});
          void refreshBulkRuntime().catch(() => {});
        }
      }
    };
    window.addEventListener('wa-ws', handler);
    return () => window.removeEventListener('wa-ws', handler);
  }, []);

  // 倒计时每秒走一次表
  useEffect(() => {
    if (!bulkActive || !bulkCountdown) return;
    const timer = window.setInterval(() => setCountdownTick((n) => n + 1), 500);
    return () => window.clearInterval(timer);
  }, [bulkActive, bulkCountdown?.at]);

  const countdownLeft = (() => {
    if (!bulkCountdown) return null;
    const remain = bulkCountdown.at + bulkCountdown.seconds * 1000 - Date.now();
    if (remain <= 0) return null;
    const mm = Math.floor(remain / 60000);
    const ss = Math.floor((remain % 60000) / 1000);
    return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  })();
  void countdownTick;

  /* ------------------------------------------------------------ profile --- */

  async function saveProfile() {
    if (!accountId) return;
    setProfileSaving(true);
    try {
      const stored = await get<{ name: string; status: string }>(
        `/profile?accountId=${encodeURIComponent(accountId)}`,
      );
      const payload: Record<string, string> = { accountId };
      if (profile.name.trim() && profile.name.trim() !== (stored?.name ?? '')) payload.name = profile.name.trim();
      if (profile.status !== (stored?.status ?? '')) payload.status = profile.status;
      if (Object.keys(payload).length === 1) {
        onToast('ok', '资料没有变化');
        return;
      }
      await put('/profile', payload);
      onToast('ok', '资料已更新');
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setProfileSaving(false);
    }
  }

  async function uploadAvatar(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !accountId) return;
    if (!file.type.startsWith('image/')) return onToast('err', '请选择图片');
    try {
      const base64 = await readBase64(file);
      await put('/profile/picture', { accountId, base64, mimetype: file.type });
      onToast('ok', '头像已更新');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function removeAvatar() {
    if (!accountId) return;
    try {
      await del(`/profile/picture?accountId=${encodeURIComponent(accountId)}`);
      onToast('ok', '头像已删除');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function togglePresence() {
    const next = !presenceOn;
    setPresenceOn(next);
    try {
      await put('/presence', { accountId, available: next });
      onToast('ok', next ? '已显示在线' : '已隐藏在线状态');
    } catch (e: any) {
      setPresenceOn(!next);
      onToast('err', e.message);
    }
  }

  async function makeCallLink(type: 'audio' | 'video') {
    try {
      const res = await post<any>('/calls/link', { accountId, type, startTime: Date.now() + 60_000 });
      setCallLink(String(res?.link ?? ''));
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function copyCallLink() {
    if (!callLink) return;
    const copied = await copyToClipboard(callLink);
    onToast(copied ? 'ok' : 'err', copied ? '链接已复制' : '复制失败，请长按选择链接复制');
  }

  if (openwa.length === 0) {
    return (
      <div className="features-page">
        <header className="features-head">
          <button className="icon-btn only-mobile" onClick={onClose} aria-label="返回">
            ←
          </button>
          <div className="features-title">
            <h1>WhatsApp 功能</h1>
          </div>
        </header>
        <div className="empty-list">
          <p>还没有 OpenWA 账号</p>
          <p className="muted">先在设置里连接 WhatsApp 账号</p>
        </div>
      </div>
    );
  }

  return (
    <div className="features-page">
      <header className="features-head">
        <button className="icon-btn only-mobile" onClick={onClose} aria-label="返回">
          ←
        </button>
        <div className="features-title">
          <h1>WhatsApp 功能</h1>
          <span className="brand-sub">{accountName}</span>
        </div>
        {openwa.length > 1 && (
          <select
            className="input features-account"
            value={accountId}
            onChange={(e) => onAccountChange(e.target.value)}
            aria-label="选择账号"
          >
            {openwa.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        )}
        <button className="icon-btn" onClick={() => void load({ force: true })} disabled={loading} title="刷新" aria-label="刷新">
          {loading ? <span className="spinner" /> : '↻'}
        </button>
      </header>

      <nav className="settings-tabs features-tabs">
        {(
          [
            ['status', '动态'],
            ['channels', '频道'],
            ['catalog', '商品'],
            ['labels', '标签'],
            ['bulk', '群发'],
            ['profile', '我的资料'],
          ] as [Tab, string][]
        ).map(([id, label]) => (
          <button key={id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </nav>

      <div className="settings-body features-body">
        {tab === 'status' && (
          <>
            <div className="settings-card">
              <div className="card-head">
                <div className="card-title">
                  <strong>发布动态</strong>
                  <span className="badge-soft">24 小时后自动消失</span>
                </div>
              </div>
              <textarea
                className="input textarea"
                rows={3}
                maxLength={statusFile ? 1024 : 4096}
                value={statusFile && statusKind === 'voice' ? '' : statusText}
                onChange={(e) => setStatusText(e.target.value)}
                disabled={Boolean(statusFile) && statusKind === 'voice'}
                placeholder={
                  statusFile && statusKind === 'voice'
                    ? '语音动态不带说明文字'
                    : statusFile
                      ? '给这条图片/视频写点说明（可留空）…'
                      : '分享一条动态…'
                }
              />
              <p className="field-hint">
                {statusText.length}/{statusFile ? 1024 : 4096}
                {statusFile && statusKind === 'voice' ? '（语音动态不带说明文字）' : ''}
              </p>
              {statusFile && (
                <div className="feature-action-row">
                  <span className="badge-soft">🧷 {statusFile.name}</span>
                  <button className="btn-mini danger" onClick={() => setStatusFile(null)}>
                    移除媒体
                  </button>
                </div>
              )}
              <div className="feature-action-row">
                <button
                  className="btn btn-primary"
                  disabled={busy || (!statusFile && !statusText.trim())}
                  onClick={() => void publishStatus()}
                >
                  {statusFile
                    ? `发布${typeLabel(statusKind)}动态（文字作为说明）`
                    : '发布文字动态'}
                </button>
                <span className="muted small">或发布媒体：</span>
                <div className="segmented">
                  {(['image', 'video', 'voice'] as const).map((kind) => (
                    <button
                      key={kind}
                      className={statusKind === kind ? 'on' : ''}
                      onClick={() => {
                        setStatusKind(kind);
                        if (statusFile) setStatusFile(null);
                      }}
                    >
                      {typeLabel(kind)}
                    </button>
                  ))}
                </div>
                <button
                  className="btn btn-ghost"
                  disabled={busy}
                  onClick={() => {
                    if (statusFileRef.current) {
                      statusFileRef.current.accept =
                        statusKind === 'image' ? 'image/*' : statusKind === 'video' ? 'video/*' : 'audio/*';
                      statusFileRef.current.click();
                    }
                  }}
                >
                  选择文件并发布
                </button>
                <input ref={statusFileRef} type="file" hidden onChange={pickStatusFile} />
              </div>
              <p className="field-hint">只填文字 = 文字动态；选了图片/视频后，上面写的文字会作为这条媒体的说明一起发布（语音动态无说明）。非 Ogg/Opus 的语音文件发布时会自动转成 WhatsApp 语音格式；若网关未开启转码（MEDIA_CONVERSION_ENABLED），语音可能无法播放。</p>
            </div>

            {/* WhatsApp 式动态：我的动态 + 最近更新，点开进入全屏查看器 */}
            {statusError && (
              <div className="settings-card status-unavailable" role="alert">
                <p>{statusError}</p>
                <button className="btn btn-ghost" disabled={loading} onClick={() => void load({ force: true })}>重新读取</button>
              </div>
            )}
            {loading && <p className="muted" role="status">正在读取动态…</p>}
            {myStatuses.length > 0 && (
              <button className="status-row" onClick={() => setStory({ key: 'me', items: myStatuses, index: 0 })}>
                <Avatar name="我" size={46} src={myStatuses[0]?.contactAvatar} />
                <span className="status-row-main">
                  <strong>我的动态</strong>
                  <span className="muted small">{statusTime(myStatuses[0]?.timestamp)}</span>
                </span>
                <span className="badge-soft">{myStatuses.length}</span>
              </button>
            )}
            {groupedStatuses.length > 0 && (
              <div className="feature-section-title">
                <span>最近更新</span>
                <span className="badge-soft">{groupedStatuses.length}</span>
              </div>
            )}
            {groupedStatuses.map((group) => (
              <button
                key={group.key}
                className="status-row"
                onClick={() => setStory({ key: group.key, items: group.items, index: 0 })}
              >
                <Avatar name={group.items[0].contactName} size={46} src={group.items[0].contactAvatar} />
                <span className="status-row-main">
                  <strong>{group.items[0].contactName}</strong>
                  <span className="muted small">
                    {statusTime(group.latest)}
                    {group.items.length > 1 ? ` · ${group.items.length} 条` : ''}
                  </span>
                </span>
                <span className="badge-soft">{typeLabel(group.items[0].kind)}</span>
              </button>
            ))}
            {!loading && !statusError && statuses.length === 0 && (
              <div className="feature-empty">
                <p>还没有可查看的动态</p>
                <span className="muted">发布后，联系人的动态也会显示在这里。</span>
              </div>
            )}
          </>
        )}

        {tab === 'channels' && (
          <>
            <div className="feature-grid two">
              <div className="settings-card">
                <div className="card-head">
                  <div className="card-title"><strong>关注频道</strong></div>
                </div>
                <p className="muted small">粘贴 WhatsApp 频道邀请链接或邀请码。</p>
                <div className="feature-action-row">
                  <input
                    className="input"
                    value={inviteCode}
                    onChange={(e) => setInviteCode(e.target.value)}
                    placeholder="频道邀请码 / 链接"
                  />
                  <button className="btn btn-primary" disabled={!inviteCode.trim()} onClick={() => void subscribeChannel()}>
                    关注
                  </button>
                </div>
              </div>
              <div className="settings-card">
                <div className="card-head">
                  <div className="card-title"><strong>创建频道</strong></div>
                </div>
                <Field label="频道名称">
                  <input
                    className="input"
                    value={channelForm.name}
                    onChange={(e) => setChannelForm({ ...channelForm, name: e.target.value })}
                    placeholder="例如：新品发布"
                  />
                </Field>
                <Field label="频道简介">
                  <textarea
                    className="input textarea"
                    rows={2}
                    value={channelForm.description}
                    onChange={(e) => setChannelForm({ ...channelForm, description: e.target.value })}
                  />
                </Field>
                <button className="btn btn-ghost btn-block" disabled={!channelForm.name.trim()} onClick={() => void createChannel()}>
                  创建频道
                </button>
              </div>
            </div>

            <div className="feature-section-title">
              <span>我关注 / 创建的频道</span>
              {channels.length > 0 && <span className="badge-soft">{channels.length}</span>}
            </div>
            {channelUnavailable && (
              <div className="settings-card channel-unavailable" role="status">
                <p>{channelUnavailable}</p>
                <button className="btn btn-ghost" disabled={loading} onClick={() => void load({ force: true })}>重新检查</button>
              </div>
            )}
            {!channelUnavailable && channels.map((channel) => (
              <div className="settings-card" key={channel.id}>
                <div className="feature-row">
                  <button className="feature-main" onClick={() => void openChannel(channel)}>
                    <strong>{channel.name || channel.id}</strong>
                    <p className="muted small">{channel.description || channel.id}</p>
                  </button>
                  <div className="row-actions">
                    <button className="btn-mini" onClick={() => void muteChannel(channel)}>
                      {channel?.muted ? '取消静音' : '静音'}
                    </button>
                    <button className="btn-mini danger" onClick={() => void removeChannel(channel)}>
                      {channel?.owned || channel?.isOwner || channel?.owner || channel?.role === 'owner'
                        ? '删除'
                        : '取消关注'}
                    </button>
                  </div>
                </div>
              </div>
            ))}
            {!loading && !channelUnavailable && channels.length === 0 && (
              <div className="feature-empty">
                <p>还没有频道</p>
                <span className="muted">用上方邀请码关注一个频道，或创建一个自己的频道。</span>
              </div>
            )}
          </>
        )}

        {tab === 'catalog' && (
          <>
            <div className="settings-card">
              <div className="card-head">
                <div className="card-title">
                  <strong>{catalog?.name || '商品目录'}</strong>
                  {catalog && <span className="badge-soft">{catalog.productCount ?? products.length} 件</span>}
                </div>
              </div>
              {catalog?.url && <p className="muted small">{catalog.url}</p>}
              <p className="field-hint">
                这里显示的是本账号 WhatsApp Business 目录。OpenWA 没有查看其他商家目录的接口，所以只能看自己的商品。
              </p>
              <div className="feature-action-row">
                <span className="muted small">发送到会话：</span>
                <select
                  className="input"
                  value={targetConversation}
                  onChange={(e) => setTargetConversation(e.target.value)}
                >
                  <option value="">选择会话…</option>
                  {accountConversations.map((conv) => (
                    <option key={conv.id} value={conv.id}>
                      {conv.contact?.name || conv.contact?.waId || conv.id}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            {products.map((product) => (
              <div className="settings-card product-card" key={product.id}>
                <div className="feature-row">
                  {product.imageUrl || product.image ? (
                    <img className="product-thumb" src={product.imageUrl || product.image} alt={product.name} />
                  ) : (
                    <div className="product-thumb placeholder">🛍️</div>
                  )}
                  <div className="product-main">
                    <strong>{product.name || product.retailerId || product.id}</strong>
                    {(product.priceFormatted || product.currency) && (
                      <span className="mini-tag">{product.priceFormatted || product.currency}</span>
                    )}
                    {product.description && <p className="muted small">{product.description}</p>}
                  </div>
                  <button
                    className="btn-mini"
                    disabled={!targetConversation}
                    title={!targetConversation ? '先在顶部选择会话' : '发送商品'}
                    onClick={() => void sendProduct(product)}
                  >
                    发送
                  </button>
                </div>
              </div>
            ))}
            {!loading && products.length === 0 && (
              <div className="feature-empty">
                <p>没有可用的商品</p>
                <span className="muted">商品目录需要 WhatsApp Business 账号且已上架商品；如一直失败，看功能页顶部的错误提示。</span>
              </div>
            )}
          </>
        )}

        {tab === 'labels' && (
          <>
            <div className="settings-card">
              <div className="card-head">
                <div className="card-title">
                  <strong>{labelForm.id ? '修改标签' : '新建标签'}</strong>
                  <span className="badge-soft">仅本系统可见</span>
                </div>
                {labelForm.id && (
                  <button className="btn-mini" onClick={() => setLabelForm({ id: '', name: '', color: 0 })}>
                    新建
                  </button>
                )}
              </div>
              <div className="label-form-row">
                <input
                  className="input"
                  value={labelForm.name}
                  onChange={(e) => setLabelForm({ ...labelForm, name: e.target.value })}
                  placeholder="标签名称，例如：VIP 客户"
                  maxLength={40}
                />
                <button className="btn btn-primary" onClick={() => void saveLabel()}>
                  {labelForm.id ? '保存修改' : '创建标签'}
                </button>
              </div>
              <div className="label-colors" aria-label="标签颜色">
                {LABEL_COLORS.map((hex, index) => (
                  <button
                    key={hex}
                    className={`label-color ${labelForm.color === index ? 'on' : ''}`}
                    style={{ background: hex }}
                    title={`颜色 ${index}`}
                    aria-label={`颜色 ${index}`}
                    onClick={() => setLabelForm({ ...labelForm, color: index })}
                  />
                ))}
              </div>
            </div>

            <div className="feature-section-title">
              <span>标签</span>
              {labels.length > 0 && <span className="badge-soft">{labels.length}</span>}
            </div>
            {labels.map((label) => (
              <div className="settings-card" key={label.id}>
                <div className="feature-row">
                  <button
                    className="feature-main"
                    onClick={() => setLabelForm({ id: String(label.id), name: label.name, color: Number(label.color) || 0 })}
                  >
                    <span
                      className="label-chip"
                      style={{ background: labelColor(label.color), color: labelInk(labelColor(label.color)) }}
                    >
                      {label.name}
                    </span>
                    <p className="muted small">{label.count ? `${label.count} 个会话` : '尚未分配会话'}</p>
                  </button>
                  <div className="row-actions">
                    <button className="btn-mini" onClick={() => void openAssign(label)}>
                      分配会话
                    </button>
                    <button className="btn-mini danger" onClick={() => void deleteLabel(label)}>
                      删除
                    </button>
                  </div>
                </div>
              </div>
            ))}
            {!loading && labels.length === 0 && (
              <div className="feature-empty">
                <p>还没有标签</p>
                <span className="muted">标签存在本系统中，不依赖 WhatsApp 引擎，可放心用于客户分组。</span>
              </div>
            )}
          </>
        )}

        {tab === 'bulk' && (
          <>
            <div className="bulk-tabs segmented" role="tablist">
              {(
                [
                  ['contents', '内容'],
                  ['variables', '变量'],
                  ['send', '发送'],
                  ['records', '记录'],
                  ['log', '日志'],
                ] as [BulkView, string][]
              ).map(([id, label]) => (
                <button key={id} className={bulkView === id ? 'on' : ''} onClick={() => setBulkView(id)}>
                  {label}
                </button>
              ))}
            </div>

            {bulkView === 'contents' && (
              <>
                <div className="feature-action-row">
                  <button className="btn btn-primary" disabled={bulkBusy} onClick={() => void addBulkContent()}>
                    新增内容
                  </button>
                  <span className="muted small">勾选的内容按顺序轮流发送；未勾选的不发送</span>
                </div>
                {bulkContents.length === 0 && (
                  <div className="feature-empty">
                    <p>还没有内容</p>
                    <span className="muted">点「新增内容」添加第一条，支持变量和图片/视频。</span>
                  </div>
                )}
                {bulkContents.map((c) => (
                  <div key={c.id} className={`settings-card bulk-content ${c.enabled === false ? 'off' : ''}`}>
                    <div className="card-head">
                      <label className="bulk-content-check">
                        <input
                          type="checkbox"
                          checked={c.enabled !== false}
                          onChange={(e) => {
                            markBulkDirty(c.id);
                            setBulkContents((prev) => prev.map((x) => (x.id === c.id ? { ...x, enabled: e.target.checked } : x)));
                          }}
                        />
                        <span className="badge-soft">{c.enabled !== false ? '启用' : '停用'}</span>
                      </label>
                      {c.media_name && <span className="badge-soft">🧷 {c.media_name}</span>}
                      <div className="card-actions">
                        <button className="btn-mini" disabled={bulkBusy} onClick={() => void saveBulkContent(c)}>
                          保存
                        </button>
                        <button className="btn-mini danger" disabled={bulkBusy} onClick={() => void removeBulkContent(c)}>
                          删除
                        </button>
                      </div>
                    </div>
                    <textarea
                      className="input textarea"
                      rows={3}
                      value={c.body ?? ''}
                      onChange={(e) => updateBulkBody(c.id, e.target.value)}
                      ref={(el) => {
                        if (el) bulkTextareaRefs.current.set(c.id, el);
                        else bulkTextareaRefs.current.delete(c.id);
                      }}
                      placeholder={'要发送的内容…支持 {{日期}} {{字母}} 等变量，改完点“保存”'}
                    />
                    <div className="feature-action-row bulk-token-row">
                      {BULK_TOKENS.map((t) => (
                        <button key={t.token} className="btn-mini" disabled={bulkBusy} onClick={() => insertBulkToken(c.id, t.token)}>
                          {t.label}
                        </button>
                      ))}
                    </div>
                    <div className="feature-action-row">
                      <button
                        className="btn-mini"
                        disabled={bulkBusy}
                        onClick={() => {
                          bulkMediaTargetRef.current = c;
                          bulkMediaInputRef.current?.click();
                        }}
                      >
                        {c.media_name ? '更换图片/视频' : '附加图片/视频'}
                      </button>
                      {c.media_name && (
                        <button
                          className="btn-mini danger"
                          disabled={bulkBusy}
                          onClick={() => void persistBulkContent(c, { removeMedia: true })}
                        >
                          移除媒体
                        </button>
                      )}
                    </div>
                    <input
                      ref={bulkMediaInputRef}
                      type="file"
                      accept="image/*,video/*"
                      hidden
                      onChange={(e) => void attachBulkMedia(e)}
                    />
                  </div>
                ))}
              </>
            )}

            {bulkView === 'variables' && (
              <>
                <div className="settings-card">
                  <div className="card-head">
                    <div className="card-title"><strong>随机变量</strong></div>
                  </div>
                  <div className="bulk-var-grid">
                    <Field label="随机字母（位数）">
                      <input
                        type="number"
                        min={1}
                        max={32}
                        className="input"
                        value={bulkVars.lettersLen ?? 6}
                        onChange={(e) => setBulkVars((prev: any) => ({ ...prev, lettersLen: Number(e.target.value) || 6 }))}
                      />
                    </Field>
                    <Field label="随机数字（位数）">
                      <input
                        type="number"
                        min={1}
                        max={32}
                        className="input"
                        value={bulkVars.digitsLen ?? 6}
                        onChange={(e) => setBulkVars((prev: any) => ({ ...prev, digitsLen: Number(e.target.value) || 6 }))}
                      />
                    </Field>
                    <Field label="随机组合（位数）">
                      <input
                        type="number"
                        min={1}
                        max={48}
                        className="input"
                        value={bulkVars.alnumLen ?? 8}
                        onChange={(e) => setBulkVars((prev: any) => ({ ...prev, alnumLen: Number(e.target.value) || 8 }))}
                      />
                    </Field>
                    <Field label="表情个数">
                      <input
                        type="number"
                        min={1}
                        max={10}
                        className="input"
                        value={bulkVars.emojiCount ?? 1}
                        onChange={(e) => setBulkVars((prev: any) => ({ ...prev, emojiCount: Number(e.target.value) || 1 }))}
                      />
                    </Field>
                  </div>
                  <p className="field-hint">
                    {'内容里的变量会按这里的位数生成随机值，每个接收人独立随机；{{日期}}/{{日期时间}} 取当天时间。'}
                  </p>
                  <button className="btn btn-primary" disabled={bulkBusy} onClick={() => void saveBulkVariables()}>
                    保存变量设置
                  </button>
                </div>
                <div className="settings-card">
                  <div className="card-head">
                    <div className="card-title"><strong>表情库</strong><span className="badge-soft">{(bulkVars.emojis ?? []).length}</span></div>
                  </div>
                  {(bulkVars.emojis ?? []).length > 0 && (
                    <div className="emoji-library">
                      {(bulkVars.emojis ?? []).map((em: string, index: number) => (
                        <button key={`${em}-${index}`} title="点击移除" onClick={() => removeBulkEmoji(index)}>
                          {em}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="feature-action-row">
                    <input
                      className="input"
                      value={bulkEmojiInput}
                      onChange={(e) => setBulkEmojiInput(e.target.value)}
                      placeholder="输入或粘贴 WhatsApp 表情"
                    />
                    <button className="btn-mini" onClick={addBulkEmoji}>
                      添加
                    </button>
                    <button className="btn-mini" onClick={() => setBulkEmojiPickerOpen(true)}>
                      从表情面板添加
                    </button>
                  </div>
                  <p className="field-hint">{'点表情即可移除；{{表情}} 会从库中随机挑选。'}</p>
                </div>
              </>
            )}

            {bulkView === 'send' && (
              <>
                <div className="settings-card">
                  <div className="card-head">
                    <div className="card-title">
                      <strong>发送设置</strong>
                      <span className="badge-soft">
                        已选 {bulkTargets.length + bulkContactTargets.length + (bulkCustomEnabled ? 1 : 0)} 组
                      </span>
                    </div>
                  </div>
                  <div className="bulk-var-grid">
                    <Field label="最小间隔（秒）">
                      <input
                        type="number"
                        min={1}
                        className="input"
                        value={bulkInterval[0]}
                        onChange={(e) => setBulkInterval(([, max]) => [Number(e.target.value) || 1, Math.max(max, Number(e.target.value) || 1)])}
                      />
                    </Field>
                    <Field label="最大间隔（秒）">
                      <input
                        type="number"
                        min={1}
                        className="input"
                        value={bulkInterval[1]}
                        onChange={(e) => setBulkInterval(([min]) => [min, Math.max(Number(e.target.value) || 1, min)])}
                      />
                    </Field>
                  </div>
                  <p className="field-hint">每条消息之间的等待时间在最小~最大之间随机；发送节奏越慢越安全。顺序：会话 → 通讯录联系人 → 自定义号码。</p>
                </div>
                <div className="settings-card">
                  <div className="card-head">
                    <div className="card-title">
                      <strong>通讯录联系人</strong>
                      <span className="badge-soft">{bulkContacts.length} 人 · 已选 {bulkContactTargets.length}</span>
                    </div>
                    <div className="row-actions">
                      <button className="btn-mini" onClick={selectAllBulkContacts} disabled={bulkContactVisible.length === 0}>
                        全选当前
                      </button>
                      <button className="btn-mini" onClick={clearBulkContacts} disabled={bulkContactTargets.length === 0}>
                        清空
                      </button>
                    </div>
                  </div>
                  <div className="feature-action-row">
                    <input
                      className="input"
                      value={bulkContactSearch}
                      onChange={(e) => setBulkContactSearch(e.target.value)}
                      placeholder="搜索通讯录好友 / 号码"
                    />
                    <span className="muted small">匹配 {bulkContactVisible.length}</span>
                  </div>
                  <div className="bulk-targets">
                    {bulkContactVisible.map((c) => {
                      const digits = String(c.waId ?? '').replace(/\D/g, '');
                      const inConversation = convCoveredDigits.has(digits);
                      return (
                        <label key={c.id || digits} className="bulk-target">
                          <input
                            type="checkbox"
                            checked={bulkContactTargets.includes(digits)}
                            onChange={(e) => toggleBulkContact(digits, e.target.checked)}
                          />
                          <Avatar name={c.name || '?'} size={26} src={c.avatar} />
                          <span>
                            {c.name || '未备注'}
                            <span className="muted small"> {formatPhone(digits)}</span>
                            {inConversation && <span className="mini-tag">已有会话</span>}
                          </span>
                        </label>
                      );
                    })}
                    {bulkContactVisible.length === 0 && (
                      <p className="muted center">通讯录为空，或没有匹配的好友（可先在「联系人」页刷新）</p>
                    )}
                  </div>
                  <p className="field-hint">
                    勾选的好友按号码依次发送；没有聊天记录的联系人发送前会先检查是否注册 WhatsApp（未注册记一条失败）；已被下方会话勾选覆盖的号码不会重复发送。
                  </p>
                </div>
                <div className="settings-card">
                  <div className="card-head">
                    <div className="card-title"><strong>自定义号码（可选）</strong></div>
                    <label className="bulk-content-check">
                      <input
                        type="checkbox"
                        checked={bulkCustomEnabled}
                        onChange={(e) => setBulkCustomEnabled(e.target.checked)}
                      />
                      <span className="badge-soft">{bulkCustomEnabled ? '启用' : '未启用'}</span>
                    </label>
                  </div>
                  <textarea
                    className="input textarea bulk-custom-numbers"
                    rows={6}
                    value={bulkCustomText}
                    onChange={(e) => setBulkCustomText(e.target.value)}
                    placeholder={'每行一个号码，例如：\n+8615206537767\n+8615553478959\n空行会自动忽略'}
                  />
                  <p className="field-hint">
                    每行一个号码，空行忽略；发送前检查是否注册 WhatsApp，未注册的记一条失败，不影响后面。
                  </p>
                </div>
                <div className="settings-card">
                  <div className="card-head">
                    <div className="card-title">
                      <strong>有聊天记录的会话</strong>
                      <span className="badge-soft">已选 {bulkTargets.length}</span>
                    </div>
                    <div className="row-actions">
                      <button className="btn-mini" onClick={selectAllBulk} disabled={bulkVisible.length === 0}>
                        全选
                      </button>
                      <button className="btn-mini" onClick={clearBulk} disabled={bulkTargets.length === 0}>
                        清空
                      </button>
                    </div>
                  </div>
                  <div className="feature-action-row">
                    <input
                      className="input"
                      value={bulkSearch}
                      onChange={(e) => setBulkSearch(e.target.value)}
                      placeholder="搜索联系人 / 号码"
                    />
                    <span className="muted small">
                      {bulkVisible.length} 个会话 / 已选 {selectedVisible}
                    </span>
                  </div>
                  <div className="bulk-targets">
                    {bulkVisible.map((conv) => (
                      <label key={conv.id} className="bulk-target">
                        <input
                          type="checkbox"
                          checked={bulkTargets.includes(conv.id)}
                          onChange={(e) => toggleBulk(conv.id, e.target.checked)}
                        />
                        <Avatar name={conv.contact?.name || '?'} size={26} src={conv.contact?.avatar} />
                        <span>{conv.contact?.name || conv.contact?.waId || conv.id}</span>
                      </label>
                    ))}
                    {bulkVisible.length === 0 && (
                      <p className="muted center">该账号还没有会话，或没有匹配的会话</p>
                    )}
                  </div>
                  {bulkActive && (
                    <div className="bulk-active-bar">
                      <div className="kv"><span>进行中</span><span>{bulkActive.done ?? 0}/{bulkActive.total}</span></div>
                      <div className="sync-bar"><i style={{ width: `${bulkActive.total ? Math.min(100, Math.round((((bulkActive.ok ?? 0) + (bulkActive.failed ?? 0)) / bulkActive.total) * 100)) : 0}%` }} /></div>
                      <button className="btn btn-ghost btn-block danger" disabled={bulkBusy} onClick={() => void stopBulkRun()}>
                        停止群发
                      </button>
                    </div>
                  )}
                  <p className="field-hint">发送账号：<strong>{accountName}</strong>；目标和群发记录都只属于这个账号。</p>
                  <button
                    className="btn btn-primary btn-block"
                    disabled={bulkTargets.length + bulkContactTargets.length + bulkCustomCount === 0 || bulkBusy || Boolean(bulkActive)}
                    onClick={() => void startBulkRun()}
                  >
                    {bulkActive
                      ? '已有任务进行中…'
                      : `开始群发（${bulkTargets.length + bulkContactTargets.length + bulkCustomCount} 人）`}
                  </button>
                </div>
              </>
            )}

            {bulkView === 'records' && (
              <>
                {bulkRecords.length === 0 && (
                  <div className="feature-empty">
                    <p>还没有发送记录</p>
                    <span className="muted">群发开始后，这里按次保存成功/失败明细。</span>
                  </div>
                )}
                {bulkRecords.map((r) => (
                  <button key={r.id} className="settings-card bulk-record-row" onClick={() => void openBulkRecord(r)}>
                    <div className="card-head">
                      <div className="card-title">
                        <strong>{new Date(Number(r.started_at)).toLocaleString('zh-CN', { hour12: false })}</strong>
                        <span className="badge-soft">
                          {r.status === 'running' ? '进行中' : r.status === 'done' ? '已完成' : r.status === 'stopped' ? '已停止' : '异常'}
                        </span>
                      </div>
                      <span className="badge-soft">{r.ok}/{r.failed}</span>
                    </div>
                    <div className="kv"><span>接收人数 / 间隔</span><span>{r.targets_total} 人 · {r.interval_min}-{r.interval_max} 秒</span></div>
                  </button>
                ))}
              </>
            )}

            {bulkView === 'log' && (
              <>
                {bulkActive && (
                  <div className="settings-card bulk-countdown-card">
                    <div className="card-head">
                      <div className="card-title">
                        <strong>实时进度</strong>
                        <span className="badge-soft">{bulkActive.ok ?? 0} 成功 / {bulkActive.failed ?? 0} 失败</span>
                      </div>
                      <span className="muted small">{bulkActive.done ?? 0}/{bulkActive.total}</span>
                    </div>
                    <div className="sync-bar">
                      <i style={{ width: `${bulkActive.total ? Math.min(100, Math.round((((bulkActive.ok ?? 0) + (bulkActive.failed ?? 0)) / bulkActive.total) * 100)) : 0}%` }} />
                    </div>
                    {countdownLeft && (
                      <div className="bulk-countdown">
                        <span className="bulk-countdown-time">{countdownLeft}</span>
                        <span className="bulk-countdown-next">
                          即将发送给 <strong>{bulkCountdown.nextName || bulkCountdown.nextChat}</strong>
                          {bulkCountdown.nextText ? `：${bulkCountdown.nextText.slice(0, 50)}${bulkCountdown.nextText.length > 50 ? '…' : ''}` : ''}
                        </span>
                      </div>
                    )}
                    <button className="btn btn-ghost btn-block danger" disabled={bulkBusy} onClick={() => void stopBulkRun()}>
                      停止群发
                    </button>
                  </div>
                )}
                <div className="bulk-log">
                  {bulkLog
                    .slice()
                    .reverse()
                    .map((line, index) => (
                      <div key={`${line.at}-${index}`} className={`bulk-log-line ${line.level}`}>
                        <span className="bulk-log-time">{new Date(line.at).toLocaleTimeString('zh-CN', { hour12: false })}</span>
                        <span>{line.text}</span>
                      </div>
                    ))}
                  {bulkLog.length === 0 && (
                    <p className="muted center">暂无日志。开始群发后，这里会实时显示间隔倒计时、即将发送的号码与内容、成功/失败。</p>
                  )}
                </div>
              </>
            )}
          </>
        )}

        {tab === 'profile' && (
          <>
            <div className="feature-grid two">
              <div className="settings-card wa-own-profile">
                {/* WhatsApp「个人资料」页式：居中大头像（点按更换）+ 昵称/签名表单 */}
                <div className="wa-own-profile-hero">
                  <button
                    type="button"
                    className="wa-own-avatar"
                    onClick={() => avatarRef.current?.click()}
                    aria-label="更换头像"
                    title="更换头像"
                  >
                    <Avatar name={profile.name || accounts.find((a) => a.id === accountId)?.name || '我'} size={120} />
                    <span className="wa-own-avatar-badge" aria-hidden="true">📷</span>
                  </button>
                  <div className="wa-own-profile-name">{profile.name || accounts.find((a) => a.id === accountId)?.name || '我'}</div>
                  <div className="wa-own-profile-hint">点头像更换照片</div>
                  <div className="feature-action-row wa-own-profile-actions">
                    <button className="btn-mini" onClick={() => avatarRef.current?.click()}>
                      上传头像
                    </button>
                    <button className="btn-mini danger" onClick={() => void removeAvatar()}>
                      删除头像
                    </button>
                    <input ref={avatarRef} type="file" accept="image/*" hidden onChange={uploadAvatar} />
                  </div>
                </div>
                <Field label={`昵称（${profile.name.length}/25）`}>
                  <input
                    className="input"
                    maxLength={25}
                    value={profile.name}
                    onChange={(e) => setProfile({ ...profile, name: e.target.value })}
                  />
                </Field>
                <Field label={`个性签名（${profile.status.length}/139）`}>
                  <textarea
                    className="input textarea"
                    rows={3}
                    maxLength={139}
                    value={profile.status}
                    onChange={(e) => setProfile({ ...profile, status: e.target.value })}
                  />
                </Field>
                <button className="btn btn-primary btn-block" disabled={profileSaving} onClick={() => void saveProfile()}>
                  {profileSaving ? '保存中…' : '保存资料'}
                </button>
                <p className="field-hint">昵称和签名将同步到你的 WhatsApp 账号，所有联系人可见。</p>
              </div>

              <div className="settings-card">
                <div className="card-head">
                  <div className="card-title"><strong>在线状态与通话</strong></div>
                </div>
                <div className="kv">
                  <span>对好友显示在线</span>
                  <button
                    type="button"
                    className={`switch ${presenceOn ? 'on' : ''}`}
                    role="switch"
                    aria-checked={presenceOn}
                    aria-label="对好友显示在线"
                    onClick={() => void togglePresence()}
                  >
                    <span />
                  </button>
                </div>
                <p className="field-hint">关闭后账号在 WhatsApp 上显示为离线，但仍可正常收发消息。</p>
                <div className="feature-action-row">
                  <button className="btn-mini" onClick={() => void makeCallLink('audio')}>
                    生成语音通话链接
                  </button>
                  <button className="btn-mini" onClick={() => void makeCallLink('video')}>
                    生成视频通话链接
                  </button>
                </div>
                {callLink && (
                  <>
                    <div className="feature-action-row">
                      <input className="input" readOnly value={callLink} />
                      <button className="btn-mini" onClick={() => void copyCallLink()}>
                        复制
                      </button>
                      <button className="btn-mini" onClick={() => window.open(callLink, '_blank', 'noopener,noreferrer')}>
                        打开
                      </button>
                    </div>
                    <p className="field-hint">
                      请先用你自己的手机或 WhatsApp 客户端打开上面的链接加入通话，再把同一链接发给对方；双方都加入后才能通话。
                    </p>
                  </>
                )}
                <p className="field-hint">
                  仅生成 WhatsApp 通话链接：客服台不能加入、接听或发起语音/视频通话，需要你用手机或 WhatsApp 客户端打开同一链接加入。对方加入链接时 OpenWA 不会通知客服台。
                </p>
                <p className="field-hint">
                  有人直接拨打此 WhatsApp 号码时客服台会弹来电提示（Baileys 引擎；WhatsApp Web 引擎不保证），但接听仍需在手机上完成。
                </p>
              </div>
            </div>
          </>
        )}
      </div>

      <Sheet open={!!channelView} title={channelView?.name ?? '频道'} onClose={() => setChannelView(null)} tall>
        <div className="tpl-list">
          {channelView?.messages.map((message) => (
            <div className="tpl-item" key={message.id || message.messageId}>
              <div className="tpl-item-head">
                <strong>{message.senderName || message.author || ''}</strong>
                <span className="mini-tag">{typeLabel(message.type)}</span>
              </div>
              <p>{message.body || message.text || message.caption || ''}</p>
            </div>
          ))}
          {channelView?.messages.length === 0 && <p className="muted">暂无消息</p>}
        </div>
      </Sheet>

      <Sheet
        open={!!assignLabel}
        title={`分配「${assignLabel?.name ?? ''}」`}
        onClose={() => {
          setAssignLabel(null);
          void load({ force: true });
        }}
        tall
      >
        <div className="form">
          <input
            className="input"
            value={labelSearch}
            onChange={(e) => setLabelSearch(e.target.value)}
            placeholder="搜索会话"
          />
          {assignBusy ? (
            <p className="muted">加载中…</p>
          ) : (
            <div className="bulk-targets assign-list">
              {labelChats.map((conv) => (
                <label key={conv.id} className="bulk-target">
                  <input
                    type="checkbox"
                    checked={assigned.has(conv.id)}
                    onChange={(e) => void toggleAssigned(conv, e.target.checked)}
                  />
                  <Avatar name={conv.contact?.name || '?'} size={26} src={conv.contact?.avatar} />
                  <span>{conv.contact?.name || conv.contact?.waId || conv.id}</span>
                </label>
              ))}
              {labelChats.length === 0 && <p className="muted center">没有匹配的会话</p>}
            </div>
          )}
        </div>
      </Sheet>

      <Sheet
        open={!!bulkRecordDetail}
        title={'群发记录详情'}
        onClose={() => setBulkRecordDetail(null)}
        tall
      >
        {bulkRecordDetail && (
          <div className="bulk-record-detail">
            <div className="kv"><span>开始时间</span><span>{new Date(Number(bulkRecordDetail.record.started_at)).toLocaleString('zh-CN', { hour12: false })}</span></div>
            <div className="kv"><span>结束时间</span><span>{bulkRecordDetail.record.finished_at ? new Date(Number(bulkRecordDetail.record.finished_at)).toLocaleString('zh-CN', { hour12: false }) : '—'}</span></div>
            <div className="kv"><span>状态</span><span>{bulkRecordDetail.record.status === 'running' ? '进行中' : bulkRecordDetail.record.status === 'done' ? '已完成' : bulkRecordDetail.record.status === 'stopped' ? '已停止' : '异常'}</span></div>
            <div className="kv"><span>成功 / 失败</span><span>{bulkRecordDetail.record.ok} / {bulkRecordDetail.record.failed}</span></div>
            <div className="kv"><span>间隔</span><span>{bulkRecordDetail.record.interval_min}-{bulkRecordDetail.record.interval_max} 秒</span></div>
            {Array.isArray(bulkRecordDetail.record.contents) || typeof bulkRecordDetail.record.contents === 'string'
              ? (() => {
                  let contents: any[] = [];
                  try {
                    const parsed = typeof bulkRecordDetail.record.contents === 'string'
                      ? JSON.parse(bulkRecordDetail.record.contents)
                      : bulkRecordDetail.record.contents;
                    contents = Array.isArray(parsed) ? parsed : [];
                  } catch {
                    contents = [];
                  }
                  if (contents.length === 0) return null;
                  return (
                    <>
                      <h4 className="tpl-cat">本次发送的内容</h4>
                      {contents.map((c: any, index: number) => (
                        <div key={index} className="tpl-card">
                          <strong>#{index + 1}{c.mediaName ? `（附媒体：${c.mediaName}）` : ''}</strong>
                          <p>{c.body}</p>
                        </div>
                      ))}
                    </>
                  );
                })()
              : null}
            <h4 className="tpl-cat">发送明细（{bulkRecordDetail.items.length}）</h4>
            {bulkRecordDetail.items.map((item: any) => (
              <div key={item.id} className={`tpl-card bulk-record-item ${item.status === 'ok' ? '' : 'failed'}`}>
                <div className="tpl-item-head">
                  <strong>
                    {item.contact_name || '联系人'}
                    <span className="muted"> {formatPhone(item.wa_chat_id)}</span>
                  </strong>
                  <span className={`badge-soft ${item.status === 'ok' ? 'ok' : 'danger-soft'}`}>
                    {item.status === 'ok' ? '✓ 成功' : `✗ 失败：${item.error ?? ''}`}
                  </span>
                </div>
                {item.text_sent && <p>{item.text_sent}</p>}
                {item.has_media ? <p className="muted small">🧷 附带媒体</p> : null}
                <p className="muted small">
                  {new Date(Number(item.sent_at)).toLocaleString('zh-CN', { hour12: false })}
                  {' · 间隔 '}
                  {Number(item.wait) > 0 ? `${item.wait} 秒` : '—'}
                </p>
              </div>
            ))}
          </div>
        )}
      </Sheet>

      <Sheet
        open={bulkEmojiPickerOpen}
        title={'选择表情（可多选）'}
        onClose={() => {
          // 关面板时如果还有未添加的选中表情，自动入库（手机上按钮可能被键盘/滚动挡住）
          if (bulkEmojiPicked.size > 0) addPickedEmojis();
          else setBulkEmojiPickerOpen(false);
        }}
        tall
      >
        <div className="emoji-pick-sheet">
          <div className="emoji-tabs">
            {emojiCatalogData.map((cat) => (
              <button
                key={cat.id}
                className={bulkEmojiCat === cat.id ? 'on' : ''}
                title={cat.name}
                onClick={() => setBulkEmojiCat(cat.id)}
              >
                {cat.icon}
              </button>
            ))}
          </div>
          <input
            className="input"
            value={bulkEmojiSearch}
            onChange={(e) => setBulkEmojiSearch(e.target.value)}
            placeholder={'搜索或粘贴表情'}
          />
          <div className="emoji-library big">
            {bulkEmojiChoices.map((em, index) => (
              <button
                key={`${em}-${index}`}
                className={bulkEmojiPicked.has(em) ? 'on' : ''}
                onClick={() => toggleBulkEmojiPick(em)}
              >
                {em}
              </button>
            ))}
          </div>
          <div className="bulk-emoji-footer">
            <span className="muted small">已选 {bulkEmojiPicked.size} 个</span>
            <button className="btn btn-primary" disabled={bulkEmojiPicked.size === 0} onClick={addPickedEmojis}>
              添加到表情库
            </button>
          </div>
        </div>
      </Sheet>

      {/* WhatsApp 式动态查看器：顶部进度段 + 头部信息 + 媒体/文字 + 左右点击切换 */}
      {story && storyItem && createPortal(
        <div className="story-viewer" role="dialog" aria-modal="true">
          <div className="story-progress">
            {story.items.map((item, i) => (
              <i key={item.id || i} className={i < story.index ? 'done' : i === story.index ? 'on' : ''} />
            ))}
          </div>
          <div className="story-head">
            <button className="story-close" onClick={() => setStory(null)} aria-label="关闭">
              ✕
            </button>
            <Avatar name={storyItem.contactName} size={32} src={storyItem.contactAvatar} />
            <span className="story-name">{storyItem.contactName}</span>
            <span className="story-time">{statusTime(storyItem.timestamp)}</span>
          </div>
          <div className="story-stage">
            {storyItem.kind === 'image' && !storyMediaError && (
              <img src={statusMediaUrl(storyItem)} alt="动态图片" onError={() => setStoryMediaError(true)} />
            )}
            {storyItem.kind === 'video' && !storyMediaError && (
              <video
                src={statusMediaUrl(storyItem)}
                autoPlay
                playsInline
                controls={false}
                onEnded={() =>
                  setStory((prev) =>
                    prev ? (prev.index + 1 < prev.items.length ? { ...prev, index: prev.index + 1 } : null) : null,
                  )
                }
                onError={() => setStoryMediaError(true)}
              />
            )}
            {storyItem.kind === 'voice' && (
              <audio
                src={statusMediaUrl(storyItem)}
                autoPlay
                controls
                onEnded={() =>
                  setStory((prev) =>
                    prev ? (prev.index + 1 < prev.items.length ? { ...prev, index: prev.index + 1 } : null) : null,
                  )
                }
                onError={() => setStoryMediaError(true)}
              />
            )}
            {storyItem.kind === 'text' && <div className="story-text">{storyItem.text || '（无内容）'}</div>}
            {storyMediaError && storyItem.kind !== 'text' && (
              <div className="story-text">{storyItem.caption || storyItem.text || '该动态的媒体暂时无法加载'}</div>
            )}
            <button className="story-zone left" onClick={() => setStory((prev) => (prev && prev.index > 0 ? { ...prev, index: prev.index - 1 } : prev))} aria-label="上一条" />
            <button
              className="story-zone right"
              onClick={() =>
                setStory((prev) => (prev ? (prev.index + 1 < prev.items.length ? { ...prev, index: prev.index + 1 } : null) : null))
              }
              aria-label="下一条"
            />
          </div>
          {(storyItem.caption || storyItem.text) && storyItem.kind !== 'text' && (
            <div className="story-caption">{storyItem.caption || storyItem.text}</div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
