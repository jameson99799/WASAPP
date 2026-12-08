import { randomUUID } from 'node:crypto';
import type { ConnectResult, IncomingEvent } from '../types.js';
import type { ProviderAccount, WhatsAppProvider } from './index.js';

export const mockProvider: WhatsAppProvider = {
  name: 'mock',

  async connect(): Promise<ConnectResult> {
    return { status: 'connected' };
  },

  async status(): Promise<string> {
    return 'connected';
  },

  async sendText(): Promise<{ id?: string }> {
    return { id: `mock-${randomUUID()}` };
  },

  async sendReply(): Promise<{ id?: string }> {
    return { id: `mock-${randomUUID()}` };
  },

  async react(): Promise<void> {
    /* mock */
  },

  async markRead(): Promise<void> {
    /* mock */
  },

  async sendMedia(): Promise<{ id?: string }> {
    return { id: `mock-${randomUUID()}` };
  },

  async getMedia(): Promise<{ status: number; contentType: string; bytes: ArrayBuffer }> {
    return { status: 404, contentType: 'text/plain', bytes: new ArrayBuffer(0) };
  },

  async getContact(): Promise<any> {
    return null;
  },

  async getContactPhone(): Promise<string | null> {
    return null;
  },

  async getContactLid(): Promise<string | null> {
    return null;
  },

  async getGroupInfo(): Promise<any> {
    return null;
  },

  async getGroupPicture(): Promise<string | null> {
    return null;
  },

  async subscribePresence(): Promise<void> {},

  async getPresence(): Promise<any> {
    return null;
  },

  async getReceipts(): Promise<any> {
    return null;
  },

  async createGroup(): Promise<any> {
    return null;
  },
  async groupParticipants(): Promise<any> {
    return { results: [] };
  },
  async updateGroupInfo(): Promise<void> {},
  async leaveGroup(): Promise<void> {},
  async getGroupInvite(): Promise<any> {
    return null;
  },
  async getGroupSettings(): Promise<any> {
    return null;
  },
  async updateGroupSettings(): Promise<void> {},
  async sendLocation(): Promise<{ id?: string }> {
    return { id: `mock-${randomUUID()}` };
  },
  async sendContact(): Promise<{ id?: string }> {
    return { id: `mock-${randomUUID()}` };
  },
  async sendPoll(): Promise<{ id?: string }> {
    return { id: `mock-${randomUUID()}` };
  },
  async sendSticker(): Promise<{ id?: string }> {
    return { id: `mock-${randomUUID()}` };
  },
  async sendAlbum(): Promise<any> {
    return { messages: [] };
  },
  async pinMessage(): Promise<void> {},
  async unpinMessage(): Promise<void> {},
  async getReactions(): Promise<any[]> {
    return [];
  },
  async clearChat(): Promise<void> {},
  async deleteChat(): Promise<void> {},
  async listLabels(): Promise<any[]> {
    return [];
  },
  async getChatLabels(): Promise<any[]> {
    return [];
  },
  async addChatLabel(): Promise<void> {},
  async removeChatLabel(): Promise<void> {},
  async getStatuses(): Promise<any[]> {
    return [];
  },
  async sendStatusText(): Promise<any> {
    return { ok: true };
  },
  async sendStatusMedia(): Promise<any> {
    return { ok: true };
  },
  async deleteStatus(): Promise<void> {},
  async createChannel(): Promise<any> {
    return null;
  },
  async deleteChannel(): Promise<void> {},
  async muteChannel(): Promise<void> {},
  async sendProduct(): Promise<{ id?: string }> {
    return { id: `mock-${randomUUID()}` };
  },
  async getGroupRequests(): Promise<any[]> {
    return [];
  },
  async groupRequestAction(): Promise<any> {
    return null;
  },
  async getStatusMedia(): Promise<any> {
    return { status: 404, contentType: 'text/plain', bytes: new ArrayBuffer(0) };
  },
  async blockContact(): Promise<void> {},
  async checkNumber(): Promise<any> {
    return null;
  },
  async getChannels(): Promise<any[]> {
    return [];
  },
  async getChannelMessages(): Promise<any[]> {
    return [];
  },
  async subscribeChannel(): Promise<any> {
    return null;
  },
  async getCatalog(): Promise<any> {
    return null;
  },
  async getCatalogProducts(): Promise<any[]> {
    return [];
  },
  async updateProfileName(): Promise<void> {},
  async updateProfileStatus(): Promise<void> {},
  async createCallLink(): Promise<any> {
    return null;
  },

  async deleteMessage(): Promise<void> {},
  async editMessage(): Promise<void> {},
  async forwardMessage(): Promise<{ id?: string }> {
    return { id: `mock-${randomUUID()}` };
  },
  async setTyping(): Promise<void> {},
  async archiveChat(): Promise<void> {},
  async muteChat(): Promise<void> {},
  async markUnread(): Promise<void> {},
  async starMessage(): Promise<void> {},
  async getCatalogProduct(): Promise<any> {
    return null;
  },
  async updateProfilePicture(): Promise<void> {},
  async deleteProfilePicture(): Promise<void> {},
  async rejectCall(): Promise<void> {},
  async votePoll(): Promise<any> {
    return { ok: true };
  },
  async clickButton(): Promise<any> {
    return { ok: true };
  },
  async sendBulk(): Promise<any> {
    return { batchId: `batch_${randomUUID().slice(0, 8)}`, status: 'processing' };
  },
  async getBulkStatus(): Promise<any> {
    return { status: 'completed', progress: { total: 0, sent: 0, failed: 0, pending: 0, cancelled: 0 } };
  },
  async cancelBulk(): Promise<any> {
    return { ok: true };
  },
  async getBlockedContacts(): Promise<any[]> {
    return [];
  },
  async updateContact(): Promise<void> {},
  async deleteContact(): Promise<void> {},
  async setGroupPicture(): Promise<void> {},
  async deleteGroupPicture(): Promise<void> {},
  async setMemberLabel(): Promise<void> {},
  async revokeGroupInvite(): Promise<any> {
    return { inviteLink: 'https://chat.whatsapp.com/mock' };
  },
  async getGroupJoinInfo(): Promise<any> {
    return null;
  },
  async joinGroup(): Promise<any> {
    return { success: true };
  },
  async getChannel(): Promise<any> {
    return null;
  },
  async demoteChannelAdmin(): Promise<void> {},
  async transferChannelOwner(): Promise<void> {},
  async deleteChannelById(): Promise<void> {},
  async getLabel(): Promise<any> {
    return null;
  },
  async upsertLabel(): Promise<any> {
    return null;
  },
  async deleteLabel(): Promise<void> {},
  async getLabelChats(): Promise<any[]> {
    return [];
  },
  async listProviderTemplates(): Promise<any[]> {
    return [];
  },
  async sendProviderTemplate(): Promise<any> {
    return { ok: true };
  },
  async getStatus(): Promise<any> {
    return null;
  },
  async setPresence(): Promise<void> {},
  async convertVoice(): Promise<any> {
    return null;
  },
  async convertVideo(): Promise<any> {
    return null;
  },
  async pinChat(): Promise<void> {},
  async searchGlobal(): Promise<any[]> {
    return [];
  },

  parseWebhook(_account: ProviderAccount, payload: any): IncomingEvent | null {
    if (!payload?.text || !payload?.waChatId) return null;
    return {
      waMessageId: payload.waMessageId ?? `mock-${randomUUID()}`,
      waChatId: String(payload.waChatId),
      contactName: payload.contactName,
      text: String(payload.text),
      fromMe: Boolean(payload.fromMe),
      timestamp: Date.now(),
    };
  },
};
