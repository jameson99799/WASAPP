import type { ConnectResult, IncomingEvent } from '../types.js';

export interface ProviderAccount {
  id: string;
  name: string;
  provider: string;
  config: Record<string, any>;
  status: string;
}

export interface WhatsAppProvider {
  readonly name: string;
  connect(account: ProviderAccount): Promise<ConnectResult>;
  status(account: ProviderAccount): Promise<string>;
  sendText(account: ProviderAccount, chatId: string, text: string, mentions?: string[]): Promise<{ id?: string }>;
  parseWebhook(account: ProviderAccount, payload: any): IncomingEvent | null;
  requestPairingCode?(account: ProviderAccount, phoneNumber: string): Promise<{ pairingCode: string; status: string }>;
  sendReply?(account: ProviderAccount, chatId: string, quotedMessageId: string, text: string, mentions?: string[]): Promise<{ id?: string }>;
  react?(account: ProviderAccount, chatId: string, messageId: string, emoji: string): Promise<void>;
  markRead?(account: ProviderAccount, chatId: string): Promise<void>;
  sendMedia?(
    account: ProviderAccount,
    chatId: string,
    media: { kind: 'image' | 'document' | 'audio' | 'video'; base64: string; mimetype: string; filename?: string; caption?: string },
  ): Promise<{ id?: string }>;
  getMedia?(account: ProviderAccount, chatId: string, messageId: string): Promise<{ status: number; contentType: string; bytes: ArrayBuffer }>;
  getContact?(account: ProviderAccount, contactId: string): Promise<any>;
  getContactPhone?(account: ProviderAccount, contactId: string): Promise<string | null>;
  getContactLid?(account: ProviderAccount, phone: string): Promise<string | null>;
  getGroupInfo?(account: ProviderAccount, groupId: string): Promise<any>;
  getGroupPicture?(account: ProviderAccount, groupId: string): Promise<string | null>;
  subscribePresence?(account: ProviderAccount, chatId: string): Promise<void>;
  getPresence?(account: ProviderAccount, chatId: string): Promise<any>;
  getReceipts?(account: ProviderAccount, chatId: string, messageId: string): Promise<any>;
  deleteMessage?(account: ProviderAccount, chatId: string, messageId: string, forEveryone: boolean): Promise<void>;
  editMessage?(account: ProviderAccount, chatId: string, messageId: string, body: string): Promise<void>;
  forwardMessage?(account: ProviderAccount, fromChatId: string, toChatId: string, messageId: string): Promise<{ id?: string }>;
  setTyping?(account: ProviderAccount, chatId: string, state: 'typing' | 'recording' | 'paused'): Promise<void>;
  archiveChat?(account: ProviderAccount, chatId: string, archive: boolean): Promise<void>;
  muteChat?(account: ProviderAccount, chatId: string, muteUntil: number | null): Promise<void>;
  markUnread?(account: ProviderAccount, chatId: string): Promise<void>;
  starMessage?(account: ProviderAccount, chatId: string, messageId: string, star: boolean): Promise<void>;
}

export async function providerFor(account: ProviderAccount): Promise<WhatsAppProvider> {
  switch (account.provider) {
    case 'openwa':
      return (await import('./openwa.js')).openWaProvider;
    case 'cloud':
      return (await import('./cloud.js')).cloudProvider;
    case 'mock':
    default:
      return (await import('./mock.js')).mockProvider;
  }
}
