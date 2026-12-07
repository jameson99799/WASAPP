import { createHash } from 'node:crypto';
import { getDb } from './db.js';
import type { AiConfigRow } from './types.js';
import { LANG_NAMES } from './types.js';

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

export interface TranslateResult {
  text: string;
  cached: boolean;
  configId: string;
  configName: string;
  target: string;
}

function db() {
  return getDb();
}

export function listConfigs(): AiConfigRow[] {
  return db().prepare('SELECT * FROM ai_configs ORDER BY is_default DESC, created_at ASC').all() as unknown as AiConfigRow[];
}

export function pickConfig(id?: string): AiConfigRow | null {
  if (id) {
    return (db().prepare('SELECT * FROM ai_configs WHERE id = ?').get(id) as unknown as AiConfigRow) ?? null;
  }
  const def = db().prepare('SELECT * FROM ai_configs WHERE is_default = 1 LIMIT 1').get() as unknown as AiConfigRow | undefined;
  if (def) return def;
  const first = db().prepare('SELECT * FROM ai_configs ORDER BY created_at ASC LIMIT 1').get() as unknown as AiConfigRow | undefined;
  return first ?? null;
}

export function chatUrl(base: string): string {
  const u = base.trim().replace(/\/+$/, '');
  if (/\/v1$/i.test(u)) return `${u}/chat/completions`;
  return u;
}

export function modelsUrl(base: string): string {
  const u = base.trim().replace(/\/+$/, '');
  if (/\/v1$/i.test(u)) return `${u}/models`;
  return u.replace(/\/chat\/completions$/i, '/models');
}

