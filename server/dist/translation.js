import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { getDb } from './db.js';
import { LANG_NAMES } from './types.js';
/** Rejects non-http(s) URLs and hosts that resolve to private/loopback/link-local addresses (SSRF guard). */
export async function assertPublicHttpUrl(rawUrl) {
    let u;
    try {
        u = new URL(rawUrl);
    }
    catch {
        throw new Error('URL 格式不正确');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:')
        throw new Error('只支持 http/https 地址');
    const host = u.hostname;
    const literalIp = host.replace(/^\[|\]$/g, '');
    if (!/^[0-9.]+$/.test(literalIp) && !literalIp.includes(':')) {
        // hostname: resolve and check every address
        const addrs = await lookup(host, { all: true, verbatim: true }).catch(() => {
            throw new Error('无法解析该地址');
        });
        for (const a of addrs)
            assertNotPrivateIp(a.address);
    }
    else {
        assertNotPrivateIp(literalIp);
    }
    return rawUrl;
}
export function assertNotPrivateIp(ip) {
    if (ip.includes(':')) {
        const v6 = ip.toLowerCase();
        // Normalise IPv4-mapped IPv6 (::ffff:172.16.0.1 etc.) before checking.
        const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
        if (mapped) {
            assertNotPrivateIp(mapped[1]);
            return;
        }
        if (v6 === '::1' ||
            v6 === '::' ||
            v6.startsWith('fc') ||
            v6.startsWith('fd') ||
            v6.startsWith('fe80') ||
            v6.startsWith('ff') ||
            v6.startsWith('64:ff9b:') ||
            v6.startsWith('::ffff:127.') ||
            v6.startsWith('::ffff:10.') ||
            v6.startsWith('::ffff:192.168.') ||
            v6.startsWith('::ffff:169.254.') ||
            /^::ffff:172\.(1[6-9]|2\d|3[01])\./.test(v6) ||
            /^::ffff:100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(v6)) {
            throw new Error('不允许访问内网地址');
        }
        return;
    }
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        throw new Error('不允许访问该地址');
    }
    const [a, b] = parts;
    if (a === 10 ||
        a === 127 ||
        a === 0 ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 169 && b === 254) ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 198 && (b === 18 || b === 19)) ||
        a >= 224) {
        throw new Error('不允许访问内网地址');
    }
}
/**
 * AI endpoints are configured by the administrator and self-hosted/LAN models
 * (localhost relays) are a supported setup, so only block non-HTTP schemes and
 * cloud-metadata endpoints here. The broader assertPublicHttpUrl stays for
 * user-supplied URLs like avatar proxies.
 */
