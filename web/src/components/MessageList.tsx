import { Fragment, memo, useEffect, useState } from 'react';
import type { Message, GroupParticipant } from '../types';
import { findParticipant, formatMentions, senderTitle } from '../contact';
import { get } from '../api';
import { WhatsAppText } from './format';
import { Avatar, IconCheck, IconChecks, timeOf } from './ui';
import { MediaInline } from './MediaInline';

/** Parses the shared contact card from a vCard or OpenWA's "name number" body. */
function parseContactCard(text: string): { name: string; phone: string } {
  const raw = String(text ?? '').replace(/\r/g, '').trim();
  const vcard = /BEGIN:VCARD[\s\S]*?END:VCARD/i.exec(raw);
  if (vcard) {
    const block = vcard[0];
    const name = /^FN[^:]*:(.+)$/im.exec(block)?.[1]?.trim() || /^N[^:]*:(.+)$/im.exec(block)?.[1]?.trim();
    const tel = /^TEL[^:]*:(.+)$/im.exec(block)?.[1]?.trim();
    const digits = String(tel ?? '').replace(/\D/g, '');
    return { name: String(name ?? '').replace(/;/g, ' ').trim() || 'WhatsApp 联系人', phone: digits ? `+${digits}` : '' };
  }
  const plain = raw
    .split('\n')
    .map((line) => line.replace(/^[^\p{L}\p{N}+]+/u, '').trim())
    .filter(Boolean);
  const joined = plain.join(' ');
  const match = /^(.*?)\s*(\+{0,2}\d[\d\s()\-]{5,})$/.exec(joined);
  if (match) {
    const digits = match[2].replace(/\D/g, '');
    return {
      name: match[1].trim() || 'WhatsApp 联系人',
      phone: digits ? `+${digits}` : '',
    };
  }
  const digits = joined.replace(/\D/g, '');
  return {
    name: plain[0] && digits.length < 7 ? plain[0] : 'WhatsApp 联系人',
    phone: digits.length >= 7 ? `+${digits}` : '',
  };
}

const contactAvatarCache = new Map<string, string | null>();

