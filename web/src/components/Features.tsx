import { useEffect, useMemo, useRef, useState } from 'react';
import { del, get, getApiBase, getToken, post, put } from '../api';
import type { Account, Conversation } from '../types';
import { Avatar, Field, Sheet } from './ui';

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

/** One tab's fetched data, kept so re-opening a tab paints instantly. */
interface FeatureData {
  statuses?: any[];
  channels?: any[];
  catalog?: { info: any; products: any[] };
  labels?: any[];
  profile?: { name: string; status: string };
}
const FEATURE_TTL = 60_000;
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

export function Features({ accounts, conversations, activeAccount, onAccountChange, onClose, onToast, registerBack }: Props) {
  const openwa = accounts.filter((a) => a.provider === 'openwa');
  const accountId = openwa.find((a) => a.id === activeAccount)?.id ?? openwa[0]?.id ?? '';
  const accountConversations = conversations.filter((c) => c.accountId === accountId);
  const accountName = openwa.find((a) => a.id === accountId)?.name ?? '';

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

  const [tab, setTab] = useState<Tab>('status');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);

  // status
  const [statuses, setStatuses] = useState<any[]>([]);
  const [statusText, setStatusText] = useState('');
  const [statusKind, setStatusKind] = useState<'image' | 'video' | 'voice'>('image');
  const statusFileRef = useRef<HTMLInputElement>(null);

  // channels
  const [channels, setChannels] = useState<any[]>([]);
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

  // bulk
  const [bulkText, setBulkText] = useState('');
  const [bulkTargets, setBulkTargets] = useState<string[]>([]);
  const [bulkSearch, setBulkSearch] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkProgress, setBulkProgress] = useState('');
  const [bulkResult, setBulkResult] = useState<any>(null);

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

  function applyData(current: Tab, data: FeatureData) {
    if (current === 'status' && data.statuses) setStatuses(data.statuses);
    else if (current === 'channels' && data.channels) setChannels(data.channels);
    else if (current === 'catalog' && data.catalog) {
      setCatalog(data.catalog.info);
      setProducts(data.catalog.products);
    } else if (current === 'labels' && data.labels) setLabels(data.labels);
    else if (current === 'profile' && data.profile) setProfile(data.profile);
  }

  async function load(opts: { force?: boolean; background?: boolean } = {}) {
    if (!accountId) return;
    const { force = false, background = false } = opts;
    const key = cacheKey;
    if (!force) {
      const cached = featureCache.get(key);
      if (cached) {
        applyData(tab, cached.data);
        if (Date.now() - cached.at < FEATURE_TTL) return;
      }
    }
    if (!background) setLoading(true);
    try {
      const data: FeatureData = {};
      if (tab === 'status') {
        const list = await get<any[]>(`/status?accountId=${encodeURIComponent(accountId)}`);
        data.statuses = (Array.isArray(list) ? list : [])
          .slice()
          .sort((a, b) => tsMs(b.timestamp) - tsMs(a.timestamp));
      } else if (tab === 'channels') {
        const list = await get<any[]>(`/channels?accountId=${encodeURIComponent(accountId)}`);
        data.channels = Array.isArray(list) ? list : [];
      } else if (tab === 'catalog') {
        const [info, list] = await Promise.all([
          get<any>(`/catalog?accountId=${encodeURIComponent(accountId)}`),
          get<any[]>(`/catalog/products?accountId=${encodeURIComponent(accountId)}`),
        ]);
        data.catalog = { info, products: Array.isArray(list) ? list : [] };
      } else if (tab === 'labels') {
        const list = await get<any[]>(`/local-labels?accountId=${encodeURIComponent(accountId)}`);
        data.labels = Array.isArray(list) ? list : [];
      } else if (tab === 'profile') {
        const stored = await get<{ name: string; status: string }>(
          `/profile?accountId=${encodeURIComponent(accountId)}`,
        );
        data.profile = { name: stored?.name ?? '', status: stored?.status ?? '' };
      }
      featureCache.set(key, { at: Date.now(), data });
      applyData(tab, data);
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      if (!background) setLoading(false);
    }
  }

  useEffect(() => {
    const cached = featureCache.get(cacheKey);
    if (cached) {
      // Paint the cached copy immediately; refresh behind it when stale.
      applyData(tab, cached.data);
      if (Date.now() - cached.at < FEATURE_TTL) return;
      void load({ background: true });
      return;
    }
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, accountId]);

  useEffect(() => {
    setBulkTargets([]);
    setBulkSearch('');
    setBulkResult(null);
    setBulkProgress('');
    setTargetConversation('');
    setAssignLabel(null);
    setLabelForm({ id: '', name: '', color: 0 });
  }, [accountId]);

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

  // 换标签页/账号时关闭查看器，避免盖在别的页签上。
  useEffect(() => {
    setStory(null);
  }, [tab, accountId]);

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

  async function sendStatus() {
    if (!statusText.trim() || !accountId) return;
    setBusy(true);
    try {
      await post('/status/text', { accountId, text: statusText });
      setStatusText('');
      onToast('ok', '动态已发布');
      await load({ force: true });
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setBusy(false);
    }
  }

  async function sendStatusFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !accountId) return;
    if (file.size > 25 * 1024 * 1024) return onToast('err', '文件不能超过 25MB');
    setBusy(true);
    try {
      const base64 = await readBase64(file);
      await post('/status/media', {
        accountId,
        kind: statusKind,
        base64,
        mimetype: file.type || 'application/octet-stream',
      });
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
    )}&token=${encodeURIComponent(getToken())}`;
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
    try {
      await post('/channels/subscribe', { accountId, inviteCode });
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
    setBulkResult(null);
    setBulkProgress('');
  }

  async function sendBulk() {
    const targets = bulkTargets.filter((id) => accountConversations.some((c) => c.id === id));
    if (targets.length === 0 || !bulkText.trim()) {
      onToast('err', '请选择接收人并填写内容');
      return;
    }
    const confirmed = window.confirm(
      `即将向 ${targets.length} 个联系人发送同一条消息。\n\n` +
        '群发是 WhatsApp 风控重点，非官方接口下可能导致号码被限制。\n' +
        '建议只发给最近主动联系过你、且明确同意的客户。\n\n确定继续？',
    );
    if (!confirmed) return;
    setBulkBusy(true);
    setBulkResult(null);
    try {
      const messages = targets.map((id) => {
        const conv = conversations.find((c) => c.id === id);
        return { chatId: chatIdOf(conv, id), text: bulkText };
      });
      let res: any = null;
      const chunks = Math.ceil(messages.length / 100);
      for (let i = 0; i < messages.length; i += 100) {
        const index = Math.floor(i / 100) + 1;
        setBulkProgress(`正在提交第 ${index}/${chunks} 批…`);
        res = await post<any>('/messages/bulk', { accountId, messages: messages.slice(i, i + 100) });
        if (i + 100 < messages.length) {
          setBulkProgress(`第 ${index}/${chunks} 批已提交，等待 15 秒继续…`);
          await new Promise((resolve) => setTimeout(resolve, 15_000));
        }
      }
      setBulkResult(res);
      setBulkProgress('');
      onToast('ok', `已提交 ${messages.length} 个接收人的群发任务`);
      if (res?.batchId) {
        const batchId = res.batchId;
        setTimeout(() => {
          void get<any>(
            `/messages/bulk/${encodeURIComponent(batchId)}?accountId=${encodeURIComponent(accountId)}`,
          )
            .then((status) => setBulkResult((prev: any) => ({ ...(prev ?? {}), ...status })))
            .catch(() => {});
        }, 2500);
      }
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setBulkBusy(false);
      setBulkProgress('');
    }
  }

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
    await navigator.clipboard.writeText(callLink).catch(() => {});
    onToast('ok', '链接已复制');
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
                value={statusText}
                onChange={(e) => setStatusText(e.target.value)}
                placeholder="分享一条动态…"
              />
              <div className="feature-action-row">
                <button
                  className="btn btn-primary"
                  disabled={!statusText.trim() || busy}
                  onClick={() => void sendStatus()}
                >
                  发布文字动态
                </button>
                <span className="muted small">或发布媒体：</span>
                <div className="segmented">
                  {(['image', 'video', 'voice'] as const).map((kind) => (
                    <button
                      key={kind}
                      className={statusKind === kind ? 'on' : ''}
                      onClick={() => setStatusKind(kind)}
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
                <input ref={statusFileRef} type="file" hidden onChange={sendStatusFile} />
              </div>
            </div>

            {/* WhatsApp 式动态：我的动态 + 最近更新，点开进入全屏查看器 */}
            {myStatuses.length > 0 && (
              <button className="status-row" onClick={() => setStory({ key: 'me', items: myStatuses, index: 0 })}>
                <Avatar name="我" size={46} src={myStatuses[myStatuses.length - 1]?.contactAvatar} />
                <span className="status-row-main">
                  <strong>我的动态</strong>
                  <span className="muted small">{statusTime(myStatuses[myStatuses.length - 1]?.timestamp)}</span>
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
            {!loading && statuses.length === 0 && (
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
            {channels.map((channel) => (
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
            {!loading && channels.length === 0 && (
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
                <span className="muted">商品目录需要 WhatsApp Business 账号；当前账号或引擎可能不支持。</span>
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
            <div className="settings-card">
              <div className="card-head">
                <div className="card-title">
                  <strong>群发消息</strong>
                  <span className="badge-soft">已选 {bulkTargets.length}</span>
                </div>
                <div className="row-actions">
                  <button className="btn-mini" onClick={selectAllBulk} disabled={bulkVisible.length === 0}>
                    全选当前
                  </button>
                  <button className="btn-mini" onClick={clearBulk} disabled={bulkTargets.length === 0}>
                    清空
                  </button>
                </div>
              </div>
              <textarea
                className="input textarea"
                rows={4}
                value={bulkText}
                onChange={(e) => setBulkText(e.target.value)}
                placeholder="要发送给多个联系人的内容…"
              />
              <div className="feature-action-row">
                <input
                  className="input"
                  value={bulkSearch}
                  onChange={(e) => setBulkSearch(e.target.value)}
                  placeholder="搜索联系人 / 号码"
                />
                <span className="muted small">
                  显示 {bulkVisible.length} 个会话，已选 {selectedVisible} 个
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
              {bulkProgress && <p className="muted small">{bulkProgress}</p>}
              <button
                className="btn btn-primary btn-block"
                disabled={bulkTargets.length === 0 || !bulkText.trim() || bulkBusy}
                onClick={() => void sendBulk()}
              >
                {bulkBusy ? '提交中…' : `发送给 ${bulkTargets.length} 个联系人`}
              </button>
              {bulkResult && (
                <div className="bulk-result">
                  <div className="kv"><span>批次</span><code>{bulkResult.batchId || '—'}</code></div>
                  <div className="kv"><span>状态</span><span>{bulkResult.status || '已提交'}</span></div>
                  {'totalMessages' in bulkResult && (
                    <div className="kv"><span>总数</span><span>{bulkResult.totalMessages}</span></div>
                  )}
                  {'completed' in bulkResult && (
                    <div className="kv"><span>已完成</span><span>{bulkResult.completed}</span></div>
                  )}
                  {'failed' in bulkResult && (
                    <div className="kv"><span>失败</span><span>{bulkResult.failed}</span></div>
                  )}
                </div>
              )}
            </div>
          </>
        )}

        {tab === 'profile' && (
          <>
            <div className="feature-grid two">
              <div className="settings-card">
                <div className="card-head">
                  <div className="card-title"><strong>我的资料</strong></div>
                </div>
                <div className="feature-action-row">
                  <button className="btn-mini" onClick={() => avatarRef.current?.click()}>
                    上传头像
                  </button>
                  <button className="btn-mini danger" onClick={() => void removeAvatar()}>
                    删除头像
                  </button>
                  <input ref={avatarRef} type="file" accept="image/*" hidden onChange={uploadAvatar} />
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
                    语音通话链接
                  </button>
                  <button className="btn-mini" onClick={() => void makeCallLink('video')}>
                    视频通话链接
                  </button>
                </div>
                {callLink && (
                  <div className="feature-action-row">
                    <input className="input" readOnly value={callLink} />
                    <button className="btn-mini" onClick={() => void copyCallLink()}>
                      复制
                    </button>
                  </div>
                )}
                <p className="field-hint">把链接发给客户，对方点击即可加入通话。</p>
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

      {/* WhatsApp 式动态查看器：顶部进度段 + 头部信息 + 媒体/文字 + 左右点击切换 */}
      {story && storyItem && (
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
            {storyItem.kind === 'image' && <img src={statusMediaUrl(storyItem)} alt="动态图片" />}
            {storyItem.kind === 'video' && (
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
              />
            )}
            {storyItem.kind === 'voice' && <audio src={statusMediaUrl(storyItem)} autoPlay controls />}
            {storyItem.kind === 'text' && <div className="story-text">{storyItem.text || '（无内容）'}</div>}
            <button className="story-zone left" onClick={() => setStory((prev) => (prev && prev.index > 0 ? { ...prev, index: prev.index - 1 } : prev))} aria-label="上一条" />
            <button
              className="story-zone right"
              onClick={() =>
                setStory((prev) => (prev ? (prev.index + 1 < prev.items.length ? { ...prev, index: prev.index + 1 } : null) : null))
              }
              aria-label="下一条"
            />
          </div>
          {storyItem.caption && storyItem.kind !== 'text' && (
            <div className="story-caption">{storyItem.caption}</div>
          )}
        </div>
      )}
    </div>
  );
}
