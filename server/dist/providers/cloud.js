const GRAPH = 'https://graph.facebook.com';
function apiVersion(account) {
    return String(account.config.apiVersion || 'v21.0');
}
function requireConfig(account) {
    const phoneNumberId = String(account.config.phoneNumberId ?? '');
    const accessToken = String(account.config.accessToken ?? '');
    if (!phoneNumberId || !accessToken) {
        throw new Error('Cloud API 需要 phoneNumberId 与 accessToken（Meta 开发者后台获取）');
    }
    return { phoneNumberId, accessToken };
}
/**
 * WhatsApp Business Cloud API adapter (official).
 * Webhook setup is done in the Meta app dashboard; point it at
 * /api/webhooks/cloud/<accountId> and subscribe to "messages".
 */
export const cloudProvider = {
    name: 'cloud',
    async connect(account) {
        requireConfig(account);
        return { status: 'connected' };
    },
    async status(account) {
        const cfg = account.config;
        return cfg.phoneNumberId && cfg.accessToken ? 'connected' : 'disconnected';
    },
    async sendText(account, chatId, text) {
        const { phoneNumberId, accessToken } = requireConfig(account);
        const to = chatId.replace(/@.*$/, '');
        const res = await fetch(`${GRAPH}/${apiVersion(account)}/${phoneNumberId}/messages`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                messaging_product: 'whatsapp',
                recipient_type: 'individual',
                to,
                type: 'text',
                text: { body: text.slice(0, 4096) },
            }),
            signal: AbortSignal.timeout(30_000),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok)
            throw new Error(`Cloud API 发送失败 ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
        return { id: data?.messages?.[0]?.id };
    },
    parseWebhook(_account, payload) {
        const value = payload?.entry?.[0]?.changes?.[0]?.value;
        const message = value?.messages?.[0];
        if (!message)
            return null;
        const text = message?.text?.body ?? message?.button?.text ?? '';
        if (!text)
            return null;
        const contactName = value?.contacts?.[0]?.profile?.name;
        return {
            waMessageId: message.id,
            waChatId: `${message.from}@c.us`,
            contactName,
            text,
            fromMe: false,
            timestamp: Number(message.timestamp ?? Date.now() / 1000) * 1000,
        };
    },
};
