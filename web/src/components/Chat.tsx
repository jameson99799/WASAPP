import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { del, get, getApiBase, getToken, patch, post, put } from '../api';
import type { ChatTemplate, Conversation, ConversationDetails, GroupParticipant, Message, SettingsInfo } from '../types';
import { LANGS, langZh, DEFAULT_DRAFT_LANGS } from '../types';
import { regionOf, regionOfName, localTime } from '../timezone';
import { contactTitle, contactSubtitle, formatPhone, formatMentions, senderTitle, digitsOf } from '../contact';
import { saveMedia } from '../mediaSave';
import { WhatsAppText } from './format';
import { EmojiPicker } from './EmojiPicker';
import { MediaInline, fetchMediaBlob } from './MediaInline';
import {
  Avatar, Field, IconBack, IconBook, IconCheck, IconChecks, IconCopy, IconPaperclip, IconPin, IconRefresh, IconSend, IconSpark, IconX,
  LangPill, Sheet, timeOf,
} from './ui';

interface Props {
  conversation: Conversation;
  messages: Message[];
  templates: ChatTemplate[];
  conversations: Conversation[];
  settings: SettingsInfo;
  typing: boolean;
  onBack: () => void;
  onSent: (message: Message) => void;
  onMessageUpdated: (message: Message) => void;
  onRefreshMessages: () => Promise<void>;
  onConversationUpdated: (conversation: Conversation) => Promise<void>;
  onConversationDeleted: () => Promise<void>;
  onPinToggle: () => void;
  onToast: (kind: 'ok' | 'err', text: string) => void;
}

