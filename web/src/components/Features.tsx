import { useEffect, useRef, useState } from 'react';
import { del, get, getApiBase, getToken, post, put } from '../api';
import type { Account, Conversation } from '../types';
import { Field, Sheet } from './ui';

interface Props {
  accounts: Account[];
  conversations: Conversation[];
  activeAccount: string;
  onToast: (kind: 'ok' | 'err', text: string) => void;
}

type Tab = 'status' | 'channels' | 'catalog' | 'labels' | 'bulk' | 'profile';

export function Features({ accounts, conversations, activeAccount, onToast }: Props) {
  const openwa = accounts.filter((a) => a.provider === 'openwa');
  // Feature pages talk to OpenWA endpoints: never pass a Cloud/Mock account id.
  const accountId = openwa.find((a) => a.id === activeAccount)?.id ?? openwa[0]?.id ?? '';
  // Only conversations of the selected account can be reached by these endpoints.
  const accountConversations = conversations.filter((c) => c.accountId === accountId);
  /** OpenWA wants `localpart@host`, not a bare number. */
  const chatIdOf = (conv: Conversation | undefined, fallback: string): string => {
    const raw = String(conv?.contact?.waId ?? '').trim();
    if (!raw) return fallback;
    // Keep an existing JID suffix (c.us / g.us / lid); otherwise add the right one.
    if (raw.includes('@')) return raw;
    if (!conv?.isGroup) {
      // Contacts known only by their LID must be addressed as `<lid>@lid`;
      // sending to `<lid>@c.us` silently fails.
      const lid = String(conv?.contact?.lid ?? '').trim();
      if (lid && lid === raw) return `${raw}@lid`;
    }
    return `${raw}@${conv?.isGroup ? 'g.us' : 'c.us'}`;
  };
  const [tab, setTab] = useState<Tab>('status');
  const [statuses, setStatuses] = useState<any[]>([]);
  const [channels, setChannels] = useState<any[]>([]);
  const [products, setProducts] = useState<any[]>([]);
  const [catalog, setCatalog] = useState<any>(null);
  const [statusText, setStatusText] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [channelView, setChannelView] = useState<{ name: string; messages: any[] } | null>(null);
  const [profile, setProfile] = useState({ name: '', status: '' });
  const [callLink, setCallLink] = useState('');
  const [busy, setBusy] = useState(false);
  const statusFileRef = useRef<HTMLInputElement>(null);
  const [statusKind, setStatusKind] = useState<'image' | 'video' | 'voice'>('image');
  const [channelForm, setChannelForm] = useState({ name: '', description: '' });
  const [targetConversation, setTargetConversation] = useState('');
  const [labels, setLabels] = useState<any[]>([]);
  const [labelForm, setLabelForm] = useState({ id: '', name: '', color: 0 });
  const [bulkText, setBulkText] = useState('');
  const [bulkTargets, setBulkTargets] = useState<string[]>([]);
  const [bulkResult, setBulkResult] = useState<any>(null);
  const [presenceOn, setPresenceOn] = useState(true);
  const avatarRef = useRef<HTMLInputElement>(null);

  async function load() {
    if (!accountId) return;
    setBusy(true);
    try {
      if (tab === 'status') setStatuses(await get<any[]>(`/status?accountId=${encodeURIComponent(accountId)}`));
      if (tab === 'channels') setChannels(await get<any[]>(`/channels?accountId=${encodeURIComponent(accountId)}`));
      if (tab === 'catalog') {
        const [info, list] = await Promise.all([
          get<any>(`/catalog?accountId=${encodeURIComponent(accountId)}`),
          get<any[]>(`/catalog/products?accountId=${encodeURIComponent(accountId)}`),
        ]);
        setCatalog(info);
        setProducts(list);
      }
      if (tab === 'labels') {
        const data = await get<any[]>(`/labels?accountId=${encodeURIComponent(accountId)}`);
        setLabels(Array.isArray(data) ? data : []);
      }
      if (tab === 'profile') {
        const stored = await get<{ name: string; status: string }>(`/profile?accountId=${encodeURIComponent(accountId)}`);
        setProfile({ name: stored?.name ?? '', status: stored?.status ?? '' });
      }
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setBusy(false);
    }
  }

  async function createChannel() {
    if (!channelForm.name.trim()) return;
    try {
      await post('/channels', { accountId, ...channelForm });
      setChannelForm({ name: '', description: '' });
      onToast('ok', '频道已创建');
      await load();
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function removeChannel(channel: any) {
    if (!window.confirm(`删除频道「${channel.name}」？`)) return;
    try {
      await del(`/channels/${encodeURIComponent(channel.id)}?accountId=${encodeURIComponent(accountId)}`);
      onToast('ok', '频道已删除');
      await load();
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function muteChannel(channel: any) {
    const muted = Boolean(channel?.muted);
    try {
      await post(`/channels/${encodeURIComponent(channel.id)}/mute`, { accountId, mute: !muted });
      onToast('ok', muted ? '已取消静音' : '已静音频道');
      await load();
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function deleteStatus(status: any) {
    if (!window.confirm('删除这条动态？')) return;
    try {
      await del(`/status/${encodeURIComponent(status.id)}?accountId=${encodeURIComponent(accountId)}`);
      onToast('ok', '动态已删除');
      await load();
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function sendProduct(product: any) {
    if (!targetConversation) {
      onToast('err', '请先选择发送到哪个会话');
      return;
    }
    try {
      await post(`/conversations/${targetConversation}/product`, { productId: product.id });
      onToast('ok', '商品已发送');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function saveLabel() {
    if (!labelForm.id.trim() || !labelForm.name.trim()) {
      onToast('err', '请填写标签 ID 和名称');
      return;
    }
    try {
      await put(`/labels/${encodeURIComponent(labelForm.id.trim())}`, {
        accountId,
        name: labelForm.name.trim(),
        color: labelForm.color,
      });
      setLabelForm({ id: '', name: '', color: 0 });
      onToast('ok', '标签已保存');
      await load();
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function removeLabel(label: any) {
    if (!window.confirm(`删除标签「${label.name}」？`)) return;
    try {
      await del(`/labels/${encodeURIComponent(label.id)}?accountId=${encodeURIComponent(accountId)}`);
      onToast('ok', '标签已删除');
      await load();
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function sendBulk() {
    // Ignore selections left over from another account.
    const targets = bulkTargets.filter((id) => accountConversations.some((c) => c.id === id));
    if (targets.length === 0 || !bulkText.trim()) {
      onToast('err', '请选择接收人并填写内容');
      return;
    }
    // Cold-blasting a list is the single fastest way to get a number restricted,
    // so make the operator confirm and pace the batches instead of firing them
    // back to back.
    const confirmed = window.confirm(
      `即将向 ${targets.length} 个联系人发送同一条消息。\n\n` +
        '群发是 WhatsApp 风控重点，非官方接口下可能导致号码被限制。\n' +
        '建议只发给最近主动联系过你、且明确同意的客户。\n\n确定继续？',
    );
    if (!confirmed) return;
    try {
      const messages = targets.map((id) => {
        const conv = conversations.find((c) => c.id === id);
        return { chatId: chatIdOf(conv, id), text: bulkText };
      });
      // The server caps each send-bulk request at 100 recipients; chunk so a
      // larger selection is not rejected as a whole, and leave a gap between
      // batches (the gateway also paces inside a batch).
      let res: any = null;
      const chunks = Math.ceil(messages.length / 100);
      for (let i = 0; i < messages.length; i += 100) {
        res = await post<any>('/messages/bulk', { accountId, messages: messages.slice(i, i + 100) });
        const isLast = i + 100 >= messages.length;
        if (!isLast) {
          onToast('ok', `已提交 ${Math.floor(i / 100) + 1}/${chunks} 批，等待 15 秒后继续…`);
          await new Promise((resolve) => setTimeout(resolve, 15_000));
        }
      }
      setBulkResult(res);
      onToast('ok', `已提交 ${messages.length} 个接收人的群发任务`);
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function uploadAvatar(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) return onToast('err', '请选择图片');
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        await put('/profile/picture', {
          accountId,
          base64: String(reader.result).split(',')[1],
          mimetype: file.type,
        });
        onToast('ok', '头像已更新');
      } catch (e: any) {
        onToast('err', e.message);
      }
    };
    reader.readAsDataURL(file);
  }

  async function removeAvatar() {
    try {
      await del(`/profile/picture?accountId=${encodeURIComponent(accountId)}`);
      onToast('ok', '头像已删除');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function togglePresence() {
    try {
      await put('/presence', { accountId, available: !presenceOn });
      setPresenceOn((v) => !v);
      onToast('ok', '在线状态已更新');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, accountId]);

  async function sendStatus() {
    if (!statusText.trim() || !accountId) return;
    try {
      await post('/status/text', { accountId, text: statusText });
      setStatusText('');
      onToast('ok', '动态已发布');
      setTab('status');
      await load();
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function sendStatusFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !accountId) return;
    if (file.size > 25 * 1024 * 1024) return onToast('err', '文件不能超过 25MB');
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        await post('/status/media', {
          accountId,
          kind: statusKind,
          base64: String(reader.result).split(',')[1],
          mimetype: file.type || 'application/octet-stream',
        });
        onToast('ok', '动态已发布');
        await load();
      } catch (e: any) {
        onToast('err', e.message);
      }
    };
    reader.readAsDataURL(file);
  }

  async function openChannel(channel: any) {
    try {
      const messages = await get<any[]>(
        `/channels/${encodeURIComponent(channel.id)}/messages?accountId=${encodeURIComponent(accountId)}`,
      );
      setChannelView({ name: channel.name, messages });
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function subscribe() {
    if (!inviteCode.trim()) return;
    try {
      await post('/channels/subscribe', { accountId, inviteCode });
      setInviteCode('');
      onToast('ok', '已关注频道');
      await load();
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function saveProfile() {
    try {
      // Only send fields the user actually changed: OpenWA treats an empty name
      // as a real value, and blind-saving would wipe the nickname.
      const stored = await get<{ name: string; status: string }>(`/profile?accountId=${encodeURIComponent(accountId)}`);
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

  if (openwa.length === 0) {
    return (
      <div className="list-wrap tpl-page">
        <header className="list-head"><div className="list-title"><h1>功能</h1></div></header>
        <div className="empty-list"><p>还没有 OpenWA 账号</p><p className="muted">先在设置里连接 WhatsApp 账号</p></div>
      </div>
    );
  }

  return (
    <div className="list-wrap tpl-page">
      <header className="list-head">
        <div className="list-title">
          <h1>功能</h1>
          <span className="brand-sub">{openwa.find((a) => a.id === accountId)?.name ?? ''}</span>
        </div>
      </header>
      <nav className="settings-tabs">
        {([
          ['status', '动态'],
          ['channels', '频道'],
          ['catalog', '商品'],
          ['labels', '标签'],
          ['bulk', '群发'],
          ['profile', '我的资料'],
        ] as [Tab, string][]).map(([id, label]) => (
          <button key={id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{label}</button>
        ))}
      </nav>

      <div className="settings-body">
        {tab === 'status' && (
          <>
            <div className="settings-card">
              <div className="card-head"><div className="card-title"><strong>发布文字动态</strong></div></div>
              <textarea
                className="input textarea"
                rows={3}
                value={statusText}
                onChange={(e) => setStatusText(e.target.value)}
                placeholder="分享一条动态…"
              />
              <button className="btn btn-primary btn-block" disabled={!statusText.trim()} onClick={sendStatus}>发布文字动态</button>
              <div className="kv" style={{ marginTop: 10 }}>
                <select
                  className="input input-inline"
                  value={statusKind}
                  onChange={(e) => setStatusKind(e.target.value as any)}
                >
                  <option value="image">图片</option>
                  <option value="video">视频</option>
                  <option value="voice">语音</option>
                </select>
                <button
                  className="btn-mini"
                  onClick={() => {
                    if (statusFileRef.current) {
                      statusFileRef.current.accept =
                        statusKind === 'image' ? 'image/*' : statusKind === 'video' ? 'video/*' : 'audio/*';
                      statusFileRef.current.click();
                    }
                  }}
                >
                  发布媒体动态
                </button>
                <input ref={statusFileRef} type="file" hidden onChange={sendStatusFile} />
              </div>
            </div>
            {statuses.map((status) => (
              <div className="settings-card" key={status.id}>
                <div className="card-head">
                  <div className="card-title">
                    <strong>{status.contact?.name || status.contact?.pushName || status.contact?.id || '联系人'}</strong>
                    <span className="badge-soft">{status.type || 'text'}</span>
                  </div>
                  <div className="row-actions">
                    <span className="muted">{status.timestamp ? new Date(status.timestamp).toLocaleString('zh-CN') : ''}</span>
                    <button className="btn-mini danger" onClick={() => deleteStatus(status)}>删除</button>
                  </div>
                </div>
                {status.caption && <p>{status.caption}</p>}
                {status.type === 'text' && status.text && <p>{status.text}</p>}
                {['image', 'video', 'voice'].includes(String(status.type)) && (
                  <div style={{ marginTop: 8 }}>
                    {status.type === 'image' && (
                      <img
                        className="media-inline"
                        src={`${getApiBase()}/api/status/${encodeURIComponent(status.id)}/media?accountId=${encodeURIComponent(accountId)}&token=${encodeURIComponent(getToken())}`}
                        alt="动态图片"
                      />
                    )}
                    {status.type === 'video' && (
                      <video
                        className="media-inline"
                        controls
                        src={`${getApiBase()}/api/status/${encodeURIComponent(status.id)}/media?accountId=${encodeURIComponent(accountId)}&token=${encodeURIComponent(getToken())}`}
                      />
                    )}
                    {status.type === 'voice' && (
                      <audio
                        controls
                        src={`${getApiBase()}/api/status/${encodeURIComponent(status.id)}/media?accountId=${encodeURIComponent(accountId)}&token=${encodeURIComponent(getToken())}`}
                      />
                    )}
                  </div>
                )}
              </div>
            ))}
            {!busy && statuses.length === 0 && <p className="muted center">暂无动态</p>}
          </>
        )}

        {tab === 'channels' && (
          <>
            <div className="settings-card">
              <div className="card-head"><div className="card-title"><strong>关注频道</strong></div></div>
              <div className="kv">
                <input className="input input-inline" value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} placeholder="频道邀请码" />
                <button className="btn-mini" onClick={subscribe}>关注</button>
              </div>
            </div>
            <div className="settings-card">
              <div className="card-head"><div className="card-title"><strong>创建频道</strong></div></div>
              <Field label="频道名称">
                <input className="input" value={channelForm.name} onChange={(e) => setChannelForm({ ...channelForm, name: e.target.value })} />
              </Field>
              <Field label="频道描述">
                <textarea className="input textarea" rows={2} value={channelForm.description} onChange={(e) => setChannelForm({ ...channelForm, description: e.target.value })} />
              </Field>
              <button className="btn btn-primary btn-block" disabled={!channelForm.name.trim()} onClick={createChannel}>创建频道</button>
            </div>
            {channels.map((channel) => (
              <div className="settings-card" key={channel.id}>
                <div className="feature-row">
                  <button className="feature-main" onClick={() => openChannel(channel)}>
                    <strong>{channel.name}</strong>
                    <p className="muted">{channel.description || channel.id}</p>
                  </button>
                  <div className="row-actions">
                    <button className="btn-mini" onClick={() => muteChannel(channel)}>{channel?.muted ? '取消静音' : '静音'}</button>
                    <button className="btn-mini danger" onClick={() => removeChannel(channel)}>删除</button>
                  </div>
                </div>
              </div>
            ))}
            {!busy && channels.length === 0 && <p className="muted center">暂无频道（当前引擎可能不支持）</p>}
          </>
        )}

        {tab === 'labels' && (
          <>
            <div className="settings-card">
              <div className="card-head"><div className="card-title"><strong>新建 / 修改标签</strong></div></div>
              <Field label="标签 ID（自定义，如 1、2、vip）">
                <input className="input" value={labelForm.id} onChange={(e) => setLabelForm({ ...labelForm, id: e.target.value })} />
              </Field>
              <Field label="标签名称">
                <input className="input" value={labelForm.name} onChange={(e) => setLabelForm({ ...labelForm, name: e.target.value })} />
              </Field>
              <Field label="颜色编号（0–19）">
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={19}
                  value={labelForm.color}
                  onChange={(e) => setLabelForm({ ...labelForm, color: Number(e.target.value) })}
                />
              </Field>
              <button className="btn btn-primary btn-block" onClick={saveLabel}>保存标签</button>
              <p className="muted">标签写入为 Baileys 引擎专有；读取标签需要 WhatsApp Business 账号。</p>
            </div>
            {labels.map((label) => (
              <div className="settings-card" key={label.id}>
                <div className="feature-row">
                  <button
                    className="feature-main"
                    onClick={() => setLabelForm({ id: String(label.id), name: label.name, color: Number(label.color ?? 0) })}
                  >
                    <strong style={{ color: label.hexColor || undefined }}>{label.name}</strong>
                    <p className="muted">ID {label.id}</p>
                  </button>
                  <div className="row-actions">
                    <button className="btn-mini danger" onClick={() => removeLabel(label)}>删除</button>
                  </div>
                </div>
              </div>
            ))}
            {!busy && labels.length === 0 && <p className="muted center">暂无可读取的标签</p>}
          </>
        )}

        {tab === 'bulk' && (
          <>
            <div className="settings-card">
              <div className="card-head"><div className="card-title"><strong>群发消息</strong></div></div>
              <textarea
                className="input textarea"
                rows={4}
                value={bulkText}
                onChange={(e) => setBulkText(e.target.value)}
                placeholder="要发送给多个联系人的内容…"
              />
              <div className="bulk-targets">
                {accountConversations.map((conv) => (
                  <label key={conv.id} className="bulk-target">
                    <input
                      type="checkbox"
                      checked={bulkTargets.includes(conv.id)}
                      onChange={(e) =>
                        setBulkTargets((prev) =>
                          e.target.checked ? [...prev, conv.id] : prev.filter((id) => id !== conv.id),
                        )
                      }
                    />
                    <span>{conv.contact?.name || conv.contact?.waId || conv.id}</span>
                  </label>
                ))}
              </div>
              <button className="btn btn-primary btn-block" disabled={bulkTargets.length === 0 || !bulkText.trim()} onClick={sendBulk}>
                发送给 {bulkTargets.length} 个联系人
              </button>
              {bulkResult?.batchId && (
                <p className="muted">批次：{bulkResult.batchId} · 状态：{bulkResult.status || '已提交'}</p>
              )}
            </div>
          </>
        )}

        {tab === 'catalog' && (
          <>
            {catalog && (
              <div className="settings-card">
                <div className="card-head"><div className="card-title"><strong>{catalog.name || '商品目录'}</strong><span className="badge-soft">{catalog.productCount ?? products.length} 件</span></div></div>
                {catalog.url && <p className="muted">{catalog.url}</p>}
              </div>
            )}
            {products.length > 0 && (
              <div className="settings-card">
                <div className="card-head"><div className="card-title"><strong>发送到会话</strong></div></div>
                <select className="input" value={targetConversation} onChange={(e) => setTargetConversation(e.target.value)}>
                  <option value="">选择会话…</option>
                  {accountConversations.map((conv) => (
                    <option key={conv.id} value={conv.id}>
                      {conv.contact?.name || conv.contact?.waId || conv.id}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {products.map((product) => (
              <div className="settings-card" key={product.id}>
                <div className="card-head">
                  <div className="card-title"><strong>{product.name}</strong></div>
                  <span className="mini-tag">{product.priceFormatted || product.currency || ''}</span>
                </div>
                {product.description && <p className="muted">{product.description}</p>}
                <button className="btn btn-ghost btn-block" onClick={() => sendProduct(product)}>发送商品到会话</button>
              </div>
            ))}
            {!busy && products.length === 0 && <p className="muted center">暂无商品（需要 WhatsApp Business 账号）</p>}
          </>
        )}

        {tab === 'profile' && (
          <>
            <div className="settings-card">
              <div className="card-head"><div className="card-title"><strong>我的 WhatsApp 资料</strong></div></div>
              <div className="kv">
                <button className="btn-mini" onClick={() => avatarRef.current?.click()}>上传头像</button>
                <button className="btn-mini danger" onClick={removeAvatar}>删除头像</button>
                <input ref={avatarRef} type="file" accept="image/*" hidden onChange={uploadAvatar} />
              </div>
              <Field label="昵称（最多 25 字）">
                <input className="input" value={profile.name} onChange={(e) => setProfile({ ...profile, name: e.target.value })} />
              </Field>
              <Field label="个性签名（最多 139 字）">
                <textarea className="input textarea" rows={3} value={profile.status} onChange={(e) => setProfile({ ...profile, status: e.target.value })} />
              </Field>
              <button className="btn btn-primary btn-block" onClick={saveProfile}>保存资料</button>
              <label className="switch-row">
                <span>对好友显示在线</span>
                <input type="checkbox" checked={presenceOn} onChange={togglePresence} />
              </label>
            </div>
            <div className="settings-card">
              <div className="card-head"><div className="card-title"><strong>通话链接</strong></div></div>
              <div className="kv">
                <button className="btn-mini" onClick={() => makeCallLink('audio')}>语音通话链接</button>
                <button className="btn-mini" onClick={() => makeCallLink('video')}>视频通话链接</button>
              </div>
              {callLink && <input className="input" readOnly value={callLink} onClick={() => navigator.clipboard.writeText(callLink)} />}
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
                <span className="mini-tag">{message.type || 'text'}</span>
              </div>
              <p>{message.body || message.text || message.caption || ''}</p>
            </div>
          ))}
          {channelView?.messages.length === 0 && <p className="muted">暂无消息</p>}
        </div>
      </Sheet>
    </div>
  );
}
