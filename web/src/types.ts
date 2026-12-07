export interface Contact {
  id: string;
  name: string;
  waId: string;
  language: string;
  avatar: string | null;
  note: string | null;
  verifiedName: string | null;
  isBusiness: boolean;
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
  conversationId: string;
  waMessageId: string | null;
  direction: 'in' | 'out';
  type: string;
  text: string;
  translation: string | null;
  translatedLang: string | null;
  senderName: string | null;
  senderId: string | null;
  reaction: string | null;
  transcript: string | null;
  transcriptTranslation: string | null;
  starred: boolean;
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
  body: string;
  category: string;
  lang: string;
  sort: number;
}

export interface SettingsInfo {
  defaultLang: string;
  autoTranslateInbound: boolean;
  asrConfigId: string;
  asrModel: string;
  publicBaseUrl: string;
}

export const LANGS: { code: string; label: string }[] = [
  { code: 'zh', label: '中文（简体）' },
  { code: 'zh-TW', label: '中文（繁體）' },
  { code: 'en', label: 'English' },
  { code: 'pt', label: 'Português' },
  { code: 'es', label: 'Español' },
  { code: 'de', label: 'Deutsch' },
  { code: 'fr', label: 'Français' },
  { code: 'id', label: 'Bahasa Indonesia' },
  { code: 'vi', label: 'Tiếng Việt' },
  { code: 'th', label: 'ไทย' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'ru', label: 'Русский' },
  { code: 'ar', label: 'العربية' },
  { code: 'tr', label: 'Türkçe' },
  { code: 'it', label: 'Italiano' },
  { code: 'nl', label: 'Nederlands' },
  { code: 'pl', label: 'Polski' },
  { code: 'hi', label: 'हिन्दी' },
];

export function langLabel(code: string): string {
  return LANGS.find((l) => l.code === code)?.label ?? code.toUpperCase();
}
