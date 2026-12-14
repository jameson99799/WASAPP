/** Shared by webhook and every history importer: gateways vary field casing
 * and wrap Baileys documents inside message/ephemeral/caption containers. */
export function parseMessageContent(input) {
    const objects = [];
    const visit = (value, depth) => {
        if (!value || typeof value !== 'object' || depth > 6 || objects.includes(value))
            return;
        objects.push(value);
        for (const key of ['message', 'msg', 'media', 'document', 'file', 'content', 'documentMessage', 'audioMessage', 'imageMessage', 'videoMessage', 'stickerMessage', 'extendedTextMessage', 'documentWithCaptionMessage', 'ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2'])
            visit(value[key], depth + 1);
        if (typeof value.metadata === 'string') {
            try {
                visit(JSON.parse(value.metadata), depth + 1);
            }
            catch { /* optional metadata */ }
        }
        else
            visit(value.metadata, depth + 1);
    };
    visit(input, 0);
    const first = (keys, trim = true) => {
        for (const obj of objects)
            for (const key of keys) {
                const value = obj[key];
                if (typeof value === 'string' && value.trim())
                    return trim ? value.trim() : value;
            }
        return '';
    };
    const filename = first(['filename', 'fileName', 'file_name']);
    const mimetype = first(['mimetype', 'mimeType', 'mime_type', 'contentType']);
    let type = first(['type']).toLowerCase() || 'text';
    if (['file', 'documentmessage', 'documentwithcaption', 'application'].includes(type))
        type = 'document';
    if (type === 'chat' || type === 'conversation')
        type = 'text';
    const hasDocument = objects.some((obj) => obj.documentMessage || obj.document || obj.file);
    if (type === 'text') {
        if (objects.some((obj) => obj.audioMessage?.ptt))
            type = 'ptt';
        else if (objects.some((obj) => obj.audioMessage) || /^audio\//i.test(mimetype))
            type = 'audio';
        else if (objects.some((obj) => obj.stickerMessage))
            type = 'sticker';
        else if (objects.some((obj) => obj.imageMessage) || /^image\//i.test(mimetype))
            type = 'image';
        else if (objects.some((obj) => obj.videoMessage) || /^video\//i.test(mimetype))
            type = 'video';
    }
    let text = first(['body', 'text', 'caption', 'conversation'], false);
    if (!text)
        text = objects.map((obj) => obj.text?.body).find((s) => typeof s === 'string' && s.trim()) || '';
    if (hasDocument || (type === 'text' && (filename || /^application\//i.test(mimetype) || /^\[(文件|file|document)\]$/i.test(text))))
        type = 'document';
    if (['audio', 'voice', 'ptt'].includes(type)) {
        const name = filename || (/\.[A-Za-z0-9]{1,8}$/.test(text) ? text : '');
        if ((name && /\.[A-Za-z0-9]{1,8}$/.test(name) && !/\.(ogg|oga|opus|mp3|m4a|aac|wav|amr|webm|flac|mpeg|mpga)$/i.test(name)) || (!name && mimetype && !/^audio\//i.test(mimetype)))
            type = 'document';
    }
    if (!text && type !== 'text')
        text = { image: '[图片]', video: '[视频]', audio: '[语音]', voice: '[语音]', ptt: '[语音]', document: '[文件]', sticker: '[贴纸]' }[type] || `[${type}]`;
    return { text, type, filename: filename || undefined, mimetype: mimetype || undefined };
}
/**
 * Quoted ("reply to") message reference carried by an inbound delivery.
 *
 * OpenWA exposes it as `data.quotedMessage = { id, body }` on the message
 * event; Baileys/wwjs payloads also nest it under `contextInfo` with
 * `stanzaId` + `quotedMessage`. Both shapes are accepted so replies render in
 * the workspace exactly like they do in WhatsApp Web.
 */
export function parseQuotedMessage(input) {
    const objects = [];
    const visit = (value, depth) => {
        if (!value || typeof value !== 'object' || depth > 6 || objects.includes(value))
            return;
        objects.push(value);
        for (const key of ['message', 'msg', 'quotedMessage', 'contextInfo', 'metadata', 'extendedTextMessage', 'imageMessage', 'videoMessage', 'documentWithCaptionMessage', 'ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2']) {
            const child = value[key];
            if (typeof child === 'string') {
                if (key === 'metadata') {
                    try {
                        visit(JSON.parse(child), depth + 1);
                    }
                    catch { /* optional metadata */ }
                }
                continue;
            }
            visit(child, depth + 1);
        }
    };
    visit(input, 0);
    for (const obj of objects) {
        const quoted = obj?.quotedMessage && typeof obj.quotedMessage === 'object' ? obj.quotedMessage : null;
        if (!quoted)
            continue;
        const id = String(obj?.stanzaId ?? obj?.quotedMessageId ?? quoted?.id ?? quoted?.waMessageId ?? quoted?.key?.id ?? quoted?.messageId ?? '').trim();
        const text = String(quoted?.body ?? quoted?.text ?? quoted?.conversation ?? quoted?.caption ?? quoted?.extendedTextMessage?.text ?? '').trim();
        if (id)
            return { waMessageId: id, text };
        // Some payloads carry only the stanza id on contextInfo with a nested body.
        const stanza = String(obj?.stanzaId ?? '').trim();
        if (stanza)
            return { waMessageId: stanza, text };
    }
    return null;
}
/**
 * Inline media bytes the gateway attaches to a webhook / stored-message payload.
 *
 * OpenWA inlines a media message as `media: { mimetype, filename?, data, sizeBytes }`
 * (base64 `data`); a blob above its inline cap arrives as
 * `media: { mimetype, filename?, omitted: true, sizeBytes }` with no bytes.
 * Caching these at ingest makes opening the chat instant instead of paying a
 * gateway/CDN round trip on the first view — the same `media.data` field the
 * docs describe for `message.received`/`message.sent`.
 */
export function parseInlineMedia(input) {
    const objects = [];
    const visit = (value, depth) => {
        if (!value || typeof value !== 'object' || depth > 6 || objects.includes(value))
            return;
        objects.push(value);
        for (const key of ['media', 'message', 'msg', 'mediaData', 'metadata']) {
            const child = value[key];
            if (typeof child === 'string') {
                // metadata rows keep the media block as a JSON string
                if (key === 'metadata') {
                    try {
                        visit(JSON.parse(child), depth + 1);
                    }
                    catch { /* optional metadata */ }
                }
                continue;
            }
            visit(child, depth + 1);
        }
    };
    visit(input, 0);
    for (const obj of objects) {
        if (obj.omitted)
            continue;
        const raw = obj.data ?? obj.base64 ?? obj.dataUrl;
        if (typeof raw !== 'string' || raw.length < 32)
            continue;
        // A URL-based send stores its pointer in `media.data` — that is not media
        // bytes and must never be decoded as base64.
        if (/^(https?:)?\/\//i.test(raw.trim()))
            continue;
        // Require a media-ish marker so an unrelated `data` field never becomes media.
        const mimetype = String(obj.mimetype ?? obj.mimeType ?? '').trim();
        if (!mimetype && typeof obj.sizeBytes !== 'number')
            continue;
        const base64 = raw.startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw;
        if (!/^[A-Za-z0-9+/=\s]+$/.test(base64.slice(0, 64)))
            continue;
        return {
            data: base64,
            mimetype: mimetype || undefined,
            filename: String(obj.filename ?? obj.fileName ?? '').trim() || undefined,
        };
    }
    return null;
}
