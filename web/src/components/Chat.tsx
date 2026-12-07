import { useEffect, useRef, useState } from 'react';
import { post } from '../api';
import type { ChatTemplate, Conversation, Message } from '../types';
import { langLabel } from '../types';
import {
  Avatar, IconBack, IconBook, IconCheck, IconChecks, IconPin, IconSend, IconSpark, IconX,
  LangPill, Sheet, timeOf,
} from './ui';

interface Props {
  conversation: Conversation;
  messages: Message[];
  templates: ChatTemplate[];
  onBack: () => void;
  onSent: (message: Message) => void;
  onPinToggle: () => void;
  onToast: (kind: 'ok' | 'err', text: string) => void;
}

function Ticks({ status }: { status: string }) {
  if (status === 'read') return <span className="ticks read"><IconChecks size={14} /></span>;
  if (status === 'delivered') return <span className="ticks"><IconChecks size={14} /></span>;
  return <span className="ticks"><IconCheck size={14} /></span>;
}

export function Chat({ conversation, messages, templates, onBack, onSent, onPinToggle, onToast }: Props) {
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState<'translate' | 'send' | null>(null);
  const [error, setError] = useState('');
  const [tplOpen, setTplOpen] = useState(false);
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

  return (
    <section className="chat">
      <header className="chat-head">
        <button className="icon-btn only-mobile" onClick={onBack} aria-label="返回">
          <IconBack />
        </button>
        <Avatar name={conversation.contact.name} size={40} />
        <div className="chat-title">
          <strong>{conversation.contact.name}</strong>
          <span className="muted">
            {conversation.contact.waId} · {langLabel(conversation.contact.language)}
          </span>
        </div>
        <LangPill code={conversation.contact.language} />
        <button className={`icon-btn ${conversation.pinned ? 'on' : ''}`} onClick={onPinToggle} title="置顶">
          <IconPin />
        </button>
      </header>

      <div className="messages" ref={scrollRef}>
        <div className="day-divider">今天</div>
        {messages.map((m) => (
          <div key={m.id} className={`msg-row ${m.direction}`}>
            <div className="bubble">
              <div className="bubble-text">{m.text}</div>
              {m.translation && (
                <div className="bubble-trans">
                  <span className="trans-tag">{m.direction === 'out' ? '原文' : '译文'}</span>
                  <span>{m.translation}</span>
                </div>
              )}
              <div className="bubble-meta">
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
    </section>
  );
}
