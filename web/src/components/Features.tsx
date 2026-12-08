import { useEffect, useState } from 'react';
import { get, post, put } from '../api';
import type { Account } from '../types';
import { Field, Sheet } from './ui';

interface Props {
  accounts: Account[];
  activeAccount: string;
  onToast: (kind: 'ok' | 'err', text: string) => void;
}

type Tab = 'status' | 'channels' | 'catalog' | 'profile';

export function Features({ accounts, activeAccount, onToast }: Props) {
  const openwa = accounts.filter((a) => a.provider === 'openwa');
  const accountId = activeAccount || openwa[0]?.id || '';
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
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setBusy(false);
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
      await put('/profile', { accountId, ...profile });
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
              <button className="btn btn-primary btn-block" disabled={!statusText.trim()} onClick={sendStatus}>发布</button>
            </div>
            {statuses.map((status) => (
              <div className="settings-card" key={status.id}>
                <div className="card-head">
                  <div className="card-title">
                    <strong>{status.contact?.name || status.contact?.pushName || status.contact?.id || '联系人'}</strong>
                    <span className="badge-soft">{status.type || 'text'}</span>
                  </div>
                  <span className="muted">{status.timestamp ? new Date(status.timestamp).toLocaleString('zh-CN') : ''}</span>
                </div>
                {status.caption && <p>{status.caption}</p>}
                {status.type === 'text' && status.text && <p>{status.text}</p>}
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
            {channels.map((channel) => (
              <button className="settings-card feature-row" key={channel.id} onClick={() => openChannel(channel)}>
                <div>
                  <strong>{channel.name}</strong>
                  <p className="muted">{channel.description || channel.id}</p>
                </div>
                <span>›</span>
              </button>
            ))}
            {!busy && channels.length === 0 && <p className="muted center">暂无频道（当前引擎可能不支持）</p>}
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
            {products.map((product) => (
              <div className="settings-card" key={product.id}>
                <div className="card-head">
                  <div className="card-title"><strong>{product.name}</strong></div>
                  <span className="mini-tag">{product.priceFormatted || product.currency || ''}</span>
                </div>
                {product.description && <p className="muted">{product.description}</p>}
              </div>
            ))}
            {!busy && products.length === 0 && <p className="muted center">暂无商品（需要 WhatsApp Business 账号）</p>}
          </>
        )}

        {tab === 'profile' && (
          <>
            <div className="settings-card">
              <div className="card-head"><div className="card-title"><strong>我的 WhatsApp 资料</strong></div></div>
              <Field label="昵称（最多 25 字）">
                <input className="input" value={profile.name} onChange={(e) => setProfile({ ...profile, name: e.target.value })} />
              </Field>
              <Field label="个性签名（最多 139 字）">
                <textarea className="input textarea" rows={3} value={profile.status} onChange={(e) => setProfile({ ...profile, status: e.target.value })} />
              </Field>
              <button className="btn btn-primary btn-block" onClick={saveProfile}>保存资料</button>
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
