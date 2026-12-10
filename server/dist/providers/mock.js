import { randomUUID } from 'node:crypto';
export const mockProvider = {
    name: 'mock',
    async connect() {
        return { status: 'connected' };
    },
    async status() {
        return 'connected';
    },
    async sendText() {
        return { id: `mock-${randomUUID()}` };
    },
    async sendReply() {
        return { id: `mock-${randomUUID()}` };
    },
    async react() {
        /* mock */
    },
    async markRead() {
        /* mock */
    },
    async sendMedia() {
        return { id: `mock-${randomUUID()}` };
    },
    async getMedia() {
        return { status: 404, contentType: 'text/plain', bytes: new ArrayBuffer(0) };
    },
    async getContact() {
        return null;
    },
    async getContactPhone() {
        return null;
    },
    async getContactLid() {
        return null;
    },
    async getGroupInfo() {
        return null;
    },
    async getGroupPicture() {
        return null;
    },
    async subscribePresence() { },
    async getPresence() {
        return null;
    },
    async getReceipts() {
        return null;
    },
    async createGroup() {
        return null;
    },
    async groupParticipants() {
        return { results: [] };
    },
    async updateGroupInfo() { },
    async leaveGroup() { },
    async getGroupInvite() {
        return null;
    },
    async getGroupSettings() {
        return null;
    },
    async updateGroupSettings() { },
    async sendLocation() {
        return { id: `mock-${randomUUID()}` };
    },
    async sendContact() {
        return { id: `mock-${randomUUID()}` };
    },
    async sendPoll() {
        return { id: `mock-${randomUUID()}` };
    },
    async sendSticker() {
        return { id: `mock-${randomUUID()}` };
    },
    async sendAlbum() {
        return { messages: [] };
    },
    async pinMessage() { },
    async unpinMessage() { },
    async getReactions() {
        return [];
    },
    async clearChat() { },
    async deleteChat() { },
    async listLabels() {
        return [];
    },
    async getChatLabels() {
        return [];
    },
    async addChatLabel() { },
    async removeChatLabel() { },
    async getStatuses() {
        return [];
    },
    async sendStatusText() {
        return { ok: true };
    },
    async sendStatusMedia() {
        return { ok: true };
    },
    async deleteStatus() { },
    async createChannel() {
        return null;
    },
    async deleteChannel() { },
    async muteChannel() { },
    async sendProduct() {
        return { id: `mock-${randomUUID()}` };
    },
    async getGroupRequests() {
        return [];
    },
    async groupRequestAction() {
        return null;
    },
    async getStatusMedia() {
        return { status: 404, contentType: 'text/plain', bytes: new ArrayBuffer(0) };
    },
    async blockContact() { },
    async checkNumber() {
        return null;
    },
    async getChannels() {
        return [];
    },
    async getChannelMessages() {
        return [];
    },
    async subscribeChannel() {
        return null;
    },
    async getCatalog() {
        return null;
    },
    async getCatalogProducts() {
        return [];
    },
    async updateProfileName() { },
    async updateProfileStatus() { },
    async createCallLink() {
        return null;
    },
    async deleteMessage() { },
    async editMessage() { },
    async forwardMessage() {
        return { id: `mock-${randomUUID()}` };
    },
    async setTyping() { },
    async archiveChat() { },
    async muteChat() { },
    async markUnread() { },
    async starMessage() { },
    async getCatalogProduct() {
        return null;
    },
    async updateProfilePicture() { },
    async deleteProfilePicture() { },
    async rejectCall() { },
    async votePoll() {
        return { ok: true };
    },
    async clickButton() {
        return { ok: true };
    },
    async sendBulk() {
        return { batchId: `batch_${randomUUID().slice(0, 8)}`, status: 'processing' };
    },
    async getBulkStatus() {
        return { status: 'completed', progress: { total: 0, sent: 0, failed: 0, pending: 0, cancelled: 0 } };
    },
    async cancelBulk() {
        return { ok: true };
    },
    async getBlockedContacts() {
        return [];
    },
    async updateContact() { },
    async deleteContact() { },
    async setGroupPicture() { },
    async deleteGroupPicture() { },
    async setMemberLabel() { },
    async revokeGroupInvite() {
        return { inviteLink: 'https://chat.whatsapp.com/mock' };
    },
    async getGroupJoinInfo() {
        return null;
    },
    async joinGroup() {
        return { success: true };
    },
    async getChannel() {
        return null;
    },
    async demoteChannelAdmin() { },
    async transferChannelOwner() { },
    async deleteChannelById() { },
    async getLabel() {
        return null;
    },
    async upsertLabel() {
        return null;
    },
    async deleteLabel() { },
    async getLabelChats() {
        return [];
    },
    async listProviderTemplates() {
        return [];
    },
    async sendProviderTemplate() {
        return { ok: true };
    },
    async getStatus() {
        return null;
    },
    async setPresence() { },
    async convertVoice() {
        return null;
    },
    async convertVideo() {
        return null;
    },
    async pinChat() { },
    async searchGlobal() {
        return [];
    },
    parseWebhook(_account, payload) {
        if (!payload?.text || !payload?.waChatId)
            return null;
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
