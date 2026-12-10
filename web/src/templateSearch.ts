import type { ChatTemplate } from './types';

/**
 * 话术模糊搜索（管理页 + 聊天内话术面板共用）。
 *
 * 规则：
 *  - 忽略大小写；多个关键词用空格分开，必须全部命中（AND）。
 *  - 每个关键词依次尝试：连续子串 → 去空格/标点后的子串。
 *    这样 "hello banpote"、"hellobanpote"、"15553478959" 都能命中，
 *    中英文混排、手机号带不带 + / 空格都能搜到。
 *  - 搜索范围：标题、英文正文、中文对照、分类标签。
 *
 * 不做字符子序列匹配（"stamp" 会命中几乎所有长英文话术），保持结果可预期。
 */
function compact(text: string): string {
  return text.toLowerCase().replace(/[^0-9a-z\u4e00-\u9fff]+/g, '');
}

function fuzzyContains(haystack: string, needle: string): boolean {
  const h = haystack.toLowerCase();
  const n = needle.toLowerCase().trim();
  if (!n) return true;
  if (h.includes(n)) return true;
  const cH = compact(haystack);
  const cN = compact(needle);
  return cN.length > 0 && cH.includes(cN);
}

export function matchesTemplate(t: ChatTemplate, query: string): boolean {
  const q = query.trim();
  if (!q) return true;
  const haystack = [t.title, t.body, t.bodyZh ?? '', t.category].join('\n');
  return q.split(/\s+/).every((token) => fuzzyContains(haystack, token));
}

/**
 * 卡片标题。插件备份导入时 title = 中文翻译的前 40 字，
 * 长句会被截断；此时改用完整中文（bodyZh）做标题，英文正文照常显示。
 */
export function templateHeading(t: ChatTemplate): string {
  const zh = (t.bodyZh ?? '').replace(/\s+/g, ' ').trim();
  const title = t.title.replace(/\s+/g, ' ').trim();
  if (zh && (zh === title || zh.startsWith(title))) return zh;
  return t.title;
}

/** 是否还需要单独显示灰色中文对照（标题已是完整中文时不显示）。 */
export function showZhLine(t: ChatTemplate): boolean {
  const zh = (t.bodyZh ?? '').replace(/\s+/g, ' ').trim();
  const title = t.title.replace(/\s+/g, ' ').trim();
  if (!zh) return false;
  return !(zh === title || zh.startsWith(title));
}

/** 空分类统一显示为「未分组」，避免标签栏出现一个空白 chip。 */
export function categoryLabel(name: string): string {
  return (name ?? '').trim() || '未分组';
}

/**
 * 过滤话术。有搜索词时跨所有分类搜索（分类标签栏不参与过滤），
 * 没有搜索词时按选中的分类过滤（'all' = 全部）。
 */
export function filterTemplates(
  templates: ChatTemplate[],
  query: string,
  category: string,
): ChatTemplate[] {
  const q = query.trim();
  if (q) return templates.filter((t) => matchesTemplate(t, q));
  if (category === 'all') return templates;
  return templates.filter((t) => t.category === category);
}

/** 分类（插件里的标签分组）按首次出现顺序返回，附带条数。 */
export function templateCategories(templates: ChatTemplate[]): { name: string; count: number }[] {
  const order: string[] = [];
  const counts = new Map<string, number>();
  for (const t of templates) {
    if (!counts.has(t.category)) {
      order.push(t.category);
      counts.set(t.category, 0);
    }
    counts.set(t.category, (counts.get(t.category) ?? 0) + 1);
  }
  return order.map((name) => ({ name, count: counts.get(name) ?? 0 }));
}

/** 按分类分组（保持传入顺序：服务端已按 sort/title 排好）。 */
export function groupTemplates(templates: ChatTemplate[]): { name: string; items: ChatTemplate[] }[] {
  const order: string[] = [];
  const groups = new Map<string, ChatTemplate[]>();
  for (const t of templates) {
    if (!groups.has(t.category)) {
      order.push(t.category);
      groups.set(t.category, []);
    }
    groups.get(t.category)!.push(t);
  }
  return order.map((name) => ({ name, items: groups.get(name)! }));
}
