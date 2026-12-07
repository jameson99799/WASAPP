import { useEffect, useRef, useState } from 'react';
import { patch, post } from '../api';
import type { ChatTemplate, Conversation, Message } from '../types';
import { LANGS, langLabel } from '../types';
import {
  Avatar, Field, IconBack, IconBook, IconCheck, IconChecks, IconPin, IconRefresh, IconSend, IconSpark, IconX,
  LangPill, Sheet, timeOf,
} from './ui';

interface Props {
  conversation: Conversation;
  messages: Message[];
  templates: ChatTemplate[];
  onBack: () => void;
  onSent: (message: Message) => void;
  onRefreshMessages: () => Promise<void>;
  onConversationUpdated: (conversation: Conversation) => Promise<void>;
  onPinToggle: () => void;
  onToast: (kind: 'ok' | 'err', text: string) => void;
}

const COUNTRIES: Record<string, { name: string; tz: string }> = {
  '55': { name: '巴西', tz: 'America/Sao_Paulo' },
  '1': { name: '美国/加拿大', tz: 'America/New_York' },
  '49': { name: '德国', tz: 'Europe/Berlin' },
  '62': { name: '印尼', tz: 'Asia/Jakarta' },
  '86': { name: '中国', tz: 'Asia/Shanghai' },
  '44': { name: '英国', tz: 'Europe/London' },
  '91': { name: '印度', tz: 'Asia/Kolkata' },
  '234': { name: '尼日利亚', tz: 'Africa/Lagos' },
  '971': { name: '阿联酋', tz: 'Asia/Dubai' },
  '90': { name: '土耳其', tz: 'Europe/Istanbul' },
  '7': { name: '俄罗斯', tz: 'Europe/Moscow' },
  '81': { name: '日本', tz: 'Asia/Tokyo' },
  '82': { name: '韩国', tz: 'Asia/Seoul' },
  '84': { name: '越南', tz: 'Asia/Ho_Chi_Minh' },
  '66': { name: '泰国', tz: 'Asia/Bangkok' },
  '60': { name: '马来西亚', tz: 'Asia/Kuala_Lumpur' },
  '65': { name: '新加坡', tz: 'Asia/Singapore' },
  '63': { name: '菲律宾', tz: 'Asia/Manila' },
};

function regionOf(waId: string) {
  const digits = (waId || '').replace(/\D/g, '');
  for (const len of [3, 2, 1]) {
    const hit = COUNTRIES[digits.slice(0, len)];
    if (hit) return hit;
  }
  return null;
}

function localTime(tz: string): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date());
  } catch {
    return '';
  }
}

function Ticks({ status }: { status: string }) {
  if (status === 'read') return <span className="ticks read"><IconChecks size={14} /></span>;
  if (status === 'delivered') return <span className="ticks"><IconChecks size={14} /></span>;
  return <span className="ticks"><IconCheck size={14} /></span>;
}

