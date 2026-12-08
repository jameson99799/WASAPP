import { useEffect, useMemo, useState } from 'react';
import { get, post } from '../api';
import type { Account, ContactListItem } from '../types';
import { contactTitle, formatPhone } from '../contact';
import { Avatar, Field, IconPlus, IconRefresh, IconSearch, Sheet } from './ui';

interface Props {
  accounts: Account[];
  onOpen: (contact: ContactListItem) => void;
}

export function Contacts({ accounts, onOpen }: Props) {
  const [contacts, setContacts] = useState<ContactListItem[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [groupForm, setGroupForm] = useState({ accountId: '', name: '', participants: '' });
  const [createError, setCreateError] = useState('');
  const [checkOpen, setCheckOpen] = useState(false);
  const [checkInput, setCheckInput] = useState('');
  const [checkResult, setCheckResult] = useState<any>(null);
  const [checkError, setCheckError] = useState('');
  const [joinOpen, setJoinOpen] = useState(false);
  const [joinCode, setJoinCode] = useState('');
  const [joinInfo, setJoinInfo] = useState<any>(null);
  const [joinBusy, setJoinBusy] = useState(false);
  const [blockedOpen, setBlockedOpen] = useState(false);
  const [blocked, setBlocked] = useState<any[]>([]);
  const [joinError, setJoinError] = useState('');

  const openwaAccountId = () => accounts.find((a) => a.provider === 'openwa')?.id || '';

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
    try {
      setBlocked(await get<any[]>(`/contacts/blocked?accountId=${encodeURIComponent(openwaAccountId())}`));
    } catch (e: any) {
      setBlocked([]);
      setJoinError(e.message);
    }
  }

  async function checkNumber() {
    const accountId = accounts.find((a) => a.provider === 'openwa')?.id || '';
    const number = checkInput.replace(/\D/g, '');
    if (!accountId || !number) {
      setCheckError('请输入完整手机号（含国家码）');
      return;
    }
    setCheckError('');
    setCheckResult(null);
    try {
      const res = await get<any>(`/contacts/check?accountId=${encodeURIComponent(accountId)}&number=${encodeURIComponent(number)}`);
      setCheckResult(res);
    } catch (e: any) {
      setCheckError(e.message ?? '检查失败');
    }
  }

  async function load(syncDirectory = false) {
    setLoading(true);
    try {
      const list = syncDirectory
        ? await post<ContactListItem[]>('/contacts/sync')
        : await get<ContactListItem[]>('/contacts');
      setContacts(list);
    } catch {
      /* keep the old list */
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load(false);
  }, []);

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
    const accountId = groupForm.accountId || accounts.find((a) => a.provider === 'openwa')?.id || '';
    const participants = groupForm.participants.split(/[\s,;]+/).map((p) => p.trim()).filter(Boolean);
    if (!accountId || !groupForm.name.trim() || participants.length === 0) return;
    try {
      await post('/groups', { accountId, name: groupForm.name.trim(), participants });
      setCreateOpen(false);
      setCreateError('');
      setGroupForm({ accountId: '', name: '', participants: '' });
      await load(true);
    } catch (e: any) {
      setCreateError(e.message ?? '创建群组失败');
    }
  }

  return (
    <div className="list-wrap tpl-page">
      <header className="list-head">
        <div className="list-title">
          <h1>联系人</h1>
          <span className="brand-sub">{contacts.length} 个</span>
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
        <button className="btn-mini" onClick={() => setJoinOpen(true)}>用邀请码加入群组</button>
        <button className="btn-mini" onClick={openBlocked}>黑名单</button>
      </div>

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
      {filtered.length === 0 && !loading && (
        <div className="empty-list">
          <p>还没有联系人</p>
          <p className="muted">点右上角刷新按钮，从 OpenWA 拉取通讯录</p>
          <button className="btn btn-ghost" onClick={() => load(true)}>刷新联系人</button>
        </div>
      )}
      <div className="bottom-spacer" />
      <Sheet open={createOpen} title="新建群组" onClose={() => setCreateOpen(false)}>
        <div className="form">
          <Field label="账号">
            <select
              className="input"
              value={groupForm.accountId || accounts.find((a) => a.provider === 'openwa')?.id || ''}
              onChange={(e) => setGroupForm({ ...groupForm, accountId: e.target.value })}
            >
              {accounts.filter((a) => a.provider === 'openwa').map((account) => (
                <option key={account.id} value={account.id}>{account.name}</option>
              ))}
            </select>
          </Field>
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
          {blocked.length === 0 && <p className="muted">黑名单为空</p>}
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
          <button className="btn btn-primary btn-block" onClick={checkNumber}>检查是否注册 WhatsApp</button>
          {checkError && <p className="form-error">{checkError}</p>}
          {checkResult && (
            <div className="settings-card">
              <p>
                {checkResult.exists || checkResult.registered || checkResult.isRegistered
                  ? '✅ 该号码已注册 WhatsApp'
                  : '❌ 该号码未注册 WhatsApp'}
              </p>
              {checkResult.jid || checkResult.id ? (
                <p className="muted">{String(checkResult.jid ?? checkResult.id)}</p>
              ) : null}
            </div>
          )}
        </div>
      </Sheet>
    </div>
  );
}
