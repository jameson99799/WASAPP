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
