export interface Contact {
  id: string;
  name: string;
  waId: string;
  language: string;
  avatar: string | null;
  note: string | null;
  verifiedName: string | null;
  isBusiness: boolean;
  pushName: string | null;
  username: string | null;
  about: string | null;
  isMyContact: boolean;
  lid: string | null;
}

export interface ContactListItem extends Contact {
  accountId: string;
  isGroup: boolean;
  conversationId: string | null;
  lastMessageAt: number;
  unread: number;
}

export interface LastMessage {
  text: string;
  translation: string | null;
  direction: 'in' | 'out';
  createdAt: number;
}

export interface Conversation {
  id: string;
  accountId: string;
  targetLang: string;
  draftLang: string | null;
  unread: number;
  pinned: boolean;
  isGroup: boolean;
  muted: boolean;
  archived: boolean;
  syncStatus: string | null;
  syncTotal: number;
  syncFetched: number;
  lastSyncedAt: number | null;
  lastMessageAt: number;
  contact: Contact;
  lastMessage: LastMessage | null;
}

export interface Message {
  id: string;
  /** Client-only stable React key for an optimistic bubble that was reconciled
   *  with its server row (never sent by the server / not part of the message). */
  clientKey?: string;
  conversationId: string;
  waMessageId: string | null;
  direction: 'in' | 'out';
  type: string;
  text: string;
  translation: string | null;
  translatedLang: string | null;
  senderName: string | null;
  senderId: string | null;
  senderPhone: string | null;
  mentions: string[];
  signedCount?: number;
  reaction: string | null;
  /** One entry per person who reacted (WhatsApp allows several on one message). */
  reactions?: { senderId: string; emoji: string }[];
  /** Quoted message this one replies to (WhatsApp "reply to"). */
  replyTo?: {
    waMessageId: string;
    text: string;
    senderName: string | null;
    direction: 'in' | 'out' | null;
  } | null;
  filename?: string | null;
  mimetype?: string | null;
  transcript: string | null;
  transcriptTranslation: string | null;
  starred: boolean;
  pinned?: boolean;
  forwarded?: boolean;
  status: string;
  createdAt: number;
}

export interface AccountConfig {
  baseUrl: string;
  sessionId: string;
  phoneNumberId: string;
  apiVersion: string;
  hasApiKey: boolean;
  hasAccessToken: boolean;
  hasWebhookSecret: boolean;
}

export interface Account {
  id: string;
  name: string;
  provider: 'mock' | 'openwa' | 'cloud' | string;
  status: string;
  config: AccountConfig;
  /** Archived account shown as a read-only backup snapshots in the workspace. */
  archived?: boolean;
  backupAt?: number | null;
  sourceName?: string;
}

export type BackupOptionKey = 'text' | 'image' | 'video' | 'audio' | 'file';
export type BackupOptionsState = Record<BackupOptionKey, boolean>;
export type BackupFailureReason =
  | 'not_found'
  | 'rate_limited'
  | 'gateway_error'
  | 'timeout'
  | 'source_unavailable'
  | 'not_supported'
  | 'unavailable'
  | 'unknown';

export interface BackupCounts {
  conversations: number;
  messages: number;
  mediaFiles: number;
  mediaBytes: number;
  backfilledMedia: number;
  missingMedia: number;
  skippedByOption: number;
  previewsGenerated?: number;
  previewsReused?: number;
}

/** Shape returned by GET /api/archive (archived accounts double as backups). */
export interface ArchiveRow {
  id: string;
  name: string;
  provider?: string;
  archivedAt?: number | null;
  backupAt?: number | null;
  kind?: 'manual' | 'auto' | string;
  sourceName?: string;
  options?: Partial<BackupOptionsState>;
  counts?: Partial<BackupCounts>;
  failures?: Partial<Record<BackupFailureReason, number>>;
  conversations?: number;
  messages?: number;
}

export type BackupJobPhase = 'scanning' | 'backfilling' | 'previews' | 'copying' | 'done' | 'failed';

export interface BackupJobProgress {
  percent: number;
  label: string;
  phaseDone: number;
  phaseTotal: number;
  pulled: number;
  failed: number;
  previewsGenerated: number;
  previewsReused: number;
}

/** Server-side background manual-backup task (POST /backup returns one). */
export interface BackupJob {
  id: string;
  accountId: string;
  sourceName: string;
  status: 'running' | 'done' | 'failed';
  phase: BackupJobPhase;
  options: BackupOptionsState;
  progress: BackupJobProgress;
  counts: BackupCounts | null;
  failures: Partial<Record<BackupFailureReason, number>>;
  previews: { total: number; generated: number; reused: number; failed: number };
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  backupId: string | null;
  backup: ArchiveRow | null;
  error: string;
  errorCode: string;
}

export interface AiConfig {
  id: string;
  name: string;
  url: string;
  model: string;
  systemPrompt: string;
  temperature: number;
  isDefault: boolean;
  hasKey: boolean;
  keyHint: string;
}

export interface ChatTemplate {
  id: string;
  title: string;
  /** 发送用的正文（WhatsApp 插件习惯：英文原文）。 */
  body: string;
  /** 中文翻译/备注（只用于显示，不发送）。 */
  bodyZh?: string | null;
  category: string;
  lang: string;
  sort: number;
  /** 'admin' or the staff user id that created it (grouped in the admin view). */
  owner?: string;
  ownerName?: string;
}

