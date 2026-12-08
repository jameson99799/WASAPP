// One-shot transform: shrink timezone.ts by dropping dead fields and the
// redundant reverse-lookup table (reconstructed at runtime instead).
import fs from 'node:fs';

const src = fs.readFileSync('src/timezone.ts', 'utf8');
const entries = [...src.matchAll(/"(\d+)":\s*\{\s*"name":\s*"([^"]+)",\s*"tz":\s*"([^"]+)"/g)];
if (entries.length < 100) {
  console.error(`parse failed: only ${entries.length} entries found`);
  process.exit(1);
}
const lines = entries.map((m) => `  "${m[1]}": { name: "${m[2]}", tz: "${m[3]}" },`);
const out = `// Ported from the user's WhatsApp Web extension (countryTimezones).
// Slimmed: utcOffset/label were never read at runtime, and the
// country-name → code table is rebuilt from the names below in O(n).
export interface CountryRegion {
  name: string;
  tz: string;
}

export const COUNTRY_REGIONS: Record<string, CountryRegion> = {
${lines.join('\n')}
};

// Longest-prefix match, precomputed once instead of sorting on every call.
const SORTED_PREFIXES = Object.keys(COUNTRY_REGIONS).sort((a, b) => b.length - a.length);

const NAME_TO_CODE: Record<string, string> = {};
for (const [code, region] of Object.entries(COUNTRY_REGIONS)) {
  if (region.name) NAME_TO_CODE[region.name] = code;
}
const SORTED_NAMES = Object.keys(NAME_TO_CODE).sort((a, b) => b.length - a.length);

export function regionOf(waId: string): CountryRegion | null {
  const digits = String(waId || '').replace(/\\D/g, '');
  if (!digits) return null;
  for (const prefix of SORTED_PREFIXES) {
    const region = COUNTRY_REGIONS[prefix];
    if (digits.startsWith(prefix)) return region ?? null;
  }
  return null;
}

/** Country from a contact name, like the extension's name fallback. */
export function regionOfName(name: string): CountryRegion | null {
  const text = String(name || '');
  if (!text) return null;
  for (const key of SORTED_NAMES) {
    if (key.length < 2) continue;
    if (/[\\u4e00-\\u9fff]/.test(key)) {
      if (text.includes(key)) return COUNTRY_REGIONS[NAME_TO_CODE[key]] ?? null;
    } else {
      try {
        if (new RegExp('\\\\b' + key.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&') + '\\\\b', 'i').test(text)) {
          return COUNTRY_REGIONS[NAME_TO_CODE[key]] ?? null;
        }
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

// One Intl.DateTimeFormat per timezone, reused across calls (construction is expensive).
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string, withSeconds: boolean): Intl.DateTimeFormat {
  const key = \`\${tz}|\${withSeconds ? 1 : 0}\`;
  let fmt = formatters.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      ...(withSeconds ? { second: '2-digit' } : {}),
      hour12: false,
    });
    formatters.set(key, fmt);
  }
  return fmt;
}

export function localTime(tz: string, withSeconds = false): string {
  try {
    return formatter(tz, withSeconds).format(new Date());
  } catch {
    return '';
  }
}

/** e.g. "巴西 09:23" — used next to contact names. */
export function countryClock(waId: string, contactName = ''): { name: string; time: string } | null {
  const region = regionOf(waId) ?? regionOfName(contactName);
  if (!region) return null;
  const time = localTime(region.tz);
  return time ? { name: region.name, time } : null;
}
`;
fs.writeFileSync('src/timezone.ts', out);
console.log(`entries: ${entries.length}, bytes before: ${src.length}, after: ${out.length}`);
