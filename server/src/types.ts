export type Direction = 'in' | 'out';

export interface AccountRow {
  id: string;
  name: string;
  provider: string;
  config_json: string;
  status: string;
  created_at: number;
  archived?: number;
  archived_at?: number | null;
  backup_meta?: string | null;
}

export interface ContactRow {
  id: string;
  account_id: string;
  wa_id: string;
  name: string;
  language: string;
  avatar: string | null;
  note: string | null;
  verified_name: string | null;
  is_business: number;
  push_name: string | null;
  username: string | null;
  about: string | null;
  is_my_contact: number;
  lid: string | null;
  language_source?: string | null;
  language_checked_at?: number | null;
}

export interface ConversationRow {
  id: string;
  account_id: string;
  contact_id: string;
  wa_chat_id: string;
  target_lang: string;
  unread: number;
  read_rowid?: number;
  pinned: number;
  is_group: number;
  draft_lang: string | null;
  muted: number;
  archived: number;
  sync_status: string | null;
  sync_total: number;
  sync_fetched: number;
  last_synced_at: number | null;
  last_message_at: number;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  account_id: string;
  wa_message_id: string | null;
  direction: Direction;
  type: string;
  text: string;
  translation: string | null;
  translated_lang: string | null;
  sender_name: string | null;
  sender_id: string | null;
  sender_phone: string | null;
  mentions_json: string | null;
  reaction: string | null;
  reactions_json?: string | null;
  transcript: string | null;
  transcript_translation: string | null;
  starred: number;
  pinned?: number;
  forwarded?: number;
  /** WhatsApp id of the message this row quotes (reply), if any. */
  reply_to_wa_id?: string | null;
  /** Quoted preview text captured at send/ingest time. */
  reply_to_text?: string | null;
  wa_chat_id: string | null;
  status: string;
  created_at: number;
  raw: string | null;
  filename: string | null;
  mimetype: string | null;
}

export interface AiConfigRow {
  id: string;
  name: string;
  url: string;
  api_key: string;
  model: string;
  system_prompt: string;
  temperature: number;
  is_default: number;
  created_at: number;
}

export interface TemplateRow {
  id: string;
  title: string;
  body: string;
  category: string;
  lang: string;
  sort: number;
}

export interface IncomingEvent {
  waMessageId?: string;
  waChatId: string;
  contactName?: string;
  text: string;
  type?: string;
  fromMe?: boolean;
  timestamp?: number;
  isGroup?: boolean;
  senderName?: string;
  senderId?: string;
  senderPhone?: string;
  mentions?: string[];
  /** Original document/media filename (preserves the extension on download). */
  filename?: string;
  mimetype?: string;
  /** Inline media bytes the gateway attached to the webhook (base64). */
  mediaBase64?: string;
  mediaMime?: string;
  mediaName?: string;
  /** Message this one quotes (WhatsApp "reply to"), when the delivery names it. */
  replyToWaId?: string;
  replyToText?: string;
  /** OpenWA reports message.revoked for deletes; also flagged on stored rows. */
  revoked?: boolean;
  /** WhatsApp marks forwarded copies with isForwarded / forwardingScore. */
  forwarded?: boolean;
}

export interface ConnectResult {
  status: string;
  qrCode?: string;
  sessionId?: string;
}

export const LANG_NAMES: Record<string, string> = {
  zh: 'Chinese (简体中文)',
  'zh-TW': 'Chinese (繁體中文)',
  en: 'English',
  pt: 'Portuguese',
  de: 'German',
  id: 'Indonesian',
  es: 'Spanish',
  fr: 'French',
  ru: 'Russian',
  ar: 'Arabic',
  ja: 'Japanese',
  ko: 'Korean',
  vi: 'Vietnamese',
  th: 'Thai',
  tr: 'Turkish',
  it: 'Italian',
  nl: 'Dutch',
  pl: 'Polish',
  hi: 'Hindi',
};
