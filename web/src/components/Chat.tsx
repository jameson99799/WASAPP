import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { del, get, getApiBase, getToken, patch, post, put } from '../api';
import type { ChatTemplate, Conversation, ConversationDetails, GroupParticipant, Message, SettingsInfo } from '../types';
import { LANGS, langZh, DEFAULT_DRAFT_LANGS } from '../types';
import { regionOf, regionOfName, localTime } from '../timezone';
import { contactTitle, contactSubtitle, formatPhone, formatMentions, senderTitle, digitsOf, findParticipant } from '../contact';
import { categoryLabel, filterTemplates, groupTemplates, showZhLine, templateCategories, templateHeading } from '../templateSearch';
import { openSaved, saveMedia } from '../mediaSave';
import { Capacitor } from '@capacitor/core';
import { humanizeMessageText } from '../messageText';
import { describeMicError, ensureMicrophoneAccess, formatRecTime, microphonePermissionState, pickVoiceMime, voiceExtension } from '../voice';
import { copyToClipboard } from '../clipboard';
import { filesFromDataTransfer, isFileDrag } from '../dragFiles';
import { WhatsAppText } from './format';
import { EmojiPicker } from './EmojiPicker';
import { MediaInline, fetchMediaBlob, mediaKind, cachedMediaPreview } from './MediaInline';
import { MediaZoomImage } from './MediaZoomImage';
import { MessageList } from './MessageList';

import { useStableCallback } from '../useStableCallback';
import {
  Avatar, Field, IconBack, IconBook, IconCheck, IconChecks, IconCopy, IconEdit, IconLink, IconMic, IconPaperclip, IconPin, IconPlus, IconRefresh, IconSearch, IconSend, IconSpark, IconTrash, IconX,
  Sheet, Switch, timeOf,
} from './ui';

interface Props {
  conversation: Conversation;
  messages: Message[];
  messagesLoading?: boolean;
  messagesError?: string;
  templates: ChatTemplate[];
  conversations: Conversation[];
  settings: SettingsInfo;
  typing: boolean;
  onBack: () => void;
  onSent: (message: Message) => void;
  onReplaceMessage: (tempId: string, message: Message) => void;
  onDiscardMessage: (tempId: string, conversationId: string) => void;
  onMessageUpdated: (message: Message) => void;
  onRefreshMessages: () => Promise<void>;
  onConversationUpdated: (conversation: Conversation) => Promise<void>;
  onConversationDeleted: () => Promise<void>;
  onPinToggle: () => void;
  onToast: (kind: 'ok' | 'err', text: string) => void;
  /** Fetches one older page and merges it into the chat (infinite scroll-up). */
  onLoadEarlier?: () => Promise<{ added: number; hasMore: boolean }>;
  /** Opens a conversation created from a shared contact card. */
  onOpenConversation?: (conversation: Conversation) => void;
  /** Files dropped onto this conversation's row in the list. */
  incomingFiles?: { files: File[]; ticket: number } | null;
  onIncomingFilesConsumed?: () => void;
  /** Android hardware back: register a handler that returns true when it consumed the event. */
  registerBack?: (handler: () => boolean) => () => void;
  /** Backup snapshot view: read + media playback only, no sending or mutations. */
  readOnly?: boolean;
}

interface SyncJobInfo {
  id?: string;
  status: string;
  total: number;
  fetched: number;
  inserted?: number;
  error?: string;
}

/** Local attachment waiting in the composer preview until 发送 / 取消. */
interface PendingAttachment {
  id: string;
  file: File;
  previewUrl: string | null;
  kind: 'image' | 'video' | 'audio' | 'document';
  sticker: boolean;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|heic|heif|avif)$/i;
const EMPTY_PARTICIPANTS: GroupParticipant[] = [];
const EMPTY_SENDER_MAP: Record<string, any> = {};
// PDF/DOCX/XLSX preview pulls in mammoth/pdfjs/xlsx; load it only when opened.
import { DocPreview } from './DocPreview';
const VIDEO_EXT = /\.(mp4|m4v|webm|mov|mkv|avi|3gp)$/i;
const AUDIO_EXT = /\.(ogg|oga|opus|mp3|m4a|aac|wav|amr|flac|webm)$/i;
const MAX_ATTACH_BYTES = 25 * 1024 * 1024;
const MAX_PENDING_FILES = 30;
const VOICE_TYPES = new Set(['audio', 'voice', 'ptt']);
/**
 * Small delay before probing the customer language just because a chat was
 * opened. It gives an immediate click on "translate draft" a chance to put the
 * stream request on the wire first; the probe itself is shared with doTranslate
 * so opening a chat and translating it never spend two HTTP/AI probes on the
 * same contact. Delaying it much longer would push the probe into the typing
 * window and make it compete with the draft stream under a full background
 * queue.
 */
const OPEN_CHAT_DETECT_DELAY_MS = 300;

function attachmentKind(file: File): PendingAttachment['kind'] {
  const type = String(file.type || '').toLowerCase();
  const name = String(file.name || '');
  if (type.startsWith('image/') || IMAGE_EXT.test(name)) return 'image';
  if (type.startsWith('video/') || VIDEO_EXT.test(name)) return 'video';
  if (type.startsWith('audio/') || AUDIO_EXT.test(name)) return 'audio';
  return 'document';
}