export interface SettingsInfo {
  defaultLang: string;
  autoTranslateInbound: boolean;
  asrConfigId: string;
  asrModel: string;
  autoLoadImages: boolean;
  autoLoadVideos: boolean;
  autoLoadAudio: boolean;
  draftLangs: string[];
  timeColor: string;
  chatSyncLimit: number;
  translateHotkey: string;
  editPreviewHotkey: string;
  hotkeyRepeatSeconds: number;
  accessKey: string;
  serverAddress: string;
  publicBaseUrl: string;
  /** Admin-only gateway defaults every new OpenWA account inherits. */
  gatewayBaseUrl?: string;
  gatewayApiKey?: string;
  hasAccessKey?: boolean;
  accessKeyHint?: string;
  hasGatewayApiKey?: boolean;
  gatewayApiKeyHint?: string;
  /** Admin switch: staff-added scripts sync into the admin's view. */
  staffTemplatesSync?: boolean;
}

export const LANGS: { code: string; label: string; zh: string }[] = [
  { code: 'zh', label: '中文（简体）', zh: '简体中文' },
  { code: 'zh-TW', label: '中文（繁體）', zh: '繁体中文' },
  { code: 'en', label: 'English', zh: '英语' },
  { code: 'pt', label: 'Português', zh: '葡萄牙语' },
  { code: 'es', label: 'Español', zh: '西班牙语' },
  { code: 'de', label: 'Deutsch', zh: '德语' },
  { code: 'fr', label: 'Français', zh: '法语' },
  { code: 'id', label: 'Bahasa Indonesia', zh: '印尼语' },
  { code: 'vi', label: 'Tiếng Việt', zh: '越南语' },
  { code: 'th', label: 'ไทย', zh: '泰语' },
  { code: 'ja', label: '日本語', zh: '日语' },
  { code: 'ko', label: '한국어', zh: '韩语' },
  { code: 'ru', label: 'Русский', zh: '俄语' },
  { code: 'ar', label: 'العربية', zh: '阿拉伯语' },
  { code: 'tr', label: 'Türkçe', zh: '土耳其语' },
  { code: 'it', label: 'Italiano', zh: '意大利语' },
  { code: 'nl', label: 'Nederlands', zh: '荷兰语' },
  { code: 'pl', label: 'Polski', zh: '波兰语' },
  { code: 'hi', label: 'हिन्दी', zh: '印地语' },
  { code: 'ms', label: 'Bahasa Melayu', zh: '马来语' },
  { code: 'fil', label: 'Filipino', zh: '菲律宾语' },
  { code: 'ur', label: 'اردو', zh: '乌尔都语' },
  { code: 'fa', label: 'فارسی', zh: '波斯语' },
  { code: 'he', label: 'עברית', zh: '希伯来语' },
  { code: 'uk', label: 'Українська', zh: '乌克兰语' },
  { code: 'ro', label: 'Română', zh: '罗马尼亚语' },
  { code: 'sv', label: 'Svenska', zh: '瑞典语' },
  { code: 'cs', label: 'Čeština', zh: '捷克语' },
  { code: 'hu', label: 'Magyar', zh: '匈牙利语' },
  { code: 'el', label: 'Ελληνικά', zh: '希腊语' },
  { code: 'da', label: 'Dansk', zh: '丹麦语' },
  { code: 'fi', label: 'Suomi', zh: '芬兰语' },
  { code: 'no', label: 'Norsk', zh: '挪威语' },
  { code: 'sw', label: 'Kiswahili', zh: '斯瓦希里语' },
  { code: 'bn', label: 'বাংলা', zh: '孟加拉语' },
  { code: 'ta', label: 'தமிழ்', zh: '泰米尔语' },
  { code: 'te', label: 'తెలుగు', zh: '泰卢固语' },
  { code: 'mr', label: 'मराठी', zh: '马拉地语' },
  { code: 'gu', label: 'ગુજરાતી', zh: '古吉拉特语' },
  { code: 'pa', label: 'ਪੰਜਾਬੀ', zh: '旁遮普语' },
  { code: 'ne', label: 'नेपाली', zh: '尼泊尔语' },
  { code: 'km', label: 'ខ្មែរ', zh: '高棉语' },
  { code: 'lo', label: 'ລາວ', zh: '老挝语' },
  { code: 'my', label: 'မြန်မာ', zh: '缅甸语' },
  { code: 'si', label: 'සිංහල', zh: '僧伽罗语' },
  { code: 'am', label: 'አማርኛ', zh: '阿姆哈拉语' },
];

export function langLabel(code: string): string {
  return LANGS.find((l) => l.code === code)?.label ?? code.toUpperCase();
}

export function langZh(code: string): string {
  if (code === 'contact') return '跟随对方';
  if (code === 'auto') return '自动';
  return LANGS.find((l) => l.code === code)?.zh ?? code.toUpperCase();
}

export interface GroupParticipant {
  id: string;
  jid?: string;
  waId: string;
  lid: string | null;
  lids: string[];
  name: string;
  pushName: string | null;
  number: string | null;
  avatar: string | null;
  /** True when the name comes from the saved address book (no "~" prefix). */
  isSaved?: boolean;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  isMe: boolean;
}

export interface ConversationDetails {
  refreshing?: boolean;
  error?: string | null;
  isGroup: boolean;
  contact: Contact | null;
  group: {
    id: string;
    name: string;
    description: string;
    owner: string;
    createdAt: number | null;
    isAnnounce: boolean;
    isReadOnly: boolean;
    picture: string | null;
  } | null;
  participants: GroupParticipant[];
  senderAvatars: Record<string, string>;
  senderPhones: Record<string, string>;
  starredCount: number;
  mediaCount: number;
}

export const DEFAULT_DRAFT_LANGS = ['contact', 'en', 'zh', 'pt', 'es', 'ar'];
