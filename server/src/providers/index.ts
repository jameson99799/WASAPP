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
  sendText(account: ProviderAccount, chatId: string, text: string): Promise<{ id?: string }>;
  parseWebhook(account: ProviderAccount, payload: any): IncomingEvent | null;
  requestPairingCode?(account: ProviderAccount, phoneNumber: string): Promise<{ pairingCode: string; status: string }>;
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
