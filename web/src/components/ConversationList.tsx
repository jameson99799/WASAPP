import { useMemo, useRef, useState } from 'react';
import { useEffect } from 'react';
import type { Account, Conversation, ContactListItem } from '../types';
import { get, post } from '../api';
import { humanizeMessageText } from '../messageText';
import { countryClock } from '../timezone';
import { contactTitle } from '../contact';
import { filesFromDataTransfer, isFileDrag } from '../dragFiles';
import {
  Avatar, Field, IconPin, IconPlus, IconRefresh, IconSearch, IconSettings, IconZap, listTime, Sheet,
} from './ui';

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
  /** After "new chat with a number", open + refresh the list. */
  onCreatedConversation?: (conv: Conversation) => void;
  onDeleteConversation: (conv: Conversation) => Promise<void>;
  /** Files dropped on a conversation row: open that chat and queue them for preview. */
  onDropFiles?: (conv: Conversation, files: File[]) => void;
  registerBack?: (handler: () => boolean) => () => void;
  /** Backup snapshot: hide send/sync/delete affordances. */
  readOnly?: boolean;
  /** Long-press (3s) on a backup chip: asks to close/hide that backup. */
  onRequestCloseBackup?: (id: string) => void;
}

type Filter = 'all' | 'unread' | 'groups' | 'archived';