function dayLabel(ts: number): string {
  if (!ts) return '日期未知';
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return '今天';
  const yesterday = new Date(now.getTime() - 86400000);
  if (d.toDateString() === yesterday.toDateString()) return '昨天';
  const sameYear = d.getFullYear() === now.getFullYear();
  return sameYear
    ? `${d.getMonth() + 1}月${d.getDate()}日`
    : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

interface SyncJobInfo {
  status: string;
  total: number;
  fetched: number;
  inserted?: number;
  error?: string;
}

function Ticks({ status }: { status: string }) {
  if (status === 'read') return <span className="ticks read"><IconChecks size={14} /></span>;
  if (status === 'delivered') return <span className="ticks"><IconChecks size={14} /></span>;
  return <span className="ticks"><IconCheck size={14} /></span>;
}

export function Chat({ conversation, messages, templates, conversations, settings, typing, onBack, onSent, onMessageUpdated, onRefreshMessages, onConversationUpdated, onConversationDeleted, onPinToggle, onToast }: Props) {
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
  const [replyTo, setReplyTo] = useState<{ id: string; waMessageId: string; text: string } | null>(null);
  const [reactFor, setReactFor] = useState<string | null>(null);
  const [syncJob, setSyncJob] = useState<SyncJobInfo | null>(null);
  const [mediaView, setMediaView] = useState<{ url: string; type: string; name: string } | null>(null);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [transcribing, setTranscribing] = useState<string[]>([]);
  const [menuMsg, setMenuMsg] = useState<Message | null>(null);
  const [editMsg, setEditMsg] = useState<Message | null>(null);
  const [editText, setEditText] = useState('');
  const [forwardMsg, setForwardMsg] = useState<Message | null>(null);
  const [headerMenu, setHeaderMenu] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [attachMode, setAttachMode] = useState<'media' | 'sticker' | 'album'>('media');
  const [richMode, setRichMode] = useState<'location' | 'contact' | 'poll' | null>(null);
  const [richForm, setRichForm] = useState({
    lat: '',
    lng: '',
    description: '',
    name: '',
    number: '',
    question: '',
    options: '',
  });
  const [groupForm, setGroupForm] = useState({ subject: '', description: '', member: '' });
  const [invite, setInvite] = useState('');
  const [groupSettings, setGroupSettings] = useState<{ isAnnounce: boolean; isLocked: boolean } | null>(null);
  const [joinRequests, setJoinRequests] = useState<any[]>([]);
  const [labels, setLabels] = useState<any[]>([]);
  const [chatLabels, setChatLabels] = useState<any[]>([]);
  const [details, setDetails] = useState<ConversationDetails | null>(null);
  const [presence, setPresence] = useState<{ state: string; lastSeen: number | null; groupOnlineCount: number | null } | null>(
    null,
  );
  const [memberView, setMemberView] = useState<GroupParticipant | null>(null);
  const [receiptView, setReceiptView] = useState<{ status: string; receipts: any } | null>(null);
  const [reactionsView, setReactionsView] = useState<any[] | null>(null);
  const [voteMsg, setVoteMsg] = useState<Message | null>(null);
  const [voteOptions, setVoteOptions] = useState('');
  const [templateOpen, setTemplateOpen] = useState(false);
  const [providerTemplates, setProviderTemplates] = useState<any[]>([]);
  const [templateVars, setTemplateVars] = useState('');
  const [supportsTemplate, setSupportsTemplate] = useState(true);
  const groupPicRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastScrollConvRef = useRef<string>('');
  const taRef = useRef<HTMLTextAreaElement>(null);
  const activeConvIdRef = useRef(conversation.id);

  useEffect(() => {
    activeConvIdRef.current = conversation.id;
  }, [conversation.id]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || messages.length === 0) return;
    if (lastScrollConvRef.current !== conversation.id) {
      // Opening a chat: jump straight to the newest message, no animated scroll.
      el.scrollTop = el.scrollHeight;
      lastScrollConvRef.current = conversation.id;
      return;
    }
    // New messages while reading history must not yank the operator away from
    // the old messages — the ResizeObserver below already follows the bottom
    // when we're near it.
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    if (nearBottom) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [messages.length, conversation.id]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 140) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [conversation.id]);

  useEffect(() => {
    // Switching conversations must close and clear every transient state:
    // leftover Sheets would happily submit the previous chat's form data
    // (contact profile, vote, template…) into the newly opened conversation.
    setText('');
    setPreview(null);
    setError('');
    setReplyTo(null);
    setReactFor(null);
    setDetails(null);
    setPresence(null);
    setContactOpen(false);
    setHeaderMenu(false);
    setAttachOpen(false);
    setAttachMode('media');
    setRichMode(null);
    setMenuMsg(null);
    setEditMsg(null);
    setEditText('');
    setForwardMsg(null);
    setMemberView(null);
    setReceiptView(null);
    setReactionsView(null);
    setVoteMsg(null);
    setVoteOptions('');
    setTemplateOpen(false);
    setTemplateVars('');
    setSyncJob(null);
  }, [conversation.id]);

  useEffect(() => {
    let cancelled = false;
    let timer: number | null = null;
    const load = async () => {
      try {
        const value = await get<any>(`/conversations/${conversation.id}/presence`);
        if (!cancelled) setPresence(value ?? null);
      } catch {
        /* presence is best effort */
      }
    };
    void post(`/conversations/${conversation.id}/presence/subscribe`).catch(() => {});
    void load();
    timer = window.setInterval(load, 30_000);
    return () => {
      cancelled = true;
      if (timer) window.clearInterval(timer);
    };
  }, [conversation.id]);

  useEffect(() => {
    if (!details?.isGroup) return;
    setGroupForm((prev) => ({
      ...prev,
      subject: details.group?.name ?? prev.subject,
      description: details.group?.description ?? prev.description,
    }));
  }, [details]);

  useEffect(() => {
    if (!contactOpen) return;
    get<any[]>(`/labels?accountId=${encodeURIComponent(conversation.accountId)}`)
      .then(setLabels)
      .catch(() => setLabels([]));
    get<any[]>(`/conversations/${conversation.id}/labels`)
      .then(setChatLabels)
      .catch(() => setChatLabels([]));
  }, [contactOpen, conversation.id, conversation.accountId]);

  useEffect(() => {
    if (!conversation.isGroup) return;
    let cancelled = false;
    let timer: number | null = null;
    const load = async (attempt: number) => {
      try {
        const d = await get<ConversationDetails>(`/conversations/${conversation.id}/details`);
        if (cancelled) return;
        setDetails(d);
        if (d.isGroup && d.participants.length === 0 && attempt < 4) {
          timer = window.setTimeout(() => void load(attempt + 1), 1600);
        }
      } catch {
        if (!cancelled && attempt < 4) {
          timer = window.setTimeout(() => void load(attempt + 1), 1800);
        }
      }
    };
    void load(0);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [conversation.id, conversation.isGroup]);

  useEffect(() => {
    if (!text.trim()) {
      void post(`/conversations/${conversation.id}/typing`, { state: 'paused' }).catch(() => {});
      return;
    }
    const timer = window.setTimeout(() => {
      void post(`/conversations/${conversation.id}/typing`, { state: 'typing' }).catch(() => {});
    }, 1200);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, conversation.id]);

  async function copyMessage(message: Message) {
    await navigator.clipboard.writeText(message.text).catch(() => {});
    onToast('ok', '已复制');
  }

  async function deleteMsg(message: Message) {
    if (!window.confirm('删除这条消息（所有人）？')) return;
    try {
      await del(`/messages/${message.id}`);
      await onRefreshMessages();
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function saveEdit() {
    if (!editMsg || !editText.trim()) return;
    try {
      await patch(`/messages/${editMsg.id}`, { text: editText });
      setEditMsg(null);
      await onRefreshMessages();
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function toggleStar(message: Message) {
    try {
      await patch(`/messages/${message.id}`, { starred: !message.starred });
      await onRefreshMessages();
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function forwardTo(target: Conversation) {
    if (!forwardMsg) return;
    try {
      await post(`/messages/${forwardMsg.id}/forward`, { conversationId: target.id });
      setForwardMsg(null);
      await onRefreshMessages();
      onToast('ok', `已转发给 ${target.contact.name}`);
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function loadReceipts(message: Message) {
    try {
      const data = await get<{ status: string; receipts: any }>(`/messages/${message.id}/receipts`);
      setReceiptView({ status: data.status, receipts: data.receipts });
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function loadReactions(message: Message) {
    try {
      setReactionsView(await get<any[]>(`/messages/${message.id}/reactions`));
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function togglePin(message: Message, pinned: boolean) {
    try {
      await post(`/messages/${message.id}/pin`, { pinned });
      onToast('ok', pinned ? '已置顶消息' : '已取消置顶');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function submitVote() {
    if (!voteMsg) return;
    const options = voteOptions.split('\n').map((v) => v.trim()).filter(Boolean);
    if (options.length === 0) return;
    try {
      await post(`/conversations/${conversation.id}/poll/vote`, {
        pollMessageId: voteMsg.waMessageId || voteMsg.id,
        options,
      });
      setVoteMsg(null);
      setVoteOptions('');
      onToast('ok', '已投票');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function openTemplates() {
    setTemplateOpen(true);
    try {
      const list = await get<any[]>(`/provider-templates?accountId=${encodeURIComponent(conversation.accountId)}`);
      setProviderTemplates(Array.isArray(list) ? list : []);
      setSupportsTemplate(true);
    } catch {
      setSupportsTemplate(false);
      setProviderTemplates([]);
    }
  }

  async function sendTemplate(tpl: any) {
    const vars: Record<string, string> = {};
    templateVars
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .forEach((line) => {
        const [k, ...rest] = line.split('=');
        if (k && rest.length) vars[k.trim()] = rest.join('=').trim();
      });
    try {
      await post(`/conversations/${conversation.id}/template`, {
        templateId: tpl?.id,
        templateName: tpl?.name,
        vars,
      });
      setTemplateOpen(false);
      await onRefreshMessages();
      onToast('ok', '模板消息已发送');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function uploadGroupPic(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) return onToast('err', '请选择图片');
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        await put(`/conversations/${conversation.id}/group/picture`, {
          base64: String(reader.result).split(',')[1],
          mimetype: file.type,
        });
        onToast('ok', '群头像已更新');
      } catch (e: any) {
        onToast('err', e.message);
      }
    };
    reader.readAsDataURL(file);
  }

  async function removeGroupPic() {
    try {
      await del(`/conversations/${conversation.id}/group/picture`);
      onToast('ok', '群头像已删除');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function revokeInvite() {
    try {
      const data = await post<any>(`/conversations/${conversation.id}/group/invite/revoke`);
      setInvite(String(data?.inviteLink ?? data?.link ?? ''));
      onToast('ok', '已重置邀请链接');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function saveMemberLabel() {
    const label = window.prompt('设置我在本群的昵称标签（留空清除）：');
    if (label === null) return;
    try {
      await put(`/conversations/${conversation.id}/group/member-label`, { label });
      onToast('ok', '群昵称标签已更新');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function pinChatProvider() {
    try {
      await post(`/conversations/${conversation.id}/pin`, { pinned: !conversation.pinned });
      onToast('ok', conversation.pinned ? '已取消置顶会话' : '已置顶会话');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function clickButton(message: Message) {
    const buttonId = window.prompt('输入按钮 ID（或按钮文字）：');
    if (!buttonId) return;
    try {
      await post(`/conversations/${conversation.id}/button`, {
        messageId: message.waMessageId || message.id,
        buttonId,
        text: buttonId,
      });
      onToast('ok', '已点击按钮');
      await onRefreshMessages();
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function applyFlag(input: { muted?: boolean; archived?: boolean; unread?: boolean }) {
    setHeaderMenu(false);
    try {
      const updated = await patch<Conversation>(`/conversations/${conversation.id}`, input);
      await onConversationUpdated(updated);
      onToast('ok', input.unread ? '已标为未读' : input.muted !== undefined ? (input.muted ? '已静音' : '已取消静音') : input.archived ? '已归档' : '已取消归档');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  useEffect(() => {
    let cancelled = false;
    let timer: number | null = null;
    const tick = async () => {
      try {
        const r = await get<SyncJobInfo>(`/conversations/${conversation.id}/sync-status`);
        if (!cancelled) setSyncJob(r);
      } catch {
        /* ignore */
      }
    };
    void tick();
    if (syncJob?.status === 'running') {
      timer = window.setInterval(tick, 1200);
    }
    return () => {
      cancelled = true;
      if (timer) window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation.id, syncJob?.status]);

  const prevSync = useRef<string | null>(null);
  useEffect(() => {
    const status = syncJob?.status ?? null;
    if (prevSync.current === 'running' && status && status !== 'running') {
      void onRefreshMessages();
      if (status === 'done') onToast('ok', `同步完成：${syncJob?.fetched ?? 0} 条`);
      else onToast('err', `同步失败：${syncJob?.error ?? ''}`);
    }
    prevSync.current = status;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncJob?.status]);

  function grow() {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 120) + 'px';
  }

  function insertEmoji(emoji: string) {
    const ta = taRef.current;
    const start = ta?.selectionStart ?? text.length;
    const end = ta?.selectionEnd ?? text.length;
    const next = text.slice(0, start) + emoji + text.slice(end);
    setText(next);
    if (preview) setPreview(null);
    requestAnimationFrame(() => {
      ta?.focus();
      const pos = start + emoji.length;
      ta?.setSelectionRange(pos, pos);
      grow();
    });
  }

  function draftTarget(): string {
    const configured = conversation.draftLang || '';
    if (configured === 'contact') return conversation.contact.language || 'en';
    if (configured) return configured;
    // AUTO: Chinese draft → customer language, otherwise translate into our reading language.
    if (/[\u4e00-\u9fff]/.test(text)) return conversation.contact.language || 'en';
    return conversation.targetLang || 'zh';
  }

  async function doTranslate() {
    if (!text.trim() || busy) return;
    setBusy('translate');
    setError('');
    const convId = conversation.id;
    // The stream may outlive this conversation; every setPreview below must be
    // ignored once the operator has switched chats, otherwise chat A's
    // translation lands in chat B's composer.
    const stillHere = () => activeConvIdRef.current === convId;
    const setPreviewSafe = (value: string) => {
      if (stillHere()) setPreview(value);
    };
    const target = draftTarget();
    const fallback = async () => {
      const result = await post<{ text: string }>('/translate', {
        text,
        target,
        noCache: Boolean(preview),
      });
      setPreviewSafe(result.text);
    };
    try {
      let streamed = false;
      try {
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 45_000);
        const res = await fetch(`${getApiBase()}/api/translate/stream`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${getToken()}`,
          },
          body: JSON.stringify({ text, target, noCache: Boolean(preview) }),
          signal: controller.signal,
        }).finally(() => window.clearTimeout(timer));
        if (!res.ok || !res.body || !(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
          throw new Error('stream unavailable');
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let finalText = '';
        let streamError = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            try {
              const payload = JSON.parse(trimmed.slice(5).trim());
              if (typeof payload.partial === 'string') {
                streamed = true;
                setPreviewSafe(payload.partial);
              }
              if (payload.done && typeof payload.text === 'string') finalText = payload.text;
              if (payload.error) streamError = String(payload.error);
            } catch {
              /* ignore keepalive */
            }
          }
        }
        if (streamError) throw new Error(streamError);
        if (!streamed && !finalText) throw new Error('stream empty');
        if (finalText) setPreviewSafe(finalText);
      } catch (streamError: any) {
        // Android WebView / proxies can refuse or buffer SSE. Always fall back to the plain API.
        if (streamed) throw streamError;
        await fallback();
      }
      if (preview && stillHere()) onToast('ok', '已重新翻译');
    } catch (e: any) {
      if (stillHere()) setError(e.message ?? '翻译失败');
    } finally {
      setBusy(null);
    }
  }

  async function doSend() {
    if (!text.trim() || busy) return;
    setBusy('send');
    setError('');
    try {
      const message = await post<Message>(`/conversations/${conversation.id}/messages`, {
        text,
        replyToWaId: replyTo?.waMessageId,
      });
      onSent(message);
      setText('');
      setPreview(null);
      setReplyTo(null);
      void post(`/conversations/${conversation.id}/typing`, { state: 'paused' }).catch(() => {});
      if (taRef.current) taRef.current.style.height = 'auto';
    } catch (e: any) {
      setError(e.message ?? '发送失败');
      onToast('err', e.message ?? '发送失败');
    } finally {
      setBusy(null);
    }
  }

  async function sendTranslated() {
    if (!preview || !text.trim() || busy) return;
    setBusy('send');
    setError('');
    try {
      const message = await post<Message>(`/conversations/${conversation.id}/messages`, {
        text,
        sendText: preview,
        originalText: text,
        targetLang: draftTarget(),
        replyToWaId: replyTo?.waMessageId,
      });
      onSent(message);
      setText('');
      setPreview(null);
      setReplyTo(null);
      void post(`/conversations/${conversation.id}/typing`, { state: 'paused' }).catch(() => {});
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
      const job = await post<SyncJobInfo>(`/conversations/${conversation.id}/sync-full`);
      setSyncJob(job);
      onToast('ok', '已开始同步全部消息…');
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setAction(null);
    }
  }

  async function react(messageId: string, emoji: string) {
    setReactFor(null);
    try {
      const updated = await post<Message>(`/messages/${messageId}/react`, { emoji });
      onMessageUpdated(updated);
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function openMedia(message: Message) {
    try {
      const blob = await fetchMediaBlob(message.id);
      // Never revoke here: blob.url belongs to the shared MediaInline cache and
      // is still referenced by the inline <img>/<video> in the chat. Revoking
      // it broke every previously-seen thumbnail (cracked images).
      setMediaView({ url: blob.url, type: blob.type, name: message.text || 'file' });
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  function closeMedia() {
    setMediaView(null);
  }

  async function saveView() {
    if (!mediaView) return;
    try {
      const result = await saveMedia(mediaView.url, mediaView.name, mediaView.type);
      if (result === 'saved') onToast('ok', '已保存到手机“下载”目录');
      else if (result === 'downloaded') onToast('ok', '已开始下载');
      else if (result === 'shared') onToast('ok', '已打开保存/分享面板');
    } catch (e: any) {
      onToast('err', e.message ?? '保存失败');
    }
  }

  async function transcribe(message: Message) {
    if (transcribing.includes(message.id)) return;
    setTranscribing((prev) => [...prev, message.id]);
    onToast('ok', '正在把语音转成文字…');
    try {
      const updated = await post<Message>(`/messages/${message.id}/transcribe`);
      onMessageUpdated(updated);
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setTranscribing((prev) => prev.filter((id) => id !== message.id));
    }
  }

  async function pickFile(event: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (files.length === 0) return;
    const readFile = (file: File) =>
      new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error ?? new Error('读取失败'));
        reader.readAsDataURL(file);
      });
    try {
      if (attachMode === 'album') {
        const items = [];
        for (const file of files.slice(0, 30)) {
          if (!file.type.startsWith('image/')) continue;
          if (file.size > 25 * 1024 * 1024) throw new Error('单张图片不能超过 25MB');
          const data = await readFile(file);
          items.push({ base64: data.split(',')[1], mimetype: file.type, caption: '' });
        }
        if (items.length < 2) throw new Error('相册至少选择 2 张图片');
        await post(`/conversations/${conversation.id}/album`, { items });
      } else {
        const file = files[0];
        if (file.size > 25 * 1024 * 1024) throw new Error('文件超过 25MB');
        const data = await readFile(file);
        const base64 = data.split(',')[1];
        if (attachMode === 'sticker') {
          await post(`/conversations/${conversation.id}/sticker`, {
            base64,
            mimetype: file.type || 'image/webp',
            filename: file.name,
          });
        } else {
          await post(`/conversations/${conversation.id}/media`, {
            base64,
            mimetype: file.type || 'application/octet-stream',
            filename: file.name,
          });
        }
      }
      setAttachOpen(false);
      await onRefreshMessages();
      onToast('ok', '已发送');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function sendRich() {
    if (!richMode) return;
    try {
      if (richMode === 'location') {
        await post(`/conversations/${conversation.id}/location`, {
          latitude: Number(richForm.lat),
          longitude: Number(richForm.lng),
          description: richForm.description,
        });
      } else if (richMode === 'contact') {
        await post(`/conversations/${conversation.id}/contact`, {
          name: richForm.name,
          number: richForm.number,
        });
      } else {
        await post(`/conversations/${conversation.id}/poll`, {
          name: richForm.question,
          options: richForm.options
            .split('\n')
            .map((item) => item.trim())
            .filter(Boolean),
        });
      }
      setRichMode(null);
      await onRefreshMessages();
      onToast('ok', '已发送');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function groupAction(action: 'add' | 'remove' | 'promote' | 'demote', id?: string) {
    const participants = id ? [id] : groupForm.member.split(/[\s,;]+/).filter(Boolean);
    if (participants.length === 0) return;
    try {
      await post(`/conversations/${conversation.id}/group/participants`, { action, participants });
      setGroupForm((prev) => ({ ...prev, member: '' }));
      const d = await get<ConversationDetails>(`/conversations/${conversation.id}/details`);
      setDetails(d);
      onToast('ok', '群成员已更新');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function saveGroup() {
    try {
      const updated = await patch<Conversation>(`/conversations/${conversation.id}/group`, {
        subject: groupForm.subject,
        description: groupForm.description,
      });
      await onConversationUpdated(updated);
      onToast('ok', '群资料已更新');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function loadInvite() {
    try {
      const data = await get<any>(`/conversations/${conversation.id}/group/invite`);
      setInvite(String(data?.inviteLink ?? data?.link ?? ''));
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function loadGroupAdmin() {
    try {
      const [settings, requests] = await Promise.all([
        get<any>(`/conversations/${conversation.id}/group/settings`),
        get<any[]>(`/conversations/${conversation.id}/group/requests`),
      ]);
      if (settings) {
        setGroupSettings({
          isAnnounce: Boolean(settings.isAnnounce ?? settings.announce),
          isLocked: Boolean(settings.isLocked ?? settings.restrict),
        });
      }
      setJoinRequests(Array.isArray(requests) ? requests : []);
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function saveGroupSettings(next: { isAnnounce: boolean; isLocked: boolean }) {
    try {
      await put(`/conversations/${conversation.id}/group/settings`, next);
      setGroupSettings(next);
      onToast('ok', '群设置已保存');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function handleRequest(request: any, approve: boolean) {
    const participant = String(request?.participantId ?? request?.participant ?? request?.id ?? '');
    try {
      await post(`/conversations/${conversation.id}/group/requests/${encodeURIComponent(participant)}`, {
        approve,
        participant,
      });
      setJoinRequests((prev) => prev.filter((item) => String(item?.participantId ?? item?.id) !== String(request.participantId ?? request.id)));
      onToast('ok', approve ? '已同意入群' : '已拒绝入群');
    } catch (e: any) {
      onToast('err', e.message);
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

  async function translateOne(messageId: string, force = false) {
    if (translating.includes(messageId)) return;
    setTranslating((prev) => [...prev, messageId]);
    try {
      const updated = await post<Message>(`/messages/${messageId}/translate`, { noCache: force });
      onMessageUpdated(updated);
      if (force) onToast('ok', '已重新翻译');
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setTranslating((prev) => prev.filter((id) => id !== messageId));
    }
  }

  async function openContact() {
    setContactForm({
      name: conversation.contact.name,
      language: conversation.contact.language,
      targetLang: conversation.targetLang,
      note: conversation.contact.note ?? '',
    });
    setContactOpen(true);
    try {
      const d = await get<ConversationDetails>(`/conversations/${conversation.id}/details`);
      setDetails(d);
    } catch {
      /* details are best effort */
    }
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

  const region = conversation.isGroup
    ? null
    : regionOf(conversation.contact.waId) ?? regionOfName(conversation.contact.name);
  const draftChoices = (settings.draftLangs && settings.draftLangs.length > 0 ? settings.draftLangs : DEFAULT_DRAFT_LANGS).filter(
    (code) => code === 'contact' || LANGS.some((l) => l.code === code),
  );
  const currentDraft = conversation.draftLang ?? '';
  const missingDraft = currentDraft && currentDraft !== 'contact' && !draftChoices.includes(currentDraft);
  const regionClock = region ? localTime(region.tz) : '';
  const participants: GroupParticipant[] = details?.participants ?? [];
  const presenceText = (() => {
    if (!presence) return '';
    if (conversation.isGroup) {
      return presence.groupOnlineCount ? `${presence.groupOnlineCount} 人在线` : '';
    }
    if (presence.state === 'composing') return '正在输入…';
    if (presence.state === 'recording') return '正在录音…';
    if (presence.state === 'available') return '在线';
    if (presence.lastSeen) {
      return `最后上线 ${new Date(presence.lastSeen).toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })}`;
    }
    return '';
  })();
  const participantName = (p: GroupParticipant) =>
    !/^[+\d\s()-]+$/.test(p.name) && p.name
      ? p.name
      : p.pushName
        ? `~${p.pushName}`
        : formatPhone(p.number || '') || p.waId;
  const participantOf = (message: Message) => {
    const ids = Array.from(
      new Set([message.senderPhone, message.senderId].map((value) => digitsOf(value)).filter(Boolean)),
    );
    if (ids.length === 0) {
      const name = String(message.senderName ?? '').trim();
      return name
        ? participants.find((p) => p.name === name || p.pushName === name) ?? null
        : null;
    }
    return (
      participants.find((p) =>
        ids.some(
          (id) =>
            (p.number && digitsOf(p.number).endsWith(id.slice(-10))) ||
            (p.lid && digitsOf(p.lid) === id) ||
            (p.lids ?? []).some((lid) => digitsOf(lid) === id) ||
            (p.waId && digitsOf(p.waId) === id),
        ),
      ) ?? null
    );
  };
  const senderInfo = (message: Message) => {
    const ids = Array.from(
      new Set([message.senderPhone, message.senderId].map((value) => digitsOf(value)).filter(Boolean)),
    );
    const participant = participantOf(message);
    const phone =
      participant?.number ||
      (ids.map((id) => details?.senderPhones?.[id]).find(Boolean) as string | undefined) ||
      message.senderPhone;
    const avatar =
      participant?.avatar ||
      (ids.map((id) => details?.senderAvatars?.[id]).find(Boolean) as string | undefined) ||
      null;
    const title = senderTitle({ ...message, senderPhone: phone ?? null }, participants);
    return { participant, phone: phone ?? null, avatar, title, ids };
  };

  return (
    <section className="chat">
      <header className="chat-head">
        <button className="icon-btn only-mobile" onClick={onBack} aria-label="返回">
          <IconBack />
        </button>
        <button className="chat-identity" onClick={openContact} title="查看联系人信息">
          <Avatar name={contactTitle(conversation.contact, conversation.isGroup)} size={40} src={conversation.contact.avatar} />
          <div className="chat-title">
            <strong>
              {contactTitle(conversation.contact, conversation.isGroup)}
              {(conversation.contact.isBusiness || conversation.contact.verifiedName) && (
                <span className="biz-badge">官方</span>
              )}
              {conversation.isGroup && <span className="mini-tag">群</span>}
            </strong>
            <span className="muted">
              {conversation.isGroup
                ? details?.participants?.length
                  ? `${details.participants.length} 位成员`
                  : '群组会话'
                : contactSubtitle(conversation.contact)}
              {region ? (
                <>
                  {' · '}
                  <span style={{ color: settings.timeColor }}>{region.name} {regionClock}</span>
                </>
              ) : null}
              {presenceText ? (
                <>
                  {' · '}
                  <span className="presence-text">{presenceText}</span>
                </>
              ) : null}
            </span>
          </div>
        </button>
        <LangPill code={conversation.contact.language} />
        <button className="icon-btn" title="同步全部历史消息" disabled={action !== null || syncJob?.status === 'running'} onClick={syncHistory}>
          <IconRefresh />
        </button>
        <button className="icon-btn accent" title="翻译本会话" disabled={action !== null} onClick={translateAll}>
          <IconSpark />
        </button>
        <button className={`icon-btn pin-toggle ${conversation.pinned ? 'on' : ''}`} onClick={onPinToggle} title="置顶">
          <IconPin />
        </button>
        <button className="icon-btn" title="更多" onClick={() => setHeaderMenu(true)}>
          ⋮
        </button>
      </header>

      {typing && <div className="typing-indicator">{conversation.contact.name} 正在输入…</div>}

      {syncJob && (syncJob.status === 'running' || syncJob.status === 'done' || syncJob.status === 'error') && (
        <div className="sync-banner">
          <span>
            {syncJob.status === 'running'
              ? `同步中 ${syncJob.fetched}/${syncJob.total || '…'}`
              : syncJob.status === 'done'
                ? `已同步 ${syncJob.fetched} 条`
                : `同步失败：${syncJob.error ?? ''}`}
          </span>
          {syncJob.status === 'running' && (
            <span className="sync-bar">
              <i style={{ width: `${syncJob.total > 0 ? Math.min(100, Math.round((syncJob.fetched / syncJob.total) * 100)) : 8}%` }} />
            </span>
          )}
        </div>
      )}

      <div className="messages" ref={scrollRef}>
        {messages.map((m, index) => {
          const previous = messages[index - 1];
          const newDay = !previous || new Date(previous.createdAt).toDateString() !== new Date(m.createdAt).toDateString();
          return (
            <Fragment key={m.id}>
              {newDay && <div className="day-divider">{dayLabel(m.createdAt)}</div>}
              <div className={`msg-row ${m.direction}`}>
                <div className="bubble">
                  {conversation.isGroup && m.direction === 'in' && (() => {
                    const info = senderInfo(m);
                    return (
                      <button
                        className="sender-line"
                        onClick={() => {
                          if (info.participant) {
                            setMemberView(info.participant);
                            return;
                          }
                          if (!info.phone && !info.avatar) return;
                          setMemberView({
                            id: `sender-${m.id}`,
                            waId: info.ids[0] ?? '',
                            lid: info.ids[0] ?? null,
                            lids: info.ids,
                            name: info.title,
                            pushName: m.senderName,
                            number: info.phone,
                            avatar: info.avatar,
                            isAdmin: false,
                            isSuperAdmin: false,
                            isMe: false,
                          });
                        }}
                      >
                        <Avatar name={info.title} size={20} src={info.avatar} />
                        <span>{info.title}</span>
                      </button>
                    );
                  })()}
                  <div className="bubble-text"><WhatsAppText text={formatMentions(m.text, participants, details?.senderPhones ?? {})} /></div>
                  {m.type !== 'text' && m.waMessageId && (
                    <MediaInline
                      message={m}
                      auto={
                        (m.type === 'image' || m.type === 'sticker')
                          ? settings.autoLoadImages
                          : m.type === 'video'
                            ? settings.autoLoadVideos
                            : m.type === 'audio' || m.type === 'voice' || m.type === 'ptt'
                              ? settings.autoLoadAudio
                              : false
                      }
                      onOpen={() => openMedia(m)}
                    />
                  )}
                  {(m.type === 'audio' || m.type === 'voice') && (
                    <div className="voice-box">
                      {m.transcript ? (
                        <>
                          <div className="voice-transcript">{m.transcript}</div>
                          {m.transcriptTranslation && (
                            <>
                              <button
                                className="trans-divider"
                                title="点击重新转写并翻译"
                                disabled={transcribing.includes(m.id)}
                                onClick={() => transcribe(m)}
                              />
                              <div className="bubble-trans">
                                <span className="trans-tag">译文</span>
                                <span>{m.transcriptTranslation}</span>
                              </div>
                            </>
                          )}
                        </>
                      ) : (
                        <button
                          className="media-btn"
                          disabled={transcribing.includes(m.id)}
                          onClick={() => transcribe(m)}
                        >
                          {transcribing.includes(m.id) ? '转写中…' : '语音转文字'}
                        </button>
                      )}
                    </div>
                  )}
                  {m.translation && m.direction === 'in' && m.type !== 'audio' && m.type !== 'voice' && m.type !== 'ptt' && (
                    <button
                      className="trans-divider"
                      title="点击重新翻译（忽略缓存）"
                      disabled={translating.includes(m.id)}
                      onClick={() => translateOne(m.id, true)}
                    />
                  )}
                  {m.translation && m.type !== 'audio' && m.type !== 'voice' && m.type !== 'ptt' && (
                    <div className="bubble-trans">
                      <span className="trans-tag">{m.direction === 'out' ? '原文' : '译文'}</span>
                      <span><WhatsAppText text={m.translation} /></span>
                    </div>
                  )}
                  {m.reaction && <div className="bubble-reaction">{m.reaction}</div>}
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
                    {m.starred && <span className="msg-star">★</span>}
                    {m.waMessageId && (
                      <>
                        <button
                          className="msg-act"
                          title="回复"
                          onClick={() => setReplyTo({ id: m.id, waMessageId: m.waMessageId!, text: m.text })}
                        >
                          ↩
                        </button>
                        <button className="msg-act" title="更多操作" onClick={() => setMenuMsg(m)}>
                          ⋮
                        </button>
                      </>
                    )}
                    <span>{timeOf(m.createdAt)}</span>
                    {m.direction === 'out' && <Ticks status={m.status} />}
                  </div>
                  {reactFor === m.id && (
                    <div className="react-row">
                      {['👍', '❤️', '😂', '😮', '😢', '🙏'].map((emoji) => (
                        <button key={emoji} onClick={() => react(m.id, emoji)}>{emoji}</button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </Fragment>
          );
        })}
      </div>

      <footer className="composer">
        {replyTo && (
          <div className="preview-bar reply-bar">
            <div className="preview-text">
              <span className="trans-tag">回复</span>
              <span>{replyTo.text.slice(0, 90)}</span>
            </div>
            <button className="icon-btn" onClick={() => setReplyTo(null)} aria-label="取消回复">
              <IconX size={16} />
            </button>
          </div>
        )}
        {preview && (
          <div className="preview-bar">
            <div className="preview-text">
              <span className="trans-tag">将发送译文</span>
              <span>{preview}</span>
            </div>
            <div className="preview-actions">
              <button className="btn-mini" disabled={busy !== null} onClick={sendTranslated}>
                发送译文
              </button>
              <button className="btn-mini" disabled={busy !== null} onClick={doTranslate}>
                {busy === 'translate' ? '翻译中…' : '重新翻译'}
              </button>
              <button className="icon-btn" onClick={() => setPreview(null)} aria-label="取消译文">
                <IconX size={16} />
              </button>
            </div>
          </div>
        )}
        {error && <div className="composer-error">{error}</div>}
        <div className="composer-row">
          <select
            className="lang-select"
            title="翻译草稿的目标语言"
            value={conversation.draftLang ?? ''}
            onChange={async (e) => {
              const value = e.target.value;
              try {
                const updated = await patch<Conversation>(`/conversations/${conversation.id}`, { draftLang: value });
                await onConversationUpdated(updated);
              } catch (err: any) {
                onToast('err', err.message);
              }
            }}
          >
            <option value="">自动</option>
            {draftChoices.map((code) => (
              <option key={code} value={code}>
                {code === 'contact' ? '跟随对方' : langZh(code)}
              </option>
            ))}
            {missingDraft && <option value={currentDraft}>{langZh(currentDraft)}</option>}
          </select>
          <button className="icon-btn" title="发送图片/文件/位置/投票" onClick={() => setAttachOpen(true)}>
            <IconPaperclip />
          </button>
          <input
            ref={fileRef}
            type="file"
            hidden
            multiple={attachMode === 'album'}
            accept={attachMode === 'sticker' ? 'image/*' : attachMode === 'album' ? 'image/*' : undefined}
            onChange={pickFile}
          />
          <button className="icon-btn" title="话术" onClick={() => setTplOpen(true)}>
            <IconBook />
          </button>
          <textarea
            ref={taRef}
            className="composer-input"
            rows={1}
            placeholder="输入消息…"
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (preview) setPreview(null);
              grow();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void doSend();
              }
            }}
          />
          <button
            className={`icon-btn ${emojiOpen ? 'on' : ''}`}
            title="表情"
            onClick={() => setEmojiOpen((prev) => !prev)}
          >
            😊
          </button>
          <button
            className="icon-btn accent"
            title={preview ? '重新翻译草稿' : '翻译草稿'}
            disabled={!text.trim() || busy !== null}
            onClick={doTranslate}
          >
            <IconSpark />
          </button>
          <button
            className="send-btn"
            disabled={!text.trim() || busy !== null}
            onClick={() => void doSend()}
            aria-label="发送"
          >
            {busy === 'send' ? <span className="spinner" /> : <IconSend />}
          </button>
        </div>
        <EmojiPicker open={emojiOpen} onPick={insertEmoji} onClose={() => setEmojiOpen(false)} />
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

      <Sheet open={attachOpen} title="发送内容" onClose={() => setAttachOpen(false)}>
        <div className="attach-grid">
          {[
            { icon: '🖼️', label: '图片 / 文件', mode: 'media' as const },
            { icon: '🧩', label: '相册', mode: 'album' as const },
            { icon: '🎨', label: '贴纸', mode: 'sticker' as const },
          ].map((item) => (
            <button
              key={item.mode}
              onClick={() => {
                setAttachMode(item.mode);
                setAttachOpen(false);
                setTimeout(() => fileRef.current?.click(), 50);
              }}
            >
              <span>{item.icon}</span>
              {item.label}
            </button>
          ))}
          <button onClick={() => { setAttachOpen(false); setRichMode('location'); }}>
            <span>📍</span>位置
          </button>
          <button onClick={() => { setAttachOpen(false); setRichMode('contact'); }}>
            <span>👤</span>联系人
          </button>
          <button onClick={() => { setAttachOpen(false); setRichMode('poll'); }}>
            <span>📊</span>投票
          </button>
          <button onClick={() => { setAttachOpen(false); void openTemplates(); }}>
            <span>📄</span>模板消息
          </button>
        </div>
      </Sheet>

      <Sheet
        open={!!richMode}
        title={richMode === 'location' ? '发送位置' : richMode === 'contact' ? '发送联系人' : '发起投票'}
        onClose={() => setRichMode(null)}
      >
        <div className="form">
          {richMode === 'location' && (
            <>
              <Field label="纬度">
                <input className="input" value={richForm.lat} onChange={(e) => setRichForm({ ...richForm, lat: e.target.value })} placeholder="例如 22.543096" />
              </Field>
              <Field label="经度">
                <input className="input" value={richForm.lng} onChange={(e) => setRichForm({ ...richForm, lng: e.target.value })} placeholder="例如 114.057865" />
              </Field>
              <Field label="描述">
                <input className="input" value={richForm.description} onChange={(e) => setRichForm({ ...richForm, description: e.target.value })} placeholder="可选" />
              </Field>
              <button
                className="btn btn-ghost btn-block"
                onClick={() =>
                  navigator.geolocation?.getCurrentPosition(
                    (pos) =>
                      setRichForm((prev) => ({
                        ...prev,
                        lat: String(pos.coords.latitude),
                        lng: String(pos.coords.longitude),
                      })),
                    () => onToast('err', '无法获取当前位置，请手动填写'),
                  )
                }
              >
                使用当前位置
              </button>
            </>
          )}
          {richMode === 'contact' && (
            <>
              <Field label="姓名">
                <input className="input" value={richForm.name} onChange={(e) => setRichForm({ ...richForm, name: e.target.value })} />
              </Field>
              <Field label="手机号">
                <input className="input" value={richForm.number} onChange={(e) => setRichForm({ ...richForm, number: e.target.value })} placeholder="含国家码" />
              </Field>
            </>
          )}
          {richMode === 'poll' && (
            <>
              <Field label="投票问题">
                <input className="input" value={richForm.question} onChange={(e) => setRichForm({ ...richForm, question: e.target.value })} />
              </Field>
              <Field label="选项（每行一个，2–12 个）">
                <textarea
                  className="input textarea"
                  rows={5}
                  value={richForm.options}
                  onChange={(e) => setRichForm({ ...richForm, options: e.target.value })}
                  placeholder={'选项 1\n选项 2\n选项 3'}
                />
              </Field>
            </>
          )}
          <button className="btn btn-primary btn-block" onClick={sendRich}>发送</button>
        </div>
      </Sheet>

      <Sheet open={!!voteMsg} title="参与投票" onClose={() => { setVoteMsg(null); setVoteOptions(''); }}>
        <div className="form">
          <p className="muted">{voteMsg?.text}</p>
          <Field label="选择选项（每行一个，与投票选项完全一致）">
            <textarea
              className="input textarea"
              rows={4}
              value={voteOptions}
              onChange={(e) => setVoteOptions(e.target.value)}
              placeholder={'选项 1\n选项 2'}
            />
          </Field>
          <button className="btn btn-primary btn-block" onClick={submitVote}>提交投票</button>
        </div>
      </Sheet>

      <Sheet open={templateOpen} title="模板消息" onClose={() => setTemplateOpen(false)}>
        <div className="form">
          <Field label="变量（每行 key=value）">
            <textarea
              className="input textarea"
              rows={3}
              value={templateVars}
              onChange={(e) => setTemplateVars(e.target.value)}
              placeholder={'name=张三\norder=12345'}
            />
          </Field>
          {providerTemplates.length > 0 ? (
            providerTemplates.map((tpl) => (
              <button key={tpl.id || tpl.name} className="settings-card feature-main" onClick={() => sendTemplate(tpl)}>
                <strong>{tpl.name || tpl.id}</strong>
                {tpl.body && <p className="muted">{String(tpl.body).slice(0, 120)}</p>}
              </button>
            ))
          ) : supportsTemplate ? (
            <div className="form">
              <Field label="模板名称 / ID">
                <input
                  className="input"
                  id="tpl-name"
                  placeholder="输入模板名称后发送"
                />
              </Field>
              <button
                className="btn btn-primary btn-block"
                onClick={() => {
                  const el = document.getElementById('tpl-name') as HTMLInputElement | null;
                  const name = el?.value?.trim();
                  if (name) void sendTemplate({ name });
                }}
              >
                发送模板
              </button>
            </div>
          ) : (
            <p className="muted">当前账号没有可用的模板</p>
          )}
        </div>
      </Sheet>

      <Sheet open={contactOpen} title={conversation.isGroup ? '群组信息' : '联系人信息'} onClose={() => setContactOpen(false)} tall>
        <div className="wa-contact">
          <div className="wa-contact-hero">
            <Avatar
              name={contactTitle(conversation.contact, conversation.isGroup)}
              src={details?.group?.picture || conversation.contact.avatar}
              size={96}
            />
            <h3>{contactTitle(conversation.contact, conversation.isGroup)}</h3>
            {!conversation.isGroup && contactSubtitle(conversation.contact) && (
              <span className="wa-username">{contactSubtitle(conversation.contact)}</span>
            )}
            {conversation.isGroup && details?.group?.description && (
              <span className="wa-username">{details.group.description}</span>
            )}
            {!conversation.isGroup &&
              formatPhone(conversation.contact.waId) &&
              formatPhone(conversation.contact.waId) !== contactTitle(conversation.contact, false) && (
                <span className="wa-phone">{formatPhone(conversation.contact.waId)}</span>
              )}
            {region && (
              <span className="wa-time" style={{ color: settings.timeColor }}>
                {region.name}当地时间 {localTime(region.tz)}
              </span>
            )}
            {presenceText && <span className="wa-time">{presenceText}</span>}
            <div className="wa-actions">
              <button
                onClick={async () => {
                  const phone = formatPhone(conversation.contact.waId);
                  if (!phone) return;
                  await navigator.clipboard.writeText(phone.replace(/\s/g, '')).catch(() => {});
                  onToast('ok', '号码已复制');
                }}
              >
                <span>📋</span>
                <small>复制号码</small>
              </button>
              <button
                onClick={async () => {
                  try {
                    const d = await post<ConversationDetails>(`/conversations/${conversation.id}/refresh`);
                    setDetails(d);
                    onToast('ok', '资料已刷新');
                  } catch (e: any) {
                    onToast('err', e.message);
                  }
                }}
              >
                <span>🔄</span>
                <small>刷新资料</small>
              </button>
              <button
                onClick={() => {
                  setTplOpen(true);
                }}
              >
                <span>💬</span>
                <small>话术</small>
              </button>
            </div>
          </div>

          <button className="wa-note-row" onClick={() => document.getElementById('wa-note-field')?.focus()}>
            <span>{conversation.contact.note ? `备注：${conversation.contact.note}` : '添加顾客备注。'}</span>
            <span>✎</span>
          </button>

          {conversation.isGroup && (
            <div className="wa-facts">
              <div><span>群成员</span><strong>{details?.participants?.length ?? 0} 位</strong></div>
              {details?.group?.owner && <div><span>群主</span><strong>{formatPhone(details.group.owner)}</strong></div>}
              <div><span>限时消息</span><strong>已关闭</strong></div>
            </div>
          )}

          <div className="wa-section-head">
            <span>影音内容、链接和文档</span>
            <span>{details?.mediaCount ?? messages.filter((m) => m.type === 'image' || m.type === 'video').length}</span>
          </div>
          <div className="wa-media-grid">
            {messages
              .filter((m) => (m.type === 'image' || m.type === 'video') && m.waMessageId)
              .slice(-6)
              .map((m) => (
                <MediaInline key={m.id} message={m} auto={m.type === 'image' ? settings.autoLoadImages : settings.autoLoadVideos} onOpen={() => openMedia(m)} />
              ))}
            {messages.filter((m) => m.type === 'image' || m.type === 'video').length === 0 && (
              <p className="muted">暂无媒体</p>
            )}
          </div>

          <div className="wa-row">
            <span>⭐ 已加星标消息</span>
            <span>{details?.starredCount ?? messages.filter((m) => m.starred).length}</span>
          </div>
          <div className="wa-row">
            <span>🔔 静音通知</span>
            <button
              className={`switch ${conversation.muted ? 'on' : ''}`}
              onClick={() => applyFlag({ muted: !conversation.muted })}
            >
              <span />
            </button>
          </div>
          <div className="wa-row">
            <span>⏳ 限时消息</span>
            <span className="muted">已关闭</span>
          </div>

          {conversation.isGroup && (
            <>
              <div className="wa-section-head">
                <span>群成员</span>
                <span>{details?.participants?.length ?? 0}</span>
              </div>
              <div className="wa-participants">
                {participants.map((p) => (
                  <button key={p.id} className="wa-participant" onClick={() => setMemberView(p)}>
                    <Avatar name={participantName(p)} src={p.avatar} size={38} />
                    <div>
                      <strong>{participantName(p)}</strong>
                      <span className="muted">
                        {p.number ? formatPhone(p.number) : p.pushName ? `~${p.pushName}` : '号码未知'}
                        {p.isSuperAdmin ? ' · 群主' : p.isAdmin ? ' · 管理员' : ''}
                      </span>
                    </div>
                  </button>
                ))}
                {participants.length === 0 && <p className="muted">正在读取群成员…</p>}
              </div>
            </>
          )}

          {conversation.isGroup && (
            <details className="wa-edit">
              <summary>群组管理</summary>
              <div className="form">
                <Field label="群名称">
                  <input
                    className="input"
                    value={groupForm.subject}
                    onChange={(e) => setGroupForm({ ...groupForm, subject: e.target.value })}
                  />
                </Field>
                <Field label="群描述">
                  <textarea
                    className="input textarea"
                    rows={3}
                    value={groupForm.description}
                    onChange={(e) => setGroupForm({ ...groupForm, description: e.target.value })}
                  />
                </Field>
                <button className="btn btn-primary btn-block" onClick={saveGroup}>保存群资料</button>
                <div className="kv">
                  <input
                    className="input input-inline"
                    value={groupForm.member}
                    onChange={(e) => setGroupForm({ ...groupForm, member: e.target.value })}
                    placeholder="手机号，多个用逗号分隔"
                  />
                  <button className="btn-mini" onClick={() => groupAction('add')}>添加成员</button>
                </div>
                <button className="btn btn-ghost btn-block" onClick={loadInvite}>获取群邀请链接</button>
                {invite && (
                  <div className="kv">
                    <input className="input input-inline" readOnly value={invite} />
                    <button className="icon-btn" onClick={() => navigator.clipboard.writeText(invite)}>
                      <IconCopy size={15} />
                    </button>
                  </div>
                )}
                <div className="kv">
                  <button className="btn-mini" onClick={revokeInvite}>重置邀请链接</button>
                  <button className="btn-mini" onClick={saveMemberLabel}>设置群昵称标签</button>
                  <button className="btn-mini" onClick={() => groupPicRef.current?.click()}>更换群头像</button>
                  <button className="btn-mini danger" onClick={removeGroupPic}>删除群头像</button>
                  <input ref={groupPicRef} type="file" accept="image/*" hidden onChange={uploadGroupPic} />
                </div>
                <button className="btn btn-ghost btn-block" onClick={loadGroupAdmin}>群设置 / 进群申请</button>
                {groupSettings && (
                  <div className="form">
                    <label className="switch-row">
                      <span>仅管理员可发言</span>
                      <input
                        type="checkbox"
                        checked={groupSettings.isAnnounce}
                        onChange={(e) => saveGroupSettings({ ...groupSettings, isAnnounce: e.target.checked })}
                      />
                    </label>
                    <label className="switch-row">
                      <span>仅管理员可修改群信息</span>
                      <input
                        type="checkbox"
                        checked={groupSettings.isLocked}
                        onChange={(e) => saveGroupSettings({ ...groupSettings, isLocked: e.target.checked })}
                      />
                    </label>
                  </div>
                )}
                {joinRequests.length > 0 && (
                  <div className="form">
                    <div className="wa-section-head"><span>待审批进群申请</span></div>
                    {joinRequests.map((request) => (
                      <div className="kv" key={String(request?.participantId ?? request?.id)}>
                        <span>{request?.name || formatPhone(String(request?.participantId ?? request?.id ?? ''))}</span>
                        <button className="btn-mini" onClick={() => handleRequest(request, true)}>同意</button>
                        <button className="btn-mini danger" onClick={() => handleRequest(request, false)}>拒绝</button>
                      </div>
                    ))}
                  </div>
                )}
                <button
                  className="btn btn-ghost btn-block danger"
                  onClick={async () => {
                    if (!window.confirm('确认退出这个群组？')) return;
                    try {
                      await post(`/conversations/${conversation.id}/group/leave`);
                      onToast('ok', '已退出群组');
                    } catch (e: any) {
                      onToast('err', e.message);
                    }
                  }}
                >
                  退出群组
                </button>
              </div>
            </details>
          )}

          {labels.length > 0 && (
            <div className="wa-labels">
              <div className="wa-section-head"><span>标签</span></div>
              <div className="label-wrap">
                {labels.map((label) => {
                  const active = chatLabels.some((item) => String(item.id) === String(label.id));
                  return (
                    <button
                      key={label.id}
                      className={`label-chip ${active ? 'on' : ''}`}
                      style={{ borderColor: label.hexColor || undefined }}
                      onClick={async () => {
                        try {
                          if (active) await del(`/conversations/${conversation.id}/labels/${label.id}`);
                          else await post(`/conversations/${conversation.id}/labels`, { labelId: label.id });
                          setChatLabels(await get(`/conversations/${conversation.id}/labels`));
                        } catch (e: any) {
                          onToast('err', e.message);
                        }
                      }}
                    >
                      {label.name}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <details className="wa-edit">
            <summary>编辑联系人资料</summary>
            <div className="form">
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
                  {LANGS.map((l) => <option key={l.code} value={l.code}>{l.zh}</option>)}
                </select>
              </Field>
              <Field label="翻译成（你阅读的语言）">
                <select
                  className="input"
                  value={contactForm.targetLang}
                  onChange={(e) => setContactForm({ ...contactForm, targetLang: e.target.value })}
                >
                  {LANGS.map((l) => <option key={l.code} value={l.code}>{l.zh}</option>)}
                </select>
              </Field>
              <Field label="备注">
                <textarea
                  id="wa-note-field"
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
          </details>
        </div>
      </Sheet>

      <Sheet open={!!memberView} title="群成员信息" onClose={() => setMemberView(null)}>
        {memberView && (() => {
          const memberRegion = regionOf(memberView.number || memberView.waId);
          return (
            <div className="wa-contact">
              <div className="wa-contact-hero">
                <Avatar name={participantName(memberView)} src={memberView.avatar} size={96} />
                <h3>{participantName(memberView)}</h3>
                {memberView.pushName && <span className="wa-username">~{memberView.pushName}</span>}
                {memberView.number && <span className="wa-phone">{formatPhone(memberView.number)}</span>}
                {memberRegion && (
                  <span className="wa-time" style={{ color: settings.timeColor }}>
                    {memberRegion.name}当地时间 {localTime(memberRegion.tz)}
                  </span>
                )}
                <div className="wa-actions">
                  <button
                    onClick={async () => {
                      const phone = memberView.number ? formatPhone(memberView.number) : '';
                      if (!phone) return;
                      await navigator.clipboard.writeText(phone.replace(/\s/g, '')).catch(() => {});
                      onToast('ok', '号码已复制');
                    }}
                  >
                    <span>📋</span>
                    <small>复制号码</small>
                  </button>
                  <button
                    onClick={() => {
                      setMemberView(null);
                      setText((prev) => `${prev}${prev ? ' ' : ''}@${memberView.lid || memberView.waId} `);
                      taRef.current?.focus();
                    }}
                  >
                    <span>@</span>
                    <small>提及</small>
                  </button>
                  {conversation.isGroup && (
                    <>
                      <button onClick={() => { void groupAction(memberView.isAdmin ? 'demote' : 'promote', memberView.waId); setMemberView(null); }}>
                        <span>🛡️</span>
                        <small>{memberView.isAdmin ? '取消管理员' : '设为管理员'}</small>
                      </button>
                      <button onClick={() => { if (window.confirm(`移出群成员 ${memberView.name}？`)) { void groupAction('remove', memberView.waId); setMemberView(null); } }}>
                        <span>➖</span>
                        <small>移出群</small>
                      </button>
                    </>
                  )}
                </div>
              </div>
              <div className="wa-facts">
                <div><span>身份</span><strong>{memberView.isSuperAdmin ? '群主' : memberView.isAdmin ? '管理员' : '成员'}</strong></div>
                {(memberView.lids ?? []).length > 0 && <div><span>LID</span><strong>{memberView.lids[0]}</strong></div>}
              </div>
            </div>
          );
        })()}
      </Sheet>

      <Sheet open={!!receiptView} title="送达 / 已读详情" onClose={() => setReceiptView(null)}>
        {receiptView && (
          <div className="form">
            <div className="kv"><span>当前状态</span><strong>{receiptView.status}</strong></div>
            {receiptView.receipts?.delivery?.length ? (
              <>
                <h4 className="tpl-cat">已送达</h4>
                {receiptView.receipts.delivery.map((r: any) => (
                  <div className="kv" key={`d-${r.participant}`}>
                    <span>{formatPhone(r.participant) || r.participant}</span>
                    <code>{new Date(Number(r.timestamp) * 1000).toLocaleString('zh-CN')}</code>
                  </div>
                ))}
              </>
            ) : null}
            {receiptView.receipts?.read?.length ? (
              <>
                <h4 className="tpl-cat">已读</h4>
                {receiptView.receipts.read.map((r: any) => (
                  <div className="kv" key={`r-${r.participant}`}>
                    <span>{formatPhone(r.participant) || r.participant}</span>
                    <code>{new Date(Number(r.timestamp) * 1000).toLocaleString('zh-CN')}</code>
                  </div>
                ))}
              </>
            ) : null}
            {!receiptView.receipts && (
              <p className="muted">
                当前 OpenWA 引擎只提供单条消息状态（sent / delivered / read），不提供每个成员的明细。
              </p>
            )}
          </div>
        )}
      </Sheet>

      <Sheet open={reactionsView !== null} title="表情回应" onClose={() => setReactionsView(null)}>
        <div className="form">
          {reactionsView?.length ? (
            reactionsView.map((r: any) => (
              <div className="kv" key={`${r.emoji}-${r.senderId || ''}`}>
                <span>{r.emoji}</span>
                <code>{formatPhone(r.senderId || '') || r.senderId || ''}</code>
              </div>
            ))
          ) : (
            <p className="muted">还没有表情回应</p>
          )}
        </div>
      </Sheet>

      <Sheet open={headerMenu} title="会话操作" onClose={() => setHeaderMenu(false)}>
        <div className="menu-list">
          <button onClick={() => applyFlag({ muted: !conversation.muted })}>
            {conversation.muted ? '取消静音' : '静音'}
          </button>
          <button onClick={() => applyFlag({ archived: !conversation.archived })}>
            {conversation.archived ? '取消归档' : '归档'}
          </button>
          <button onClick={() => applyFlag({ unread: true })}>标为未读</button>
          <button onClick={() => { setHeaderMenu(false); onPinToggle(); }}>
            {conversation.pinned ? '取消置顶' : '置顶会话'}
          </button>
          <button onClick={() => { setHeaderMenu(false); void pinChatProvider(); }}>
            在 WhatsApp 同步置顶
          </button>
          <button onClick={() => { setHeaderMenu(false); void translateAll(); }}>重试失败翻译</button>
          <button
            onClick={async () => {
              setHeaderMenu(false);
              try {
                const d = await post<ConversationDetails>(`/conversations/${conversation.id}/refresh`);
                setDetails(d);
                onToast('ok', '资料已刷新');
              } catch (e: any) {
                onToast('err', e.message);
              }
            }}
          >
            刷新联系人/群资料
          </button>
          <button
            className="danger"
            onClick={async () => {
              setHeaderMenu(false);
              if (!window.confirm('拉黑这个联系人？拉黑后无法再收到对方消息。')) return;
              try {
                await post(`/conversations/${conversation.id}/block`, { blocked: true });
                onToast('ok', '已拉黑');
              } catch (e: any) {
                onToast('err', e.message);
              }
            }}
          >
            拉黑联系人
          </button>
          <button
            onClick={async () => {
              setHeaderMenu(false);
              try {
                await post(`/conversations/${conversation.id}/block`, { blocked: false });
                onToast('ok', '已取消拉黑');
              } catch (e: any) {
                onToast('err', e.message);
              }
            }}
          >
            取消拉黑
          </button>
          <button
            className="danger"
            onClick={async () => {
              setHeaderMenu(false);
              if (!window.confirm('清空这个聊天的全部本地和 WhatsApp 消息？')) return;
              try {
                await del(`/conversations/${conversation.id}/messages`);
                await onRefreshMessages();
                onToast('ok', '聊天记录已清空');
              } catch (e: any) {
                onToast('err', e.message);
              }
            }}
          >
            清空聊天记录
          </button>
          <button
            className="danger"
            onClick={async () => {
              setHeaderMenu(false);
              if (!window.confirm('删除这个会话？')) return;
              try {
                await del(`/conversations/${conversation.id}`);
                await onConversationDeleted();
                onBack();
              } catch (e: any) {
                onToast('err', e.message);
              }
            }}
          >
            删除会话
          </button>
        </div>
      </Sheet>

      <Sheet open={!!menuMsg} title="消息操作" onClose={() => setMenuMsg(null)}>
        {menuMsg && (
          <div className="menu-list">
            <button
              onClick={() => {
                setReplyTo({ id: menuMsg.id, waMessageId: menuMsg.waMessageId ?? '', text: menuMsg.text });
                setMenuMsg(null);
              }}
            >
              回复
            </button>
            <button onClick={() => { setReactFor(reactFor === menuMsg.id ? null : menuMsg.id); setMenuMsg(null); }}>
              表情回应
            </button>
            <button onClick={() => { void copyMessage(menuMsg); setMenuMsg(null); }}>复制</button>
            <button onClick={() => { setForwardMsg(menuMsg); setMenuMsg(null); }}>转发</button>
            {menuMsg.type === 'poll' && (
              <button onClick={() => { setVoteMsg(menuMsg); setVoteOptions(''); setMenuMsg(null); }}>参与投票</button>
            )}
            {menuMsg.type === 'buttons' || menuMsg.type === 'button' || menuMsg.type === 'list' ? (
              <button onClick={() => { void clickButton(menuMsg); setMenuMsg(null); }}>点击按钮</button>
            ) : null}
            <button onClick={() => { void toggleStar(menuMsg); setMenuMsg(null); }}>
              {menuMsg.starred ? '取消收藏' : '收藏'}
            </button>
            {menuMsg.direction === 'out' && (
              <>
                <button onClick={() => { setEditMsg(menuMsg); setEditText(menuMsg.text); setMenuMsg(null); }}>
                  编辑
                </button>
                <button onClick={() => { void loadReceipts(menuMsg); setMenuMsg(null); }}>
                  送达 / 已读详情
                </button>
                <button onClick={() => { void loadReactions(menuMsg); setMenuMsg(null); }}>
                  查看表情回应
                </button>
                <button onClick={() => { void togglePin(menuMsg, true); setMenuMsg(null); }}>
                  置顶消息
                </button>
                <button onClick={() => { void togglePin(menuMsg, false); setMenuMsg(null); }}>
                  取消置顶
                </button>
              </>
            )}
            <button className="danger" onClick={() => { void deleteMsg(menuMsg); setMenuMsg(null); }}>删除</button>
          </div>
        )}
      </Sheet>

      <Sheet open={!!editMsg} title="编辑消息" onClose={() => setEditMsg(null)}>
        <div className="form">
          <textarea className="input textarea" rows={4} value={editText} onChange={(e) => setEditText(e.target.value)} />
          <button className="btn btn-primary btn-block" onClick={saveEdit}>保存</button>
        </div>
      </Sheet>

      <Sheet open={!!forwardMsg} title="转发到" onClose={() => setForwardMsg(null)} tall>
        <div className="tpl-list">
          {conversations.filter((c) => c.id !== conversation.id && c.accountId === conversation.accountId).length === 0 && (
            <p className="muted">没有其他会话可转发</p>
          )}
          {conversations
            .filter((c) => c.id !== conversation.id && c.accountId === conversation.accountId)
            .map((c) => (
              <button key={c.id} className="tpl-item" onClick={() => forwardTo(c)}>
                <div className="tpl-item-head">
                  <strong>{c.contact.name}</strong>
                  <span className="mini-tag">{c.isGroup ? '群' : '个人'}</span>
                </div>
              </button>
            ))}
        </div>
      </Sheet>

      <Sheet open={!!mediaView} title="媒体" onClose={closeMedia} tall>
        {mediaView && (
          <div className="media-view">
            {mediaView.type.startsWith('image/') ? (
              <img className="media-preview" src={mediaView.url} alt={mediaView.name} />
            ) : mediaView.type.startsWith('video/') ? (
              <video className="media-preview" src={mediaView.url} controls />
            ) : mediaView.type.startsWith('audio/') ? (
              <audio className="media-preview" src={mediaView.url} controls />
            ) : null}
            <button className="btn btn-primary btn-block" onClick={saveView}>
              {mediaView.type.startsWith('image/')
                ? '保存图片'
                : mediaView.type.startsWith('video/')
                  ? '保存视频'
                  : mediaView.type.startsWith('audio/')
                    ? '保存语音'
                    : '保存文件'}
            </button>
          </div>
        )}
      </Sheet>
    </section>
  );
}
