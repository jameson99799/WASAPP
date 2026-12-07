export interface CountryRegion {
  name: string;
  tz: string;
}

const COUNTRIES: Record<string, CountryRegion> = {
  '55': { name: '巴西', tz: 'America/Sao_Paulo' },
  '1': { name: '美国/加拿大', tz: 'America/New_York' },
  '52': { name: '墨西哥', tz: 'America/Mexico_City' },
  '54': { name: '阿根廷', tz: 'America/Argentina/Buenos_Aires' },
  '56': { name: '智利', tz: 'America/Santiago' },
  '57': { name: '哥伦比亚', tz: 'America/Bogota' },
  '51': { name: '秘鲁', tz: 'America/Lima' },
  '58': { name: '委内瑞拉', tz: 'America/Caracas' },
  '49': { name: '德国', tz: 'Europe/Berlin' },
  '62': { name: '印尼', tz: 'Asia/Jakarta' },
  '86': { name: '中国', tz: 'Asia/Shanghai' },
  '852': { name: '中国香港', tz: 'Asia/Hong_Kong' },
  '853': { name: '中国澳门', tz: 'Asia/Macau' },
  '886': { name: '中国台湾', tz: 'Asia/Taipei' },
  '44': { name: '英国', tz: 'Europe/London' },
  '91': { name: '印度', tz: 'Asia/Kolkata' },
  '234': { name: '尼日利亚', tz: 'Africa/Lagos' },
  '254': { name: '肯尼亚', tz: 'Africa/Nairobi' },
  '27': { name: '南非', tz: 'Africa/Johannesburg' },
  '20': { name: '埃及', tz: 'Africa/Cairo' },
  '212': { name: '摩洛哥', tz: 'Africa/Casablanca' },
  '971': { name: '阿联酋', tz: 'Asia/Dubai' },
  '966': { name: '沙特', tz: 'Asia/Riyadh' },
  '974': { name: '卡塔尔', tz: 'Asia/Qatar' },
  '965': { name: '科威特', tz: 'Asia/Kuwait' },
  '973': { name: '巴林', tz: 'Asia/Bahrain' },
  '968': { name: '阿曼', tz: 'Asia/Muscat' },
  '972': { name: '以色列', tz: 'Asia/Jerusalem' },
  '90': { name: '土耳其', tz: 'Europe/Istanbul' },
  '7': { name: '俄罗斯', tz: 'Europe/Moscow' },
  '380': { name: '乌克兰', tz: 'Europe/Kyiv' },
  '48': { name: '波兰', tz: 'Europe/Warsaw' },
  '31': { name: '荷兰', tz: 'Europe/Amsterdam' },
  '33': { name: '法国', tz: 'Europe/Paris' },
  '34': { name: '西班牙', tz: 'Europe/Madrid' },
  '39': { name: '意大利', tz: 'Europe/Rome' },
  '351': { name: '葡萄牙', tz: 'Europe/Lisbon' },
  '30': { name: '希腊', tz: 'Europe/Athens' },
  '46': { name: '瑞典', tz: 'Europe/Stockholm' },
  '47': { name: '挪威', tz: 'Europe/Oslo' },
  '45': { name: '丹麦', tz: 'Europe/Copenhagen' },
  '358': { name: '芬兰', tz: 'Europe/Helsinki' },
  '41': { name: '瑞士', tz: 'Europe/Zurich' },
  '43': { name: '奥地利', tz: 'Europe/Vienna' },
  '32': { name: '比利时', tz: 'Europe/Brussels' },
  '353': { name: '爱尔兰', tz: 'Europe/Dublin' },
  '420': { name: '捷克', tz: 'Europe/Prague' },
  '36': { name: '匈牙利', tz: 'Europe/Budapest' },
  '40': { name: '罗马尼亚', tz: 'Europe/Bucharest' },
  '81': { name: '日本', tz: 'Asia/Tokyo' },
  '82': { name: '韩国', tz: 'Asia/Seoul' },
  '84': { name: '越南', tz: 'Asia/Ho_Chi_Minh' },
  '66': { name: '泰国', tz: 'Asia/Bangkok' },
  '60': { name: '马来西亚', tz: 'Asia/Kuala_Lumpur' },
  '65': { name: '新加坡', tz: 'Asia/Singapore' },
  '63': { name: '菲律宾', tz: 'Asia/Manila' },
  '95': { name: '缅甸', tz: 'Asia/Yangon' },
  '855': { name: '柬埔寨', tz: 'Asia/Phnom_Penh' },
  '856': { name: '老挝', tz: 'Asia/Vientiane' },
  '880': { name: '孟加拉', tz: 'Asia/Dhaka' },
  '92': { name: '巴基斯坦', tz: 'Asia/Karachi' },
  '94': { name: '斯里兰卡', tz: 'Asia/Colombo' },
  '977': { name: '尼泊尔', tz: 'Asia/Kathmandu' },
  '98': { name: '伊朗', tz: 'Asia/Tehran' },
  '61': { name: '澳大利亚', tz: 'Australia/Sydney' },
  '64': { name: '新西兰', tz: 'Pacific/Auckland' },
};

export function regionOf(waId: string): CountryRegion | null {
  const digits = (waId || '').replace(/\D/g, '');
  if (!digits) return null;
  // Longest prefixes first so +1 vs +1xxx and +852 vs +86 resolve correctly.
  const prefixes = Object.keys(COUNTRIES).sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (digits.startsWith(prefix)) return COUNTRIES[prefix];
  }
  return null;
}

export function localTime(tz: string, withSeconds = false): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      ...(withSeconds ? { second: '2-digit' as const } : {}),
      hour12: false,
    }).format(new Date());
  } catch {
    return '';
  }
}

/** e.g. "巴西 09:23" — used next to contact names. */
export function countryClock(waId: string): { name: string; time: string } | null {
  const region = regionOf(waId);
  if (!region) return null;
  const time = localTime(region.tz);
  return time ? { name: region.name, time } : null;
}
