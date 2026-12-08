import { useEffect, useState } from 'react';
import type { Account, Conversation, ContactListItem } from '../types';
import { countryClock } from '../timezone';
import { contactTitle } from '../contact';
import { Avatar, IconPin, IconRefresh, IconSearch, IconSettings, IconZap, LangPill, listTime } from './ui';

export interface SearchHit {
  id: string;
  conversationId: string;
  accountId: string;
  contactName: string;
  direction: string;
  text: string;
  translation: string | null;
  createdAt: number;
}

interface Props {
  conversations: Conversation[];
  accounts: Account[];
  activeAccount: string;
  activeId: string | null;
  query: string;
  searchResults: SearchHit[];
  onAccountChange: (id: string) => void;
  onQuery: (q: string) => void;
  onSelect: (conv: Conversation) => void;
  onOpenHit: (hit: SearchHit) => void;
  onOpenSettings: () => void;
  onSimulate: () => void;
  onSyncAll: () => void;
  syncing: boolean;
  canSimulate: boolean;
  timeColor: string;
}

export function ConversationList(props: Props) {
  const {
    conversations, accounts, activeAccount, activeId, query, searchResults,
    onAccountChange, onQuery, onSelect, onOpenHit, onOpenSettings, onSimulate, onSyncAll, syncing, canSimulate,
    timeColor,
  } = props;

  const [, setClockTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setClockTick((n) => n + 1), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <div className="list-wrap">
      <header className="list-head">
        <div className="list-title">
          <h1>会话</h1>
          <span className="brand-sub">WA 客服台</span>
        </div>
        <div className="list-actions">
          {accounts.some((a) => a.provider === 'openwa') && (
            <button
              className="icon-btn"
              title="同步所有账号的历史消息"
              onClick={onSyncAll}
              disabled={syncing}
            >
              <IconRefresh />
            </button>
          )}
          {canSimulate && (
            <button className="icon-btn" title="模拟一条客户消息（测试翻译链路）" onClick={onSimulate}>
              <IconZap />
            </button>
          )}
          <button className="icon-btn" title="设置" onClick={onOpenSettings}>
            <IconSettings />
          </button>
        </div>
      </header>

      <div className="chips">
        <button className={`chip ${activeAccount === '' ? 'on' : ''}`} onClick={() => onAccountChange('')}>
          全部
        </button>
        {accounts.map((a) => (
          <button
            key={a.id}
            className={`chip ${activeAccount === a.id ? 'on' : ''}`}
            onClick={() => onAccountChange(a.id)}
            title={`${a.name} · ${a.status}`}
          >
            <span className={`dot ${a.status === 'connected' ? 'dot-on' : 'dot-off'}`} />
            {a.name}
          </button>
        ))}
      </div>

      <div className="search">
        <IconSearch size={18} />
        <input
          placeholder="搜索联系人或消息"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
        />
      </div>

      <div className="conv-list">
        {query.trim() && searchResults.length > 0 && (
          <>
            <h4 className="tpl-cat">消息搜索结果</h4>
            {searchResults.slice(0, 30).map((hit) => (
              <button key={hit.id} className="conv search-hit" onClick={() => onOpenHit(hit)}>
                <div className="conv-main">
                  <div className="conv-row">
                    <span className="conv-name">{hit.contactName}</span>
                    <span className="conv-time">{listTime(hit.createdAt)}</span>
                  </div>
                  <span className="conv-preview">{hit.translation || hit.text}</span>
                </div>
              </button>
            ))}
          </>
        )}
        {conversations.length === 0 && !query.trim() && (
          <div className="empty-list">
            <p>还没有会话</p>
            <p className="muted">连接 WhatsApp 账号或模拟一条消息开始测试</p>
          </div>
        )}
        {conversations.map((c) => {
          const last = c.lastMessage;
          const preview = last ? last.translation || last.text : '暂无消息';
          const isOut = last?.direction === 'out';
          const clock = c.isGroup ? null : countryClock(c.contact.waId, c.contact.name);
          return (
            <button
              key={c.id}
              className={`conv ${activeId === c.id ? 'on' : ''}`}
              onClick={() => onSelect(c)}
            >
              <Avatar name={contactTitle(c.contact, c.isGroup)} size={48} src={c.contact.avatar} />
              <div className="conv-main">
                <div className="conv-row">
                  <span className="conv-name">
                    {contactTitle(c.contact, c.isGroup)}
                    {c.isGroup && <span className="mini-tag">群</span>}
                    {c.muted && <span className="mini-tag">静音</span>}
                    {c.archived && <span className="mini-tag">归档</span>}
                    {c.pinned && <IconPin size={13} className="pin" />}
                    {clock && (
                      <span className="country-clock" style={{ color: timeColor }} title={`${clock.name}当地时间`}>
                        {clock.name} {clock.time}
                      </span>
                    )}
                  </span>
                  <span className={`conv-time ${c.unread ? 'unread' : ''}`}>{last ? listTime(last.createdAt) : ''}</span>
                </div>
                <div className="conv-row">
                  <span className={`conv-preview ${c.unread ? 'unread' : ''}`}>
                    {isOut && <span className="out-tag">我：</span>}
                    {preview}
                  </span>
                  <span className="conv-meta">
                    {last?.translation && <span className="mini-tag">译</span>}
                    {c.unread > 0 && <span className="badge">{c.unread > 99 ? '99+' : c.unread}</span>}
                  </span>
                </div>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
