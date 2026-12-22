import { useEffect, useMemo, useRef, useState } from 'react';
import { get, post } from '../api';
import type { Account, ContactListItem, Conversation } from '../types';
import { contactTitle, formatPhone } from '../contact';
import { Avatar, Field, IconPlus, IconRefresh, IconSearch, Sheet } from './ui';

interface Props {
  accounts: Account[];
  activeAccount: string;
  onAccountChange: (id: string) => void;
  onOpen: (contact: ContactListItem) => void;
  /** From the "check number" sheet straight into the conversation. */
  onOpenConversationFromCheck?: (conv: Conversation) => void;
}

/**
 * 通讯录按账号分别缓存：切回同一账号直接上屏，60 秒内不重新请求；
 * 手动点刷新按钮才强制从 OpenWA 拉取。不同账号之间绝不共用一份缓存。
 */
const contactsCache = new Map<string, { list: ContactListItem[]; at: number }>();
const CONTACTS_TTL = 60_000;

export function Contacts(props: Props) {
  const accountId = props.accounts.find((a) => a.provider === 'openwa' && a.id === props.activeAccount)?.id ?? '';
  if (!accountId) {
    const openwa = props.accounts.filter((a) => a.provider === 'openwa');
    return (
      <div className="list-wrap tpl-page">
        <header className="list-head">
          <div className="list-title">
            <h1>联系人</h1>
            <span className="brand-sub">未选择 WhatsApp 账号</span>
          </div>
        </header>
        <div className="empty-list">
          <p>{openwa.length > 0 ? '请选择要查看的 WhatsApp 账号' : '还没有 OpenWA 账号'}</p>
          <p className="muted">
            {openwa.length > 0
              ? '联系人和群组按账号独立保存，切换账号后才能读取对应通讯录。'
              : '请先在设置 → 账号里添加并扫码登录。'}
          </p>
          {openwa.length > 0 && (
            <select
              className="input"
              aria-label="选择通讯录账号"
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
  return <AccountContacts key={accountId} {...props} accountId={accountId} />;
}

function AccountContacts({ accounts, onOpen, onOpenConversationFromCheck, onAccountChange, accountId }: Props & { accountId: string }) {
  const [contacts, setContacts] = useState<ContactListItem[]>(() => contactsCache.get(accountId)?.list ?? []);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const loadSeq = useRef(0);
  const [createOpen, setCreateOpen] = useState(false);
  const [groupForm, setGroupForm] = useState({ name: '', participants: '' });
  const [createError, setCreateError] = useState('');
  const [checkOpen, setCheckOpen] = useState(false);
  const [checkInput, setCheckInput] = useState('');
  const [checkResult, setCheckResult] = useState<any>(null);
  const [checkBusy, setCheckBusy] = useState(false);
  const [checkError, setCheckError] = useState('');
  const [joinOpen, setJoinOpen] = useState(false);
  const [joinCode, setJoinCode] = useState('');
  const [joinInfo, setJoinInfo] = useState<any>(null);
  const [joinBusy, setJoinBusy] = useState(false);
  const [blockedOpen, setBlockedOpen] = useState(false);
  const [blocked, setBlocked] = useState<any[]>([]);
  const [blockedError, setBlockedError] = useState('');
  const [blockedLoading, setBlockedLoading] = useState(false);
  const [joinError, setJoinError] = useState('');

  const openwaAccountId = () => accountId;

  async function previewJoin() {
    const code = joinCode.trim().replace(/^.*chat\.whatsapp\.com\//, '');
    if (!code) return;
    setJoinBusy(true);
    setJoinError('');
    setJoinInfo(null);
    try {
      setJoinInfo(await get<any>(`/groups/join-info?accountId=${encodeURIComponent(openwaAccountId())}&code=${encodeURIComponent(code)}`));
    } catch (e: any) {
      setJoinError(e.message ?? '邀请码无效');
    } finally {
      setJoinBusy(false);
    }
  }

  async function joinNow() {
    const code = joinCode.trim().replace(/^.*chat\.whatsapp\.com\//, '');
    if (!code) return;
    try {
      await post('/groups/join', { accountId: openwaAccountId(), inviteCode: code });
      setJoinOpen(false);
      setJoinCode('');
      setJoinInfo(null);
      await load(true);
    } catch (e: any) {
      setJoinError(e.message ?? '加入失败');
    }
  }

  async function openBlocked() {
    setBlockedOpen(true);
    setBlockedError('');
    setBlockedLoading(true);
    try {
      setBlocked(await get<any[]>(`/contacts/blocked?accountId=${encodeURIComponent(openwaAccountId())}`));
    } catch (e: any) {
      setBlocked([]);
      setBlockedError(e.message);
    } finally {
      setBlockedLoading(false);
    }
  }

  async function checkNumber() {
    const accountId = openwaAccountId();
    const number = checkInput.replace(/\D/g, '');
    if (!accountId || !number) {
      setCheckError('请输入完整手机号（含国家码）');
      return;
    }
    setCheckError('');
    setCheckResult(null);
    setCheckBusy(true);
    try {
      const res = await get<any>(`/contacts/check?accountId=${encodeURIComponent(accountId)}&number=${encodeURIComponent(number)}`);
      setCheckResult(res);
    } catch (e: any) {
      setCheckError(e.message ?? '检查失败');
    } finally {
      setCheckBusy(false);
    }
  }

  /** From the check sheet straight into the conversation (new-contact flow). */
  async function startChatWithResult(res: any) {
    if (!res?.onWhatsApp || !res.waId) return;
    try {
      const conv = await post<Conversation>('/conversations', {
        accountId: openwaAccountId(),
        waId: res.waId,
        name: res.name || res.number,
      });
      setCheckOpen(false);
      setCheckResult(null);
      setCheckInput('');
      onOpenConversationFromCheck?.(conv);
    } catch (e: any) {
      setCheckError(e.message ?? '发起对话失败');
    }
  }

  async function load(syncDirectory = false, force = false) {
    if (!accountId) return;
    const seq = ++loadSeq.current;
    setLoading(true);
    setLoadError('');
    try {
      let list: ContactListItem[];
      if (syncDirectory) {
        list = await post<ContactListItem[]>('/contacts/sync', { accountId });
      } else {
        // Cache hit keeps the tab instant; the manual refresh button forces a
        // gateway round-trip via the sync endpoint instead.
        const cached = contactsCache.get(accountId);
        if (!force && cached && Date.now() - cached.at < CONTACTS_TTL) {
          setContacts(cached.list);
          return;
        }
        list = await get<ContactListItem[]>(`/contacts?accountId=${encodeURIComponent(accountId)}`);
      }
      if (seq !== loadSeq.current) return;
      contactsCache.set(accountId, { list, at: Date.now() });
      setContacts(list);
      setLoadError('');
    } catch (e: any) {
      if (seq === loadSeq.current) setLoadError(e?.message ?? '联系人读取失败');
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }

  useEffect(() => {
    const cached = contactsCache.get(accountId);
    if (cached && Date.now() - cached.at < CONTACTS_TTL) {
      setContacts(cached.list);
      return;
    }
    void load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return contacts;
    return contacts.filter(
      (c) => c.name.toLowerCase().includes(q) || c.waId.includes(q) || (c.note ?? '').toLowerCase().includes(q),
    );
  }, [contacts, query]);

  const groups = filtered.filter((c) => c.isGroup);
  const people = filtered.filter((c) => !c.isGroup);

  async function createGroup() {
    const participants = groupForm.participants.split(/[\s,;]+/).map((p) => p.trim()).filter(Boolean);
    if (!accountId || !groupForm.name.trim() || participants.length === 0) return;
    try {
      await post('/groups', { accountId, name: groupForm.name.trim(), participants });
      setCreateOpen(false);
      setCreateError('');
      setGroupForm({ name: '', participants: '' });
      await load(true);
    } catch (e: any) {
      setCreateError(e.message ?? '创建群组失败');
    }
  }

  const accountName = accounts.find((a) => a.id === accountId)?.name ?? '';

  return (
    <div className="list-wrap tpl-page">
      <header className="list-head">
        <div className="list-title">
          <h1>联系人</h1>
          <span className="brand-sub">{accountName ? `${accountName} · ${contacts.length} 个` : `${contacts.length} 个`}</span>
        </div>
        <div className="card-actions">
          <button className="icon-btn" title="检查号码是否注册 WhatsApp" onClick={() => setCheckOpen(true)}>
            <IconSearch />
          </button>
          <button className="icon-btn" title="新建群组" onClick={() => setCreateOpen(true)}>
            <IconPlus />
          </button>
          <button className="icon-btn" title="从 OpenWA 刷新联系人" onClick={() => load(true)} disabled={loading}>
            <IconRefresh />
          </button>
        </div>
      </header>

      <div className="search">
        <IconSearch size={18} />
        <input placeholder="搜索联系人 / 号码 / 备注" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>

      <div className="kv contact-tools">
        {accounts.filter((a) => a.provider === 'openwa').length > 1 && (
          <select className="input input-inline" aria-label="通讯录操作账号" value={accountId} onChange={(e) => onAccountChange(e.target.value)}>
            {accounts.filter((a) => a.provider === 'openwa').map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        )}
        <button className="btn-mini" onClick={() => setJoinOpen(true)}>用邀请码加入群组</button>
        <button className="btn-mini" onClick={openBlocked}>黑名单</button>
      </div>

      <div className="tpl-list contacts-list">
        {people.length > 0 && <h4 className="tpl-cat">个人</h4>}
        {people.map((c) => (
          <button key={c.id} className="conv" onClick={() => onOpen(c)}>
            <Avatar name={contactTitle(c, c.isGroup)} size={44} src={c.avatar} />
            <div className="conv-main">
              <div className="conv-row">
                <span className="conv-name">
                  {contactTitle(c, c.isGroup)}
                  {c.isBusiness && <span className="biz-badge">官方</span>}
                </span>
                {c.unread > 0 && <span className="badge">{c.unread}</span>}
              </div>
              <div className="conv-row">
                <span className="conv-preview">
                  {c.note ? `备注：${c.note}` : c.waId ? formatPhone(c.waId) : ''}
                  {c.verifiedName ? ` · ${c.verifiedName}` : ''}
                </span>
              </div>
            </div>
          </button>
        ))}

        {groups.length > 0 && <h4 className="tpl-cat">群组</h4>}
        {groups.map((c) => (
          <button key={c.id} className="conv" onClick={() => onOpen(c)}>
            <Avatar name={contactTitle(c, true)} size={44} src={c.avatar} />
            <div className="conv-main">
              <div className="conv-row">
                <span className="conv-name">{contactTitle(c, true)}<span className="mini-tag">群</span></span>
                {c.unread > 0 && <span className="badge">{c.unread}</span>}
              </div>
              <div className="conv-row">
                <span className="conv-preview">{c.note || c.waId}</span>
              </div>
            </div>
          </button>
        ))}

        {loading && <p className="muted center" style={{ padding: 16 }}>正在读取联系人…</p>}
        {loadError && !loading && (
          <div className="empty-list">
            <p>联系人读取失败</p>
            <p className="muted">{loadError}</p>
            <button className="btn btn-ghost" onClick={() => load(false, true)}>重试</button>
          </div>
        )}
        {filtered.length === 0 && !loading && !loadError && (
          <div className="empty-list">
            <p>还没有联系人</p>
            <p className="muted">点右上角刷新按钮，从 OpenWA 拉取通讯录</p>
            <button className="btn btn-ghost" onClick={() => load(true)}>刷新联系人</button>
          </div>
        )}
      </div>
      <Sheet open={createOpen} title="新建群组" onClose={() => setCreateOpen(false)}>
        <div className="form">
          <div className="kv">
            <span>创建账号</span>
            <strong>{accountName}</strong>
          </div>
          <Field label="群名称">
            <input className="input" value={groupForm.name} onChange={(e) => setGroupForm({ ...groupForm, name: e.target.value })} />
          </Field>
          <Field label="成员手机号（含国家码，逗号分隔）">
            <textarea
              className="input textarea"
              rows={4}
              value={groupForm.participants}
              onChange={(e) => setGroupForm({ ...groupForm, participants: e.target.value })}
              placeholder="86155553478959, 971501234567"
            />
          </Field>
          <button className="btn btn-primary btn-block" onClick={createGroup}>创建群组</button>
          {createError && <p className="form-error">{createError}</p>}
        </div>
      </Sheet>

      <Sheet open={joinOpen} title="加入群组" onClose={() => { setJoinOpen(false); setJoinInfo(null); setJoinError(''); }}>
        <div className="form">
          <Field label="群邀请码或邀请链接">
            <input
              className="input"
              value={joinCode}
              onChange={(e) => setJoinCode(e.target.value)}
              placeholder="https://chat.whatsapp.com/XXXX 或 XXXX"
            />
          </Field>
          <div className="kv">
            <button className="btn-mini" disabled={joinBusy} onClick={previewJoin}>预览群信息</button>
            <button className="btn-mini" onClick={joinNow}>直接加入</button>
          </div>
          {joinError && <p className="form-error">{joinError}</p>}
          {joinInfo && (
            <div className="settings-card">
              <strong>{joinInfo.name || joinInfo.id}</strong>
              {joinInfo.description && <p className="muted">{joinInfo.description}</p>}
              {joinInfo.participantCount !== undefined && <p className="muted">{joinInfo.participantCount} 位成员</p>}
              <button className="btn btn-primary btn-block" onClick={joinNow}>加入这个群</button>
            </div>
          )}
        </div>
      </Sheet>

      <Sheet open={blockedOpen} title="黑名单" onClose={() => setBlockedOpen(false)}>
        <div className="form">
          {blockedLoading && <p className="muted">正在读取黑名单…</p>}
          {blockedError && <p className="form-error">{blockedError}</p>}
          {!blockedLoading && !blockedError && blocked.length === 0 && <p className="muted">黑名单为空</p>}
          {blocked.map((id) => (
            <div className="kv" key={String(id)}>
              <span>{formatPhone(String(id)) || String(id)}</span>
            </div>
          ))}
        </div>
      </Sheet>

      <Sheet open={checkOpen} title="检查号码" onClose={() => setCheckOpen(false)}>
        <div className="form">
          <Field label="手机号（含国家码）">
            <input
              className="input"
              value={checkInput}
              onChange={(e) => setCheckInput(e.target.value)}
              placeholder="例如 86155553478959"
            />
          </Field>
          <button className="btn btn-primary btn-block" disabled={checkBusy} onClick={checkNumber}>
            {checkBusy ? '检查中…' : '检查是否注册 WhatsApp'}
          </button>
          {checkError && <p className="form-error">{checkError}</p>}
          {checkResult && (
            <div className="settings-card check-result">
              <p>
                {checkResult.onWhatsApp ? '✅ 该号码已注册 WhatsApp' : '❌ 该号码未注册 WhatsApp'}
              </p>
              {(checkResult.name || checkResult.verifiedName) && (
                <p className="muted">{[checkResult.name, checkResult.verifiedName].filter(Boolean).join(' · ')}</p>
              )}
              {checkResult.waId && <p className="muted">{String(checkResult.waId)}</p>}
              {checkResult.onWhatsApp && (
                <button
                  className="btn btn-primary btn-block"
                  onClick={() => void startChatWithResult(checkResult)}
                >
                  发起对话
                </button>
              )}
            </div>
          )}
        </div>
      </Sheet>
    </div>
  );
}