function ContactCard({
  text,
  accountId,
  onStart,
  onSave,
  readOnly,
}: {
  text: string;
  accountId: string;
  onStart: (name: string, phone: string) => void;
  onSave: (name: string, phone: string) => void;
  readOnly?: boolean;
}) {
  const { name, phone } = parseContactCard(text);
  const digits = phone.replace(/\D/g, '');
  const jid = digits ? `${digits}@c.us` : '';
  // The same phone number can exist in several WhatsApp accounts with
  // different photos; the cache key must include the account.
  const cacheKey = accountId && jid ? `${accountId}:${jid}` : '';
  const [avatar, setAvatar] = useState<string | null>(() => (cacheKey ? contactAvatarCache.get(cacheKey) ?? null : null));
  useEffect(() => {
    if (!cacheKey) {
      setAvatar(null);
      return;
    }
    if (contactAvatarCache.has(cacheKey)) {
      setAvatar(contactAvatarCache.get(cacheKey) ?? null);
      return;
    }
    let cancelled = false;
    void get<{ url: string | null }>(
      `/contacts/avatar?accountId=${encodeURIComponent(accountId)}&jid=${encodeURIComponent(jid)}`,
    )
      .then((res) => {
        contactAvatarCache.set(cacheKey, res?.url ?? null);
        if (!cancelled) setAvatar(res?.url ?? null);
      })
      .catch(() => {
        contactAvatarCache.set(cacheKey, null);
        if (!cancelled) setAvatar(null);
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, jid, cacheKey]);
  return (
    <div className="contact-card">
      <div className="contact-card-main">
        <Avatar name={name} size={42} src={avatar} />
        <span className="contact-card-info">
          <strong>{name}</strong>
          <span>{phone || '无号码'}</span>
        </span>
      </div>
      {!readOnly && (
        <div className="contact-card-actions">
          <button disabled={!phone} onClick={() => onStart(name, phone)}>发消息</button>
          <button disabled={!phone} onClick={() => onSave(name, phone)}>保存联系人</button>
        </div>
      )}
    </div>
  );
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

function Ticks({ status, onClick }: { status: string; onClick?: () => void }) {
  const clickable = Boolean(onClick);
  const content = (() => {
    if (status === 'pending')
      // A just-composed bubble already shows "sent" visually: the clock made a
      // 1-2s gateway round trip look like the message was stuck. Dimmed until
      // the server confirms, then the real ticks take over.
      return <IconCheck size={14} />;
    if (status === 'read') return <IconChecks size={14} />;
    if (status === 'delivered') return <IconChecks size={14} />;
    return <IconCheck size={14} />;
  })();
  if (clickable) {
    return (
      <button
        className={`ticks ${status === 'read' ? 'read' : ''}${status === 'pending' ? ' pending' : ''} ticks-btn`}
        title={status === 'read' ? '已读 · 点击查看详情' : status === 'pending' ? '发送中' : '已送达 · 点击查看详情'}
        onClick={onClick}
      >
        {content}
      </button>
    );
  }
  return <span className={`ticks ${status === 'read' ? 'read' : ''}${status === 'pending' ? ' pending' : ''}`}>{content}</span>;
}

interface Props {
  messages: Message[];
  accountId: string;
  isGroup: boolean;
  participants: GroupParticipant[];
  senderPhones: Record<string, string>;
  senderAvatars: Record<string, string>;
  autoImages: boolean;
  autoVideos: boolean;
  autoAudio: boolean;
  transcribing: string[];
  translating: string[];
  reactFor: string | null;
  onSenderClick: (message: Message) => void;
  onOpenMedia: (message: Message) => void;
  onTranscribe: (message: Message) => void;
  onTranslate: (id: string, noCache: boolean) => void;
  onReact: (id: string, emoji: string) => void;
  onReply: (message: Message) => void;
  onMenu: (message: Message) => void;
  onTicks: (message: Message) => void;
  onForward: (message: Message) => void;
  onStartChat: (name: string, phone: string) => void;
  onSaveContact: (name: string, phone: string) => void;
  /** Translations are visible only for messages asked to translate this visit. */
  shownTranslations: Set<string>;
  /** In-progress streaming translation text keyed by message id. */
  partialTranslations?: Record<string, string>;
  /** "译" on a voice bubble reveals its transcript translation. */
  onVoiceTranslate: (message: Message) => void;
  /** First message that was unread when the chat was opened (WhatsApp divider). */
  unreadAnchorId?: string | null;
  /** Message to flash after "jump to message" from search / pinned banner. */
  highlightId?: string | null;
  /** Clicking a quoted block jumps to the referenced message (by waMessageId). */
  onJumpToMessage: (waMessageId: string) => void;
  /** Backup snapshot: keep media/translation display, hide reply/react/edit actions. */
  readOnly?: boolean;
}

const EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

function isAudioType(type: string): boolean {
  return type === 'audio' || type === 'voice' || type === 'ptt';
}

interface RowProps {
  message: Message;
  accountId: string;
  previous: Message | undefined;
  /** Same sender and direction as the message above: WhatsApp drops the tail
   *  and tightens the gap instead of repeating the bubble pointer. */
  grouped: boolean;
  /** Position in the chat; larger is newer and loads media first. */
  order: number;
  isGroup: boolean;
  participants: GroupParticipant[];
  senderPhones: Record<string, string>;
  senderAvatars: Record<string, string>;
  auto: boolean;
  transcribing: boolean;
  translating: boolean;
  reacting: boolean;
  highlighted: boolean;
  onSenderClick: Props['onSenderClick'];
  onOpenMedia: Props['onOpenMedia'];
  onTranscribe: Props['onTranscribe'];
  onTranslate: Props['onTranslate'];
  onReact: Props['onReact'];
  onReply: Props['onReply'];
  onMenu: Props['onMenu'];
  onTicks: Props['onTicks'];
  onForward: Props['onForward'];
  onStartChat: Props['onStartChat'];
  onSaveContact: Props['onSaveContact'];
  shownTranslations: Set<string>;
  /** Streaming translation text for this bubble while its request is running. */
  partial?: string;
  onVoiceTranslate: Props['onVoiceTranslate'];
  onJumpToMessage: Props['onJumpToMessage'];
  readOnly: boolean;
}

/**
 * One chat bubble. Memoized on object identity: appending a message re-renders
 * only the new row, so typing in the composer no longer re-renders 800 bubbles.
 */
const MessageRow = memo(function MessageRow({
  message: m,
  accountId,
  previous,
  grouped,
  order,
  isGroup,
  participants,
  senderPhones,
  senderAvatars,
  auto,
  transcribing,
  translating,
  reacting,
  highlighted,
  onSenderClick,
  onOpenMedia,
  onTranscribe,
  onTranslate,
  onReact,
  onReply,
  onMenu,
  onTicks,
  onForward,
  onStartChat,
  onSaveContact,
  shownTranslations,
  partial,
  onVoiceTranslate,
  onJumpToMessage,
  readOnly,
}: RowProps) {
  const newDay = !previous || new Date(previous.createdAt).toDateString() !== new Date(m.createdAt).toDateString();

  const ids = [m.senderId, m.senderPhone].filter(Boolean) as string[];
  const participant = findParticipant(m, participants);
  const phone =
    participant?.number ||
    (ids.map((id) => senderPhones?.[id]).find(Boolean) as string | undefined) ||
    m.senderPhone;
  const avatar =
    participant?.avatar ||
    (ids.map((id) => senderAvatars?.[id]).find(Boolean) as string | undefined) ||
    null;
  const senderTitleText = senderTitle({ ...m, senderPhone: phone ?? null }, participants);
  const isMedia = m.type !== 'text' && MEDIA_TYPES.has(m.type);
  const mediaReady = isMedia && Boolean(m.waMessageId);
  const placeholderText =
    /^\[[^\]]{1,12}\]$/.test(String(m.text ?? '').trim()) ||
    // voice notes never show caption text; older rows stored a bare "语音"
    (isAudioType(m.type) && /^语音(消息)?$/.test(String(m.text ?? '').trim()));
  // Media rows used to show their storage placeholder ("[图片]", "[语音]") above
  // the actual attachment, and that short line also collapsed the bubble so the
  // image rendered tiny. Show text only when it is a real caption.
  const showText = m.type === 'text' || (m.type !== 'contact' && (!mediaReady || (m.type !== 'document' && !placeholderText)));
  // Reaction chips: one per distinct emoji with a count when several people
  // picked the same one; legacy rows only carry m.reaction.
  const reactionMap = new Map<string, number>();
  for (const entry of m.reactions ?? []) {
    const emoji = String(entry?.emoji ?? '').trim();
    if (emoji) reactionMap.set(emoji, (reactionMap.get(emoji) ?? 0) + 1);
  }
  if (reactionMap.size === 0 && m.reaction) {
    const raw = String(m.reaction).trim();
    if (raw) reactionMap.set(raw, 1);
  }
  const reactionChips = Array.from(reactionMap.entries()).map(([emoji, count]) => ({ emoji, count }));
  const hasReaction = reactionChips.length > 0;
  const audioBubble = isAudioType(m.type);
  const visiblePartial = shownTranslations.has(m.id) ? partial : undefined;
  const hasTranslation = audioBubble ? Boolean(m.transcriptTranslation) : Boolean(m.translation);
  const shownTranslation = visiblePartial ?? (audioBubble ? m.transcriptTranslation : m.translation);

  return (
    <>
      {newDay && <div className="day-divider">{dayLabel(m.createdAt)}</div>}
      <div
        className={`msg-row ${m.direction}${grouped ? ' grouped' : ''}${highlighted ? ' highlighted' : ''}${hasReaction ? ' has-reaction' : ''}`}
        data-mid={m.id}
      >
        <div className={`bubble${mediaReady ? ` has-media type-${m.type} ${showText ? 'has-caption' : 'no-caption'}` : ''}`}>
          {isGroup && m.direction === 'in' && (
            <button
              className="sender-line"
              onClick={() => {
                if (participant) {
                  onSenderClick(m);
                  return;
                }
                if (!phone && !avatar) return;
                onSenderClick(m);
              }}
            >
              <Avatar name={senderTitleText} size={20} src={avatar} />
              <span>{senderTitleText}</span>
            </button>
          )}
          {m.forwarded && (
            <div className="forwarded-tag">
              <span aria-hidden="true">↪</span> 已转发
            </div>
          )}
          {m.replyTo && (
            <button
              type="button"
              className="bubble-quote"
              onClick={() => onJumpToMessage(m.replyTo!.waMessageId)}
              title="点击跳转到被引用的消息"
            >
              <span className="bubble-quote-author">
                {m.replyTo.direction === 'out' ? '你' : (m.replyTo.senderName || '对方')}
              </span>
              <span className="bubble-quote-text">{m.replyTo.text || '消息已删除'}</span>
            </button>
          )}
          {m.type !== 'text' && MEDIA_TYPES.has(m.type) && m.waMessageId && (
            <MediaInline message={m} auto={auto} order={order} onOpen={() => onOpenMedia(m)} />
          )}
          {m.type === 'contact' ? (
            <ContactCard text={m.text} accountId={accountId} onStart={onStartChat} onSave={onSaveContact} readOnly={readOnly} />
          ) : (
            showText && (
              <div className="bubble-text"><WhatsAppText text={formatMentions(m.text, participants, senderPhones)} /></div>
            )
          )}
          {(m.type === 'audio' || m.type === 'voice' || m.type === 'ptt') && (m.transcript || m.direction !== 'out') && (
            <div className="voice-box">
              {m.transcript ? (
                <>
                  <div className="voice-transcript">{m.transcript}</div>
                  {shownTranslations.has(m.id) && shownTranslation && (
                    <>
                      {!readOnly && !visiblePartial && (
                        <button
                          className="trans-divider"
                          title="点击重新翻译（忽略缓存）"
                          disabled={translating}
                          onClick={() => onTranslate(m.id, true)}
                        />
                      )}
                      <div className="bubble-trans">
                        <span className="trans-tag">译文</span>
                        <span>{shownTranslation}</span>
                      </div>
                    </>
                  )}
                </>
              ) : readOnly ? (
                <div className="voice-transcript muted">（备份中没有语音转写）</div>
              ) : (
                <button className="media-btn" disabled={transcribing} onClick={() => onTranscribe(m)}>
                  {transcribing ? '转写中…' : '语音转文字'}
                </button>
              )}
            </div>
          )}
          {!readOnly && shownTranslations.has(m.id) && m.translation && m.direction === 'in' && !audioBubble && !visiblePartial && (
            <button
              className="trans-divider"
              title="点击重新翻译（忽略缓存）"
              disabled={translating}
              onClick={() => onTranslate(m.id, true)}
            />
          )}
          {shownTranslations.has(m.id) && shownTranslation && !audioBubble && (
            <div className="bubble-trans">
              <span className="trans-tag">{m.direction === 'out' ? '原文' : '译文'}</span>
              <span><WhatsAppText text={shownTranslation} /></span>
            </div>
          )}
          {hasReaction && (
            <div className="bubble-reaction" title={reactionChips.map((c) => (c.count > 1 ? `${c.emoji} ×${c.count}` : c.emoji)).join(' ')}>
              {reactionChips.map((c) => (
                <span key={c.emoji} className="reaction-chip">
                  {c.emoji}
                  {c.count > 1 && <b>{c.count}</b>}
                </span>
              ))}
            </div>
          )}
          <div className="bubble-meta">
            {/* Voice bubbles: "译" transcribes (when needed) and translates. */}
            {/* A backup is read-only, but translating is derived text, never an
                edit of the snapshot: 译 stays available for text and for voice
                that already carries a transcript. */}
            {(!readOnly || !isAudioType(m.type) || Boolean(m.transcript)) && (isAudioType(m.type) ? (
              <button
                className="msg-trans"
                title={shownTranslations.has(m.id) && hasTranslation ? '重新翻译语音（忽略缓存）' : '翻译语音'}
                disabled={translating || transcribing}
                onClick={() => onVoiceTranslate(m)}
              >
                {translating || transcribing ? '…' : shownTranslations.has(m.id) && hasTranslation ? '重译' : '译'}
              </button>
            ) : (
              <button
                className="msg-trans"
                title={shownTranslations.has(m.id) && hasTranslation ? '重新翻译（忽略缓存）' : '翻译这条消息'}
                disabled={translating}
                onClick={() => onTranslate(m.id, shownTranslations.has(m.id) && hasTranslation)}
              >
                {translating ? '…' : shownTranslations.has(m.id) && hasTranslation ? '重译' : '译'}
              </button>
            ))}
            {m.starred && <span className="msg-star">★</span>}
            {m.waMessageId && !readOnly && (
              <>
                <button className="msg-act" title="回复" onClick={() => onReply(m)}>
                  ↩
                </button>
                <button className="msg-act" title="更多操作" onClick={() => onMenu(m)}>
                  ⋮
                </button>
              </>
            )}
            <span>{timeOf(m.createdAt)}</span>
            {m.direction === 'out' && (
              <Ticks status={m.status} onClick={m.waMessageId ? () => onTicks(m) : undefined} />
            )}
          </div>
          {reacting && !readOnly && (
            <div className="react-row">
              {EMOJIS.map((emoji) => (
                <button key={emoji} onClick={() => onReact(m.id, emoji)}>{emoji}</button>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
});

const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'voice', 'ptt', 'sticker', 'document', 'file']);

function MessageListImpl({
  messages,
  accountId,
  isGroup,
  participants,
  senderPhones,
  senderAvatars,
  autoImages,
  autoVideos,
  autoAudio,
  transcribing,
  translating,
  reactFor,
  onSenderClick,
  onOpenMedia,
  onTranscribe,
  onTranslate,
  onReact,
  onReply,
  onMenu,
  onTicks,
  onForward,
  onStartChat,
  onSaveContact,
  shownTranslations,
  partialTranslations,
  onVoiceTranslate,
  unreadAnchorId,
  highlightId,
  onJumpToMessage,
  readOnly = false,
}: Props) {
  return (
    <>
      {messages.map((m, index) => {
        const previous = messages[index - 1];
        const auto =
          m.type === 'image' || m.type === 'sticker'
            ? autoImages
            : m.type === 'video'
              ? autoVideos
              : m.type === 'audio' || m.type === 'voice' || m.type === 'ptt'
                ? autoAudio
                : false;
        const grouped = Boolean(
          previous &&
            previous.direction === m.direction &&
            new Date(previous.createdAt).toDateString() === new Date(m.createdAt).toDateString() &&
            (previous.senderId ?? previous.senderPhone ?? '') === (m.senderId ?? m.senderPhone ?? ''),
        );
        return (
          <Fragment key={m.clientKey || m.id}>
            {unreadAnchorId === m.id && <div className="unread-divider">未读消息</div>}
            <MessageRow
              key={m.clientKey || m.id}
              message={m}
              accountId={accountId}
              previous={previous}
              grouped={grouped}
              order={index}
              highlighted={highlightId === m.id}
            isGroup={isGroup}
            participants={participants}
            senderPhones={senderPhones}
            senderAvatars={senderAvatars}
            auto={auto}
            transcribing={transcribing.includes(m.id)}
            translating={translating.includes(m.id)}
            reacting={reactFor === m.id}
            onSenderClick={onSenderClick}
            onOpenMedia={onOpenMedia}
            onTranscribe={onTranscribe}
            onTranslate={onTranslate}
            onReact={onReact}
            onReply={onReply}
            onMenu={onMenu}
            onTicks={onTicks}
            onForward={onForward}
            onStartChat={onStartChat}
            onSaveContact={onSaveContact}
            shownTranslations={shownTranslations}
            partial={partialTranslations?.[m.id]}
            onVoiceTranslate={onVoiceTranslate}
            onJumpToMessage={onJumpToMessage}
            readOnly={readOnly}
            />
          </Fragment>
        );
      })}
    </>
  );
}

export const MessageList = memo(MessageListImpl);
