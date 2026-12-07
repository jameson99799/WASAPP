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
