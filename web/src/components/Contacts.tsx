import { useEffect, useMemo, useState } from 'react';
import { get, post } from '../api';
import type { Account, ContactListItem } from '../types';
import { contactTitle, formatPhone } from '../contact';
import { Avatar, IconRefresh, IconSearch } from './ui';

interface Props {
  accounts: Account[];
  onOpen: (contact: ContactListItem) => void;
}

export function Contacts({ accounts, onOpen }: Props) {
  const [contacts, setContacts] = useState<ContactListItem[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);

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

  return (
    <div className="list-wrap tpl-page">
      <header className="list-head">
        <div className="list-title">
          <h1>联系人</h1>
          <span className="brand-sub">{contacts.length} 个</span>
        </div>
        <button className="icon-btn" title="从 OpenWA 刷新联系人" onClick={() => load(true)} disabled={loading}>
          <IconRefresh />
        </button>
      </header>

      <div className="search">
        <IconSearch size={18} />
        <input placeholder="搜索联系人 / 号码 / 备注" value={query} onChange={(e) => setQuery(e.target.value)} />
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
    </div>
  );
}
