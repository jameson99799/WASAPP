import { useEffect, useMemo, useState } from 'react';
import { get } from '../api';
import type { Account, ContactListItem } from '../types';
import { contactTitle, formatPhone } from '../contact';
import { Avatar, IconSearch } from './ui';

interface Props {
  accounts: Account[];
  onOpen: (contact: ContactListItem) => void;
}

export function Contacts({ accounts, onOpen }: Props) {
  const [contacts, setContacts] = useState<ContactListItem[]>([]);
  const [query, setQuery] = useState('');

  useEffect(() => {
    get<ContactListItem[]>('/contacts')
      .then(setContacts)
      .catch(() => {});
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

      {filtered.length === 0 && <p className="muted center" style={{ padding: 30 }}>没有找到联系人</p>}
      <div className="bottom-spacer" />
    </div>
  );
}