export function assertAiEndpointUrl(rawUrl) {
    let u;
    try {
        u = new URL(rawUrl);
    }
    catch {
        throw new Error('URL 格式不正确');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:')
        throw new Error('只支持 http/https 地址');
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (/^169\.254\./.test(host) || host.startsWith('fe80:') || host === 'metadata.google.internal' || host.endsWith('.metadata.google.internal')) {
        throw new Error('不允许访问云元数据地址');
    }
    return rawUrl;
}
export const DEFAULT_PROMPT = [
    'You are a professional translator working for a customer-service team.',
    'Translate the text the user sends into ${to}.',
    '',
    'Rules:',
    '1. Output only the translation, with no preamble, explanation, quotes or markdown fences.',
    '2. Keep the same paragraphs, line breaks and list structure as the original.',
    '3. Do not translate proper nouns, product codes, phone numbers, e-mail addresses, URLs or emoji.',
    '4. Match the tone of the original message (business-friendly, concise).',
].join('\n');
function db() {
    return getDb();
}
export function listConfigs() {
    return db().prepare('SELECT * FROM ai_configs ORDER BY is_default DESC, created_at ASC').all();
}
export function pickConfig(id) {
    if (id) {
        return db().prepare('SELECT * FROM ai_configs WHERE id = ?').get(id) ?? null;
    }
    const def = db().prepare('SELECT * FROM ai_configs WHERE is_default = 1 LIMIT 1').get();
    if (def)
        return def;
    const first = db().prepare('SELECT * FROM ai_configs ORDER BY created_at ASC LIMIT 1').get();
    return first ?? null;
}
/**
 * Normalises a user-entered AI base URL into a chat-completions endpoint.
 *
 * The setting is documented as accepting either `https://api.x.com/v1` or the
 * full path. A bare host (`https://api.deepseek.com`) used to be posted to
 * verbatim — it only appended `/chat/completions` when the URL ended in `/v1` —
 * so the request went to the site root and came back as an HTML/404 error.
 */
export function chatUrl(base) {
    const u = base.trim().replace(/\/+$/, '');
    if (!u)
        return u;
    if (/\/chat\/completions$/i.test(u))
        return u;
    const path = u.replace(/^https?:\/\/[^/]+/i, '');
    // No path at all, or just `/`: OpenAI-compatible providers all live under /v1.
    if (path === '' || path === '/')
        return `${u}/v1/chat/completions`;
    return `${u}/chat/completions`;
}
export function modelsUrl(base) {
    const u = base.trim().replace(/\/+$/, '');
    if (!u)
        return u;
    if (/\/models$/i.test(u))
        return u;
    const stripped = u.replace(/\/chat\/completions$/i, '');
    const path = stripped.replace(/^https?:\/\/[^/]+/i, '');
    if (path === '' || path === '/')
        return `${stripped}/v1/models`;
    return `${stripped}/models`;
}
export function cleanTranslation(raw) {
    let text = (raw ?? '').trim();
    text = text.replace(/^```(?:[a-zA-Z-]+)?\s*\n?/, '').replace(/\n?```$/, '');
    text = text.replace(/^(translation|translated text|译文|翻译)\s*[:：]\s*/i, '');
    text = text.replace(/^["'“”「」]+|["'“”「」]+$/g, '');
    return text.trim();
}
function promptFor(cfg, target) {
    const name = LANG_NAMES[target] ?? target;
    const template = (cfg.system_prompt || '').trim() || DEFAULT_PROMPT;
    // Replace every placeholder style the user might use, including the
    // {langName} convention from their browser extension.
    return template
        .replaceAll('{langName}', name)
        .replaceAll('{lang}', name)
        .replaceAll('${to}', name)
        .replaceAll('{to}', name);
}
/** The strict per-request instruction the browser extension appends — this is
 * what keeps direction rules working and thinking models from rambling. */
function instructionFor(target) {
    const name = LANG_NAMES[target] ?? target;
    if (target === 'zh' || target === 'zh-TW') {
        return `请翻译三反引号中的文本；遵循上方提示词中的方向规则；若上方提示词未指定目标语言，则翻译成"${name}"。通用规则：\n1. 直接输出译文，不要任何与翻译无关的解释、注释、说明或原文。\n2. 保持原始格式（包括换行）。\n3. 禁止输出任何思考、推理过程或 think 块，只输出译文本身。`;
    }
    return `Translate the text enclosed in triple backticks, following the direction rules defined in the prompt above; if the prompt above does not specify a target language, translate into "${name}". General rules:\n1. Directly output the translated text without any explanations, comments, or notes.\n2. Preserve original formatting (including line breaks).\n3. Do not output any thinking or reasoning process or think blocks, output only the translation itself.`;
}
/** DeepSeek/Qwen/GLM reasoning models emit think blocks; strip them before
 * treating the reply as the translation. Mirrors the browser extension. */
function stripThinkingContent(text) {
    let cleaned = String(text || '')
        .replace(/```(?:think|thinking|reasoning)[\s\S]*?```/gi, '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
        .replace(/<Thought>[\s\S]*?<\/Thought>/gi, '');
    if (/```(?:think|thinking|reasoning)|<think|<thinking|<Thought/i.test(cleaned)) {
        cleaned = cleaned
            .replace(/```(?:think|thinking|reasoning)/i, '')
            .replace(/<think>/i, '')
            .replace(/<thinking>/i, '')
            .replace(/<Thought>/i, '');
        const segments = cleaned.split(/\n\n+/).map((s) => s.trim()).filter(Boolean);
        if (segments.length > 1) {
            cleaned = segments.slice(1).join('\n\n');
        }
        else {
            const lines = cleaned.split(/\n+/).map((s) => s.trim()).filter(Boolean);
            if (lines.length > 1)
                cleaned = lines.slice(1).join('\n');
        }
    }
    return cleaned;
}
function plainPromptFor(target) {
    const name = LANG_NAMES[target] ?? target;
    return `Translate the user's message into ${name}. Output only the translation, keeping names, numbers and links unchanged.`;
}
function looksLikeRefusal(text) {
    if (!text || text.length > 120)
        return false;
    return /^(我(无法|不能)(翻译|完成)|作为.{0,8}(AI|人工智能)|(sorry|as an ai|i (cannot|can't|am unable to) (translate|help|assist)))/i.test(text.trim());
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * Global ceiling on in-flight AI requests.
 *
 * Batch transcription/translation plus the auto-translate of every inbound
 * message used to be capped at 4 shared slots while the browser extension ran
 * its translation queue at 10, so multi-message work took 2-3 waves. The
 * default now matches the extension's concurrency; operators can still lower
 * it with AI_CONCURRENCY for stricter providers. Interactive work keeps its
 * priority and the overflow permit below, so a single click never queues
 * behind a full background batch.
 */
const configuredConcurrency = Number(process.env.AI_CONCURRENCY ?? 10);
const AI_MAX_CONCURRENCY = Number.isFinite(configuredConcurrency) && configuredConcurrency > 0
    ? Math.max(1, Math.floor(configuredConcurrency))
    : 10;
let aiActive = 0;
const aiWaiting = [];
// Interactive requests may use one permit above the ceiling while every in-flight
// request is background work. A single-message translation or a draft stream
// therefore never waits behind a full batch of automatic translations.
let aiForegroundActive = 0;
const isForeground = (options) => options.priority !== 'background';
async function acquireAiSlot(options) {
    if (aiActive < AI_MAX_CONCURRENCY) {
        aiActive += 1;
        if (isForeground(options))
            aiForegroundActive += 1;
        return;
    }
    if (isForeground(options) && aiForegroundActive === 0) {
        // Overflow permit: no interactive work is in flight, so an operator action
        // cannot be stuck behind minutes of background auto-translation.
        aiActive += 1;
        aiForegroundActive += 1;
        return;
    }
    await new Promise((resolve) => aiWaiting.push({ resolve, options }));
}
function releaseAiSlot(options) {
    if (isForeground(options))
        aiForegroundActive = Math.max(0, aiForegroundActive - 1);
    // Transfer the freed permit before decrementing so a new arrival cannot steal
    // it from the waiter that was already queued (the original race).
    const after = aiActive - 1;
    const foregroundIndex = aiWaiting.findIndex((waiter) => isForeground(waiter.options));
    if (foregroundIndex >= 0 && (after < AI_MAX_CONCURRENCY || aiForegroundActive === 0)) {
        const next = aiWaiting.splice(foregroundIndex, 1)[0];
        aiForegroundActive += 1;
        next.resolve();
        return;
    }
    if (after < AI_MAX_CONCURRENCY) {
        const next = aiWaiting.shift();
        if (next) {
            if (isForeground(next.options))
                aiForegroundActive += 1;
            next.resolve();
            return;
        }
    }
    aiActive -= 1;
}
export async function withAiSlot(fn, options = {}) {
    await acquireAiSlot(options);
    try {
        return await fn();
    }
    finally {
        releaseAiSlot(options);
    }
}
/**
 * Long drafts used to pin max_tokens at the provider's 4096 ceiling and got
 * truncated mid-sentence; the preview and the sent message then only held the
 * visible fragment. Split the source into ~1200-char pieces at natural
 * boundaries (paragraph / line / sentence / punctuation / whitespace), keeping
 * every whitespace character so joining the translated pieces preserves the
 * original layout. Text within the limit stays one request.
 */
const TRANSLATION_CHUNK_CHARS = 1200;
function splitTranslationChunks(text, maxChars = TRANSLATION_CHUNK_CHARS) {
    if (text.length <= maxChars)
        return [text];
    const boundaries = [
        /(\n{2,})/,
        /(\n)/,
        /([。！？!?；;])/,
        /([.。!?！？;；,，、])/,
        /(\s+)/,
    ];
    for (const boundary of boundaries) {
        const pieces = text.split(boundary).filter((piece) => piece.length > 0);
        if (pieces.length <= 1)
            continue;
        const out = [];
        let current = '';
        for (const piece of pieces) {
            if (piece.length > maxChars) {
                if (current) {
                    out.push(current);
                    current = '';
                }
                out.push(...splitTranslationChunks(piece, maxChars));
                continue;
            }
            if (current && current.length + piece.length > maxChars) {
                out.push(current);
                current = piece;
            }
            else {
                current += piece;
            }
        }
        if (current)
            out.push(current);
        if (out.length > 1)
            return out;
    }
    const out = [];
    for (let i = 0; i < text.length; i += maxChars)
        out.push(text.slice(i, i + maxChars));
    return out;
}
/** Splits out whitespace so only the meaningful text goes to the model. */
function translationParts(text) {
    return splitTranslationChunks(text).map((raw) => {
        const trimmed = raw.trim();
        if (!trimmed)
            return { lead: raw, core: '', trail: '' };
        const start = raw.indexOf(trimmed);
        return {
            lead: raw.slice(0, start),
            core: trimmed,
            trail: raw.slice(start + trimmed.length),
        };
    });
}
function translationMaxTokens(text) {
    // Room for target-language expansion (e.g. zh -> pt/en) while staying inside
    // the 4096-token ceiling many OpenAI-compatible relays accept.
    return Math.min(4096, Math.max(320, Math.ceil(text.length * 3) + 128));
}
function truncatedError() {
    return Object.assign(new Error('翻译结果被截断（内容过长），请重试'), { code: 'AI_TRUNCATED' });
}
async function requestTranslation(cfg, text, target, plain) {
    // Cap generation length: relays + reasoning models otherwise happily burn
    // thousands of tokens on a one-line message, which is the main "slow" factor.
    assertAiEndpointUrl(cfg.url);
    const maxTokens = translationMaxTokens(text);
    const buildBody = (withLimit) => ({
        model: cfg.model,
        temperature: cfg.temperature ?? 0.2,
        ...(withLimit ? { max_tokens: maxTokens } : {}),
        messages: [
            { role: 'system', content: plain ? plainPromptFor(target) : promptFor(cfg, target) },
            { role: 'user', content: `${instructionFor(target)}\n\n\`\`\`\n${text}\n\`\`\`` },
        ],
    });
    let res;
    try {
        res = await fetch(chatUrl(cfg.url), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${cfg.api_key}`,
            },
            body: JSON.stringify(buildBody(true)),
            signal: AbortSignal.timeout(90_000),
        });
        // Some providers reject `max_tokens` (o1-style APIs want max_completion_tokens);
        // fall back to an unbounded request once instead of failing.
        if (res.status === 400 && /max_tokens|max_completion/i.test(await res.clone().text().catch(() => ''))) {
            res = await fetch(chatUrl(cfg.url), {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${cfg.api_key}`,
                },
                body: JSON.stringify(buildBody(false)),
                signal: AbortSignal.timeout(90_000),
            });
        }
    }
    catch (e) {
        throw Object.assign(new Error(`AI 接口连接失败：${e?.message ?? e}`), { code: 'AI_NETWORK' });
    }
    const raw = await res.text();
    if (!res.ok) {
        const hint = res.status === 400 && /model/i.test(raw) ? '（模型名不正确：请在设置里点「拉取模型」选择可用模型）' : '';
        throw Object.assign(new Error(`AI 接口返回 ${res.status}：${raw.slice(0, 200)}${hint}`), { code: 'AI_HTTP', status: res.status });
    }
    let json;
    try {
        json = JSON.parse(raw);
    }
    catch {
        throw Object.assign(new Error(`AI 接口返回非 JSON：${raw.slice(0, 200)}`), { code: 'AI_BAD_JSON' });
    }
    if (String(json?.choices?.[0]?.finish_reason ?? '') === 'length')
        throw truncatedError();
    const content = json?.choices?.[0]?.message?.content ?? json?.output_text ?? '';
    return cleanTranslation(stripThinkingContent(typeof content === 'string' ? content : JSON.stringify(content)));
}
function cacheKey(cfg, target, text) {
    return createHash('sha256').update(JSON.stringify([
        2, cfg.id, chatUrl(cfg.url), cfg.model, cfg.temperature ?? 0.2,
        promptFor(cfg, target), target, text,
    ])).digest('hex');
}
const pendingTranslations = new Map();
const latestCacheRequest = new Map();
function runTranslationJob(cfg, key, target, priority, share, mode, onDelta, run) {
    // A plain fallback must never rejoin the stream it is recovering from.
    // Both modes still share the completed cache and the global AI ceiling.
    const pendingKey = `${key}:${mode}`;
    const existing = share ? pendingTranslations.get(pendingKey) : undefined;
    if (existing) {
        // A draft/single-message caller can join an automatic request that is still
        // queued. Promote that request so deduplication does not trap it in history.
        if (priority !== 'background')
            existing.options.priority = 'interactive';
        if (onDelta) {
            existing.listeners.add(onDelta);
            if (existing.partial)
                onDelta(existing.partial);
        }
        return existing.promise;
    }
    const token = {};
    latestCacheRequest.set(key, token);
    const job = {
        promise: undefined,
        options: { priority: priority ?? 'interactive' },
        listeners: new Set(onDelta ? [onDelta] : []),
    };
    const emit = (partial) => {
        job.partial = partial;
        for (const listener of job.listeners)
            listener(partial);
    };
    job.promise = (async () => {
        try {
            const translated = await run(job.options, emit);
            // A force request is independent of earlier work. If it finishes first,
            // an older response must not overwrite its freshly translated cache row.
            if (latestCacheRequest.get(key) === token) {
                db().prepare('INSERT OR REPLACE INTO translate_cache (key, translated, created_at) VALUES (?,?,?)')
                    .run(key, translated, Date.now());
            }
            emit(translated);
            return { text: translated, cached: false, configId: cfg.id, configName: cfg.name, target };
        }
        finally {
            if (pendingTranslations.get(pendingKey) === job)
                pendingTranslations.delete(pendingKey);
            if (latestCacheRequest.get(key) === token)
                latestCacheRequest.delete(key);
            job.listeners.clear();
        }
    })();
    // Forced requests bypass older work, but ordinary callers arriving after
    // them can share the new request instead of starting an older replacement.
    pendingTranslations.set(pendingKey, job);
    return job.promise;
}
/**
 * Script-only language guess for messages written in a distinctive writing
 * system. Returns null for Latin-script text (English/Portuguese/Spanish/…),
 * which needs the AI detector below.
 */
export function detectLanguageByScript(input) {
    const text = String(input ?? '');
    if (!text)
        return null;
    const count = (re) => (text.match(re) ?? []).length;
    const letters = count(/\p{L}/gu);
    if (letters === 0)
        return null;
    const han = count(/[\u3400-\u4dbf\u4e00-\u9fff]/g);
    const kana = count(/[\u3040-\u30ff]/g);
    const hangul = count(/[\uac00-\ud7af\u1100-\u11ff]/g);
    const arabic = count(/[\u0600-\u06ff\u0750-\u077f]/g);
    const cyrillic = count(/[\u0400-\u04ff]/g);
    const devanagari = count(/[\u0900-\u097f]/g);
    const thai = count(/[\u0e00-\u0e7f]/g);
    const hebrew = count(/[\u0590-\u05ff]/g);
    const greek = count(/[\u0370-\u03ff]/g);
    if (kana >= 2)
        return 'ja';
    if (hangul >= 2 && hangul >= letters * 0.4)
        return 'ko';
    if (han >= 2 && han >= letters * 0.4 && kana === 0)
        return 'zh';
    if (arabic >= 3 && arabic >= letters * 0.4)
        return 'ar';
    if (cyrillic >= 3 && cyrillic >= letters * 0.4)
        return 'ru';
    if (devanagari >= 3 && devanagari >= letters * 0.4)
        return 'hi';
    if (thai >= 3 && thai >= letters * 0.4)
        return 'th';
    if (hebrew >= 3 && hebrew >= letters * 0.4)
        return 'he';
    if (greek >= 3 && greek >= letters * 0.4)
        return 'el';
    return null;
}
const LANGUAGE_ALIASES = {
    eng: 'en', por: 'pt', spa: 'es', fra: 'fr', fre: 'fr', deu: 'de', ger: 'de',
    ita: 'it', nld: 'nl', dut: 'nl', pol: 'pl', tur: 'tr', vie: 'vi', ind: 'id',
    in: 'id', msa: 'ms', may: 'ms', fil: 'fil', tl: 'fil', ara: 'ar', rus: 'ru',
    zho: 'zh', chi: 'zh', cmn: 'zh', jpn: 'ja', kor: 'ko', hin: 'hi', tha: 'th',
    urd: 'ur', fas: 'fa', per: 'fa', heb: 'he', iw: 'he', ell: 'el', gre: 'el',
};
export function normalizeLanguageCode(raw) {
    const value = String(raw ?? '').trim().toLowerCase().replace(/_/g, '-');
    const match = /^([a-z]{2,3})(?:-[a-z0-9]{2,8})?$/.exec(value);
    if (!match)
        return null;
    const code = LANGUAGE_ALIASES[match[1]] ?? match[1];
    return /^[a-z]{2,3}$/.test(code) ? code : null;
}
/**
 * Ask the configured AI model which language a (Latin-script) message is in.
 * Best effort: returns null when no AI config exists or the answer is unusable.
 */
export async function detectLanguageByAi(text, configId, priority = 'background') {
    const sample = String(text ?? '').trim().slice(0, 600);
    if (!sample)
        return null;
    // Accept the shared options object from detectContactLanguage so an
    // interactive caller joining a queued background probe can promote it in
    // place (mirrors runTranslationJob's promotion below).
    const slotOptions = typeof priority === 'string' ? { priority } : priority;
    const cfg = pickConfig(configId);
    if (!cfg || !cfg.url || !cfg.model)
        return null;
    try {
        assertAiEndpointUrl(cfg.url);
        const res = await withAiSlot(() => fetch(chatUrl(cfg.url), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.api_key}` },
            body: JSON.stringify({
                model: cfg.model,
                temperature: 0,
                max_tokens: 16,
                messages: [
                    {
                        role: 'system',
                        content: 'You identify the language of the user message. Reply with ONLY the ISO 639-1 code of the main language (two lowercase letters, e.g. en, pt, es, fr, id, tr, vi, ar, zh). If the message is too short or unclear, reply unknown.',
                    },
                    { role: 'user', content: sample },
                ],
            }),
            signal: AbortSignal.timeout(20_000),
        }), slotOptions);
        if (!res.ok)
            return null;
        const json = await res.json();
        const content = String(json?.choices?.[0]?.message?.content ?? json?.output_text ?? '');
        const cleaned = content.replace(/[`'"\.\s]/g, '').toLowerCase();
        if (!/^[a-z]{2,3}$/.test(cleaned))
            return null;
        return normalizeLanguageCode(cleaned);
    }
    catch {
        return null;
    }
}
export async function translateText(input) {
    const text = (input.text ?? '').trim();
    if (!text)
        throw Object.assign(new Error('空文本'), { code: 'EMPTY_TEXT' });
    const cfg = pickConfig(input.configId);
    if (!cfg)
        throw Object.assign(new Error('尚未配置 AI 翻译接口，请先到设置中添加'), { code: 'NO_AI_CONFIG' });
    if (!cfg.url || !cfg.model)
        throw Object.assign(new Error(`AI 配置「${cfg.name}」缺少接口地址或模型`), { code: 'AI_CONFIG_INCOMPLETE' });
    const key = cacheKey(cfg, input.target, text);
    if (input.useCache !== false && !input.noCache) {
        const hit = db().prepare('SELECT translated FROM translate_cache WHERE key = ?').get(key);
        if (hit)
            return { text: hit.translated, cached: true, configId: cfg.id, configName: cfg.name, target: input.target };
    }
    return runTranslationJob(cfg, key, input.target, input.priority, input.useCache !== false && !input.noCache, 'plain', undefined, async (options) => {
        const parts = translationParts(text);
        const translatedParts = [];
        for (const part of parts) {
            if (!part.core) {
                translatedParts.push(part.lead + part.trail);
                continue;
            }
            let chunkTranslated = '';
            let lastError = null;
            let plain = false;
            for (let attempt = 1; attempt <= 3; attempt += 1) {
                try {
                    const translated = await withAiSlot(() => requestTranslation(cfg, part.core, input.target, plain), options);
                    if (!translated)
                        throw Object.assign(new Error('AI 返回了空译文'), { code: 'AI_EMPTY' });
                    if (looksLikeRefusal(translated) && !plain) {
                        plain = true;
                        lastError = Object.assign(new Error('模型拒绝翻译，正在用更直接的提示重试'), { code: 'AI_REFUSAL' });
                        await sleep(400 * attempt);
                        continue;
                    }
                    chunkTranslated = translated;
                    break;
                }
                catch (error) {
                    lastError = error;
                    const retryable = error?.code === 'AI_NETWORK' ||
                        error?.code === 'AI_BAD_JSON' ||
                        error?.code === 'AI_EMPTY' ||
                        error?.code === 'AI_REFUSAL' ||
                        error?.status === 429 ||
                        (Number(error?.status) >= 500 && Number(error?.status) < 600);
                    if (attempt < 3 && retryable) {
                        await sleep(600 * attempt);
                        continue;
                    }
                    throw error;
                }
            }
            if (!chunkTranslated)
                throw lastError ?? Object.assign(new Error('翻译失败'), { code: 'AI_UNKNOWN' });
            translatedParts.push(part.lead + chunkTranslated + part.trail);
        }
        return translatedParts.join('');
    });
}
/** Streaming variant used by the draft composer (same behaviour as the browser extension). */
export async function streamTranslateText(input, onDelta) {
    const text = (input.text ?? '').trim();
    if (!text)
        throw Object.assign(new Error('空文本'), { code: 'EMPTY_TEXT' });
    const cfg = pickConfig(input.configId);
    if (!cfg)
        throw Object.assign(new Error('尚未配置 AI 翻译接口，请先到设置中添加'), { code: 'NO_AI_CONFIG' });
    if (!cfg.url || !cfg.model) {
        throw Object.assign(new Error(`AI 配置「${cfg.name}」缺少接口地址或模型`), { code: 'AI_CONFIG_INCOMPLETE' });
    }
    const key = cacheKey(cfg, input.target, text);
    if (!input.noCache) {
        const hit = db().prepare('SELECT translated FROM translate_cache WHERE key = ?').get(key);
        if (hit) {
            onDelta(hit.translated);
            return { text: hit.translated, cached: true, configId: cfg.id, configName: cfg.name, target: input.target };
        }
    }
    /** Runs one streaming request for one chunk; `plain` drops the custom prompt. */
    const run = async (plain, withLimit, chunkText, emit) => {
        const maxTokens = translationMaxTokens(chunkText);
        const body = JSON.stringify({
            model: cfg.model,
            temperature: cfg.temperature ?? 0.2,
            stream: true,
            ...(withLimit ? { max_tokens: maxTokens } : {}),
            messages: [
                { role: 'system', content: plain ? plainPromptFor(input.target) : promptFor(cfg, input.target) },
                { role: 'user', content: `${instructionFor(input.target)}\n\n\`\`\`\n${chunkText}\n\`\`\`` },
            ],
        });
        let res;
        try {
            assertAiEndpointUrl(cfg.url);
            res = await fetch(chatUrl(cfg.url), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.api_key}` },
                body,
                signal: AbortSignal.timeout(120_000),
            });
            // Some providers reject `max_tokens`; retry once without it.
            if (res.status === 400 && withLimit && /max_tokens|max_completion/i.test(await res.clone().text().catch(() => ''))) {
                res = await fetch(chatUrl(cfg.url), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.api_key}` },
                    body: JSON.stringify({ ...JSON.parse(body), max_tokens: undefined }),
                    signal: AbortSignal.timeout(120_000),
                });
            }
        }
        catch (e) {
            throw Object.assign(new Error(`AI 接口连接失败：${e?.message ?? e}`), { code: 'AI_NETWORK' });
        }
        if (!res.ok) {
            const raw = await res.text().catch(() => '');
            throw Object.assign(new Error(`AI 接口返回 ${res.status}：${raw.slice(0, 200)}`), {
                code: 'AI_HTTP',
                status: res.status,
            });
        }
        const contentType = res.headers.get('content-type') ?? '';
        let full = '';
        let truncated = false;
        if (contentType.includes('text/event-stream') && res.body) {
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            while (true) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() ?? '';
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith('data:'))
                        continue;
                    const payload = trimmed.slice(5).trim();
                    if (!payload || payload === '[DONE]')
                        continue;
                    try {
                        const parsed = JSON.parse(payload);
                        const choice = parsed?.choices?.[0];
                        if (String(choice?.finish_reason ?? '') === 'length')
                            truncated = true;
                        const delta = choice?.delta?.content;
                        if (typeof delta === 'string' && delta) {
                            full += delta;
                            // Reasoning models stream think blocks first; only surface content
                            // once something outside the think tags exists.
                            const visible = stripThinkingContent(full);
                            if (visible)
                                emit(visible);
                        }
                    }
                    catch {
                        /* ignore malformed keepalive */
                    }
                }
            }
        }
        else {
            const raw = await res.text();
            try {
                const json = JSON.parse(raw);
                if (String(json?.choices?.[0]?.finish_reason ?? '') === 'length')
                    truncated = true;
                full = String(json?.choices?.[0]?.message?.content ?? json?.output_text ?? '');
            }
            catch {
                full = raw;
            }
        }
        if (truncated)
            throw truncatedError();
        return cleanTranslation(stripThinkingContent(full));
    };
    return runTranslationJob(cfg, key, input.target, input.priority, !input.noCache, 'stream', onDelta, async (options, emit) => {
        const parts = translationParts(text);
        let completed = '';
        for (const part of parts) {
            if (!part.core) {
                completed += part.lead + part.trail;
                emit(completed);
                continue;
            }
            const prefix = completed + part.lead;
            const runChunk = (plain) => withAiSlot(() => run(plain, true, part.core, (partial) => emit(prefix + partial)), options);
            let translated = await runChunk(false);
            // Mirror the non-streaming path: a short refusal gets one plain-prompt retry.
            if (looksLikeRefusal(translated)) {
                await sleep(400);
                translated = await runChunk(true);
            }
            if (!translated)
                throw Object.assign(new Error('AI 返回了空译文'), { code: 'AI_EMPTY' });
            completed = prefix + translated + part.trail;
            emit(completed);
        }
        if (!completed.trim())
            throw Object.assign(new Error('AI 返回了空译文'), { code: 'AI_EMPTY' });
        return completed;
    });
}
export async function testConfig(cfg) {
    const started = Date.now();
    try {
        await assertPublicHttpUrl(cfg.url);
        const res = await fetch(chatUrl(cfg.url), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.api_key}` },
            body: JSON.stringify({
                model: cfg.model,
                temperature: 0,
                messages: [
                    { role: 'system', content: 'Reply with the single word OK.' },
                    { role: 'user', content: 'ping' },
                ],
            }),
            signal: AbortSignal.timeout(20_000),
        });
        const raw = await res.text();
        const latencyMs = Date.now() - started;
        if (!res.ok)
            return { ok: false, status: res.status, latencyMs, error: raw.slice(0, 300) };
        const json = JSON.parse(raw);
        const sample = cleanTranslation(json?.choices?.[0]?.message?.content ?? '');
        return { ok: true, status: res.status, latencyMs, sample: sample.slice(0, 40) };
    }
    catch (e) {
        return { ok: false, latencyMs: Date.now() - started, error: e?.message ?? String(e) };
    }
}
export async function listModels(input) {
    await assertPublicHttpUrl(input.url);
    const res = await fetch(modelsUrl(input.url), {
        headers: { Authorization: `Bearer ${input.api_key}` },
        signal: AbortSignal.timeout(20_000),
    });
    const raw = await res.text();
    // Do not echo the upstream body: it could leak intranet responses.
    if (!res.ok)
        throw new Error(`模型列表返回 ${res.status}`);
    const json = JSON.parse(raw);
    const items = json?.data ?? json?.models ?? [];
    return items.map((m) => m?.id ?? m?.name).filter((x) => typeof x === 'string');
}
/** OpenAI-compatible speech-to-text endpoint derived from the engine base URL. */
export function transcriptionUrl(base) {
    let url = base.trim().replace(/\/+$/, '');
    url = url.replace(/\/chat\/completions$/i, '');
    if (!/\/audio\/transcriptions$/i.test(url))
        url += '/audio/transcriptions';
    return url;
}
/** Transcribes an audio buffer with an OpenAI-compatible /audio/transcriptions endpoint. */
export async function transcribeAudio(input) {
    const cfg = pickConfig(input.configId);
    if (!cfg)
        throw Object.assign(new Error('尚未配置语音转文字接口，请先在设置里选择'), { code: 'NO_AI_CONFIG' });
    if (!cfg.url)
        throw Object.assign(new Error('语音接口缺少地址'), { code: 'AI_CONFIG_INCOMPLETE' });
    const model = (input.model || '').trim() || 'whisper-1';
    const stripped = model.includes(':') ? model.split(':')[0] : '';
    const candidates = [model, ...(stripped && stripped !== model ? [stripped] : [])];
    assertAiEndpointUrl(cfg.url);
    let lastError = null;
    for (let i = 0; i < candidates.length; i += 1) {
        const usedModel = candidates[i];
        for (let attempt = 1; attempt <= 2; attempt += 1) {
            const form = new FormData();
            form.append('file', new Blob([new Uint8Array(input.buffer)], { type: input.mimetype || 'audio/ogg' }), input.filename || 'voice.ogg');
            form.append('model', usedModel);
            form.append('response_format', 'json');
            const { res, raw } = await withAiSlot(async () => {
                const response = await fetch(transcriptionUrl(cfg.url), {
                    method: 'POST',
                    headers: cfg.api_key ? { Authorization: `Bearer ${cfg.api_key}` } : {},
                    body: form,
                    signal: AbortSignal.timeout(120_000),
                });
                // Read the body inside the slot too: a slow upload/download is still an
                // in-flight request and counts against the provider's concurrency.
                return { res: response, raw: await response.text() };
            }, { priority: input.priority });
            if (!res.ok) {
                let message = `语音转文字失败 ${res.status}：${raw.slice(0, 200)}`;
                if (res.status === 404)
                    message = '该接口没有 /audio/transcriptions（不支持 Whisper 语音转文字）';
                else if (res.status === 401 || res.status === 403)
                    message = `语音接口鉴权失败（${res.status}）`;
                else if (res.status === 429)
                    message = '语音接口请求过于频繁（429），请稍后再试';
                else if (res.status === 503)
                    message = '语音接口当前没有可用的语音模型（503）';
                lastError = Object.assign(new Error(message), { code: 'ASR_HTTP', status: res.status });
                const retryable = res.status === 429 || res.status >= 500;
                if (attempt < 2 && retryable) {
                    await sleep(800);
                    continue;
                }
                // A model suffix such as `:free` is often a display name, not an API id.
                if (i + 1 < candidates.length && ![401, 403, 404].includes(res.status))
                    break;
                throw lastError;
            }
            let json = {};
            try {
                json = JSON.parse(raw);
            }
            catch {
                lastError = Object.assign(new Error(`语音接口返回非 JSON：${raw.slice(0, 200)}`), { code: 'ASR_BAD_JSON' });
                if (i + 1 < candidates.length)
                    break;
                throw lastError;
            }
            const text = String(json?.text ?? '').trim();
            if (!text) {
                lastError = Object.assign(new Error('语音转文字结果为空'), { code: 'ASR_EMPTY' });
                if (i + 1 < candidates.length)
                    break;
                throw lastError;
            }
            return { text, configId: cfg.id, model: usedModel };
        }
    }
    throw lastError ?? Object.assign(new Error('语音转文字失败'), { code: 'ASR_UNKNOWN' });
}