export function Chat({ conversation, messages, templates, onBack, onSent, onRefreshMessages, onConversationUpdated, onPinToggle, onToast }: Props) {
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState<'translate' | 'send' | null>(null);
  const [action, setAction] = useState<'sync' | 'translateAll' | null>(null);
  const [translating, setTranslating] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [tplOpen, setTplOpen] = useState(false);
  const [contactOpen, setContactOpen] = useState(false);
  const [savingContact, setSavingContact] = useState(false);
  const [contactForm, setContactForm] = useState({ name: '', language: 'en', targetLang: 'zh', note: '' });
  const scrollRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [messages.length, conversation.id]);

  useEffect(() => {
    setText('');
    setPreview(null);
    setError('');
  }, [conversation.id]);

  function grow() {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 120) + 'px';
  }

  async function doTranslate() {
    if (!text.trim() || busy) return;
    setBusy('translate');
    setError('');
    try {
      const res = await post<{ text: string }>('/translate', {
        text,
        target: conversation.contact.language || 'en',
      });
      setPreview(res.text);
    } catch (e: any) {
      setError(e.message ?? '翻译失败');
    } finally {
      setBusy(null);
    }
  }

  async function doSend() {
    if (!text.trim() || busy) return;
    setBusy('send');
    setError('');
    try {
      const message = await post<Message>(`/conversations/${conversation.id}/messages`, preview
        ? { text, translate: true, targetLang: conversation.contact.language || 'en' }
        : { text });
      onSent(message);
      setText('');
      setPreview(null);
      if (taRef.current) taRef.current.style.height = 'auto';
    } catch (e: any) {
      setError(e.message ?? '发送失败');
      onToast('err', e.message ?? '发送失败');
    } finally {
      setBusy(null);
    }
  }

  async function syncHistory() {
    if (action) return;
    setAction('sync');
    try {
      const r = await post<{ messages: number }>(`/conversations/${conversation.id}/sync-history`, { limit: 100 });
      await onRefreshMessages();
      onToast('ok', `同步了 ${r.messages} 条历史消息`);
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setAction(null);
    }
  }

  async function translateAll() {
    if (action) return;
    setAction('translateAll');
    onToast('ok', '正在翻译本会话…');
    try {
      const r = await post<{ total: number; translated: number; failed: number }>(
        `/conversations/${conversation.id}/translate-messages`,
        { limit: 200 },
      );
      await onRefreshMessages();
      onToast(r.failed ? 'err' : 'ok', `翻译完成：${r.translated} 条${r.failed ? `，失败 ${r.failed} 条` : ''}`);
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setAction(null);
    }
  }

  async function translateOne(messageId: string) {
    if (translating.includes(messageId)) return;
    setTranslating((prev) => [...prev, messageId]);
    try {
      await post(`/messages/${messageId}/translate`);
      await onRefreshMessages();
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setTranslating((prev) => prev.filter((id) => id !== messageId));
    }
  }

  function openContact() {
    setContactForm({
      name: conversation.contact.name,
      language: conversation.contact.language,
      targetLang: conversation.targetLang,
      note: conversation.contact.note ?? '',
    });
    setContactOpen(true);
  }

  async function saveContact() {
    setSavingContact(true);
    try {
      const updated = await patch<Conversation>(`/conversations/${conversation.id}`, contactForm);
      await onConversationUpdated(updated);
      setContactOpen(false);
      onToast('ok', '联系人信息已保存');
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setSavingContact(false);
    }
  }

  const region = regionOf(conversation.contact.waId);

  return (
    <section className="chat">
      <header className="chat-head">
        <button className="icon-btn only-mobile" onClick={onBack} aria-label="返回">
          <IconBack />
        </button>
        <button className="chat-identity" onClick={openContact} title="查看联系人信息">
          <Avatar name={conversation.contact.name} size={40} src={conversation.contact.avatar} />
          <div className="chat-title">
            <strong>{conversation.contact.name}</strong>
            <span className="muted">
              {conversation.contact.waId} · {langLabel(conversation.contact.language)}
              {region ? ` · ${region.name} ${localTime(region.tz)}` : ''}
            </span>
          </div>
        </button>
        <LangPill code={conversation.contact.language} />
        <button className="icon-btn" title="同步历史消息" disabled={action !== null} onClick={syncHistory}>
          <IconRefresh />
        </button>
        <button className="icon-btn accent" title="翻译本会话" disabled={action !== null} onClick={translateAll}>
          <IconSpark />
        </button>
        <button className={`icon-btn ${conversation.pinned ? 'on' : ''}`} onClick={onPinToggle} title="置顶">
          <IconPin />
        </button>
      </header>

      <div className="messages" ref={scrollRef}>
        <div className="day-divider">今天</div>
        {messages.map((m) => (
          <div key={m.id} className={`msg-row ${m.direction}`}>
            <div className="bubble">
              {conversation.isGroup && m.direction === 'in' && m.senderName && (
                <div className="sender-line">
                  <Avatar name={m.senderName} size={18} />
                  <span>{m.senderName}</span>
                </div>
              )}
              <div className="bubble-text">{m.text}</div>
              {m.translation && (
                <div className="bubble-trans">
                  <span className="trans-tag">{m.direction === 'out' ? '原文' : '译文'}</span>
                  <span>{m.translation}</span>
                </div>
              )}
              <div className="bubble-meta">
                {!m.translation && (
                  <button
                    className="msg-trans"
                    title="翻译这条消息"
                    disabled={translating.includes(m.id)}
                    onClick={() => translateOne(m.id)}
                  >
                    {translating.includes(m.id) ? '…' : '译'}
                  </button>
                )}
                <span>{timeOf(m.createdAt)}</span>
                {m.direction === 'out' && <Ticks status={m.status} />}
              </div>
            </div>
          </div>
        ))}
      </div>

      <footer className="composer">
        {preview && (
          <div className="preview-bar">
            <div className="preview-text">
              <span className="trans-tag">将发送</span>
              <span>{preview}</span>
            </div>
            <button className="icon-btn" onClick={() => setPreview(null)} aria-label="取消译文">
              <IconX size={16} />
            </button>
          </div>
        )}
        {error && <div className="composer-error">{error}</div>}
        <div className="composer-row">
          <button className="icon-btn" title="话术" onClick={() => setTplOpen(true)}>
            <IconBook />
          </button>
          <textarea
            ref={taRef}
            className="composer-input"
            rows={1}
            placeholder={`输入消息，可一键翻译`}
            value={text}
            onChange={(e) => { setText(e.target.value); grow(); }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void doSend();
              }
            }}
          />
          <button
            className="icon-btn accent"
            title="翻译草稿"
            disabled={!text.trim() || busy !== null}
            onClick={doTranslate}
          >
            <IconSpark />
          </button>
          <button
            className="send-btn"
            disabled={!text.trim() || busy !== null}
            onClick={doSend}
            aria-label="发送"
          >
            {busy === 'send' ? <span className="spinner" /> : <IconSend />}
          </button>
        </div>
      </footer>

      <Sheet open={tplOpen} title="话术模板" onClose={() => setTplOpen(false)} tall>
        <div className="tpl-list">
          {templates.length === 0 && <p className="muted">还没有话术，去「设置 → 话术」添加</p>}
          {templates.map((t) => (
            <button
              key={t.id}
              className="tpl-item"
              onClick={() => {
                setText(t.body);
                setPreview(null);
                setTplOpen(false);
                setTimeout(() => { taRef.current?.focus(); grow(); }, 50);
              }}
            >
              <div className="tpl-item-head">
                <strong>{t.title}</strong>
                <span className="mini-tag">{t.category}</span>
              </div>
              <p>{t.body}</p>
            </button>
          ))}
        </div>
      </Sheet>

      <Sheet open={contactOpen} title="联系人信息" onClose={() => setContactOpen(false)}>
        <div className="form">
          <div className="contact-top">
            <Avatar name={conversation.contact.name} src={conversation.contact.avatar} size={64} />
            <div className="contact-meta">
              <strong>{conversation.contact.name}</strong>
              <span className="muted">{conversation.contact.waId}</span>
              {region && <span className="muted">{region.name} · 当地 {localTime(region.tz)}</span>}
              <span className="muted">
                {conversation.isGroup ? '群组会话' : '个人会话'} · 对方语言 {langLabel(conversation.contact.language)}
              </span>
            </div>
          </div>
          <Field label="名称 / 备注名">
            <input
              className="input"
              value={contactForm.name}
              onChange={(e) => setContactForm({ ...contactForm, name: e.target.value })}
            />
          </Field>
          <Field label="对方语言（发消息时翻译成）">
            <select
              className="input"
              value={contactForm.language}
              onChange={(e) => setContactForm({ ...contactForm, language: e.target.value })}
            >
              {LANGS.map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}
            </select>
          </Field>
          <Field label="翻译成（你阅读的语言）">
            <select
              className="input"
              value={contactForm.targetLang}
              onChange={(e) => setContactForm({ ...contactForm, targetLang: e.target.value })}
            >
              {LANGS.map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}
            </select>
          </Field>
          <Field label="备注">
            <textarea
              className="input textarea"
              rows={3}
              value={contactForm.note}
              onChange={(e) => setContactForm({ ...contactForm, note: e.target.value })}
            />
          </Field>
          <button className="btn btn-primary btn-block" disabled={savingContact} onClick={saveContact}>
            {savingContact ? '保存中…' : '保存'}
          </button>
        </div>
      </Sheet>
    </section>
  );
}