function formatFileSize(bytes: number): string {
  const size = Math.max(0, Number(bytes) || 0);
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(size < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function attachmentTypeLabel(file: File, kind: PendingAttachment['kind']): string {
  if (kind === 'image') return '图片';
  if (kind === 'video') return '视频';
  if (kind === 'audio') return '音频';
  const ext = (/\.([A-Za-z0-9]{1,8})$/.exec(file.name || '')?.[1] ?? '').toUpperCase();
  if (ext === 'PDF') return 'PDF';
  if (['ZIP', 'RAR', '7Z', 'TAR', 'GZ', 'BZ2', 'XZ'].includes(ext)) return ext === '7Z' ? '7Z 压缩包' : `${ext} 压缩包`;
  if (['XLS', 'XLSX', 'CSV', 'ODS'].includes(ext)) return `${ext} 表格`;
  if (['DOC', 'DOCX', 'RTF', 'TXT', 'MD', 'ODT'].includes(ext)) return `${ext} 文档`;
  return ext ? `${ext} 文件` : '文件';
}

function pastedFileName(file: File): string {
  const existing = String(file.name || '').trim();
  if (existing) return existing;
  const mime = String(file.type || 'image/png').toLowerCase();
  const ext = mime.includes('jpeg') || mime.includes('jpg') ? 'jpg' : mime.split('/')[1]?.replace(/[^a-z0-9]/g, '') || 'png';
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `screenshot-${stamp}.${ext}`;
}

function clipboardFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  const items = data.items ? Array.from(data.items) : [];
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  if (files.length === 0 && data.files) files.push(...Array.from(data.files));
  return files;
}

export function Chat({ conversation, messages, messagesLoading, messagesError, templates, conversations, settings, typing, onBack, onSent, onReplaceMessage, onDiscardMessage, onMessageUpdated, onRefreshMessages, onConversationUpdated, onConversationDeleted, onPinToggle, onToast, onLoadEarlier, onOpenConversation, incomingFiles, onIncomingFilesConsumed, registerBack, readOnly = false }: Props) {
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<string | null>(null);
  /**
   * Message translations are visible only for messages the operator asked to
   * translate during this visit — one message each, not the whole chat.
   */
  const [shownTranslations, setShownTranslations] = useState<Set<string>>(new Set());
  // Streaming single-message translations fill the bubble as tokens arrive
  // (like the browser extension) before the final message row is committed.
  const [partialTranslations, setPartialTranslations] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<'translate' | 'send' | null>(null);
  const [action, setAction] = useState<'sync' | 'translateAll' | null>(null);
  const [translating, setTranslating] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [tplOpen, setTplOpen] = useState(false);
  const [tplQuery, setTplQuery] = useState('');
  const [tplCat, setTplCat] = useState('all');
  const [contactOpen, setContactOpen] = useState(false);
  const [savingContact, setSavingContact] = useState(false);
  const [contactForm, setContactForm] = useState({ name: '', language: 'en', targetLang: 'zh', note: '' });
  const [replyTo, setReplyTo] = useState<{ id: string; waMessageId: string; text: string } | null>(null);
  const [reactFor, setReactFor] = useState<string | null>(null);
  const [syncJob, setSyncJob] = useState<SyncJobInfo | null>(null);
  // The viewer opens first and fills in when the bytes arrive: a click must
  // always show something, even if the gateway 404s or takes 30 seconds.
  const [mediaView, setMediaView] = useState<{
    message: Message;
    url: string;
    blob?: Blob;
    type: string;
    name: string;
    kind: 'image' | 'video' | 'audio' | 'file';
    loading: boolean;
    error: string;
    /** `url` is only the downscaled preview: never save it as the original. */
    previewOnly?: boolean;
  } | null>(null);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [transcribing, setTranscribing] = useState<string[]>([]);
  const [menuMsg, setMenuMsg] = useState<Message | null>(null);
  const [editMsg, setEditMsg] = useState<Message | null>(null);
  const [editText, setEditText] = useState('');
  const [forwardMsg, setForwardMsg] = useState<Message | null>(null);
  const [headerMenu, setHeaderMenu] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  // Voice message recording (WhatsApp-style mic next to the input).
  const [recording, setRecording] = useState(false);
  const recordingRef = useRef(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [sendingVoice, setSendingVoice] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  // On-device Ogg/Opus encoder (opus-recorder). Produces the container WhatsApp
  // renders as a real voice note without depending on the gateway transcoder.
  const opusRecorderRef = useRef<any>(null);
  const opusStopRef = useRef<Promise<Blob | null> | null>(null);
  const opusDataRef = useRef<Blob | null>(null);
  const recordStreamRef = useRef<MediaStream | null>(null);
  const recordChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<number | null>(null);
  const recordStartAtRef = useRef(0);
  const recordCancelledRef = useRef(false);
  const [attachMode, setAttachMode] = useState<'media' | 'sticker' | 'album'>('media');
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [sendingAttachments, setSendingAttachments] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const pendingAttachmentsRef = useRef<PendingAttachment[]>([]);
  const pendingSeqRef = useRef(0);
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
  const [detailsRetry, setDetailsRetry] = useState(0);
  const [presence, setPresence] = useState<{ state: string; lastSeen: number | null; groupOnlineCount: number | null } | null>(
    null,
  );
  const [memberView, setMemberView] = useState<GroupParticipant | null>(null);
  const [memberQuery, setMemberQuery] = useState('');

  useEffect(() => {
    // Older contacts all start as 'en'. When the operator opens a chat set to
    // "跟随对方" for such a contact, ask the server once to infer the language
    // from the customer's past messages. The probe is delayed slightly and
    // shares one in-flight promise with doTranslate, so it can never delay a
    // draft stream the operator starts right after opening the chat. The server
    // caches the result for 24h and never touches manually chosen languages.
    // Auto mode is probed when a Chinese draft is actually translated.
    if (readOnly || conversation.isGroup) return;
    const configured = conversation.draftLang === 'auto' ? '' : (conversation.draftLang || '');
    if (configured !== 'contact') return;
    if (conversation.contact.language && conversation.contact.language !== 'en') return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      void detectContactLanguage(conversation, {})
        .then((detected) => {
          if (cancelled || !detected?.contact || !detected?.language) return;
          const live = conversationRef.current;
          if (live.id !== conversation.id) return;
          if (detected.language === live.contact?.language) return;
          const merged = { ...live, contact: { ...live.contact, ...detected.contact } };
          conversationRef.current = merged;
          targetRef.current = draftTargetFor(merged, textRef.current);
          void onConversationUpdated(merged);
        })
        .catch(() => {});
    }, OPEN_CHAT_DETECT_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // Only when the chat is opened: switching the dropdown to 跟随对方 is
    // handled by changeDraftLang (which also asks for a forced re-check).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation.id, readOnly]);

  // Backup snapshots behave exactly like a live chat for translations: saved
  // translations stay hidden until the operator taps 译, and switching chats
  // clears them (see the conversation-change reset). No translate call is made
  // just by opening a backup.


  const [memberSearchOpen, setMemberSearchOpen] = useState(false);
  const [groupAddOpen, setGroupAddOpen] = useState(false);
  const [receiptView, setReceiptView] = useState<{ messageId: string; status: string; receipts: any; members: { participant: string; status: string; updatedAt: number }[]; loading: boolean } | null>(null);
  const [reactionsView, setReactionsView] = useState<any[] | null>(null);
  const [voteMsg, setVoteMsg] = useState<Message | null>(null);
  const [voteOptions, setVoteOptions] = useState('');
  const [templateOpen, setTemplateOpen] = useState(false);
  const [providerTemplates, setProviderTemplates] = useState<any[]>([]);
  const [templateVars, setTemplateVars] = useState('');
  const [supportsTemplate, setSupportsTemplate] = useState(true);
  // 上滑加载更早消息 / 跳到底部 / 未读分割线 / 会话内搜索 / 置顶条 / @ 补全
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [hasMoreEarlier, setHasMoreEarlier] = useState(true);
  const [showJump, setShowJump] = useState(false);
  const [unreadAnchorId, setUnreadAnchorId] = useState<string | null>(null);
  const [pinnedMessages, setPinnedMessages] = useState<Message[]>([]);
  const [pinnedHidden, setPinnedHidden] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<Message[]>([]);
  const [searchBusy, setSearchBusy] = useState(false);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [mention, setMention] = useState<{ digits: string; start: number } | null>(null);

  // One identity per handler: the memoized list and its bubbles must not
  // re-render just because the composer re-rendered.
  const handleReply = useStableCallback((m: Message) =>
    setReplyTo({ id: m.id, waMessageId: m.waMessageId ?? '', text: m.text }),
  );
  const handleMenu = useStableCallback((m: Message) => setMenuMsg(m));
  const handleTicks = useStableCallback((m: Message) => void loadReceipts(m));
  const handleForward = useStableCallback((m: Message) => setForwardMsg(m));
  const handleStartChat = useStableCallback((name: string, phone: string) => void startChatFromCard(name, phone));
  const handleSaveContact = useStableCallback((name: string, phone: string) => void saveContactFromCard(name, phone));
  const handleJumpToMessage = useStableCallback((waMessageId: string) => {
    const target = messages.find((m) => m.waMessageId === waMessageId || m.id === waMessageId);
    if (target) jumpToMessage(target.id);
  });
  const highlightTimer = useRef<number | null>(null);
  const searchTimer = useRef<number | null>(null);
  const searchSeqRef = useRef(0);
  /** Draft text + translated preview survives switching chats (and reloads). */
  const draftConvRef = useRef(conversation.id);
  const draftLoadedRef = useRef(false);
  const groupPicRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // Last message identity: a new bubble must re-pin even when the length is
  // unchanged (an optimistic row replaced by the server row keeps the count).
  const lastMessageId = messages.length > 0 ? messages[messages.length - 1].id : '';
  const lastScrollConvRef = useRef<string>('');
  /**
   * "Follow the newest message" mode. It stays on while the reader is at the
   * bottom (including while images/videos finish loading and change the list
   * height) and turns off as soon as they scroll up into history.
   */
  const stickToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  // Finger Y at touchstart: only an upward reading gesture (finger moving down)
  // detaches the view; a tap or a downward swipe towards the newest message must not.
  const touchStartYRef = useRef<number | null>(null);
  const scrollRafRef = useRef(0);
  const loadingEarlierRef = useRef(false);
  const hasMoreEarlierRef = useRef(true);
  const showJumpRef = useRef(false);
  const pinRafRef = useRef(0);
  loadingEarlierRef.current = loadingEarlier;
  hasMoreEarlierRef.current = hasMoreEarlier;
  showJumpRef.current = showJump;
  const taRef = useRef<HTMLTextAreaElement>(null);
  const typingSentRef = useRef(false);
  const lastHotkeyAt = useRef(0);
  /**
   * Guards a double Enter in the same frame, NOT the whole gateway round trip.
   * Every send carries its own Idempotency-Key, so a follow-up message may go
   * out while the previous one is still being confirmed — blocking that for
   * 1–3s made Enter feel dead on a slow gateway.
   */
  const lastSendRef = useRef({ text: '', at: 0 });
  function sendGuard(key: string): boolean {
    const now = Date.now();
    if (lastSendRef.current.text === key && now - lastSendRef.current.at < 700) return false;
    lastSendRef.current = { text: key, at: now };
    return true;
  }
  const lastOwnTypingAt = useRef(0);

  function buildOptimistic(id: string, sentText: string, extra?: Partial<Message>): Message {
    return {
      id,
      clientKey: id,
      conversationId: conversation.id,
      waMessageId: null,
      direction: 'out',
      type: 'text',
      text: sentText,
      translation: null,
      translatedLang: null,
      senderName: null,
      senderId: null,
      senderPhone: null,
      mentions: [],
      reaction: null,
      transcript: null,
      transcriptTranslation: null,
      starred: false,
      status: 'pending',
      createdAt: Date.now(),
      ...extra,
    };
  }
  const activeConvIdRef = useRef(conversation.id);
  const textRef = useRef(text);
  textRef.current = text;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  // Latest conversation/target for async translation handlers: an optimistic
  // draft-language switch must make an older in-flight result stale at once.
  const conversationRef = useRef(conversation);
  conversationRef.current = conversation;
  const draftLangSeqRef = useRef(0);
  const translateSeqRef = useRef(0);
  const translateAbortRef = useRef<AbortController | null>(null);
  const draftTargetFor = (conv: Conversation, draftText: string): string => {
    const configured = conv.draftLang === 'auto' ? '' : (conv.draftLang || '');
    if (configured === 'contact') return conv.contact.language || 'en';
    if (configured) return configured;
    // AUTO: Chinese draft → customer language, otherwise translate into our reading language.
    if (/[\u4e00-\u9fff]/.test(draftText)) return conv.contact.language || 'en';
    return conv.targetLang || 'zh';
  };
  const targetRef = useRef(draftTargetFor(conversation, text));
  targetRef.current = draftTargetFor(conversation, text);
  // One language probe per conversation at a time. Opening a chat (with
  // 跟随对方) and clicking translate both reuse the same HTTP request instead
  // of spending two interactive AI calls / slots on the same question.
  const detectInFlightRef = useRef<{
    key: string;
    force: boolean;
    promise: Promise<{ language?: string | null; contact?: any } | null>;
  } | null>(null);
  function detectContactLanguage(
    conv: Conversation,
    opts: { force?: boolean } = {},
  ): Promise<{ language?: string | null; contact?: any } | null> {
    if (readOnly || conv.isGroup) return Promise.resolve(null);
    const force = Boolean(opts.force);
    const key = `${conv.id}:${conv.contact?.id ?? ''}`;
    const existing = detectInFlightRef.current;
    if (existing && existing.key === key && (!force || existing.force)) return existing.promise;
    const entry = {
      key,
      force,
      promise: null as unknown as Promise<{ language?: string | null; contact?: any } | null>,
    };
    entry.promise = post<{ language?: string | null; contact?: any }>(
      `/conversations/${conv.id}/detect-language`,
      force ? { force: true } : {},
    )
      .then((result) => {
        if (detectInFlightRef.current === entry) detectInFlightRef.current = null;
        return result;
      })
      .catch(() => {
        if (detectInFlightRef.current === entry) detectInFlightRef.current = null;
        return null;
      });
    detectInFlightRef.current = entry;
    return entry.promise;
  }

  useEffect(() => {
    activeConvIdRef.current = conversation.id;
    return () => {
      activeConvIdRef.current = '';
      translateAbortRef.current?.abort();
      translateAbortRef.current = null;
    };
  }, [conversation.id]);

  function restoreFailedDraft(original: string, reply: typeof replyTo, translated?: string) {
    if (activeConvIdRef.current === conversation.id) {
      // Keep anything typed while the send was in flight.
      setText((current) => current || original);
      if (translated) setPreview(translated);
      setReplyTo(reply);
    } else {
      try {
        const key = `wa_draft:${conversation.id}`;
        if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ text: original }));
      } catch {
        /* storage unavailable */
      }
    }
  }

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || messages.length === 0) return;
    const opening = lastScrollConvRef.current !== conversation.id;
    if (opening) {
      // Opening a chat: jump straight to the newest message, no animated scroll.
      stickToBottomRef.current = true;
      lastScrollConvRef.current = conversation.id;
      pinToBottom('auto');
      return;
    }
    // Follow the newest message ONLY while the reader is actually following.
    // "Near the bottom" used to be enough to re-pin, so scrolling up a little
    // while a video was still loading snapped back to the bottom. The jump
    // button (or scrolling back down) resumes following.
    if (stickToBottomRef.current) pinToBottom('auto');
  }, [messages.length, conversation.id, lastMessageId]);

  /**
   * Pins the view to the newest message and keeps it there while late layout
   * (media, fonts, translation) grows the content.
   *
   * Follow-mode pinning is instant and rAF-coalesced (mixing a synchronous
   * scrollTop write with a smooth scroll animation and two timers made incoming
   * messages and manual scrolling fight each other). Smooth is reserved for
   * the explicit "jump to latest" button.
   */
  function pinToBottom(behavior: ScrollBehavior = 'auto') {
    const el = scrollRef.current;
    if (!el) return;
    const pin = () => {
      if (stickToBottomRef.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    };
    if (behavior === 'smooth') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      return;
    }
    pin();
    if (pinRafRef.current) cancelAnimationFrame(pinRafRef.current);
    pinRafRef.current = requestAnimationFrame(() => {
      pinRafRef.current = 0;
      pin();
    });
  }

  function scrollToLatest(behavior: ScrollBehavior = 'smooth') {
    stickToBottomRef.current = true;
    pinToBottom(behavior);
  }

  useEffect(() => {
    stickToBottomRef.current = true;
    lastScrollTopRef.current = 0;
    lastScrollConvRef.current = '';
  }, [conversation.id]);

  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    // Observe the *content*, not the scroll container: an image or video that
    // finishes loading grows the content but not the container box, which is
    // exactly why opening a chat used to land above the newest message.
    // Coalesce the adjustment to one write per frame so a page full of images
    // loading while scrolling cannot thrash layout inside the observer.
    let raf = 0;
    const observer = new ResizeObserver(() => {
      // Content growing (video metadata, images, translations) must only move
      // the viewport in follow mode. The old `|| distance < 140` yanked the
      // operator back down right after they scrolled up from a loading video.
      if (!stickToBottomRef.current || raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (stickToBottomRef.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      });
    });
    observer.observe(content);
    return () => {
      observer.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [conversation.id]);

  useEffect(() => {
    // The Android IME shrinks the visual viewport; the browser keeps the old
    // scrollTop, so the newest message drops below the fold exactly when the
    // operator is about to send. Re-pin on every viewport resize while the
    // operator is still following the bottom.
    const rePin = () => {
      const el = scrollRef.current;
      if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
    };
    const vv = window.visualViewport;
    vv?.addEventListener('resize', rePin);
    window.addEventListener('resize', rePin);
    return () => {
      vv?.removeEventListener('resize', rePin);
      window.removeEventListener('resize', rePin);
    };
  }, [conversation.id]);

  useEffect(() => {
    if (!draftLoadedRef.current) return;
    const key = `wa_draft:${draftConvRef.current}`;
    try {
      // Only the original draft is restored; its translation preview is
      // intentionally visit-scoped and must be requested again.
      if (!text) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify({ text }));
    } catch {
      /* storage may be unavailable */
    }
  }, [text]);

  useEffect(() => {
    // Switching conversations must close and clear every transient state:
    // leftover Sheets would happily submit the previous chat's form data
    // (contact profile, vote, template…) into the newly opened conversation.
    // The typed draft (and its translation preview) is the exception: it is
    // restored per conversation instead of being silently lost.
    draftConvRef.current = conversation.id;
    let saved: { text?: string; preview?: string | null } | null = null;
    try {
      const raw = localStorage.getItem(`wa_draft:${conversation.id}`);
      if (raw) saved = JSON.parse(raw);
    } catch {
      saved = null;
    }
    setText(typeof saved?.text === 'string' ? saved.text : '');
    setPreview(null);
    // Translations are visit-scoped: coming back to a chat must show the
    // originals again until the operator asks to translate a message.
    setShownTranslations(new Set());
    setPartialTranslations({});
    // A viewer left open from the previous chat would otherwise keep showing
    // that chat's media on top of the new conversation.
    setMediaView(null);
    draftLoadedRef.current = true;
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
    setHasMoreEarlier(true);
    hasMoreEarlierRef.current = true;
    setShowJump(false);
    showJumpRef.current = false;
    setUnreadAnchorId(null);
    setPinnedMessages([]);
    setPinnedHidden(false);
    setSearchOpen(false);
    setSearchQuery('');
    setSearchHits([]);
    setHighlightId(null);
    setMention(null);
  }, [conversation.id]);

  // Android 硬件返回键：先关闭聊天里最上层的弹层（查看器/菜单/Sheet/表情面板），
  // 都没开时返回 false，由外层继续处理（关会话 → 退出）。
  const overlaysRef = useRef<{
    mediaView: typeof mediaView;
    forwardMsg: typeof forwardMsg;
    menuMsg: typeof menuMsg;
    reactFor: typeof reactFor;
    headerMenu: boolean;
    contactOpen: boolean;
    searchOpen: boolean;
    receiptView: typeof receiptView;
    reactionsView: typeof reactionsView;
    voteMsg: typeof voteMsg;
    templateOpen: boolean;
    editMsg: typeof editMsg;
    attachOpen: boolean;
    richMode: typeof richMode;
    memberView: typeof memberView;
    emojiOpen: boolean;
    tplOpen: boolean;
  } | null>(null);
  overlaysRef.current = {
    mediaView,
    forwardMsg,
    menuMsg,
    reactFor,
    headerMenu,
    contactOpen,
    searchOpen,
    receiptView,
    reactionsView,
    voteMsg,
    templateOpen,
    editMsg,
    attachOpen,
    richMode,
    memberView,
    emojiOpen,
    tplOpen,
  };
  useEffect(() => {
    if (!registerBack) return;
    return registerBack(() => {
      const o = overlaysRef.current;
      if (!o) return false;
      if (o.mediaView) { setMediaView(null); return true; }
      if (o.forwardMsg) { setForwardMsg(null); return true; }
      if (o.menuMsg) { setMenuMsg(null); return true; }
      if (o.reactFor) { setReactFor(null); return true; }
      if (o.headerMenu) { setHeaderMenu(false); return true; }
      if (o.contactOpen) { setContactOpen(false); return true; }
      if (o.searchOpen) { setSearchOpen(false); return true; }
      if (o.receiptView) { setReceiptView(null); return true; }
      if (o.reactionsView) { setReactionsView(null); return true; }
      if (o.voteMsg) { setVoteMsg(null); return true; }
      if (o.templateOpen) { setTemplateOpen(false); return true; }
      if (o.editMsg) { setEditMsg(null); return true; }
      if (o.attachOpen) { setAttachOpen(false); return true; }
      if (o.richMode) { setRichMode(null); return true; }
      if (o.memberView) { setMemberView(null); return true; }
      if (o.emojiOpen) { setEmojiOpen(false); return true; }
      if (o.tplOpen) { setTplOpen(false); return true; }
      return false;
    });
  }, [registerBack]);

  useEffect(() => {
    if (readOnly) return undefined;
    let cancelled = false;
    let timer: number | null = null;
    // OpenWA ties a presence subscription to the live socket: it is dropped on
    // any reconnect, so re-issue it periodically and whenever the app returns
    // to the foreground instead of only once when the chat opens.
    const subscribe = () =>
      void post(`/conversations/${conversation.id}/presence/subscribe`).catch(() => {});
    const load = async () => {
      try {
        const value = await get<any>(`/conversations/${conversation.id}/presence`);
        if (!cancelled) setPresence(value ?? null);
      } catch {
        /* presence is best effort */
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        subscribe();
        void load();
      }
    };
    subscribe();
    void load();
    timer = window.setInterval(() => {
      subscribe();
      void load();
    }, 30_000);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      if (timer) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [conversation.id, readOnly]);

  useEffect(() => {
    if (!details?.isGroup) return;
    setGroupForm((prev) => ({
      ...prev,
      subject: details.group?.name ?? prev.subject,
      description: details.group?.description ?? prev.description,
    }));
  }, [details]);

  useEffect(() => {
    if (contactOpen) return;
    setMemberSearchOpen(false);
    setMemberQuery('');
    setGroupAddOpen(false);
    setInvite('');
  }, [contactOpen, conversation.id]);

    useEffect(() => {
    if (readOnly || !contactOpen) return;
    get<any[]>(`/labels?accountId=${encodeURIComponent(conversation.accountId)}`)
      .then(setLabels)
      .catch(() => setLabels([]));
    get<any[]>(`/conversations/${conversation.id}/labels`)
      .then(setChatLabels)
      .catch(() => setChatLabels([]));
  }, [contactOpen, conversation.id, conversation.accountId, readOnly]);

  useEffect(() => {
    if (readOnly || !conversation.isGroup) return;
    let cancelled = false;
    let timer: number | null = null;
    let force = detailsRetry > 0;
    let requestId = 0;
    const load = async (attempt: number) => {
      const request = ++requestId;
      const suffix = force ? '?refresh=1' : '';
      force = false;
      try {
        const d = await get<ConversationDetails>(`/conversations/${conversation.id}/details${suffix}`);
        if (cancelled || request !== requestId) return;
        setDetails(d);
        const stillLoading = d.refreshing || (d.isGroup && d.participants.length === 0);
        if (stillLoading && attempt < 24) {
          // While the server refreshes, poll fast; after a failure it backs off
          // to 30 s, so a 5 s tick picks the retry up as soon as it starts.
          timer = window.setTimeout(() => void load(attempt + 1), d.refreshing ? 1600 : 5000);
        }
      } catch (e: any) {
        if (cancelled) return;
        if (attempt < 4) {
          timer = window.setTimeout(() => void load(attempt + 1), 1800);
        } else {
          // Give up after retries but surface the error card with a Retry
          // button instead of spinning "正在读取群成员…" forever.
          setDetails((prev: any) => ({
            ...(prev ?? { isGroup: true, participants: [], senderPhones: {}, senderAvatars: {} }),
            error: String(e?.message ?? '群资料读取失败'),
          }));
        }
      }
    };
    const onDetails = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.type === 'conversation.details' && detail.conversationId === conversation.id) {
        if (timer) window.clearTimeout(timer);
        void load(0);
      }
    };
    window.addEventListener('wa-ws', onDetails);
    void load(0);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      window.removeEventListener('wa-ws', onDetails);
    };
  }, [conversation.id, conversation.isGroup, detailsRetry, readOnly]);

  // Live per-member receipts while the 送达 / 已读详情 sheet is open: the server
  // broadcasts message.receipt for group members (message.ack only moves the
  // aggregate tick), so merge each frame without refetching.
  useEffect(() => {
    const rank = (value: string) => (value === 'read' || value === 'played' ? 2 : value === 'delivered' ? 1 : 0);
    const onReceipt = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.type !== 'message.receipt') return;
      const participant = String(detail.participant ?? '').trim();
      const status = String(detail.status ?? '');
      if (!participant || !status) return;
      setReceiptView((view) => {
        if (!view || view.messageId !== String(detail.messageId ?? '')) return view;
        const members = view.members.slice();
        const index = members.findIndex((m) => m.participant === participant);
        if (index >= 0) {
          if (rank(status) < rank(members[index].status)) return view;
          members[index] = { ...members[index], status, updatedAt: Date.now() };
        } else {
          members.push({ participant, status, updatedAt: Date.now() });
        }
        return { ...view, members };
      });
    };
    window.addEventListener('wa-ws', onReceipt);
    return () => window.removeEventListener('wa-ws', onReceipt);
  }, []);

  useEffect(() => {
    if (readOnly) return undefined;
    const convId = conversation.id;
    const send = (state: 'typing' | 'paused') =>
      void post(`/conversations/${convId}/typing`, { state }).catch(() => {});
    if (!text.trim()) {
      // Empty state changes don't notify: only end the indicator when we had
      // been typing (avoids a pointless "paused" on every chat open).
      if (typingSentRef.current) {
        send('paused');
        typingSentRef.current = false;
      }
      return;
    }
    // WhatsApp's typing indicator expires after ~25s; a long message needs a
    // heartbeat so the contact keeps seeing "typing…" until we stop.
    const timer = window.setTimeout(() => {
      send('typing');
      typingSentRef.current = true;
      lastOwnTypingAt.current = Date.now();
    }, 1200);
    const heartbeat = window.setInterval(() => {
      if (!text.trim()) return;
      send('typing');
      lastOwnTypingAt.current = Date.now();
    }, 10_000);
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(heartbeat);
    };
  }, [text, conversation.id, readOnly]);

  // Leaving the chat (or the app) must end the typing indicator immediately,
  // otherwise the contact sees "typing…" until the server-side timeout.
  useEffect(() => {
    const convId = conversation.id;
    return () => {
      if (typingSentRef.current) {
        void post(`/conversations/${convId}/typing`, { state: 'paused' }).catch(() => {});
        typingSentRef.current = false;
      }
    };
  }, [conversation.id]);

  // Mark where "unread" starts the first time the chat renders with messages.
  useEffect(() => {
    if (unreadAnchorId || conversation.unread <= 0 || messages.length === 0) return;
    const index = Math.max(0, messages.length - conversation.unread);
    setUnreadAnchorId(messages[index]?.id ?? null);
  }, [conversation.id, conversation.unread, messages, unreadAnchorId]);

  // Pinned message banner (WhatsApp shows the newest pinned message under the header).
  const pinnedSignature = messages
    .filter((m) => m.pinned)
    .map((m) => m.id)
    .sort()
    .join(',');
  useEffect(() => {
    let cancelled = false;
    void get<Message[]>(`/conversations/${conversation.id}/pinned`)
      .then((list) => {
        if (!cancelled) setPinnedMessages(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (!cancelled) setPinnedMessages([]);
      });
    return () => {
      cancelled = true;
    };
  }, [conversation.id, messages.length, pinnedSignature]);

  useEffect(() => {
    return () => {
      if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
      if (searchTimer.current) window.clearTimeout(searchTimer.current);
    };
  }, []);

  /** Scrolls the message list to a specific bubble and flashes it. */
  function jumpToMessage(id: string) {
    stickToBottomRef.current = false;
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-mid="${CSS.escape(id)}"]`);
    if (!el) {
      onToast('err', '这条消息不在当前已加载的范围内');
      return;
    }
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setHighlightId(id);
    if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(() => setHighlightId(null), 2200);
  }

  /** Loads one older page when the list is scrolled to the top. */
  async function loadEarlier() {
    if (!onLoadEarlier || loadingEarlierRef.current || !hasMoreEarlierRef.current) return;
    const convId = conversation.id;
    const el = scrollRef.current;
    const before = el ? { height: el.scrollHeight, top: el.scrollTop } : null;
    loadingEarlierRef.current = true;
    setLoadingEarlier(true);
    try {
      const res = await onLoadEarlier();
      // Switched chats while the page was loading: do not touch the new chat.
      if (activeConvIdRef.current !== convId) return;
      const more = res.hasMore && res.added > 0;
      hasMoreEarlierRef.current = more;
      setHasMoreEarlier(more);
      // Keep the reader anchored to the message they were looking at.
      if (el && before) {
        requestAnimationFrame(() => {
          el.scrollTop = el.scrollHeight - before.height + before.top;
        });
      }
    } catch {
      if (activeConvIdRef.current === convId) {
        hasMoreEarlierRef.current = false;
        setHasMoreEarlier(false);
      }
    } finally {
      loadingEarlierRef.current = false;
      setLoadingEarlier(false);
    }
  }

  // Native passive scroll/wheel/touch listeners, rAF-throttled. React's
  // per-event synthetic scroll callback ran on every scroll frame and read
  // layout + called setState constantly, which showed up as choppy scrolling on
  // long chats; one coalesced handler per animation frame keeps scrolling
  // compositor-smooth while still updating the jump button and loading history.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const node = scrollRef.current;
      if (!node) return;
      // Update direction/follow synchronously in the passive listener: a rAF
      // ResizeObserver correction from a late image must never get a chance to
      // snap the viewport back before an upward scroll is recorded.
      const top = node.scrollTop;
      if (top < lastScrollTopRef.current - 3) stickToBottomRef.current = false;
      lastScrollTopRef.current = top;
      if (scrollRafRef.current) return;
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = 0;
        const current = scrollRef.current;
        if (!current) return;
        const distance = current.scrollHeight - current.scrollTop - current.clientHeight;
        // Back at the very bottom (scrolling down to it, or after a layout shrink)
        // resumes following new messages.
        if (distance <= 24) stickToBottomRef.current = true;
        const show = distance > 400;
        if (show !== showJumpRef.current) {
          showJumpRef.current = show;
          setShowJump(show);
        }
        if (current.scrollTop < 120) void loadEarlier();
      });
    };
    const onWheel = (e: WheelEvent) => {
      // A wheel tick upwards is explicit intent to read history.
      if (e.deltaY < 0) stickToBottomRef.current = false;
    };
    const onTouchStart = (e: TouchEvent) => {
      touchStartYRef.current = e.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (e: TouchEvent) => {
      const start = touchStartYRef.current;
      if (start == null) return;
      const y = e.touches[0]?.clientY ?? start;
      // Finger moving down pulls the history down (content scrolls up).
      if (y > start + 8) stickToBottomRef.current = false;
    };
    const onTouchEnd = () => {
      touchStartYRef.current = null;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
      if (scrollRafRef.current) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = 0;
      }
    };
  }, [conversation.id]);

  async function runChatSearch(query: string) {
    const q = query.trim();
    if (!q) {
      searchSeqRef.current += 1;
      setSearchHits([]);
      setSearchBusy(false);
      return;
    }
    const convId = conversation.id;
    const seq = ++searchSeqRef.current;
    setSearchBusy(true);
    try {
      const hits = await get<Message[]>(
        `/conversations/${convId}/search?q=${encodeURIComponent(q)}`,
      );
      // A slow response from an older query or previous chat must not fill
      // this panel with stale hits.
      if (activeConvIdRef.current !== convId || seq !== searchSeqRef.current) return;
      setSearchHits(Array.isArray(hits) ? hits : []);
    } catch (e: any) {
      if (activeConvIdRef.current === convId && seq === searchSeqRef.current) {
        onToast('err', e?.message ?? '搜索失败，请重试');
      }
    } finally {
      if (seq === searchSeqRef.current) setSearchBusy(false);
    }
  }

  /** Debounce typing in the in-chat search box (one short query hits SQLite). */
  function scheduleChatSearch(value: string) {
    if (searchTimer.current) window.clearTimeout(searchTimer.current);
    if (!value.trim()) {
      setSearchHits([]);
      setSearchBusy(false);
      return;
    }
    searchTimer.current = window.setTimeout(() => void runChatSearch(value), 300);
  }

  /** Tracks a trailing `@digits` so we can suggest group members. */
  function updateMention(value: string, caret: number | null) {
    if (!conversation.isGroup) return;
    const upto = value.slice(0, caret ?? value.length);
    const match = upto.match(/@(\d{0,16})$/);
    setMention(match ? { digits: match[1], start: upto.length - match[0].length } : null);
  }

  function pickMention(phone: string) {
    setText((prev) => {
      // Insert at the caret where the @ was typed, not at the end of the text.
      const start = mention?.start ?? prev.length;
      const rest = prev.slice(start);
      const consumed = rest.match(/^@\d*/)?.[0].length ?? 0;
      return `${prev.slice(0, start)}@${phone} ${rest.slice(consumed)}`;
    });
    setMention(null);
    requestAnimationFrame(() => taRef.current?.focus());
  }

  async function copyMessage(message: Message) {
    await copyText(message.text);
  }

  async function copyText(text: string) {
    const copied = await copyToClipboard(text);
    onToast(copied ? 'ok' : 'err', copied ? '已复制' : '复制失败，请长按选择文字复制');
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

  async function startChatFromCard(name: string, phone: string) {
    const waId = phone.replace(/\D/g, '');
    if (!waId) return;
    try {
      const conv = await post<Conversation>('/conversations', {
        accountId: conversation.accountId,
        waId,
        name: name || waId,
      });
      onOpenConversation?.(conv);
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function saveContactFromCard(name: string, phone: string) {
    const waId = phone.replace(/\D/g, '');
    if (!waId) return;
    try {
      await put(`/contacts/${encodeURIComponent(`${waId}@c.us`)}`, {
        accountId: conversation.accountId,
        firstName: name || waId,
      });
      onToast('ok', '联系人已保存');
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
    // Open the sheet immediately: the gateway read can take a second or two
    // (shared read pacing), and the old code showed nothing until it answered.
    setReceiptView({ messageId: message.id, status: message.status, receipts: null, members: [], loading: true });
    try {
      const data = await get<{ status: string; receipts: any; members?: any[] }>(`/messages/${message.id}/receipts`);
      setReceiptView((view) =>
        view && view.messageId === message.id
          ? {
              ...view,
              status: data.status,
              receipts: data.receipts,
              members: Array.isArray(data.members) ? data.members : [],
              loading: false,
            }
          : view,
      );
    } catch (e: any) {
      setReceiptView((view) => (view && view.messageId === message.id ? { ...view, loading: false } : view));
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

  function openTplPanel() {
    // 每次打开都回到“全部 + 空搜索”，避免上次的过滤条件把话术藏起来
    setTplQuery('');
    setTplCat('all');
    setTplOpen(true);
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
    if (readOnly) return;
    setHeaderMenu(false);
    // Optimistic: the switch must flip instantly, then the server confirms.
    const previous = conversation;
    const optimistic = {
      ...conversation,
      ...(input.muted !== undefined ? { muted: input.muted } : {}),
      ...(input.archived !== undefined ? { archived: input.archived } : {}),
      ...(input.unread !== undefined ? { unread: input.unread ? 1 : 0 } : {}),
    } as typeof conversation;
    await onConversationUpdated(optimistic);
    onToast('ok', input.unread ? '已标为未读' : input.muted !== undefined ? (input.muted ? '已静音' : '已取消静音') : input.archived ? '已归档' : '已取消归档');
    try {
      const updated = await patch<Conversation>(`/conversations/${conversation.id}`, input);
      await onConversationUpdated(updated);
    } catch (e: any) {
      await onConversationUpdated(previous);
      onToast('err', e.message);
    }
  }

  useEffect(() => {
    if (readOnly) return undefined;
    let cancelled = false;
    let timer: number | null = null;
    const tick = async () => {
      try {
        const r = await get<SyncJobInfo>(`/conversations/${conversation.id}/sync-status`);
        if (cancelled) return;
        // 已完成的记录只在「本页面正在跟进这次同步」时采纳（用于收尾 + toast）；
        // 打开会话时从持久化记录里读到的旧完成记录一律忽略——
        // 用户要求彻底去掉「已同步 N 条」横幅。
        if (r && r.status !== 'running' && r.status !== 'error') {
          if (syncJob?.status === 'running') setSyncJob(r);
          return;
        }
        setSyncJob(r);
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
  }, [conversation.id, syncJob?.status, readOnly]);

  const prevSync = useRef<string | null>(null);
  useEffect(() => {
    const status = syncJob?.status ?? null;
    if (prevSync.current === 'running' && status && status !== 'running') {
      void onRefreshMessages();
      if (status === 'done') onToast('ok', `同步完成：${syncJob?.fetched ?? 0} 条`);
      else onToast('err', `同步失败：${syncJob?.error ?? ''}`);
      // 完成即收起：进度横幅在同步结束时消失，只用 toast 确认。
      setSyncJob(null);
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

  /** Moves the translated preview into the composer so the operator can edit it
   *  before sending (mobile + desktop; keeps reply/attachment state). */
  function editPreview() {
    if (!preview || busy !== null) return;
    const translated = preview;
    translateAbortRef.current?.abort();
    translateAbortRef.current = null;
    translateSeqRef.current += 1;
    textRef.current = translated;
    targetRef.current = draftTargetFor(conversationRef.current, translated);
    setText(translated);
    setPreview(null);
    setError('');
    updateMention(translated, translated.length);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      try {
        ta.setSelectionRange(translated.length, translated.length);
      } catch {
        /* selection may be unsupported */
      }
      grow();
    });
  }

  // Configurable F1–F12 shortcut for the "编辑" preview button. Works while the
  // textarea has focus and after clicking the translate button (focus on a
  // button/body), but never steals keys from Settings, sheets or the viewer.
  useEffect(() => {
    if (!preview || busy !== null || readOnly) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!preview || busy !== null || readOnly || e.defaultPrevented || e.repeat) return;
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const hotkey = (settings.editPreviewHotkey || 'F2').trim().toUpperCase();
      if (!/^F([1-9]|1[0-2])$/.test(hotkey)) return;
      if (e.key.toUpperCase() !== hotkey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('.settings-page, .sheet, .media-viewer')) return;
      e.preventDefault();
      editPreview();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview, busy, readOnly, settings.editPreviewHotkey]);

  /**
   * Switches the draft translation language. Choosing "跟随对方" asks the
   * server to infer the customer's language from what they actually wrote
   * (script detection, plus the AI model for Latin-script languages) —
   * contacts used to keep the default 'en' forever, so follow-contact always
   * translated into English.
   */
  async function changeDraftLang(value: string) {
    if (readOnly) return;
    const nextLang = value === 'auto' ? '' : value;
    const previous = conversationRef.current;
    const previousLang = previous.draftLang === 'auto' ? '' : (previous.draftLang || '');
    if (previousLang === nextLang) return;
    const seq = ++draftLangSeqRef.current;
    const previousPreview = preview;
    const previousText = textRef.current;
    const shouldRetranslate =
      (Boolean(previousPreview) || busy === 'translate') && Boolean(previousText.trim());
    // Optimistic: both language selects switch on the tap frame instead of
    // waiting for the PATCH round trip on a slow link. A preview translated
    // into the old language must never stay sendable under the new selection,
    // and an in-flight stream for the old language is cancelled at once.
    const optimistic = { ...previous, draftLang: nextLang || null } as Conversation;
    conversationRef.current = optimistic;
    targetRef.current = draftTargetFor(optimistic, previousText);
    if (previousPreview) setPreview(null);
    translateAbortRef.current?.abort();
    translateAbortRef.current = null;
    await onConversationUpdated(optimistic);
    let nextConv = optimistic;
    try {
      const updated = await patch<Conversation>(`/conversations/${previous.id}`, { draftLang: nextLang });
      if (draftLangSeqRef.current !== seq) return;
      nextConv = updated;
      conversationRef.current = nextConv;
      targetRef.current = draftTargetFor(nextConv, previousText);
      await onConversationUpdated(nextConv);
    } catch (err: any) {
      if (draftLangSeqRef.current === seq) {
        conversationRef.current = previous;
        targetRef.current = draftTargetFor(previous, previousText);
        await onConversationUpdated(previous);
        if (previousPreview && textRef.current === previousText) setPreview(previousPreview);
        onToast('err', err.message);
      }
      return;
    }
    if (nextLang === 'contact' && !previous.isGroup) {
      const detected = await detectContactLanguage(nextConv, { force: true }).catch(() => null);
      if (draftLangSeqRef.current !== seq) return;
      if (detected?.contact) {
        nextConv = { ...nextConv, contact: detected.contact };
        conversationRef.current = nextConv;
        targetRef.current = draftTargetFor(nextConv, previousText);
        await onConversationUpdated(nextConv);
      }
      if (detected?.language) {
        onToast('ok', `已设为跟随对方（${langZh(detected.language)}）`);
      } else {
        onToast('err', '未能识别对方的语言，请先在联系人资料里手动选择对方语言');
      }
    }
    if (shouldRetranslate && textRef.current === previousText && textRef.current.trim()) {
      // The operator already had a translation on screen: refresh it into the
      // newly chosen language right away instead of waiting for another click.
      void doTranslate({
        target: draftTargetFor(conversationRef.current, textRef.current),
        restart: true,
        noCache: false,
      });
    }
  }

  function draftTarget(): string {
    return draftTargetFor(conversationRef.current, textRef.current);
  }

  async function doTranslate(opts: { target?: string; restart?: boolean; noCache?: boolean; keepPreviewOnError?: boolean } = {}) {
    if (!text.trim() || busy === 'send') return;
    if (busy === 'translate' && !opts.restart) return;
    const seq = ++translateSeqRef.current;
    if (opts.restart) translateAbortRef.current?.abort();
    setBusy('translate');
    setError('');
    const startConv = conversationRef.current;
    const convId = startConv.id;
    const sourceText = text;
    let target = opts.target ?? draftTarget();
    targetRef.current = target;
    // Capture whether a translation was already on screen: `preview` is null in
    // this render, so reading it after the awaits would always be falsy.
    const hadPreview = Boolean(preview);
    const previousPreview = preview;
    const forceFresh = opts.noCache ?? hadPreview;
    const startConfigured = startConv.draftLang === 'auto' ? '' : (startConv.draftLang || '');
    const startLanguage = String(startConv.contact?.language || '');
    // "跟随对方" for a legacy/default contact language runs the language check
    // in parallel with the first translation instead of blocking the stream on
    // an extra AI round trip. The probe is started only after the stream fetch
    // has been sent so the draft always holds/queues for the interactive AI
    // permit ahead of it. Auto mode deliberately does not probe: it translates
    // Chinese drafts straight into the known contact language (the same path
    // the browser extension takes), so no hidden AI round trip is added.
    const needsLanguageDetect = !opts.target && !startConv.isGroup &&
      startConfigured === 'contact' &&
      (!startLanguage || startLanguage === 'en');
    // The stream may outlive this conversation, the draft may be edited, or the
    // target language may change while it runs; stale/partial output must never
    // attach to the newer state.
    const stillHere = () =>
      activeConvIdRef.current === convId &&
      textRef.current === sourceText &&
      targetRef.current === target &&
      seq === translateSeqRef.current;
    const setPreviewSafe = (value: string) => {
      if (stillHere()) setPreview(value);
    };
    let detectStarted = false;
    const startLanguageDetect = () => {
      if (detectStarted || !needsLanguageDetect) return;
      detectStarted = true;
      void detectContactLanguage(startConv, {})
        .then((detected) => {
          if (activeConvIdRef.current !== convId || translateSeqRef.current !== seq) return;
          const live = conversationRef.current;
          const liveConfigured = live.draftLang === 'auto' ? '' : (live.draftLang || '');
          if (live.id !== convId || liveConfigured !== startConfigured) return;
          const nextTarget = detected?.language;
          if (detected?.contact && nextTarget) {
            const merged = { ...live, contact: { ...live.contact, ...detected.contact } };
            conversationRef.current = merged;
            void onConversationUpdated(merged).catch(() => {});
          }
          // Compare against the target this request started with, NOT the
          // mutable targetRef: merging/rendering the detected contact may
          // already have refreshed targetRef, which used to mask the change and
          // skip the restart.
          if (!nextTarget || nextTarget === target) return;
          if (activeConvIdRef.current !== convId || textRef.current !== sourceText) return;
          if (translateSeqRef.current !== seq) return;
          const after = conversationRef.current;
          const afterConfigured = after.draftLang === 'auto' ? '' : (after.draftLang || '');
          if (after.id !== convId || afterConfigured !== startConfigured) return;
          void doTranslate({ target: nextTarget, restart: true, noCache: false });
        })
        .catch(() => {});
    };
    const fallback = async () => {
      const result = await post<{ text: string }>('/translate', {
        text,
        target,
        noCache: forceFresh,
      });
      if (stillHere()) setPreview(result.text);
    };
    try {
      let streamed = false;
      const controller = new AbortController();
      translateAbortRef.current = controller;
      const timer = window.setTimeout(() => controller.abort(), 45_000);
      try {
        const res = await fetch(`${getApiBase()}/api/translate/stream`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${getToken()}`,
          },
          body: JSON.stringify({ text, target, noCache: forceFresh }),
          signal: controller.signal,
        });
        // The stream request has already reached the server (and taken or
        // queued for its AI permit), so starting the language probe here cannot
        // let it steal the single interactive overflow permit from the draft.
        startLanguageDetect();
        if (!res.ok || !res.body || !(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
          throw new Error('stream unavailable');
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let finalText = '';
        let streamError = '';
        let completed = false;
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
              if (payload.done && typeof payload.text === 'string') {
                finalText = payload.text;
                completed = true;
              }
              if (payload.error) streamError = String(payload.error);
            } catch {
              /* ignore keepalive */
            }
          }
        }
        if (streamError) throw new Error(streamError);
        if (!finalText && !streamed) throw new Error('stream empty');
        // A clean EOF without a `done` frame means a proxy cut the stream: a
        // half translation must never be offered as the send-ready preview.
        if (!finalText && !completed) throw new Error('译文未完成，请重试');
        if (finalText) setPreviewSafe(finalText);
      } catch (streamError: any) {
        // A language/conversation switch made this request stale: never start a
        // fallback request for the old target. A timeout while still current
        // keeps recovering through the plain endpoint.
        if (!stillHere()) throw streamError;
        if (!detectStarted) startLanguageDetect();
        // Android WebView / proxies can refuse or buffer SSE. Always fall back to the plain API.
        if (streamed) throw streamError;
        await fallback();
      } finally {
        window.clearTimeout(timer);
        if (translateAbortRef.current === controller) translateAbortRef.current = null;
        controller.abort();
      }
      if (hadPreview && stillHere()) onToast('ok', '已重新翻译');
    } catch (e: any) {
      if (stillHere()) {
        // Never leave a partial/stale translation sendable after a failure.
        // The hotkey "重新翻译" keeps the previous preview on failure instead.
        setPreview(opts.keepPreviewOnError ? previousPreview : null);
        setError(e.message ?? '翻译失败');
      }
    } finally {
      if (seq === translateSeqRef.current) setBusy(null);
    }
  }

  async function doSend() {
    const sentText = text.trim();
    if (!sentText || !sendGuard(sentText)) return;
    const reply = replyTo;
    const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // Show the same quoted block WhatsApp Web shows while the send is pending.
    const quoted = reply
      ? (() => {
          const source = messages.find((m) => m.id === reply.id);
          return {
            waMessageId: reply.waMessageId,
            text: reply.text,
            senderName: source?.senderName ?? null,
            direction: (source?.direction ?? null) as 'in' | 'out' | null,
          };
        })()
      : null;
    // Optimistic: the bubble appears instantly; the gateway round trip (~1s)
    // swaps it for the real row instead of delaying the feedback.
    onSent(buildOptimistic(tempId, sentText, quoted ? { replyTo: quoted } : undefined));
    scrollToLatest();
    setText('');
    setPreview(null);
    setReplyTo(null);
    void post(`/conversations/${conversation.id}/typing`, { state: 'paused' }).catch(() => {});
    if (taRef.current) taRef.current.style.height = 'auto';
    try {
      const message = await post<Message>(`/conversations/${conversation.id}/messages`, {
        text: sentText,
        replyToWaId: reply?.waMessageId,
        // Doubles as the OpenWA Idempotency-Key: a retry after a timeout replays
        // the first send instead of delivering the message twice.
        clientId: tempId,
      });
      onReplaceMessage(tempId, message);
    } catch (e: any) {
      onDiscardMessage(tempId, conversation.id);
      restoreFailedDraft(sentText, reply);
      setError(e.message ?? '发送失败');
      onToast('err', e.message ?? '发送失败');
    }
  }

  /** Enter dispatch: previewed attachments first, then a ready translation, otherwise the raw text. */
  async function sendOrTranslate() {
    if (pendingAttachmentsRef.current.length > 0) {
      await sendPendingAttachments();
      return;
    }
    if (preview) await sendTranslated();
    else await doSend();
  }

  /**
   * The translate hotkey (settings → 翻译偏好). Pressing it again within
   * hotkeyRepeatSeconds re-translates the original text ignoring cache —
   * handy when the first pass picked the wrong meaning.
   */
  async function hotkeyTranslate() {
    if (!text.trim() || busy) return;
    const windowMs = Math.max(1, settings.hotkeyRepeatSeconds || 5) * 1000;
    const now = Date.now();
    const repeat = now - lastHotkeyAt.current < windowMs;
    lastHotkeyAt.current = now;
    if (repeat && preview) {
      // Force a fresh translation of the ORIGINAL text, but keep the same
      // streamed path (SSE partials, stale-response checks) as every other
      // draft translation; a failed refresh leaves the old preview usable.
      await doTranslate({ noCache: true, keepPreviewOnError: true });
      return;
    }
    await doTranslate();
  }

  function onComposerKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    const editHotkey = (settings.editPreviewHotkey || 'F2').trim().toUpperCase();
    if (preview && e.key.toUpperCase() === editHotkey && /^F([1-9]|1[0-2])$/.test(editHotkey)) {
      e.preventDefault();
      editPreview();
      return;
    }
    const hotkey = (settings.translateHotkey || '').toUpperCase();
    if (hotkey && e.key.toUpperCase() === hotkey && /^F\d/.test(e.key.toUpperCase())) {
      e.preventDefault();
      void hotkeyTranslate();
      return;
    }
    if (mention && (e.key === 'Enter' || e.key === 'Tab')) {
      // Enter with the @-suggestion open picks the first match; otherwise it
      // would send the half-typed `@123…` and lose the mention.
      const first = (details?.participants ?? []).find((p) => {
        const digits = digitsOf(p.number ?? '') || digitsOf(p.waId);
        if (!digits) return false;
        return mention.digits ? digits.includes(mention.digits) || p.name.toLowerCase().includes(mention.digits) : true;
      });
      if (first) {
        e.preventDefault();
        pickMention(digitsOf(first.number ?? '') || digitsOf(first.waId));
        return;
      }
    }
    if (e.key === 'Escape' && mention) {
      e.preventDefault();
      setMention(null);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendOrTranslate();
    }
  }

  async function sendTranslated() {
    const sentText = preview ?? '';
    const original = text.trim();
    if (!sentText || !original || !sendGuard(original)) return;
    const reply = replyTo;
    const target = draftTarget();
    const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const quoted = reply
      ? (() => {
          const source = messages.find((m) => m.id === reply.id);
          return {
            waMessageId: reply.waMessageId,
            text: reply.text,
            senderName: source?.senderName ?? null,
            direction: (source?.direction ?? null) as 'in' | 'out' | null,
          };
        })()
      : null;
    onSent(buildOptimistic(tempId, sentText, { translation: original, translatedLang: target, ...(quoted ? { replyTo: quoted } : {}) }));
    scrollToLatest();
    setText('');
    setPreview(null);
    setReplyTo(null);
    void post(`/conversations/${conversation.id}/typing`, { state: 'paused' }).catch(() => {});
    if (taRef.current) taRef.current.style.height = 'auto';
    try {
      const message = await post<Message>(`/conversations/${conversation.id}/messages`, {
        text: original,
        sendText: sentText,
        originalText: original,
        targetLang: target,
        replyToWaId: reply?.waMessageId,
        clientId: tempId,
      });
      onReplaceMessage(tempId, message);
    } catch (e: any) {
      onDiscardMessage(tempId, conversation.id);
      restoreFailedDraft(original, reply, sentText);
      setError(e.message ?? '发送失败');
      onToast('err', e.message ?? '发送失败');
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
    // Optimistic chip: the gateway round-trip can take seconds on a slow link,
    // and waiting for it made the reaction look ignored. Replaced by the
    // server row on success, restored on failure.
    const before = messages.find((m) => m.id === messageId) ?? null;
    if (before) {
      const others = (before.reactions ?? []).filter((r) => r?.senderId !== 'me' && r?.emoji);
      onMessageUpdated({ ...before, reactions: [...others, { senderId: 'me', emoji }] });
    }
    try {
      const updated = await post<Message>(`/messages/${messageId}/react`, { emoji });
      onMessageUpdated(updated);
    } catch (e: any) {
      if (before) onMessageUpdated(before);
      onToast('err', e.message);
    }
  }

  /** Opens the viewer for a media message, then loads the bytes inside it. */
  function openMedia(message: Message) {
    // The document's real filename (with extension) beats the caption text;
    // placeholder texts like "[文件]" become a dated, still-usable name.
    const placeholder = /^\[[^\]]{1,12}\]$/.test(String(message.text ?? ''));
    const name =
      message.filename ||
      (placeholder ? `file-${new Date(message.createdAt || Date.now()).toISOString().slice(0, 16).replace(/[-:T]/g, '')}` : message.text) ||
      'file';
    // Decide the viewer by the message's own classification: a document whose
    // bytes were served with an audio MIME (OpenWA does that for XLSX) must
    // never open a voice player.
    const kind = mediaKind(message);
    const type =
      kind === 'image'
        ? 'image/jpeg'
        : kind === 'video'
          ? 'video/mp4'
          : kind === 'audio'
            ? 'audio/ogg'
            : 'application/octet-stream';
    // A picture bubble already holds the 960 px preview, so the viewer can show
    // it immediately and swap in the original when that finishes downloading.
    const preview = kind === 'image' ? cachedMediaPreview(message.id) : null;
    setMediaView({
      message,
      name,
      kind,
      type,
      url: preview?.url ?? '',
      blob: undefined,
      loading: true,
      error: '',
      previewOnly: Boolean(preview),
    });
    void loadMediaView(message, name, kind, type);
  }

  /**
   * Fetches the bytes for the open viewer. Never revokes the blob URL: it
   * belongs to the shared MediaInline cache and is still referenced by the
   * inline <img>/<video> in the chat.
   */
  async function loadMediaView(
    message: Message,
    name: string,
    kind: 'image' | 'video' | 'audio' | 'file',
    fallbackType: string,
  ) {
    setMediaView((prev) =>
      prev && prev.message.id === message.id ? { ...prev, loading: true, error: '' } : prev,
    );
    try {
      // A click may need the gateway store / CDN recovery; allow two minutes
      // so a slow document is not reported as missing after 45 s.
      const blob = await fetchMediaBlob(message.id, { timeoutMs: 120_000 });
      const type = /^(audio|image|video)\//i.test(blob.type) ? blob.type : fallbackType;
      setMediaView((prev) =>
        prev && prev.message.id === message.id
          ? { ...prev, url: blob.url, blob: blob.blob, type, name: prev.name || name, loading: false, error: '', previewOnly: false }
          : prev,
      );
    } catch (e: any) {
      const detail = String(e?.message ?? '').trim();
      setMediaView((prev) =>
        prev && prev.message.id === message.id
          ? { ...prev, loading: false, error: detail || '文件读取失败，请重试' }
          : prev,
      );
    }
  }

  function closeMedia() {
    setMediaView(null);
  }

  useEffect(() => {
    if (!mediaView) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMediaView(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mediaView]);

  async function saveView() {
    const view = mediaView;
    if (!view) return;
    if (view.loading) { onToast('ok', '文件还在读取，请稍候'); return; }
    if (view.previewOnly) {
      // Only the inline preview is on screen; the original must be downloaded
      // before it can be saved or handed to another app.
      void loadMediaView(view.message, view.name, view.kind, view.type);
      onToast('ok', '原图还在下载，请稍候再保存');
      return;
    }
    if (!view.blob && !view.url) {
      void loadMediaView(view.message, view.name, view.kind, view.type);
      onToast('err', '文件还没读到，正在重试');
      return;
    }
    try {
      const saved = await saveMedia(view.blob ?? view.url, view.name, view.type);
      if (saved.result === 'saved') {
        onToast('ok', '已保存到手机“下载”目录');
        // 保存后直接调用系统应用打开查看（WPS/播放器…，系统会记住默认应用）。
        try {
          await openSaved(saved, view.type, view.name);
        } catch (openErr: any) {
          if (!/没有能打开/i.test(String(openErr?.message ?? ''))) {
            onToast('err', openErr?.message ?? '打开失败');
          }
        }
      } else if (saved.result === 'downloaded') onToast('ok', '已开始下载，可在浏览器下载列表里打开');
      else if (saved.result === 'shared') onToast('ok', '已打开保存/分享面板');
    } catch (e: any) {
      onToast('err', e.message ?? '保存失败');
    }
  }

  /** 查看器上的"打开"：手机=存到下载目录后调用本机应用；电脑=浏览器直接预览/下载。 */
  async function openView() {
    const view = mediaView;
    if (!view) return;
    if (view.loading) { onToast('ok', '文件还在读取，请稍候'); return; }
    if (view.previewOnly) {
      // Only the inline preview is on screen; the original must be downloaded
      // before it can be saved or handed to another app.
      void loadMediaView(view.message, view.name, view.kind, view.type);
      onToast('ok', '原图还在下载，请稍候再保存');
      return;
    }
    if (!view.blob && !view.url) {
      void loadMediaView(view.message, view.name, view.kind, view.type);
      onToast('err', '文件还没读到，正在重试');
      return;
    }
    try {
      if (Capacitor.isNativePlatform()) {
        const saved = await saveMedia(view.blob ?? view.url, view.name, view.type);
        if (saved.result !== 'saved') {
          onToast('ok', saved.result === 'shared' ? '已打开保存/分享面板' : '已开始下载');
          return;
        }
        try {
          await openSaved(saved, view.type, view.name);
        } catch (openErr: any) {
          onToast('err', openErr?.message ?? '手机上没有能打开这种文件的应用');
        }
        return;
      }
      // 桌面浏览器：浏览器能显示的类型（PDF/图片/文本/视频/音频）直接新标签打开，
      // 用浏览器内置查看器；其他类型（zip/rar/docx…浏览器不解析）走下载。
      const url = URL.createObjectURL(view.blob!);
      if (/^(application\/pdf|text\/|image\/|video\/|audio\/)/i.test(view.type)) {
        window.open(url, '_blank');
        onToast('ok', '已在新标签页打开');
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      } else {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = view.name;
        anchor.rel = 'noopener';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        onToast('ok', '已开始下载；在浏览器下载设置开启“自动打开某些文件类型”后，下载完成即用本机程序（WPS/360压缩…）打开');
      }
    } catch (e: any) {
      onToast('err', e.message ?? '打开失败');
    }
  }

  function cleanupVoiceRecorder() {
    if (recordTimerRef.current) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    try {
      recordStreamRef.current?.getTracks().forEach((track) => track.stop());
    } catch {
      /* ignore */
    }
    recordStreamRef.current = null;
    recorderRef.current = null;
    opusRecorderRef.current = null;
    opusStopRef.current = null;
    recordingRef.current = false;
    setRecording(false);
    setRecordSeconds(0);
  }

  function cancelVoiceRecording() {
    recordCancelledRef.current = true;
    const media = recorderRef.current;
    try {
      if (media && media.state !== 'inactive') media.stop();
    } catch {
      /* ignore */
    }
    try {
      opusRecorderRef.current?.stop();
    } catch {
      /* ignore */
    }
    recordChunksRef.current = [];
    opusDataRef.current = null;
    cleanupVoiceRecorder();
  }

  async function openMicStream(): Promise<MediaStream> {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: {
          sampleRate: 48000,
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (first: any) {
      // Some devices reject the processing hints; fall back to plain audio.
      if (/^(TypeError|OverconstrainedError|NotSupportedError)$/.test(String(first?.name ?? ''))) {
        return navigator.mediaDevices.getUserMedia({ audio: true });
      }
      throw first;
    }
  }

  async function startVoiceRecording() {
    if (recording || sendingVoice) return;
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        onToast(
          'err',
          typeof window !== 'undefined' && !window.isSecureContext && !Capacitor.isNativePlatform()
            ? '录音需要 HTTPS 安全连接：请通过 https:// 地址打开客服台后再试'
            : '当前环境不支持录音（浏览器版本过旧或缺少麦克风接口）',
        );
        return;
      }
      const native = Capacitor.isNativePlatform();
      if (!native) {
        const state = await microphonePermissionState();
        if (state === 'denied') {
          onToast(
            'err',
            '浏览器已禁止本站使用麦克风：请点击地址栏左侧的锁/设置图标 → 麦克风 → 允许，然后刷新页面（Windows 还需在 设置 → 隐私和安全性 → 麦克风 中允许浏览器访问）',
          );
          return;
        }
      }
      const allowed = await ensureMicrophoneAccess();
      if (!allowed) {
        onToast('err', '麦克风权限未授予：请在手机 设置 → 应用 → 权限 → 麦克风 中允许后重试');
        return;
      }

      // Prefer the on-device Ogg/Opus encoder: the produced bytes are a real
      // WhatsApp voice note, and no gateway ffmpeg/transcoder is required.
      let opusStarted = false;
      let pendingRec: any = null;
      try {
        const module: any = await import('opus-recorder');
        const Recorder = module.default ?? module;
        if (Recorder?.isRecordingSupported?.() !== false) {
          const rec = new Recorder({
            encoderPath: '/encoderWorker.min.js',
            numberOfChannels: 1,
            encoderSampleRate: 48000,
            encoderFrameSize: 20,
            encoderApplication: 2048, // VOIP
            streamPages: false,
            monitorGain: 0,
            recordingGain: 1,
            mediaTrackConstraints: {
              sampleRate: 48000,
              channelCount: 1,
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
          });
          pendingRec = rec;
          opusDataRef.current = null;
          const stopped = new Promise<Blob | null>((resolve) => {
            rec.ondataavailable = (data: ArrayBuffer) => {
              if (data && data.byteLength > 0) opusDataRef.current = new Blob([data], { type: 'audio/ogg' });
            };
            rec.onstop = () => resolve(opusDataRef.current);
          });
          // If the encoder worker cannot start (older WebView, blocked
          // WebAssembly, missing worker file), do not sit here forever:
          // fall through to MediaRecorder and let the server normalise it.
          let startTimer = 0;
          try {
            await Promise.race([
              rec.start(),
              new Promise((_, reject) => {
                startTimer = window.setTimeout(() => reject(new Error('encoder-start-timeout')), 4000);
              }),
            ]);
          } finally {
            window.clearTimeout(startTimer);
          }
          opusRecorderRef.current = rec;
          pendingRec = null;
          opusStopRef.current = stopped;
          opusStarted = true;
        }
      } catch {
        // No WebAssembly/worker/support (or start timed out): release the local
        // recorder even though the ref was not assigned yet.
        try {
          pendingRec?.close?.();
        } catch {
          /* ignore */
        }
        try {
          opusRecorderRef.current?.close?.();
        } catch {
          /* ignore */
        }
        opusRecorderRef.current = null;
        opusStopRef.current = null;
        opusStarted = false;
      }

      if (!opusStarted) {
        const stream = await openMicStream();
        const mime = pickVoiceMime();
        let rec: MediaRecorder;
        try {
          rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
        } catch {
          rec = new MediaRecorder(stream);
        }
        recorderRef.current = rec;
        recordStreamRef.current = stream;
        recordChunksRef.current = [];
        recordCancelledRef.current = false;
        rec.ondataavailable = (event) => {
          if (event.data && event.data.size > 0) recordChunksRef.current.push(event.data);
        };
        rec.onerror = () => {
          onToast('err', '录音出错，请重试');
          cancelVoiceRecording();
        };
        rec.start(250);
      } else {
        recordCancelledRef.current = false;
      }

      recordStartAtRef.current = Date.now();
      setRecordSeconds(0);
      recordingRef.current = true;
      setRecording(true);
      if (recordTimerRef.current) window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = window.setInterval(() => {
        const secs = Math.floor((Date.now() - recordStartAtRef.current) / 1000);
        setRecordSeconds(secs);
        // WhatsApp caps a voice note at 5 minutes: stop and send automatically.
        if (secs >= 300 && recordingRef.current) void finishVoiceRecording();
      }, 250);
    } catch (e: any) {
      const state = Capacitor.isNativePlatform() ? 'unknown' : await microphonePermissionState();
      onToast('err', describeMicError(e, state));
      cleanupVoiceRecorder();
    }
  }

  async function finishVoiceRecording() {
    const opus = opusRecorderRef.current;
    const media = recorderRef.current;
    if ((!opus && !media) || (!recording && !recordingRef.current)) return;
    const durationMs = Math.max(0, Date.now() - recordStartAtRef.current);
    let blob: Blob | null = null;
    let mime = '';
    let ext = 'webm';
    const stopped = opusStopRef.current;

    if (opus) {
      try {
        opus.stop();
      } catch {
        /* ignore */
      }
      // switchPages=false publishes the complete Ogg on stop, then fires onstop.
      blob = stopped ? await stopped : opusDataRef.current;
      mime = 'audio/ogg';
      ext = 'ogg';
      cleanupVoiceRecorder();
    } else if (media) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        media.addEventListener('stop', done, { once: true });
        try {
          if (media.state !== 'inactive') media.stop();
          else done();
        } catch {
          done();
        }
        window.setTimeout(done, 1500);
      });
      const cancelled = recordCancelledRef.current;
      const chunks = recordChunksRef.current.slice();
      mime = String(media.mimeType || chunks[0]?.type || 'audio/webm');
      const type = mime.split(';')[0] || 'audio/webm';
      blob = chunks.length > 0 ? new Blob(chunks, { type }) : null;
      ext = voiceExtension(mime);
      cleanupVoiceRecorder();
      if (cancelled) return;
    }

    if (recordCancelledRef.current) return;
    if (!blob || blob.size === 0 || durationMs < 600) {
      onToast('err', '录音太短，请说久一点再发送');
      return;
    }

    setSendingVoice(true);
    const reply = replyTo;
    try {
      const form = new FormData();
      const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
      form.append('file', blob, `voice-${stamp}.${ext}`);
      form.append('clientId', `voice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      form.append('voice', '1');
      if (reply) form.append('replyToWaId', reply.waMessageId);
      const res = await fetch(`${getApiBase()}/api/conversations/${conversation.id}/media`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}` },
        body: form,
        signal: AbortSignal.timeout(120_000),
      });
      let payload: any = null;
      try {
        payload = await res.json();
      } catch {
        /* empty body */
      }
      if (!res.ok) throw new Error(String(payload?.error ?? '语音发送失败'));
      if (reply) setReplyTo(null);
      await onRefreshMessages();
      scrollToLatest('auto');
      onToast(
        'ok',
        payload?.voiceNote === false
          ? '已作为普通音频发送（网关未开语音转换；开启 MEDIA_CONVERSION_ENABLED=true 后发送的是 WhatsApp 语音气泡）'
          : '语音已发送',
      );
    } catch (e: any) {
      onToast('err', e?.message ?? '语音发送失败');
    } finally {
      setSendingVoice(false);
    }
  }

  // Leaving the chat / closing the app must release the microphone.
  useEffect(() => {
    return () => {
      recordCancelledRef.current = true;
      if (recordTimerRef.current) window.clearInterval(recordTimerRef.current);
      try {
        const rec = recorderRef.current;
        if (rec && rec.state !== 'inactive') rec.stop();
      } catch {
        /* ignore */
      }
      try {
        recordStreamRef.current?.getTracks().forEach((track) => track.stop());
      } catch {
        /* ignore */
      }
      try {
        opusRecorderRef.current?.stop();
      } catch {
        /* ignore */
      }
    };
  }, [conversation.id]);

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

  const replacePendingAttachments = useCallback((update: (prev: PendingAttachment[]) => PendingAttachment[]) => {
    const next = update(pendingAttachmentsRef.current);
    pendingAttachmentsRef.current = next;
    setPendingAttachments(next);
  }, []);

  /** Queues picked/pasted/dropped files for preview; nothing uploads until 发送. */
  const addPendingFiles = useCallback((incoming: File[], mode: 'media' | 'sticker' | 'album' = 'media') => {
    if (!incoming || incoming.length === 0) return;
    const current = pendingAttachmentsRef.current;
    const room = Math.max(0, MAX_PENDING_FILES - current.length);
    const accepted: PendingAttachment[] = [];
    let errorMessage = '';
    let seq = pendingSeqRef.current;
    for (const raw of incoming) {
      if (accepted.length >= room) {
        errorMessage = `一次最多发送 ${MAX_PENDING_FILES} 个文件`;
        break;
      }
      let file = raw;
      if (!file.name || !file.name.trim()) {
        try {
          file = new File([file], pastedFileName(file), {
            type: file.type || 'image/png',
            lastModified: file.lastModified || Date.now(),
          });
        } catch {
          /* keep the original File when the browser refuses reconstruction */
        }
      }
      if (file.size === 0) {
        errorMessage = `文件为空：${file.name || '未命名文件'}`;
        continue;
      }
      if (file.size > MAX_ATTACH_BYTES) {
        errorMessage = `文件超过 25MB：${file.name || '未命名文件'}`;
        continue;
      }
      const kind = attachmentKind(file);
      let previewUrl: string | null = null;
      if (kind === 'image') {
        try {
          previewUrl = URL.createObjectURL(file);
        } catch {
          previewUrl = null;
        }
      }
      seq += 1;
      accepted.push({
        id: `att-${Date.now()}-${seq}`,
        file,
        previewUrl,
        kind,
        sticker: mode === 'sticker' && kind === 'image',
      });
    }
    pendingSeqRef.current = seq;
    if (accepted.length > 0) {
      replacePendingAttachments((prev) => [...prev, ...accepted]);
      setError('');
      setPreview(null);
    }
    if (errorMessage) onToast('err', errorMessage);
  }, [onToast, replacePendingAttachments]);

  function removePendingAttachment(id: string) {
    if (sendingAttachments) return;
    const target = pendingAttachmentsRef.current.find((att) => att.id === id);
    if (target?.previewUrl) {
      try { URL.revokeObjectURL(target.previewUrl); } catch { /* already gone */ }
    }
    replacePendingAttachments((prev) => prev.filter((att) => att.id !== id));
  }

  function cancelPendingAttachments() {
    if (sendingAttachments) return;
    const current = pendingAttachmentsRef.current;
    for (const att of current) {
      if (att.previewUrl) {
        try { URL.revokeObjectURL(att.previewUrl); } catch { /* already gone */ }
      }
    }
    replacePendingAttachments(() => []);
    setError('');
    setAttachMode('media');
  }

  // Pasting screenshots / copied images while the chat is open queues them for
  // preview, exactly like WhatsApp Web. Text pastes keep their native behaviour.
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const target = event.target as HTMLElement | null;
      const composer = taRef.current;
      if (target && target !== composer) {
        if (target.closest('input, textarea, select, [contenteditable="true"], .sheet, .media-viewer, .emoji-pop, .doc-preview, .settings-page')) return;
      }
      if (target && target.closest?.('.sheet, .media-viewer, .emoji-pop, .doc-preview')) return;
      const files = clipboardFiles(event.clipboardData ?? null);
      if (files.length === 0) return;
      event.preventDefault();
      addPendingFiles(files, 'media');
    };
    document.addEventListener('paste', onPaste as EventListener);
    return () => document.removeEventListener('paste', onPaste as EventListener);
  }, [addPendingFiles]);

  // Free any un-sent preview blobs when leaving this conversation (Chat is keyed by chat).
  useEffect(() => () => {
    for (const att of pendingAttachmentsRef.current) {
      if (att.previewUrl) {
        try { URL.revokeObjectURL(att.previewUrl); } catch { /* already gone */ }
      }
    }
    pendingAttachmentsRef.current = [];
  }, []);

  // Accept file drops anywhere over the chat pane (header, messages, composer).
  // Capture on window so child elements cannot swallow the event, and accept
  // Firefox ("application/x-moz-file") plus proprietary Windows drag types.
  useEffect(() => {
    if (readOnly) return undefined;
    // Accept drops anywhere in the app shell (chat, list background, rail),
    // except over a conversation row which targets that conversation itself.
    const insideApp = (target: EventTarget | null) =>
      target instanceof Element && Boolean(target.closest('.app'));
    const overConversationRow = (target: EventTarget | null) =>
      target instanceof Element && Boolean(target.closest('.conv'));
    const inEditable = (target: EventTarget | null) =>
      target instanceof Element && Boolean(target.closest('textarea, input, [contenteditable="true"]'));
    // Claim every drag except plain text drags into the composer and drops on a
    // conversation row: shell extensions occasionally attach text/uri-list to a
    // file drag, and claiming lets us still read dataTransfer.files on drop.
    const shouldClaim = (event: DragEvent) =>
      insideApp(event.target) && !overConversationRow(event.target) && (isFileDrag(event.dataTransfer) || !inEditable(event.target));
    const resetDrag = () => setDragActive(false);

    const onDragEnter = (event: DragEvent) => {
      if (!shouldClaim(event)) return;
      event.preventDefault();
      setDragActive(isFileDrag(event.dataTransfer));
    };
    const onDragOver = (event: DragEvent) => {
      if (!shouldClaim(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    };
    const onDragLeave = (event: DragEvent) => {
      const next = event.relatedTarget;
      // Moving within the app shell keeps the overlay; moving onto a
      // conversation row hides it so that row's own highlight is visible.
      if (next instanceof Element && next.closest('.app') && !next.closest('.conv')) return;
      resetDrag();
    };
    const onDrop = (event: DragEvent) => {
      if (!shouldClaim(event)) return;
      event.preventDefault();
      resetDrag();
      const files = filesFromDataTransfer(event.dataTransfer);
      if (files.length > 0) addPendingFiles(files, 'media');
      else if (isFileDrag(event.dataTransfer)) onToast('err', '未能读取拖入的文件，请改用附件按钮选择');
    };
    const onDragEnd = () => resetDrag();

    window.addEventListener('dragenter', onDragEnter, true);
    window.addEventListener('dragover', onDragOver, true);
    window.addEventListener('dragleave', onDragLeave, true);
    window.addEventListener('drop', onDrop, true);
    window.addEventListener('dragend', onDragEnd, true);
    window.addEventListener('blur', onDragEnd);
    return () => {
      window.removeEventListener('dragenter', onDragEnter, true);
      window.removeEventListener('dragover', onDragOver, true);
      window.removeEventListener('dragleave', onDragLeave, true);
      window.removeEventListener('drop', onDrop, true);
      window.removeEventListener('dragend', onDragEnd, true);
      window.removeEventListener('blur', onDragEnd);
    };
  }, [addPendingFiles, onToast, readOnly]);

  // Files dropped on this conversation's row in the list are queued after it opens.
  const incomingTicketRef = useRef(0);
  useEffect(() => {
    if (readOnly || !incomingFiles || incomingFiles.files.length === 0) return;
    if (incomingFiles.ticket <= incomingTicketRef.current) return;
    incomingTicketRef.current = incomingFiles.ticket;
    addPendingFiles(incomingFiles.files, 'media');
    onIncomingFilesConsumed?.();
  }, [incomingFiles, addPendingFiles, onIncomingFilesConsumed, readOnly]);

  async function rawPostMedia(path: string, form: FormData) {
    const res = await fetch(`${getApiBase()}/api${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${getToken()}` },
      body: form,
      // An upload must not hang forever when the mobile link stalls.
      signal: AbortSignal.timeout(120_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data as any)?.error || `发送失败（${res.status}）`);
    return data;
  }

  async function pickFile(event: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (files.length === 0) return;
    const mode = attachMode;
    setAttachMode('media');
    // Same preview step as paste/drop: the operator confirms with 发送 or cancels.
    addPendingFiles(files, mode);
  }

  /** Uploads the previewed files (after 发送 / green send button). */
  async function sendPendingAttachments() {
    if (sendingAttachments) return;
    const items = pendingAttachmentsRef.current.slice();
    if (items.length === 0) return;
    setSendingAttachments(true);
    setError('');
    const caption = String(preview ?? text).trim();
    const reply = replyTo;
    let sentAny = false;
    try {
      const allImages = items.every((att) => att.kind === 'image' && !att.sticker);
      const allStickers = items.every((att) => att.sticker);
      if (allStickers) {
        for (const att of items) {
          await post(`/conversations/${conversation.id}/sticker`, {
            base64: await readBase64(att.file),
            mimetype: att.file.type || 'image/webp',
            filename: att.file.name,
          });
          sentAny = true;
          if (att.previewUrl) {
            try { URL.revokeObjectURL(att.previewUrl); } catch { /* already gone */ }
          }
          replacePendingAttachments((prev) => prev.filter((item) => item.id !== att.id));
        }
      } else if (allImages && items.length >= 2) {
        const form = new FormData();
        for (const att of items) form.append('files', att.file, att.file.name || 'image');
        if (caption) form.append('caption', caption);
        if (reply) form.append('replyToWaId', reply.waMessageId);
        // Stable across retries of this same pending batch: OpenWA replays the
        // first album instead of sending every photo twice after a timeout.
        form.append('clientId', `album-${items[0].id}`);
        await rawPostMedia(`/conversations/${conversation.id}/album`, form);
        sentAny = true;
      } else {
        for (let i = 0; i < items.length; i += 1) {
          const att = items[i];
          if (att.sticker) {
            await post(`/conversations/${conversation.id}/sticker`, {
              base64: await readBase64(att.file),
              mimetype: att.file.type || 'image/webp',
              filename: att.file.name,
            });
          } else {
            const form = new FormData();
            form.append('file', att.file, att.file.name || 'file');
            // Idempotency-Key for the gateway: a retry of this upload replays the
            // first send instead of delivering the file twice.
            form.append('clientId', att.id);
            if (!sentAny && caption) form.append('caption', caption);
            if (!sentAny && reply) form.append('replyToWaId', reply.waMessageId);
            await rawPostMedia(`/conversations/${conversation.id}/media`, form);
          }
          sentAny = true;
          if (att.previewUrl) {
            try { URL.revokeObjectURL(att.previewUrl); } catch { /* already gone */ }
          }
          replacePendingAttachments((prev) => prev.filter((item) => item.id !== att.id));
        }
      }
      // Defensive: clear whatever remains after a successful album/sticker batch.
      for (const att of pendingAttachmentsRef.current) {
        if (att.previewUrl) {
          try { URL.revokeObjectURL(att.previewUrl); } catch { /* already gone */ }
        }
      }
      replacePendingAttachments(() => []);
      setText('');
      setPreview(null);
      setReplyTo(null);
      if (taRef.current) taRef.current.style.height = 'auto';
      void post(`/conversations/${conversation.id}/typing`, { state: 'paused' }).catch(() => {});
      await onRefreshMessages();
      scrollToLatest('auto');
      onToast('ok', items.length > 1 ? `已发送 ${items.length} 个附件` : '已发送');
    } catch (e: any) {
      const message = e?.message ?? '发送失败';
      setError(message);
      onToast('err', message);
    } finally {
      setSendingAttachments(false);
    }
  }

  function readBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
      reader.onerror = () => reject(reader.error ?? new Error('读取失败'));
      reader.readAsDataURL(file);
    });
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
    // Reveal before the batch ends: the server broadcasts each finished
    // message as message.updated (newest-first), so bubbles fill in while the
    // remaining requests are still running instead of after the whole batch.
    setShownTranslations((prev) => {
      const next = new Set(prev);
      for (const m of messages) next.add(m.id);
      return next;
    });
    try {
      const r = await post<{ total: number; translated: number; failed: number }>(
        `/conversations/${conversation.id}/translate-messages`,
        { limit: 200 },
      );
      await onRefreshMessages();
      // "Translate the conversation" means every message in it, not one by one.
      setShownTranslations((prev) => {
        const next = new Set(prev);
        for (const m of messages) next.add(m.id);
        return next;
      });
      onToast(r.failed ? 'err' : 'ok', `翻译完成：${r.translated} 条${r.failed ? `，失败 ${r.failed} 条` : ''}`);
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setAction(null);
    }
  }

  function revealTranslation(messageId: string) {
    setShownTranslations((prev) => {
      const next = new Set(prev);
      next.add(messageId);
      return next;
    });
  }

  function clearPartialTranslation(messageId: string) {
    setPartialTranslations((prev) => {
      if (!(messageId in prev)) return prev;
      const next = { ...prev };
      delete next[messageId];
      return next;
    });
  }

  async function translateOne(messageId: string, force = false) {
    if (translating.includes(messageId)) return;
    const previous = messagesRef.current.find((m) => m.id === messageId) ?? messages.find((m) => m.id === messageId);
    revealTranslation(messageId);
    setTranslating((prev) => [...prev, messageId]);
    const convId = conversationRef.current.id;
    const voice = Boolean(previous && VOICE_TYPES.has(previous.type));
    let updated: Message | null = null;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 90_000);
    try {
      // Stream the translation on the same endpoint: the server saves and
      // broadcasts the final row, while SSE partials fill the bubble first.
      // Older servers (or JSON-only proxies) simply answer with the message.
      const res = await fetch(`${getApiBase()}/api/messages/${encodeURIComponent(messageId)}/translate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          Authorization: `Bearer ${getToken()}`,
        },
        body: JSON.stringify({ noCache: force, stream: true }),
        signal: controller.signal,
      });
      const contentType = res.headers.get('content-type') ?? '';
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        throw new Error((payload as any)?.error ?? `翻译失败（${res.status}）`);
      }
      if (contentType.includes('text/event-stream') && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let finalText = '';
        let finalMessage: Message | null = null;
        let completed = false;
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
              if (typeof payload.partial === 'string' && activeConvIdRef.current === convId) {
                const partial = String(payload.partial);
                setPartialTranslations((prev) => (prev[messageId] === partial ? prev : { ...prev, [messageId]: partial }));
              }
              if (payload.done) {
                completed = true;
                if (typeof payload.text === 'string') finalText = payload.text;
                if (payload.message && typeof payload.message === 'object') finalMessage = payload.message as Message;
              }
              if (payload.error) streamError = String(payload.error);
            } catch {
              /* ignore keepalive */
            }
          }
        }
        if (streamError) throw new Error(streamError);
        if (!completed) throw new Error('译文未完成，请重试');
        if (finalMessage) {
          updated = finalMessage;
        } else if (finalText && previous) {
          updated = voice
            ? { ...previous, transcriptTranslation: finalText }
            : { ...previous, translation: finalText };
        }
      } else {
        updated = (await res.json()) as Message;
      }
      if (!updated) throw new Error('翻译失败');
      onMessageUpdated(updated);
      if (force) {
        const oldText = previous?.transcript ? previous.transcriptTranslation : previous?.translation;
        const newText = updated.transcript ? updated.transcriptTranslation : updated.translation;
        onToast('ok', oldText === newText ? '已重新请求翻译，结果与上次相同' : '已重新翻译');
      }
    } catch (e: any) {
      onToast('err', e?.name === 'AbortError' ? '翻译超时，请重试' : (e?.message ?? '翻译失败'));
    } finally {
      window.clearTimeout(timer);
      clearPartialTranslation(messageId);
      setTranslating((prev) => prev.filter((id) => id !== messageId));
    }
  }

  /** Voice translate: transcribe first when the bubble has no text yet. */
  async function showVoiceTranslation(m: Message) {
    if (translating.includes(m.id) || transcribing.includes(m.id)) return;
    const current = messages.find((item) => item.id === m.id) ?? m;
    if (!current.transcript) {
      setTranscribing((prev) => [...prev, m.id]);
      onToast('ok', '正在把语音转成文字并翻译…');
      try {
        const updated = await post<Message>(`/messages/${m.id}/transcribe`);
        onMessageUpdated(updated);
        if (!updated?.transcript) return;
      } catch (e: any) {
        onToast('err', e.message);
        return;
      } finally {
        setTranscribing((prev) => prev.filter((id) => id !== m.id));
      }
    }
    await translateOne(m.id, shownTranslations.has(m.id) && Boolean(current.transcriptTranslation));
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
  const participants: GroupParticipant[] = details?.participants ?? EMPTY_PARTICIPANTS;
  const presenceText = (() => {
    // The live presence.update websocket event is authoritative; the polled
    // snapshot can be up to 30s stale and used to stick as "正在输入…".
    if (typing && !conversation.isGroup) return '正在输入…';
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
  const participantName = (p: GroupParticipant) => {
    const real = !/^[+\d\s()-]+$/.test(p.name) && p.name && p.name !== '群成员' ? p.name : '';
    // WhatsApp writes "~Name" when the name is only the person's own profile
    // name (push name), and shows the saved contact name plainly.
    if (real) {
      if (p.isSaved === false && p.pushName && real === p.pushName) return `~${p.pushName}`;
      return real;
    }
    if (p.pushName) return `~${p.pushName}`;
    return formatPhone(p.number || '') || p.waId;
  };
  const participantOf = (message: Message) => {
    return findParticipant(message, participants);
  };
  const senderInfo = (message: Message) => {
    const ids = [message.senderId, message.senderPhone].filter(Boolean) as string[];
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

  /** Sender chip in a group bubble: open the member sheet, or a pseudo member
   * for senders the participant list doesn't know. */
  const openSender = (message: Message) => {
    const info = senderInfo(message);
    if (info.participant) {
      setMemberView(info.participant);
      return;
    }
    if (!info.phone && !info.avatar) return;
    setMemberView({
      id: `sender-${message.id}`,
      waId: info.ids[0] ?? '',
      lid: info.ids[0] ?? null,
      lids: info.ids,
      name: info.title,
      pushName: message.senderName,
      number: info.phone,
      avatar: info.avatar,
      isAdmin: false,
      isSuperAdmin: false,
      isMe: false,
    });
  };

  const tplCats = templateCategories(templates);
  const tplFiltered = filterTemplates(templates, tplQuery, tplCat);
  const tplGroups = groupTemplates(tplFiltered);

  // One row per recipient with their latest receipt state, so a group can show
  // "A 已送达, B 已读" instead of two unrelated lists (or nothing).
  const receiptRank = (value: string) => (value === 'read' || value === 'played' ? 2 : value === 'delivered' ? 1 : 0);
  const receiptRows = (() => {
    if (!receiptView) return [] as { participant: string; status: string; at: number | null }[];
    const map = new Map<string, { participant: string; status: string; at: number | null }>();
    const put = (participant: string, status: string, at: number | null) => {
      const key = String(participant ?? '').trim();
      if (!key || !status) return;
      const previous = map.get(key);
      if (previous && receiptRank(previous.status) > receiptRank(status)) return;
      map.set(key, { participant: key, status, at: at ?? previous?.at ?? null });
    };
    for (const r of receiptView.receipts?.delivery ?? []) put(String(r?.participant ?? ''), 'delivered', Number(r?.timestamp) * 1000 || null);
    for (const r of receiptView.receipts?.read ?? []) put(String(r?.participant ?? ''), 'read', Number(r?.timestamp) * 1000 || null);
    for (const r of receiptView.receipts?.played ?? []) put(String(r?.participant ?? ''), 'played', Number(r?.timestamp) * 1000 || null);
    for (const r of receiptView.members) put(r.participant, r.status, r.updatedAt || null);
    return [...map.values()].sort((a, b) => receiptRank(b.status) - receiptRank(a.status) || (a.at ?? 0) - (b.at ?? 0));
  })();
  const receiptName = (participant: string) => {
    const hit = findParticipant({ senderId: participant, senderPhone: null }, participants);
    if (hit) return hit.name || hit.pushName || formatPhone(hit.number || '') || hit.waId;
    return formatPhone(participant) || participant;
  };
  const receiptStatusLabel = (status: string) =>
    status === 'read' ? '已读' : status === 'played' ? '已播放' : status === 'delivered' ? '已送达' : status;

  // Stable handler identities for the memoised message list: ordinary function
  // declarations get a new identity every render, which defeated memo() and
  // re-rendered every bubble on each composer keystroke.
  const openSenderStable = useStableCallback(openSender);
  const openMediaStable = useStableCallback(openMedia);
  const transcribeStable = useStableCallback(transcribe);
  const translateOneStable = useStableCallback(translateOne);
  const showVoiceTranslationStable = useStableCallback(showVoiceTranslation);
  const reactStable = useStableCallback(react);

  return (
    <section className="chat">
      {dragActive && (
        <div className="chat-drop-overlay" role="status">
          <strong>松开以发送文件</strong>
          <small>
            当前会话：{contactTitle(conversation.contact, conversation.isGroup)} · 拖到左侧某个会话行可发给该会话，预览确认后才上传
          </small>
        </div>
      )}
      <header className="chat-head">
        <button className="icon-btn only-mobile" onClick={onBack} aria-label="返回">
          <IconBack />
        </button>
        <button
          className="chat-identity"
          onClick={openContact}
          title={readOnly ? '查看联系人信息（备份只读）' : '查看联系人信息'}
        >
          <Avatar name={contactTitle(conversation.contact, conversation.isGroup)} size={40} src={conversation.contact.avatar} />
          <div className="chat-title">
            <strong>
              {contactTitle(conversation.contact, conversation.isGroup)}
              {(conversation.contact.isBusiness || conversation.contact.verifiedName) && (
                <span className="biz-badge">官方</span>
              )}
              {conversation.isGroup && <span className="mini-tag">群</span>}
            </strong>
            <span className={`presence-text ${typing ? 'typing' : ''}`}>
              {typing
                ? '正在输入…'
                : conversation.isGroup
                  ? details?.participants?.length
                    ? `${details.participants.length} 位成员`
                    : '群组会话'
                  : contactSubtitle(conversation.contact)}
              {region ? (
                <>
                  · <span style={{ color: settings.timeColor }}>{region.name} {regionClock}</span>
                </>
              ) : null}
              {!typing && presenceText ? <> · {presenceText}</> : null}
            </span>
          </div>
        </button>
        <div className="wa-actions">
          {readOnly ? (
            <>
              <span className="backup-readonly-pill">只读备份</span>
              <button className="icon-btn accent" title="翻译本会话" aria-label="翻译整段会话" disabled={action !== null} onClick={translateAll}>
                <IconSpark />
              </button>
            </>
          ) : (
            <>
              {/* 草稿翻译语言下拉框（原先是只读的 EN 徽章，手机上没法改语言）。
                  与输入框里的语言选择共用同一份 draftLang 设置。 */}
              <select
                className="pill-lang pill-lang-select"
                title="草稿翻译语言（右上角下拉可切换）"
                aria-label="草稿翻译语言"
                value={currentDraft}
                onChange={(e) => void changeDraftLang(e.target.value)}
              >
                <option value="">自动</option>
                {draftChoices.map((code) => (
                  <option key={code} value={code}>
                    {code === 'contact' ? '跟随对方' : langZh(code)}
                  </option>
                ))}
                {missingDraft && <option value={currentDraft}>{langZh(currentDraft)}</option>}
              </select>
              <button className="icon-btn sync-btn" title="同步全部历史消息" aria-label="同步历史" disabled={action !== null || syncJob?.status === 'running'} onClick={syncHistory}>
                {syncJob?.status === 'running' ? <span className="spinner" /> : <IconRefresh />}
              </button>
              <button className="icon-btn accent" title="翻译本会话" aria-label="翻译整段会话" disabled={action !== null} onClick={translateAll}>
                <IconSpark />
              </button>
              <button className={`icon-btn pin-toggle ${conversation.pinned ? 'on' : ''}`} aria-label="置顶" onClick={onPinToggle} title="置顶">
                <IconPin />
              </button>
              <button className="icon-btn" title="更多" aria-label="更多操作" onClick={() => setHeaderMenu(true)}>
                ⋮
              </button>
            </>
          )}
        </div>
      </header>

      {readOnly && (
        <div className="backup-chat-banner" role="status">
          <span>备份只读</span>
          这里显示的是服务器本地保存的备份内容，不能发送或修改消息；图片、视频、语音和文件仍可正常查看与保存。
        </div>
      )}

      {pinnedMessages.length > 0 && !pinnedHidden && (
        <button className="pin-banner" onClick={() => jumpToMessage(pinnedMessages[0].id)} title="跳转到这条消息">
          <IconPin size={15} />
          <span className="pin-banner-text">
            <small>置顶消息</small>
            {humanizeMessageText(pinnedMessages[0].text).slice(0, 120)}
          </span>
          <span
            className="pin-banner-close"
            role="button"
            tabIndex={0}
            aria-label="取消置顶"
            onClick={(e) => {
              e.stopPropagation();
              setPinnedHidden(true);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') setPinnedHidden(true);
            }}
          >
            <IconX size={14} />
          </span>
        </button>
      )}

      {typing && Date.now() - lastOwnTypingAt.current > 1200 && (
        <div className="typing-indicator">{conversation.contact.name} 正在输入…</div>
      )}
      {conversation.isGroup && details?.error && (
        <div className="sync-banner" role="alert">
          <span>{details.error}</span>
          <button className="btn-mini" onClick={() => setDetailsRetry((n) => n + 1)}>重新读取成员</button>
        </div>
      )}

      {syncJob && (syncJob.status === 'running' || syncJob.status === 'error') && (
        <div className="sync-banner">
          <span>
            {syncJob.status === 'running'
              ? `同步中 ${syncJob.fetched}/${syncJob.total || '…'}`
              : `同步失败：${syncJob.error ?? ''}`}
          </span>
          {syncJob.status === 'running' && (
            <span className="sync-bar">
              <i style={{ width: `${syncJob.total > 0 ? Math.min(100, Math.round((syncJob.fetched / syncJob.total) * 100)) : 8}%` }} />
            </span>
          )}
        </div>
      )}

      <div
        className="messages"
        ref={scrollRef}
      >
        <div className="messages-content" ref={contentRef}>
        {messagesError ? (
          <div className="sync-banner message-load-error" role="alert">
            <span>{messagesError}</span>
            <button className="btn-mini" disabled={messagesLoading} onClick={() => void onRefreshMessages().catch(() => {})}>重新加载</button>
          </div>
        ) : messages.length === 0 && (
          <div className="load-earlier done" role="status">{messagesLoading ? '正在加载消息…' : '暂无消息'}</div>
        )}
        {loadingEarlier && (
          <div className="load-earlier done">
            <span className="spinner" /> 正在加载更早消息…
          </div>
        )}
        <MessageList
          messages={messages}
          accountId={conversation.accountId}
          isGroup={conversation.isGroup}
          participants={participants}
          senderPhones={details?.senderPhones ?? EMPTY_SENDER_MAP}
          senderAvatars={details?.senderAvatars ?? EMPTY_SENDER_MAP}
          autoImages={settings.autoLoadImages}
          autoVideos={settings.autoLoadVideos}
          autoAudio={settings.autoLoadAudio}
          transcribing={transcribing}
          translating={translating}
          reactFor={reactFor}
          onSenderClick={openSenderStable}
          onOpenMedia={openMediaStable}
          onTranscribe={transcribeStable}
          onTranslate={translateOneStable}
          onVoiceTranslate={showVoiceTranslationStable}
          onReact={reactStable}
          onReply={handleReply}
          onMenu={handleMenu}
          onTicks={handleTicks}
          onForward={handleForward}
          onStartChat={handleStartChat}
          onSaveContact={handleSaveContact}
          shownTranslations={shownTranslations}
          partialTranslations={partialTranslations}
          unreadAnchorId={unreadAnchorId}
          highlightId={highlightId}
          onJumpToMessage={handleJumpToMessage}
          readOnly={readOnly}
        />
        {showJump && (
          <button
            className="jump-bottom"
            aria-label="跳到最新消息"
            title="跳到最新消息"
            onClick={() => scrollToLatest('smooth')}
          >
            ↓
            {conversation.unread > 0 && <i className="jump-badge">{conversation.unread > 99 ? '99+' : conversation.unread}</i>}
          </button>
        )}
        </div>
      </div>

      {readOnly ? (
        <footer className="composer backup-readonly-footer">
          <span className="backup-footer-icon" aria-hidden="true">🔒</span>
          <div>
            <strong>备份只读</strong>
            <p>聊天记录、图片、视频、语音和文件保存在服务器本地，可随时查看或保存；发送与修改已停用。</p>
          </div>
        </footer>
      ) : (
      <footer className="composer">
        {replyTo && (
          <div className="preview-bar reply-bar">
            <div className="preview-text">
              <span className="trans-tag">回复</span>
              <span>{humanizeMessageText(replyTo.text).slice(0, 90)}</span>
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
              <button
                className="btn-mini"
                disabled={busy !== null || sendingAttachments}
                onClick={() => void (pendingAttachments.length > 0 ? sendPendingAttachments() : sendTranslated())}
              >
                发送译文
              </button>
              <button
                className="btn-mini preview-edit-btn"
                disabled={busy !== null || sendingAttachments}
                onClick={editPreview}
                title={`编辑译文（${settings.editPreviewHotkey || 'F2'}）：把译文填入输入框，修改后再发送`}
                aria-label="编辑译文"
              >
                <IconEdit size={13} /> 编辑
              </button>
              <button className="btn-mini" disabled={busy !== null} onClick={() => void doTranslate()}>
                {busy === 'translate' ? '翻译中…' : '重新翻译'}
              </button>
              <button className="icon-btn" onClick={() => setPreview(null)} aria-label="取消译文">
                <IconX size={16} />
              </button>
            </div>
          </div>
        )}
        {pendingAttachments.length > 0 && (
          <div className="attach-preview" role="region" aria-label="待发送附件">
            <div className="attach-preview-list">
              {pendingAttachments.map((att) => (
                <div key={att.id} className={`attach-preview-item kind-${att.kind}`} data-attach-id={att.id}>
                  {att.previewUrl ? (
                    <img className="attach-preview-thumb" src={att.previewUrl} alt={att.file.name || '图片预览'} />
                  ) : (
                    <span className="attach-preview-icon" aria-hidden="true">
                      {attachmentTypeLabel(att.file, att.kind).split(' ')[0].slice(0, 5)}
                    </span>
                  )}
                  <span className="attach-preview-meta">
                    <span className="attach-preview-name" title={att.file.name}>{att.file.name || '未命名文件'}</span>
                    <span className="attach-preview-sub">
                      {attachmentTypeLabel(att.file, att.kind)} · {formatFileSize(att.file.size)}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="attach-preview-remove"
                    aria-label={`移除 ${att.file.name || '附件'}`}
                    title="移除"
                    disabled={sendingAttachments}
                    onClick={() => removePendingAttachment(att.id)}
                  >
                    <IconX size={13} />
                  </button>
                </div>
              ))}
            </div>
            <div className="attach-preview-actions">
              <button
                type="button"
                className="btn-mini attach-cancel-btn"
                disabled={sendingAttachments}
                onClick={cancelPendingAttachments}
              >
                取消
              </button>
              <button
                type="button"
                className="btn-mini btn-primary attach-send-btn"
                disabled={sendingAttachments}
                onClick={() => void sendPendingAttachments()}
              >
                {sendingAttachments ? '发送中…' : '发送'}
              </button>
            </div>
          </div>
        )}
        {error && <div className="composer-error">{error}</div>}
        {mention && conversation.isGroup && (
          <div className="mention-pop">
            {(details?.participants ?? [])
              .filter((p) => {
                const digits = digitsOf(p.number ?? '') || digitsOf(p.waId);
                if (!digits) return false;
                return mention.digits ? digits.includes(mention.digits) || p.name.toLowerCase().includes(mention.digits) : true;
              })
              .slice(0, 6)
              .map((p) => (
                <button key={p.id} className="mention-item" onMouseDown={(e) => e.preventDefault()} onClick={() => pickMention(digitsOf(p.number ?? '') || digitsOf(p.waId))}>
                  <Avatar name={p.name} size={22} src={p.avatar} />
                  <span>{p.name}</span>
                  <small>{p.number ? `+${p.number}` : p.waId}</small>
                </button>
              ))}
            {(details?.participants ?? []).length === 0 && <div className="mention-empty">成员信息加载中…</div>}
          </div>
        )}
        {recording ? (
          <div className="composer-row recording-row">
            <button
              type="button"
              className="icon-btn rec-cancel"
              title="取消录音"
              aria-label="取消录音"
              onClick={cancelVoiceRecording}
            >
              <IconTrash size={20} />
            </button>
            <div className="rec-indicator" role="status" aria-live="polite">
              <span className="rec-dot" aria-hidden="true" />
              <span className="rec-time">{formatRecTime(recordSeconds)}</span>
              <span className="rec-hint">正在录音… 点击右侧发送</span>
            </div>
            <button
              type="button"
              className="send-btn rec-send"
              title="发送语音"
              aria-label="发送语音"
              disabled={sendingVoice}
              onClick={() => void finishVoiceRecording()}
            >
              {sendingVoice ? <span className="spinner" /> : <IconSend size={20} />}
            </button>
          </div>
        ) : (
        <div className="composer-row">
          <div className="composer-input">
            <button
              className={`icon-btn ${emojiOpen ? 'on' : ''}`}
              title="表情"
              aria-label="表情"
              data-emoji-toggle
              onClick={() => setEmojiOpen((prev) => !prev)}
            >
              😊
            </button>
            <button className="icon-btn" title="发送图片/文件/位置/投票" aria-label="附件" onClick={() => setAttachOpen(true)}>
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
            <button className="icon-btn composer-tpl" title="话术" aria-label="话术模板" onClick={openTplPanel}>
              <IconBook />
            </button>
            <textarea
              ref={taRef}
              rows={1}
              placeholder="输入消息…"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (preview) setPreview(null);
                updateMention(e.target.value, e.target.selectionStart);
                grow();
              }}
              onKeyDown={onComposerKeyDown}
              aria-label="消息输入框"
            />
            <select
              className="lang-select"
              title="翻译草稿的目标语言"
              aria-label="草稿翻译语言"
              value={conversation.draftLang ?? ''}
              onChange={(e) => void changeDraftLang(e.target.value)}
            >
              <option value="">自动</option>
              {draftChoices.map((code) => (
                <option key={code} value={code}>
                  {code === 'contact' ? '跟随对方' : langZh(code)}
                </option>
              ))}
              {missingDraft && <option value={currentDraft}>{langZh(currentDraft)}</option>}
            </select>
            <button
              className="icon-btn accent"
              title={preview ? `重新翻译（${settings.translateHotkey || 'F4'} ${settings.hotkeyRepeatSeconds || 5} 秒内）` : `翻译草稿（${settings.translateHotkey || 'F4'}）`}
              aria-label="翻译草稿"
              disabled={!text.trim() || busy !== null}
              onClick={() => void doTranslate()}
            >
              <IconSpark />
            </button>
          </div>
          {pendingAttachments.length === 0 && !text.trim() && !preview ? (
            <button
              type="button"
              className="send-btn mic-btn"
              disabled={busy !== null || sendingVoice || sendingAttachments}
              onClick={() => void startVoiceRecording()}
              aria-label="录制语音"
              title="录制语音"
            >
              {sendingVoice ? <span className="spinner" /> : <IconMic size={20} />}
            </button>
          ) : (
            <button
              type="button"
              className="send-btn"
              disabled={sendingAttachments || sendingVoice || busy !== null || (pendingAttachments.length === 0 && !text.trim())}
              onClick={() => void sendOrTranslate()}
              aria-label="发送"
              title={pendingAttachments.length > 0 ? '发送附件' : '发送'}
            >
              {busy === 'send' || sendingAttachments ? <span className="spinner" /> : <IconSend />}
            </button>
          )}
        </div>
        )}
        <EmojiPicker open={emojiOpen} onPick={insertEmoji} onClose={() => setEmojiOpen(false)} />
      </footer>
      )}

      <Sheet open={tplOpen} title="话术模板" onClose={() => setTplOpen(false)} tall>
        <div className="tpl-sheet">
          {templates.length > 0 && (
            <>
              <div className="search">
                <IconSearch size={16} />
                <input
                  value={tplQuery}
                  onChange={(e) => { setTplQuery(e.target.value); setTplCat('all'); }}
                  placeholder="搜索全部话术（中文 / English，支持模糊匹配）"
                />
                {tplQuery && (
                  <button className="icon-btn tiny" onClick={() => setTplQuery('')} title="清除搜索">✕</button>
                )}
              </div>
              <div className="chips tpl-chips">
                <button
                  className={`chip${tplCat === 'all' ? ' on' : ''}`}
                  onClick={() => setTplCat('all')}
                >
                  全部 <span className="chip-count">{templates.length}</span>
                </button>
                {tplCats.map((c) => (
                  <button
                    key={c.name}
                    className={`chip${tplCat === c.name ? ' on' : ''}`}
                    onClick={() => setTplCat(c.name)}
                  >
                    {categoryLabel(c.name)} <span className="chip-count">{c.count}</span>
                  </button>
                ))}
              </div>
            </>
          )}
          {templates.length === 0 && <p className="muted">还没有话术，去「设置 → 话术」添加，或导入 WhatsApp 插件备份</p>}
          {tplGroups.map((group) => (
            <div key={group.name} className="tpl-section">
              <h4 className="tpl-cat">{categoryLabel(group.name)} <span className="chip-count">{group.items.length}</span></h4>
              {group.items.map((t, index) => (
                <button
                  key={t.id}
                  className="tpl-item"
                  onClick={() => {
                    // 插件习惯：发送英文原文
                    setText(t.body || t.bodyZh || '');
                    setPreview(null);
                    setTplOpen(false);
                    setTimeout(() => { taRef.current?.focus(); grow(); }, 50);
                  }}
                >
                  <div className="tpl-item-head">
                    <strong>{index + 1}. {templateHeading(t)}</strong>
                    <span className="mini-tag">{categoryLabel(t.category)}</span>
                  </div>
                  <p className="tpl-item-en">{t.body || t.bodyZh || ''}</p>
                  {/* 中文对照只在与标题不同时显示，避免导入的模板出现两遍中文 */}
                  {showZhLine(t) ? <p className="tpl-item-zh">{t.bodyZh}</p> : null}
                </button>
              ))}
            </div>
          ))}
          {templates.length > 0 && tplFiltered.length === 0 && (
            <p className="muted">没有匹配的话术，换个关键词试试</p>
          )}
          {supportsTemplate && templates.length > 0 && (
            <button className="tpl-item ghost" onClick={() => { setTplOpen(false); void openTemplates(); }}>
              <div className="tpl-item-head">
                <strong>发送 WhatsApp 官方模板消息</strong>
                <span className="mini-tag">Business</span>
              </div>
              <p className="muted">需要商家账号已配置的模板（变量替换后直发）</p>
            </button>
          )}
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
          <button onClick={() => { setAttachOpen(false); openTplPanel(); }}>
            <span>📄</span>话术模板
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
                onClick={() => {
                  if (!navigator.geolocation || !window.isSecureContext) {
                    onToast('err', '当前环境无法定位，请手动填写经纬度；网页定位需要 HTTPS');
                    return;
                  }
                  navigator.geolocation.getCurrentPosition(
                    (pos) =>
                      setRichForm((prev) => ({
                        ...prev,
                        lat: String(pos.coords.latitude),
                        lng: String(pos.coords.longitude),
                      })),
                    () => onToast('err', '无法获取当前位置，请手动填写'),
                    { timeout: 15000 },
                  );
                }}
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
            {conversation.isGroup && (
              <span className="wa-username wa-group-count">
                {details?.participants?.length ? `${details.participants.length} 位成员` : '群组'}
              </span>
            )}
            {!conversation.isGroup && contactSubtitle(conversation.contact) && (
              <span className="wa-username">{contactSubtitle(conversation.contact)}</span>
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
            <div className="wa-actions wa-contact-actions">
              <button
                onClick={async () => {
                  const phone = formatPhone(conversation.contact.waId);
                  if (!phone) return;
                  await copyText(phone.replace(/\s/g, ''));
                }}
              >
                <span className="wa-action-circle">📋</span>
                <small>复制号码</small>
              </button>
              {!readOnly && (
                <>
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
                    <span className="wa-action-circle">🔄</span>
                    <small>刷新资料</small>
                  </button>
                  <button
                    onClick={() => {
                      openTplPanel();
                    }}
                  >
                    <span className="wa-action-circle">💬</span>
                    <small>话术</small>
                  </button>
                </>
              )}
            </div>
          </div>

          {/* WhatsApp Web 信息面板：头像头下方先是“关于 / 群描述”区（与名字区分开） */}
          {conversation.isGroup && details?.group?.description && (
            <div className="wa-about-block">
              <div className="wa-section-head">群描述</div>
              <p className="wa-about-text">{details.group.description}</p>
              {(details.group.createdAt || details.group.owner) && (
                <p className="wa-about-meta">
                  {details.group.createdAt
                    ? `创建于 ${new Date(details.group.createdAt).toLocaleString('zh-CN')}`
                    : ''}
                  {details.group.createdAt && details.group.owner ? ' · ' : ''}
                  {details.group.owner ? `由 ${formatPhone(details.group.owner) || details.group.owner} 创建` : ''}
                </p>
              )}
            </div>
          )}
          {!conversation.isGroup && conversation.contact.about && (
            <div className="wa-about-block">
              <div className="wa-section-head">关于</div>
              <p className="wa-about-text">{conversation.contact.about}</p>
            </div>
          )}

          {readOnly ? (
            conversation.contact.note ? <div className="wa-note-row wa-note-static"><span>备注：{conversation.contact.note}</span></div> : null
          ) : (
            <button
              className="wa-note-row"
              onClick={() => {
                // The note field lives inside a collapsed <details>; open it first.
                const details = document.getElementById('wa-note-details') as HTMLDetailsElement | null;
                if (details) details.open = true;
                setTimeout(() => document.getElementById('wa-note-field')?.focus(), 60);
              }}
            >
              <span>{conversation.contact.note ? `备注：${conversation.contact.note}` : '添加顾客备注。'}</span>
              <span>✎</span>
            </button>
          )}

          <div className="wa-gap" aria-hidden="true" />
          <div className="wa-section-head wa-media-head">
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

          <div className="wa-gap" aria-hidden="true" />
          <div className="wa-row wa-info-row">
            <span className="wa-info-icon" aria-hidden="true">⭐</span>
            <span className="wa-info-main"><strong>已加星标消息</strong></span>
            <span className="wa-info-value">{details?.starredCount ?? messages.filter((m) => m.starred).length}</span>
          </div>
          {!readOnly && (
            <div className="wa-row wa-info-row">
              <span className="wa-info-icon" aria-hidden="true">🔔</span>
              <span className="wa-info-main"><strong>静音通知</strong></span>
              <Switch
                checked={Boolean(conversation.muted)}
                ariaLabel="静音通知"
                onChange={(next) => applyFlag({ muted: next })}
              />
            </div>
          )}
          <div className="wa-row wa-info-row">
            <span className="wa-info-icon" aria-hidden="true">⏳</span>
            <span className="wa-info-main"><strong>限时消息</strong></span>
            <span className="wa-info-value muted">已关闭</span>
          </div>

          {conversation.isGroup && (
            <div className="wa-group">
              {!readOnly && (
                <div className="wa-group-actions">
                <button type="button" className="wa-action-row" onClick={() => setGroupAddOpen((v) => !v)}>
                  <span className="wa-action-icon" aria-hidden="true">
                    <IconPlus size={18} />
                  </span>
                  <span>添加成员</span>
                </button>
                {groupAddOpen && (
                  <div className="wa-add-member">
                    <input
                      className="input"
                      value={groupForm.member}
                      onChange={(e) => setGroupForm({ ...groupForm, member: e.target.value })}
                      placeholder="手机号，多个用逗号分隔"
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          void groupAction('add');
                          setGroupAddOpen(false);
                        }
                      }}
                    />
                    <button
                      className="btn-mini btn-primary"
                      onClick={() => {
                        void groupAction('add');
                        setGroupAddOpen(false);
                      }}
                    >
                      添加
                    </button>
                  </div>
                )}
                <button type="button" className="wa-action-row" onClick={() => void loadInvite()}>
                  <span className="wa-action-icon" aria-hidden="true">
                    <IconLink size={18} />
                  </span>
                  <span>使用链接邀请加入群组</span>
                </button>
                {invite && (
                  <div className="wa-invite-row">
                    <input className="input" readOnly value={invite} onFocus={(e) => e.currentTarget.select()} />
                    <button className="btn-mini btn-primary" onClick={() => void copyText(invite)}>
                      复制
                    </button>
                  </div>
                )}
              </div>
              )}

              <div className="wa-section-head wa-members-head">
                <span>{details?.participants?.length ?? 0} 位成员</span>
                <button
                  type="button"
                  className="icon-btn tiny"
                  title="搜索成员"
                  aria-label="搜索成员"
                  onClick={() => {
                    setMemberSearchOpen((v) => !v);
                    setMemberQuery('');
                  }}
                >
                  <IconSearch size={16} />
                </button>
              </div>
              {memberSearchOpen && (
                <div className="search wa-member-search">
                  <IconSearch size={15} />
                  <input
                    value={memberQuery}
                    onChange={(e) => setMemberQuery(e.target.value)}
                    placeholder="搜索成员姓名或号码"
                  />
                  {memberQuery && (
                    <button className="icon-btn tiny" onClick={() => setMemberQuery('')} title="清除搜索">
                      ✕
                    </button>
                  )}
                </div>
              )}
              <div className="wa-participants">
                {participants
                  .filter((p) => {
                    const q = memberQuery.trim().toLowerCase();
                    if (!q) return true;
                    return (
                      participantName(p).toLowerCase().includes(q) ||
                      String(p.pushName ?? '').toLowerCase().includes(q) ||
                      String(p.number ?? '').includes(q)
                    );
                  })
                  .map((p) => (
                    <button key={p.id} type="button" className="wa-participant" onClick={() => setMemberView(p)}>
                      <Avatar name={participantName(p)} src={p.avatar} size={40} />
                      <span className="wa-participant-main">
                        <strong>{participantName(p)}</strong>
                        {p.isSuperAdmin ? (
                          <small className="wa-participant-role">群主</small>
                        ) : p.isAdmin ? (
                          <small className="wa-participant-role">群组管理员</small>
                        ) : null}
                      </span>
                      {p.number && <span className="wa-participant-phone">{formatPhone(p.number)}</span>}
                    </button>
                  ))}
                {participants.length === 0 &&
                  (details?.error ? (
                    <div className="wa-participants-error">
                      <p className="form-error">群成员读取失败：{details.error}</p>
                      <button className="btn-mini" onClick={() => setDetailsRetry((n) => n + 1)}>
                        重试
                      </button>
                    </div>
                  ) : readOnly ? (
                    <p className="muted wa-member-empty">备份未保存群成员名单，仅包含会话与消息</p>
                  ) : (
                    <p className="muted wa-member-empty">正在读取群成员…</p>
                  ))}
                {participants.length > 0 &&
                  memberQuery.trim() &&
                  !participants.some((p) => {
                    const q = memberQuery.trim().toLowerCase();
                    return (
                      participantName(p).toLowerCase().includes(q) ||
                      String(p.pushName ?? '').toLowerCase().includes(q) ||
                      String(p.number ?? '').includes(q)
                    );
                  }) && <p className="muted wa-member-empty">没有匹配的成员</p>}
              </div>
            </div>
          )}

          {conversation.isGroup && !readOnly && (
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
                  <button className="btn-mini" onClick={revokeInvite}>重置邀请链接</button>
                  <button className="btn-mini" onClick={saveMemberLabel}>设置群昵称标签</button>
                  <button className="btn-mini" onClick={() => groupPicRef.current?.click()}>更换群头像</button>
                  <button className="btn-mini danger" onClick={removeGroupPic}>删除群头像</button>
                  <input ref={groupPicRef} type="file" accept="image/*" hidden onChange={uploadGroupPic} />
                </div>
                <button className="btn btn-ghost btn-block" onClick={loadGroupAdmin}>群设置 / 进群申请</button>
                {groupSettings && (
                  <div className="form">
                    <div className="switch-row">
                      <span>仅管理员可发言</span>
                      <Switch
                        checked={groupSettings.isAnnounce}
                        ariaLabel="仅管理员可发言"
                        onChange={(next) => saveGroupSettings({ ...groupSettings, isAnnounce: next })}
                      />
                    </div>
                    <div className="switch-row">
                      <span>仅管理员可修改群信息</span>
                      <Switch
                        checked={groupSettings.isLocked}
                        ariaLabel="仅管理员可修改群信息"
                        onChange={(next) => saveGroupSettings({ ...groupSettings, isLocked: next })}
                      />
                    </div>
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
                      disabled={readOnly}
                      onClick={readOnly ? undefined : async () => {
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

          {!readOnly && (
          <details className="wa-edit" id="wa-note-details">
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
          )}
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
                <div className="wa-actions wa-contact-actions">
                  <button
                    onClick={async () => {
                      const phone = memberView.number ? formatPhone(memberView.number) : '';
                      if (!phone) return;
                      await copyText(phone.replace(/\s/g, ''));
                    }}
                  >
                    <span className="wa-action-circle">📋</span>
                    <small>复制号码</small>
                  </button>
                  {!readOnly && (
                    <button
                      onClick={() => {
                        setMemberView(null);
                        setText((prev) => `${prev}${prev ? ' ' : ''}@${memberView.lid || memberView.waId} `);
                        taRef.current?.focus();
                      }}
                    >
                      <span className="wa-action-circle">@</span>
                      <small>提及</small>
                    </button>
                  )}
                  {conversation.isGroup && !readOnly && (
                    <>
                      <button onClick={() => { void groupAction(memberView.isAdmin ? 'demote' : 'promote', memberView.waId); setMemberView(null); }}>
                        <span className="wa-action-circle">🛡️</span>
                        <small>{memberView.isAdmin ? '取消管理员' : '设为管理员'}</small>
                      </button>
                      <button onClick={() => { if (window.confirm(`移出群成员 ${memberView.name}？`)) { void groupAction('remove', memberView.waId); setMemberView(null); } }}>
                        <span className="wa-action-circle">➖</span>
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
            <div className="kv">
              <span>当前状态</span>
              <strong>
                {receiptView.status === 'read'
                  ? '已读取'
                  : receiptView.status === 'delivered'
                    ? '已送达'
                    : receiptView.status === 'pending'
                      ? '发送中'
                      : '已发送'}
              </strong>
            </div>
            {receiptView.loading ? (
              <p className="muted">正在向网关读取回执…</p>
            ) : receiptRows.length ? (
              <>
                <h4 className="tpl-cat">逐成员回执</h4>
                {receiptRows.map((r) => (
                  <div className="kv" key={`m-${r.participant}`}>
                    <span>{receiptName(r.participant)}</span>
                    <code>
                      {receiptStatusLabel(r.status)}
                      {r.at ? ` · ${new Date(r.at).toLocaleString('zh-CN')}` : ''}
                    </code>
                  </div>
                ))}
              </>
            ) : (
              <p className="muted">暂无回执</p>
            )}
            {receiptView.receipts?.deliveryRemaining > 0 && (
              <div className="kv"><span>未送达</span><code>{receiptView.receipts.deliveryRemaining} 人</code></div>
            )}
            {receiptView.receipts?.readRemaining > 0 && (
              <div className="kv"><span>未读</span><code>{receiptView.receipts.readRemaining} 人</code></div>
            )}
            {receiptView.receipts?.playedRemaining > 0 && (
              <div className="kv"><span>未播放</span><code>{receiptView.receipts.playedRemaining} 人</code></div>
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

      <Sheet open={searchOpen} title="在会话中搜索" onClose={() => setSearchOpen(false)} tall>
        <div className="form">
          <input
            className="input"
            autoFocus
            placeholder="输入关键字（支持中文片段）"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              scheduleChatSearch(e.target.value);
            }}
          />
          {searchBusy && <p className="muted small">搜索中…</p>}
          {!searchBusy && searchQuery.trim() && searchHits.length === 0 && (
            <p className="muted small">没有匹配的消息</p>
          )}
          <div className="chat-search-list">
            {searchHits.map((hit) => (
              <button
                key={hit.id}
                className="chat-search-hit"
                onClick={() => {
                  setSearchOpen(false);
                  jumpToMessage(hit.id);
                }}
              >
                <span className="chat-search-meta">
                  {hit.direction === 'out' ? '我' : conversation.contact.name} · {timeOf(hit.createdAt)}
                </span>
                <span className="chat-search-text">{hit.text.slice(0, 160)}</span>
              </button>
            ))}
          </div>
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
          <button onClick={() => { setHeaderMenu(false); void syncHistory(); }}>
            同步全部历史消息
          </button>
          <button onClick={() => { setHeaderMenu(false); onPinToggle(); }}>
            {conversation.pinned ? '取消置顶' : '置顶会话'}
          </button>
          <button onClick={() => { setHeaderMenu(false); void pinChatProvider(); }}>
            在 WhatsApp 同步置顶
          </button>
          <button onClick={() => { setHeaderMenu(false); setSearchOpen(true); setTimeout(() => void runChatSearch(searchQuery), 0); }}>
            在会话中搜索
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

      {mediaView && (
        <div className="media-viewer" role="dialog" aria-modal="true" aria-label={mediaView.name || '媒体'}>
          <div className="media-viewer-bar">
            <button className="media-viewer-close" onClick={closeMedia} aria-label="关闭">
              ✕
            </button>
            <span className="media-viewer-title">
              {mediaView.name}
              {mediaView.previewOnly && mediaView.loading
                ? '（预览，正在加载原图…）'
                : mediaView.previewOnly && mediaView.error
                  ? '（仅预览，原图加载失败，点保存重试）'
                  : ''}
            </span>
            <button
              className="media-viewer-save"
              disabled={mediaView.loading}
              onClick={() => void openView()}
              title="用本机应用打开"
            >
              打开
            </button>
            <button className="media-viewer-save" disabled={mediaView.loading} onClick={() => void saveView()}>
              保存
            </button>
          </div>
          <div
            className={`media-viewer-body${mediaView.kind === 'file' && !mediaView.loading && !mediaView.error ? ' doc-mode' : ''}`}
            onClick={closeMedia}
          >
            <div className={`media-viewer-stage${mediaView.kind === 'image' ? ' zoom-mode' : ''}`} onClick={(e) => e.stopPropagation()}>
              {mediaView.loading && !(mediaView.previewOnly && mediaView.kind === 'image') ? (
                <div className="media-viewer-file media-viewer-loading">
                  <span className="spinner" />
                  <span>正在读取文件…</span>
                </div>
              ) : mediaView.error && !mediaView.url ? (
                <div className="media-viewer-file media-viewer-error">
                  <div>📄 {mediaView.name}</div>
                  <p>{mediaView.error}</p>
                  <button
                    className="btn btn-ghost"
                    onClick={() => void loadMediaView(mediaView.message, mediaView.name, mediaView.kind, mediaView.type)}
                  >
                    重试
                  </button>
                </div>
              ) : mediaView.kind === 'image' ? (
                <MediaZoomImage key={mediaView.message.id} src={mediaView.url} alt={mediaView.name} />
              ) : mediaView.kind === 'video' ? (
                <video src={mediaView.url} controls playsInline autoPlay />
              ) : mediaView.kind === 'audio' ? (
                <div className="media-viewer-audio">
                  <div className="media-viewer-file">🎧 {mediaView.name}</div>
                  <audio src={mediaView.url} controls autoPlay />
                </div>
              ) : mediaView.blob ? (
                <DocPreview blob={mediaView.blob} name={mediaView.name} type={mediaView.type} />
              ) : (
                <div className="media-viewer-file">
                  <div>📄 {mediaView.name}</div>
                  <p className="media-viewer-hint">点「保存」存到下载目录，再用 WPS / 解压工具打开；点「打开」直接调用本机应用。</p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