export function cleanTranslation(raw: string): string {
  let text = (raw ?? '').trim();
  text = text.replace(/^```(?:[a-zA-Z-]+)?\s*\n?/, '').replace(/\n?```$/, '');
  text = text.replace(/^(translation|translated text|译文|翻译)\s*[:：]\s*/i, '');
  text = text.replace(/^["'“”「」]+|["'“”「」]+$/g, '');
  return text.trim();
}

function promptFor(cfg: AiConfigRow, target: string): string {
  const name = LANG_NAMES[target] ?? target;
  const template = (cfg.system_prompt || '').trim() || DEFAULT_PROMPT;
  return template.replaceAll('${to}', name).replaceAll('{to}', name);
}

function cacheKey(configId: string, target: string, text: string): string {
  return createHash('sha256').update(`${configId}|${target}|${text}`).digest('hex');
}

export async function translateText(input: {
  text: string;
  target: string;
  configId?: string;
  useCache?: boolean;
  noCache?: boolean;
}): Promise<TranslateResult> {  const text = (input.text ?? '').trim();
  if (!text) throw Object.assign(new Error('空文本'), { code: 'EMPTY_TEXT' });
  const cfg = pickConfig(input.configId);
  if (!cfg) throw Object.assign(new Error('尚未配置 AI 翻译接口，请先到设置中添加'), { code: 'NO_AI_CONFIG' });
  if (!cfg.url || !cfg.model) throw Object.assign(new Error(`AI 配置「${cfg.name}」缺少接口地址或模型`), { code: 'AI_CONFIG_INCOMPLETE' });

  const key = cacheKey(cfg.id, input.target, text);
  if (input.useCache !== false && !input.noCache) {
    const hit = db().prepare('SELECT translated FROM translate_cache WHERE key = ?').get(key) as { translated: string } | undefined;
    if (hit) return { text: hit.translated, cached: true, configId: cfg.id, configName: cfg.name, target: input.target };
  }

  const body = {
    model: cfg.model,
    temperature: cfg.temperature ?? 0.2,
    messages: [
      { role: 'system', content: promptFor(cfg, input.target) },
      { role: 'user', content: text },
    ],
  };

  let res: Response;
  try {
    res = await fetch(chatUrl(cfg.url), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.api_key}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (e: any) {
    throw Object.assign(new Error(`AI 接口连接失败：${e?.message ?? e}`), { code: 'AI_NETWORK' });
  }

  const raw = await res.text();
  if (!res.ok) {
    const hint = res.status === 400 && /model/i.test(raw) ? '（模型名不正确：请在设置里点「拉取模型」选择可用模型）' : '';
    throw Object.assign(new Error(`AI 接口返回 ${res.status}：${raw.slice(0, 200)}${hint}`), { code: 'AI_HTTP', status: res.status });
  }
  let json: any;
  try {
    json = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error(`AI 接口返回非 JSON：${raw.slice(0, 200)}`), { code: 'AI_BAD_JSON' });
  }
  const content = json?.choices?.[0]?.message?.content ?? json?.output_text ?? '';
  const translated = cleanTranslation(typeof content === 'string' ? content : JSON.stringify(content));
  if (!translated) throw Object.assign(new Error('AI 返回了空译文'), { code: 'AI_EMPTY' });

  db().prepare('INSERT OR REPLACE INTO translate_cache (key, translated, created_at) VALUES (?,?,?)').run(key, translated, Date.now());
  return { text: translated, cached: false, configId: cfg.id, configName: cfg.name, target: input.target };
}

export async function testConfig(cfg: AiConfigRow): Promise<{ ok: boolean; status?: number; latencyMs: number; sample?: string; error?: string }> {
  const started = Date.now();
  try {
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
    if (!res.ok) return { ok: false, status: res.status, latencyMs, error: raw.slice(0, 300) };
    const json = JSON.parse(raw);
    const sample = cleanTranslation(json?.choices?.[0]?.message?.content ?? '');
    return { ok: true, status: res.status, latencyMs, sample: sample.slice(0, 40) };
  } catch (e: any) {
    return { ok: false, latencyMs: Date.now() - started, error: e?.message ?? String(e) };
  }
}

export async function listModels(input: { url: string; api_key: string }): Promise<string[]> {
  const res = await fetch(modelsUrl(input.url), {
    headers: { Authorization: `Bearer ${input.api_key}` },
    signal: AbortSignal.timeout(20_000),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`模型列表返回 ${res.status}：${raw.slice(0, 200)}`);
  const json = JSON.parse(raw);
  const items: any[] = json?.data ?? json?.models ?? [];
  return items.map((m) => m?.id ?? m?.name).filter((x: any) => typeof x === 'string');
}

/** OpenAI-compatible speech-to-text endpoint derived from the engine base URL. */
export function transcriptionUrl(base: string): string {
  let url = base.trim().replace(/\/+$/, '');
  url = url.replace(/\/chat\/completions$/i, '');
  if (!/\/audio\/transcriptions$/i.test(url)) url += '/audio/transcriptions';
  return url;
}

/** Transcribes an audio buffer with an OpenAI-compatible /audio/transcriptions endpoint. */
export async function transcribeAudio(input: {
  buffer: Buffer;
  mimetype: string;
  filename?: string;
  configId?: string;
  model: string;
}): Promise<{ text: string; configId: string; model: string }> {
  const cfg = pickConfig(input.configId);
  if (!cfg) throw Object.assign(new Error('尚未配置语音转文字接口，请先在设置里选择'), { code: 'NO_AI_CONFIG' });
  if (!cfg.url) throw Object.assign(new Error('语音接口缺少地址'), { code: 'AI_CONFIG_INCOMPLETE' });
  const model = (input.model || '').trim() || 'whisper-1';
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(input.buffer)], { type: input.mimetype || 'audio/ogg' }), input.filename || 'voice.ogg');
  form.append('model', model);
  form.append('response_format', 'json');

  const res = await fetch(transcriptionUrl(cfg.url), {
    method: 'POST',
    headers: cfg.api_key ? { Authorization: `Bearer ${cfg.api_key}` } : {},
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  const raw = await res.text();
  if (!res.ok) {
    let message = `语音转文字失败 ${res.status}：${raw.slice(0, 200)}`;
    if (res.status === 404) message = '该接口没有 /audio/transcriptions（不支持 Whisper 语音转文字）';
    else if (res.status === 401 || res.status === 403) message = `语音接口鉴权失败（${res.status}）`;
    else if (res.status === 429) message = '语音接口请求过于频繁（429），请稍后再试';
    else if (res.status === 503) message = '语音接口当前没有可用的语音模型（503）';
    throw Object.assign(new Error(message), { code: 'ASR_HTTP', status: res.status });
  }
  let json: any = {};
  try {
    json = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error(`语音接口返回非 JSON：${raw.slice(0, 200)}`), { code: 'ASR_BAD_JSON' });
  }
  const text = String(json?.text ?? '').trim();
  if (!text) throw Object.assign(new Error('语音转文字结果为空'), { code: 'ASR_EMPTY' });
  return { text, configId: cfg.id, model };
}