export function ConversationList(props: Props) {
  const {
    conversations, accounts, activeAccount, activeId, query, searchResults,
    onAccountChange, onQuery, onSelect, onOpenHit, onOpenSettings, onSimulate, onSyncAll, syncing, canSimulate,
    timeColor, onCreatedConversation, onDeleteConversation, onDropFiles, registerBack, readOnly = false,
    onRequestCloseBackup,
  } = props;

  // Re-render every 30s so the country clocks in the list stay current.
  const [, setClockTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setClockTick((n) => n + 1), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const [filter, setFilter] = useState<Filter>('all');
  const [deleteTarget, setDeleteTarget] = useState<Conversation | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const hold = useRef<{ timer: number; x: number; y: number; id: string } | null>(null);
  const suppressClick = useRef<string | null>(null);
  /** Long-press on a backup chip (mouse left button or finger) to close it. */
  const chipHold = useRef<{ timer: number; x: number; y: number; id: string } | null>(null);
  const suppressChipClick = useRef<string | null>(null);

  function cancelHold() {
    if (hold.current) window.clearTimeout(hold.current.timer);
    hold.current = null;
  }

  function cancelChipHold() {
    if (chipHold.current) window.clearTimeout(chipHold.current.timer);
    chipHold.current = null;
  }

  function confirmDelete(conv: Conversation) {
    cancelHold();
    if (readOnly) return;
    setDeleteError('');
    setDeleteTarget(conv);
  }

  useEffect(() => {
    const cancel = () => {
      cancelHold();
      cancelChipHold();
    };
    window.addEventListener('blur', cancel);
    document.addEventListener('visibilitychange', cancel);
    return () => {
      cancelHold();
      cancelChipHold();
      window.removeEventListener('blur', cancel);
      document.removeEventListener('visibilitychange', cancel);
    };
  }, []);
  useEffect(() => {
    cancelHold();
    cancelChipHold();
  }, [activeAccount, filter, query]);
  useEffect(() => registerBack?.(() => {
    if (!deleteTarget) return false;
    if (!deleteBusy) setDeleteTarget(null);
    return true;
  }), [registerBack, deleteTarget, deleteBusy]);

  async function removeConversation() {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError('');
    try {
      await onDeleteConversation(deleteTarget);
      setDeleteTarget(null);
    } catch (e: any) {
      setDeleteError(e.message || '删除失败，请重试');
    } finally {
      setDeleteBusy(false);
    }
  }
  const visible = useMemo(() => {
    const live = conversations.filter((c) => !c.archived);
    const active = filter === 'archived' ? conversations.filter((c) => c.archived) : live;
    if (filter === 'unread') return active.filter((c) => c.unread > 0);
    if (filter === 'groups') return active.filter((c) => c.isGroup);
    return active;
  }, [conversations, filter]);

  const account = accounts.find((a) => a.id === activeAccount);
  const activeOpenwa = readOnly ? undefined : accounts.find((a) => a.provider === 'openwa' && a.id === activeAccount);
  const unreadCount = conversations.reduce((n, c) => n + c.unread, 0);

  /* ------------------------------ 新对话：输入陌生号码直接发起（WhatsApp 风格） --- */
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [newChatNumber, setNewChatNumber] = useState('');
  const [newChatBusy, setNewChatBusy] = useState(false);
  const [newChatResult, setNewChatResult] = useState<any>(null);
  const [newChatError, setNewChatError] = useState('');
  const newChatAccountId = activeOpenwa?.id ?? '';

  async function checkNewChatNumber() {
    const number = newChatNumber.replace(/\D/g, '');
    if (!newChatAccountId || !number) {
      setNewChatError('请输入完整手机号（含国家码，例如 86155553478959）');
      return;
    }
    setNewChatError('');
    setNewChatResult(null);
    setNewChatBusy(true);
    try {
      const res = await get<any>(
        `/contacts/check?accountId=${encodeURIComponent(newChatAccountId)}&number=${encodeURIComponent(number)}`,
      );
      setNewChatResult(res);
      if (!res?.onWhatsApp) setNewChatError('该号码没有注册 WhatsApp');
    } catch (e: any) {
      setNewChatError(e.message ?? '检查失败');
    } finally {
      setNewChatBusy(false);
    }
  }

  async function startNewChat(res: any) {
    if (!res?.onWhatsApp || !res.waId) return;
    setNewChatBusy(true);
    try {
      const conv = await post<Conversation>('/conversations', {
        accountId: newChatAccountId,
        waId: res.waId,
        name: res.name || res.verifiedName || res.number,
      });
      setNewChatOpen(false);
      setNewChatResult(null);
      setNewChatNumber('');
      onCreatedConversation?.(conv);
    } catch (e: any) {
      setNewChatError(e.message ?? '发起对话失败');
    } finally {
      setNewChatBusy(false);
    }
  }

  return (
    <div className="list-wrap">
      <header className="list-head">
        <div className="list-title">
          <h1>会话</h1>
          <span className="brand-sub">
            {account ? account.name : accounts.length > 0 ? '请选择账号' : 'WA 客服台'}
          </span>
        </div>
        <div className="list-actions">
          {activeOpenwa && (
            <button
              className="icon-btn"
              title={`用「${activeOpenwa.name}」给陌生号码发起新对话`}
              aria-label="新建对话"
              onClick={() => {
                setNewChatOpen(true);
                setNewChatError('');
                setNewChatResult(null);
              }}
            >
              <IconPlus />
            </button>
          )}
          {activeOpenwa && (
            <button
              className="icon-btn"
              title={syncing ? '正在同步…' : `同步「${activeOpenwa.name}」的历史消息`}
              aria-label="同步历史消息"
              onClick={onSyncAll}
              disabled={syncing}
            >
              {syncing ? <span className="spinner" /> : <IconRefresh />}
            </button>
          )}
          {canSimulate && (
            <button className="icon-btn" title="模拟一条客户消息（测试翻译链路）" aria-label="模拟消息" onClick={onSimulate}>
              <IconZap />
            </button>
          )}
          <button className="icon-btn" title="设置" aria-label="设置" onClick={onOpenSettings}>
            <IconSettings />
          </button>
        </div>
      </header>

      {accounts.length > 1 && (
        <div className="chips" onScroll={cancelChipHold}>
          {accounts.map((a) => (
            <button
              key={a.id}
              className={`chip ${activeAccount === a.id ? 'on' : ''} ${a.archived ? 'chip-backup' : ''}`}
              onPointerDown={a.archived ? (e) => {
                cancelChipHold();
                suppressChipClick.current = null;
                if (!onRequestCloseBackup || !e.isPrimary || e.button !== 0) return;
                const id = a.id;
                chipHold.current = { x: e.clientX, y: e.clientY, id, timer: window.setTimeout(() => {
                  suppressChipClick.current = id;
                  onRequestCloseBackup(id);
                }, 3000) };
              } : undefined}
              onPointerMove={a.archived ? (e) => {
                const current = chipHold.current;
                if (current && Math.hypot(e.clientX - current.x, e.clientY - current.y) > 10) {
                  suppressChipClick.current = current.id;
                  cancelChipHold();
                }
              } : undefined}
              onPointerUp={a.archived ? cancelChipHold : undefined}
              onPointerCancel={a.archived ? cancelChipHold : undefined}
              onPointerLeave={a.archived ? cancelChipHold : undefined}
              onContextMenu={a.archived ? (e) => e.preventDefault() : undefined}
              onClick={(e) => {
                if (a.archived && e.detail !== 0 && suppressChipClick.current === a.id) {
                  e.preventDefault();
                  suppressChipClick.current = null;
                  return;
                }
                suppressChipClick.current = null;
                onAccountChange(a.id);
              }}
              title={a.archived ? `${a.name} · 只读备份（长按 3 秒可关闭）` : `${a.name} · ${a.status}`}
            >
              {a.archived ? (
                <span className="chip-backup-icon" aria-hidden="true">🔒</span>
              ) : (
                <span className={`dot ${/^(connected|ready|online|open|authenticated)$/i.test(a.status) ? 'dot-on' : 'dot-off'}`} />
              )}
              {a.name}
            </button>
          ))}
        </div>
      )}

      <div className="search">
        <IconSearch size={17} />
        <input
          placeholder="搜索联系人或消息"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          aria-label="搜索联系人或消息"
        />
      </div>

      <div className="filter-tabs" role="tablist" aria-label="会话筛选">
        {(
          [
            ['all', '全部'],
            ['unread', unreadCount > 0 ? `未读 ${unreadCount}` : '未读'],
            ['groups', '群组'],
            ['archived', '归档'],
          ] as [Filter, string][]
        ).map(([key, label]) => (
          <button
            key={key}
            role="tab"
            aria-selected={filter === key}
            className={`filter-tab ${filter === key ? 'on' : ''}`}
            onClick={() => setFilter(key)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="conv-list" onScroll={cancelHold}>
        {query.trim() && searchResults.length > 0 && (
          <>
            <h4 className="tpl-cat">消息搜索结果</h4>
            {searchResults.slice(0, 30).map((hit) => (
              <button key={hit.id} className="conv search-hit" onClick={() => onOpenHit(hit)}>
                <Avatar name={hit.contactName || '?'} size={49} />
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

        {visible.length === 0 && (
          <div className="empty-list">
            <p>{filter === 'unread' ? '没有未读会话' : filter === 'groups' ? '没有群组会话' : filter === 'archived' ? '没有归档会话' : '还没有会话'}</p>
            <p className="muted">
              {filter === 'all' ? '连接 WhatsApp 账号或模拟一条消息开始测试' : '换个筛选条件看看'}
            </p>
          </div>
        )}

        {visible.map((c) => {
          const last = c.lastMessage;
          const preview = last ? humanizeMessageText(last.translation || last.text) : '暂无消息';
          const isOut = last?.direction === 'out';
          const clock = c.isGroup ? null : countryClock(c.contact.waId, c.contact.name);
          return (
            <button
              key={c.id}
              data-conv-id={c.id}
              className={`conv ${activeId === c.id ? 'on' : ''} ${c.muted ? 'muted-chat' : ''} ${dropTargetId === c.id ? 'drop-target' : ''}`}
              title={readOnly
                ? '备份只读：点击查看；可直接把文件拖到这一行发送'
                : '点击打开；长按 3 秒、右键或按 Delete 删除会话记录；可直接把文件拖到这一行发送'}
              onDragOver={(e) => {
                if (readOnly || !onDropFiles || !isFileDrag(e.dataTransfer)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                if (dropTargetId !== c.id) setDropTargetId(c.id);
              }}
              onDragLeave={(e) => {
                const next = e.relatedTarget as Node | null;
                if (next && e.currentTarget.contains(next)) return;
                if (dropTargetId === c.id) setDropTargetId(null);
              }}
              onDrop={(e) => {
                if (readOnly || !onDropFiles || !isFileDrag(e.dataTransfer)) return;
                e.preventDefault();
                e.stopPropagation();
                setDropTargetId(null);
                const files = filesFromDataTransfer(e.dataTransfer);
                if (files.length > 0) onDropFiles(c, files);
              }}
              onPointerDown={(e) => {
                cancelHold();
                suppressClick.current = null;
                if (!e.isPrimary || e.button !== 0) return;
                hold.current = { x: e.clientX, y: e.clientY, id: c.id, timer: window.setTimeout(() => {
                  suppressClick.current = c.id;
                  confirmDelete(c);
                }, 3000) };
              }}
              onPointerMove={(e) => {
                const current = hold.current;
                if (current && Math.hypot(e.clientX - current.x, e.clientY - current.y) > 10) {
                  suppressClick.current = current.id;
                  cancelHold();
                }
              }}
              onPointerUp={cancelHold}
              onPointerCancel={cancelHold}
              onPointerLeave={cancelHold}
              onContextMenu={(e) => {
                e.preventDefault();
                if (e.nativeEvent instanceof PointerEvent && e.nativeEvent.pointerType === 'touch') return;
                suppressClick.current = c.id;
                confirmDelete(c);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Delete' || (e.shiftKey && e.key === 'F10')) {
                  e.preventDefault();
                  confirmDelete(c);
                }
              }}
              onClick={(e) => {
                if ((e.detail !== 0 && suppressClick.current === c.id) || deleteTarget) { e.preventDefault(); return; }
                onSelect(c);
              }}
            >
              <Avatar name={contactTitle(c.contact, c.isGroup)} size={49} src={c.contact.avatar} />
              <div className="conv-main">
                <div className="conv-row">
                  <span className="conv-name">
                    <span className="conv-name-text">{contactTitle(c.contact, c.isGroup)}</span>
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
                    {/* Muted chats keep a count, styled grey (.muted-chat .badge) —
                        the operator can still see there are new messages, it just
                        does not shout. Archived chats live in their own tab with no
                        count. The navigation total skips both. */}
                    {c.unread > 0 && !c.archived && (
                      <span className="badge">{c.unread > 99 ? '99+' : c.unread}</span>
                    )}
                  </span>
                </div>
              </div>
            </button>
          );
        })}
      </div>

      <Sheet open={Boolean(deleteTarget)} title="删除会话记录" onClose={() => { if (!deleteBusy) setDeleteTarget(null); }}>
        <div className="form">
          <p>删除与「{deleteTarget ? contactTitle(deleteTarget.contact, deleteTarget.isGroup) : ''}」的会话记录？</p>
          <p className="muted">将清除客服台中的聊天记录并从列表移除，保留联系人和手机 WhatsApp 中的消息。收到新消息或主动发起对话后，会话会重新显示。</p>
          {deleteError && <p className="form-error" role="alert">{deleteError}</p>}
          <button className="btn danger" disabled={deleteBusy} onClick={() => void removeConversation()}>{deleteBusy ? '删除中…' : '删除会话记录'}</button>
          <button className="btn btn-ghost" disabled={deleteBusy} onClick={() => setDeleteTarget(null)}>取消</button>
        </div>
      </Sheet>
      <Sheet open={newChatOpen} title="新对话" onClose={() => setNewChatOpen(false)}>
        <div className="form">
          <div className="kv">
            <span>发送账号</span>
            <strong>{activeOpenwa?.name ?? '未选择 WhatsApp 账号'}</strong>
          </div>
          <Field label="手机号（含国家码）" hint="输入对方号码，先检查是否开通 WhatsApp，再发起对话。">
            <input
              className="input"
              inputMode="tel"
              value={newChatNumber}
              onChange={(e) => setNewChatNumber(e.target.value)}
              placeholder="例如 86155553478959"
              onKeyDown={(e) => {
                if (e.key === 'Enter') void checkNewChatNumber();
              }}
            />
          </Field>
          <button className="btn btn-ghost btn-block" disabled={newChatBusy} onClick={() => void checkNewChatNumber()}>
            {newChatBusy ? '检查中…' : '检查号码'}
          </button>
          {newChatError && <p className="form-error">{newChatError}</p>}
          {newChatResult?.onWhatsApp && (
            <div className="new-chat-result">
              <Avatar
                name={newChatResult.name || newChatResult.number || '?'}
                size={52}
                src={newChatResult.avatar}
              />
              <div className="new-chat-info">
                <strong>{newChatResult.name || newChatResult.verifiedName || '未保存的联系人'}</strong>
                <span className="muted">
                  +{newChatResult.number}
                  {newChatResult.isBusiness ? ' · 商业账号' : ''}
                </span>
              </div>
              <button className="btn btn-primary" disabled={newChatBusy} onClick={() => void startNewChat(newChatResult)}>
                发消息
              </button>
            </div>
          )}
        </div>
      </Sheet>
    </div>
  );
}

export type { ContactListItem };
