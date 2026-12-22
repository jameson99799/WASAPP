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
  sendText(account: ProviderAccount, chatId: string, text: string, mentions?: string[], clientId?: string): Promise<{ id?: string }>;
  parseWebhook(account: ProviderAccount, payload: any): IncomingEvent | null;
  requestPairingCode?(account: ProviderAccount, phoneNumber: string): Promise<{ pairingCode: string; status: string }>;
  sendReply?(
    account: ProviderAccount,
    chatId: string,
    quotedMessageId: string,
    text: string,
    mentions?: string[],
    clientId?: string,
  ): Promise<{ id?: string }>;
  react?(account: ProviderAccount, chatId: string, messageId: string, emoji: string): Promise<void>;
  markRead?(account: ProviderAccount, chatId: string, messageIds?: string[]): Promise<void>;
  logout?(account: ProviderAccount): Promise<void>;
  /** OpenWA: kill a wedged engine; the caller restarts it afterwards. */
  forceKill?(account: ProviderAccount, sessionId: string): Promise<void>;
  sendMedia?(
    account: ProviderAccount,
    chatId: string,
    media: {
      kind: 'image' | 'document' | 'audio' | 'video';
      base64: string;
      mimetype: string;
      filename?: string;
      caption?: string;
      mentions?: string[];
      quotedMessageId?: string;
      /** True only for a real Ogg/Opus voice note; false forbids a ptt bubble. */
      ptt?: boolean;
    },
    clientId?: string,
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
  createGroup?(account: ProviderAccount, name: string, participants: string[]): Promise<any>;
  groupParticipants?(account: ProviderAccount, groupId: string, action: 'add' | 'remove' | 'promote' | 'demote', participants: string[]): Promise<any>;
  updateGroupInfo?(account: ProviderAccount, groupId: string, input: { subject?: string; description?: string }): Promise<void>;
  leaveGroup?(account: ProviderAccount, groupId: string): Promise<void>;
  getGroupInvite?(account: ProviderAccount, groupId: string): Promise<any>;
  getGroupSettings?(account: ProviderAccount, groupId: string): Promise<any>;
  updateGroupSettings?(account: ProviderAccount, groupId: string, settings: any): Promise<void>;
  sendLocation?(account: ProviderAccount, chatId: string, input: { latitude: number; longitude: number; description?: string; address?: string }): Promise<{ id?: string }>;
  sendContact?(account: ProviderAccount, chatId: string, input: { name: string; number: string }): Promise<{ id?: string }>;
  sendPoll?(account: ProviderAccount, chatId: string, input: { name: string; options: string[]; allowMultipleAnswers?: boolean }): Promise<{ id?: string }>;
  sendSticker?(account: ProviderAccount, chatId: string, media: { base64: string; mimetype: string; filename?: string }): Promise<{ id?: string }>;
  sendAlbum?(account: ProviderAccount, chatId: string, items: { base64: string; mimetype: string; caption?: string }[], clientId?: string): Promise<any>;
  pinMessage?(account: ProviderAccount, chatId: string, messageId: string, durationSeconds?: number): Promise<void>;
  unpinMessage?(account: ProviderAccount, chatId: string, messageId: string): Promise<void>;
  getReactions?(account: ProviderAccount, chatId: string, messageId: string): Promise<any[]>;
  clearChat?(account: ProviderAccount, chatId: string): Promise<void>;
  deleteChat?(account: ProviderAccount, chatId: string): Promise<void>;
  listLabels?(account: ProviderAccount): Promise<any[]>;
  getChatLabels?(account: ProviderAccount, chatId: string): Promise<any[]>;
  addChatLabel?(account: ProviderAccount, chatId: string, labelId: string): Promise<void>;
  removeChatLabel?(account: ProviderAccount, chatId: string, labelId: string): Promise<void>;
  getStatuses?(account: ProviderAccount): Promise<any[]>;
  sendStatusText?(account: ProviderAccount, text: string): Promise<any>;
  sendStatusMedia?(account: ProviderAccount, kind: 'image' | 'video' | 'voice', media: { base64: string; mimetype: string; caption?: string }): Promise<any>;
  getStatusMedia?(account: ProviderAccount, statusId: string): Promise<{ status: number; contentType: string; bytes: ArrayBuffer }>;
  deleteStatus?(account: ProviderAccount, statusId: string): Promise<void>;
  blockContact?(account: ProviderAccount, contactId: string, blocked: boolean): Promise<void>;
  checkNumber?(account: ProviderAccount, number: string): Promise<any>;
  getChannels?(account: ProviderAccount): Promise<any[]>;
  createChannel?(account: ProviderAccount, name: string, description?: string): Promise<any>;
  deleteChannel?(account: ProviderAccount, channelId: string): Promise<void>;
  muteChannel?(account: ProviderAccount, channelId: string, mute: boolean): Promise<void>;
  getChannelMessages?(account: ProviderAccount, channelId: string): Promise<any[]>;
  subscribeChannel?(account: ProviderAccount, inviteCode: string): Promise<any>;
  sendProduct?(account: ProviderAccount, chatId: string, productId: string): Promise<{ id?: string }>;
  getGroupRequests?(account: ProviderAccount, groupId: string): Promise<any[]>;
  groupRequestAction?(account: ProviderAccount, groupId: string, requestId: string, approve: boolean): Promise<any>;
  getCatalog?(account: ProviderAccount, chatId?: string): Promise<any>;
  getCatalogProducts?(account: ProviderAccount, chatId?: string): Promise<any[]>;
  getCatalogProduct?(account: ProviderAccount, productId: string): Promise<any>;
  updateProfileName?(account: ProviderAccount, name: string): Promise<void>;
  updateProfileStatus?(account: ProviderAccount, status: string): Promise<void>;
  updateProfilePicture?(account: ProviderAccount, media: { base64: string; mimetype: string }): Promise<void>;
  deleteProfilePicture?(account: ProviderAccount): Promise<void>;
  createCallLink?(account: ProviderAccount, type: 'audio' | 'video', startTime: number): Promise<any>;
  rejectCall?(account: ProviderAccount, callId: string): Promise<void>;
  votePoll?(account: ProviderAccount, chatId: string, pollMessageId: string, options: string[]): Promise<any>;
  clickButton?(account: ProviderAccount, chatId: string, messageId: string, buttonId: string, text?: string): Promise<any>;
  sendBulk?(account: ProviderAccount, batchId: string | undefined, messages: Array<{ chatId: string; text: string }>): Promise<any>;
  getBulkStatus?(account: ProviderAccount, batchId: string): Promise<any>;
  cancelBulk?(account: ProviderAccount, batchId: string): Promise<any>;
  getBlockedContacts?(account: ProviderAccount): Promise<any[]>;
  updateContact?(account: ProviderAccount, contactId: string, firstName: string, lastName?: string): Promise<void>;
  deleteContact?(account: ProviderAccount, contactId: string): Promise<void>;
  setGroupPicture?(account: ProviderAccount, groupId: string, media: { base64: string; mimetype: string }): Promise<void>;
  deleteGroupPicture?(account: ProviderAccount, groupId: string): Promise<void>;
  setMemberLabel?(account: ProviderAccount, groupId: string, label: string): Promise<void>;
  revokeGroupInvite?(account: ProviderAccount, groupId: string): Promise<any>;
  getGroupJoinInfo?(account: ProviderAccount, code: string): Promise<any>;
  joinGroup?(account: ProviderAccount, inviteCode: string): Promise<any>;
  getChannel?(account: ProviderAccount, channelId: string): Promise<any>;
  demoteChannelAdmin?(account: ProviderAccount, channelId: string, userId: string): Promise<void>;
  transferChannelOwner?(account: ProviderAccount, channelId: string, userId: string): Promise<void>;
  deleteChannelById?(account: ProviderAccount, channelId: string): Promise<void>;
  getLabel?(account: ProviderAccount, labelId: string): Promise<any>;
  upsertLabel?(account: ProviderAccount, labelId: string, input: { name?: string; color?: number }): Promise<any>;
  deleteLabel?(account: ProviderAccount, labelId: string): Promise<void>;
  getLabelChats?(account: ProviderAccount, labelId: string): Promise<any[]>;
  listProviderTemplates?(account: ProviderAccount): Promise<any[]>;
  sendProviderTemplate?(account: ProviderAccount, chatId: string, input: { templateId?: string; templateName?: string; vars?: Record<string, string> }): Promise<any>;
  getStatus?(account: ProviderAccount, statusId: string): Promise<any>;
  setPresence?(account: ProviderAccount, available: boolean): Promise<void>;
  convertVoice?(account: ProviderAccount, base64: string): Promise<any>;
  convertVideo?(account: ProviderAccount, base64: string): Promise<any>;
  pinChat?(account: ProviderAccount, chatId: string, pinned: boolean): Promise<void>;
  searchGlobal?(account: ProviderAccount, query: string, limit?: number): Promise<any[]>;
  updateProfileName?(account: ProviderAccount, name: string): Promise<void>;
  updateProfileStatus?(account: ProviderAccount, status: string): Promise<void>;
  createCallLink?(account: ProviderAccount, type: 'audio' | 'video', startTime: number): Promise<any>;
  deleteMessage?(account: ProviderAccount, chatId: string, messageId: string, forEveryone: boolean): Promise<void>;
  editMessage?(account: ProviderAccount, chatId: string, messageId: string, body: string): Promise<void>;
  forwardMessage?(account: ProviderAccount, fromChatId: string, toChatId: string, messageId: string, clientId?: string): Promise<{ id?: string }>;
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
