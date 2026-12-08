// Ported from the user's WhatsApp Web extension (countryTimezones).
// Slimmed: utcOffset/label were never read at runtime, and the
// country-name → code table is rebuilt from the names below in O(n).
export interface CountryRegion {
  name: string;
  tz: string;
}

export const COUNTRY_REGIONS: Record<string, CountryRegion> = {
  "1": { name: "美国", tz: "America/New_York" },
  "7": { name: "俄罗斯", tz: "Europe/Moscow" },
  "20": { name: "埃及", tz: "Africa/Cairo" },
  "27": { name: "南非", tz: "Africa/Johannesburg" },
  "30": { name: "希腊", tz: "Europe/Athens" },
  "31": { name: "荷兰", tz: "Europe/Amsterdam" },
  "32": { name: "比利时", tz: "Europe/Brussels" },
  "33": { name: "法国", tz: "Europe/Paris" },
  "34": { name: "西班牙", tz: "Europe/Madrid" },
  "36": { name: "匈牙利", tz: "Europe/Budapest" },
  "39": { name: "意大利", tz: "Europe/Rome" },
  "40": { name: "罗马尼亚", tz: "Europe/Bucharest" },
  "41": { name: "瑞士", tz: "Europe/Zurich" },
  "43": { name: "奥地利", tz: "Europe/Vienna" },
  "44": { name: "英国", tz: "Europe/London" },
  "45": { name: "丹麦", tz: "Europe/Copenhagen" },
  "46": { name: "瑞典", tz: "Europe/Stockholm" },
  "47": { name: "挪威", tz: "Europe/Oslo" },
  "48": { name: "波兰", tz: "Europe/Warsaw" },
  "49": { name: "德国", tz: "Europe/Berlin" },
  "51": { name: "秘鲁", tz: "America/Lima" },
  "52": { name: "墨西哥", tz: "America/Mexico_City" },
  "53": { name: "古巴", tz: "America/Havana" },
  "54": { name: "阿根廷", tz: "America/Argentina/Buenos_Aires" },
  "55": { name: "巴西", tz: "America/Sao_Paulo" },
  "56": { name: "智利", tz: "America/Santiago" },
  "57": { name: "哥伦比亚", tz: "America/Bogota" },
  "58": { name: "委内瑞拉", tz: "America/Caracas" },
  "60": { name: "马来西亚", tz: "Asia/Kuala_Lumpur" },
  "61": { name: "澳大利亚", tz: "Australia/Sydney" },
  "62": { name: "印度尼西亚", tz: "Asia/Jakarta" },
  "63": { name: "菲律宾", tz: "Asia/Manila" },
  "64": { name: "新西兰", tz: "Pacific/Auckland" },
  "65": { name: "新加坡", tz: "Asia/Singapore" },
  "66": { name: "泰国", tz: "Asia/Bangkok" },
  "76": { name: "哈萨克斯坦", tz: "Asia/Almaty" },
  "77": { name: "哈萨克斯坦", tz: "Asia/Almaty" },
  "81": { name: "日本", tz: "Asia/Tokyo" },
  "82": { name: "韩国", tz: "Asia/Seoul" },
  "84": { name: "越南", tz: "Asia/Ho_Chi_Minh" },
  "86": { name: "中国", tz: "Asia/Shanghai" },
  "90": { name: "土耳其", tz: "Europe/Istanbul" },
  "91": { name: "印度", tz: "Asia/Kolkata" },
  "92": { name: "巴基斯坦", tz: "Asia/Karachi" },
  "93": { name: "阿富汗", tz: "Asia/Kabul" },
  "94": { name: "斯里兰卡", tz: "Asia/Colombo" },
  "95": { name: "缅甸", tz: "Asia/Yangon" },
  "98": { name: "伊朗", tz: "Asia/Tehran" },
  "211": { name: "南苏丹", tz: "Africa/Juba" },
  "212": { name: "摩洛哥", tz: "Africa/Casablanca" },
  "213": { name: "阿尔及利亚", tz: "Africa/Algiers" },
  "216": { name: "突尼斯", tz: "Africa/Tunis" },
  "218": { name: "利比亚", tz: "Africa/Tripoli" },
  "220": { name: "冈比亚", tz: "Africa/Banjul" },
  "221": { name: "塞内加尔", tz: "Africa/Dakar" },
  "222": { name: "毛里塔尼亚", tz: "Africa/Nouakchott" },
  "223": { name: "马里", tz: "Africa/Bamako" },
  "224": { name: "几内亚", tz: "Africa/Conakry" },
  "225": { name: "科特迪瓦", tz: "Africa/Abidjan" },
  "226": { name: "布基纳法索", tz: "Africa/Ouagadougou" },
  "227": { name: "尼日尔", tz: "Africa/Niamey" },
  "228": { name: "多哥", tz: "Africa/Lome" },
  "229": { name: "贝宁", tz: "Africa/Porto-Novo" },
  "230": { name: "毛里求斯", tz: "Indian/Mauritius" },
  "231": { name: "利比里亚", tz: "Africa/Monrovia" },
  "232": { name: "塞拉利昂", tz: "Africa/Freetown" },
  "233": { name: "加纳", tz: "Africa/Accra" },
  "234": { name: "尼日利亚", tz: "Africa/Lagos" },
  "235": { name: "乍得", tz: "Africa/Ndjamena" },
  "236": { name: "中非共和国", tz: "Africa/Bangui" },
  "237": { name: "喀麦隆", tz: "Africa/Douala" },
  "238": { name: "佛得角", tz: "Atlantic/Cape_Verde" },
  "239": { name: "圣多美和普林西比", tz: "Africa/Sao_Tome" },
  "240": { name: "赤道几内亚", tz: "Africa/Malabo" },
  "241": { name: "加蓬", tz: "Africa/Libreville" },
  "242": { name: "刚果（布）", tz: "Africa/Brazzaville" },
  "243": { name: "刚果（金）", tz: "Africa/Kinshasa" },
  "244": { name: "安哥拉", tz: "Africa/Luanda" },
  "245": { name: "几内亚比绍", tz: "Africa/Bissau" },
  "246": { name: "英属印度洋领地", tz: "Indian/Chagos" },
  "247": { name: "阿森松岛", tz: "Atlantic/St_Helena" },
  "248": { name: "塞舌尔", tz: "Indian/Mahe" },
  "249": { name: "苏丹", tz: "Africa/Khartoum" },
  "250": { name: "卢旺达", tz: "Africa/Kigali" },
  "251": { name: "埃塞俄比亚", tz: "Africa/Addis_Ababa" },
  "252": { name: "索马里", tz: "Africa/Mogadishu" },
  "253": { name: "吉布提", tz: "Africa/Djibouti" },
  "254": { name: "肯尼亚", tz: "Africa/Nairobi" },
  "255": { name: "坦桑尼亚", tz: "Africa/Dar_es_Salaam" },
  "256": { name: "乌干达", tz: "Africa/Kampala" },
  "257": { name: "布隆迪", tz: "Africa/Bujumbura" },
  "258": { name: "莫桑比克", tz: "Africa/Maputo" },
  "260": { name: "赞比亚", tz: "Africa/Lusaka" },
  "261": { name: "马达加斯加", tz: "Indian/Antananarivo" },
  "262": { name: "留尼汪", tz: "Indian/Reunion" },
  "263": { name: "津巴布韦", tz: "Africa/Harare" },
  "264": { name: "纳米比亚", tz: "Africa/Windhoek" },
  "265": { name: "马拉维", tz: "Africa/Blantyre" },
  "266": { name: "莱索托", tz: "Africa/Maseru" },
  "267": { name: "博茨瓦纳", tz: "Africa/Gaborone" },
  "268": { name: "斯威士兰", tz: "Africa/Mbabane" },
  "269": { name: "科摩罗", tz: "Indian/Comoro" },
  "290": { name: "圣赫勒拿", tz: "Atlantic/St_Helena" },
  "291": { name: "厄立特里亚", tz: "Africa/Asmara" },
  "297": { name: "阿鲁巴", tz: "America/Aruba" },
  "298": { name: "法罗群岛", tz: "Atlantic/Faroe" },
  "299": { name: "格陵兰", tz: "America/Nuuk" },
  "350": { name: "直布罗陀", tz: "Europe/Gibraltar" },
  "351": { name: "葡萄牙", tz: "Europe/Lisbon" },
  "352": { name: "卢森堡", tz: "Europe/Luxembourg" },
  "353": { name: "爱尔兰", tz: "Europe/Dublin" },
  "354": { name: "冰岛", tz: "Atlantic/Reykjavik" },
  "355": { name: "阿尔巴尼亚", tz: "Europe/Tirane" },
  "356": { name: "马耳他", tz: "Europe/Malta" },
  "357": { name: "塞浦路斯", tz: "Asia/Nicosia" },
  "358": { name: "芬兰", tz: "Europe/Helsinki" },
  "359": { name: "保加利亚", tz: "Europe/Sofia" },
  "370": { name: "立陶宛", tz: "Europe/Vilnius" },
  "371": { name: "拉脱维亚", tz: "Europe/Riga" },
  "372": { name: "爱沙尼亚", tz: "Europe/Tallinn" },
  "373": { name: "摩尔多瓦", tz: "Europe/Chisinau" },
  "374": { name: "亚美尼亚", tz: "Asia/Yerevan" },
  "375": { name: "白俄罗斯", tz: "Europe/Minsk" },
  "376": { name: "安道尔", tz: "Europe/Andorra" },
  "377": { name: "摩纳哥", tz: "Europe/Monaco" },
  "378": { name: "圣马力诺", tz: "Europe/San_Marino" },
  "380": { name: "乌克兰", tz: "Europe/Kiev" },
  "381": { name: "塞尔维亚", tz: "Europe/Belgrade" },
  "382": { name: "黑山", tz: "Europe/Podgorica" },
  "383": { name: "科索沃", tz: "Europe/Belgrade" },
  "385": { name: "克罗地亚", tz: "Europe/Zagreb" },
  "386": { name: "斯洛文尼亚", tz: "Europe/Ljubljana" },
  "387": { name: "波黑", tz: "Europe/Sarajevo" },
  "389": { name: "北马其顿", tz: "Europe/Skopje" },
  "420": { name: "捷克", tz: "Europe/Prague" },
  "421": { name: "斯洛伐克", tz: "Europe/Bratislava" },
  "423": { name: "列支敦士登", tz: "Europe/Vaduz" },
  "500": { name: "福克兰群岛", tz: "Atlantic/Stanley" },
  "501": { name: "伯利兹", tz: "America/Belize" },
  "502": { name: "危地马拉", tz: "America/Guatemala" },
  "503": { name: "萨尔瓦多", tz: "America/El_Salvador" },
  "504": { name: "洪都拉斯", tz: "America/Tegucigalpa" },
  "505": { name: "尼加拉瓜", tz: "America/Managua" },
  "506": { name: "哥斯达黎加", tz: "America/Costa_Rica" },
  "507": { name: "巴拿马", tz: "America/Panama" },
  "508": { name: "圣皮埃尔和密克隆", tz: "America/Miquelon" },
  "509": { name: "海地", tz: "America/Port-au-Prince" },
  "590": { name: "瓜德罗普", tz: "America/Guadeloupe" },
  "591": { name: "玻利维亚", tz: "America/La_Paz" },
  "592": { name: "圭亚那", tz: "America/Guyana" },
  "593": { name: "厄瓜多尔", tz: "America/Guayaquil" },
  "594": { name: "法属圭亚那", tz: "America/Cayenne" },
  "595": { name: "巴拉圭", tz: "America/Asuncion" },
  "596": { name: "马提尼克", tz: "America/Martinique" },
  "597": { name: "苏里南", tz: "America/Paramaribo" },
  "598": { name: "乌拉圭", tz: "America/Montevideo" },
  "599": { name: "库拉索", tz: "America/Curacao" },
  "670": { name: "东帝汶", tz: "Asia/Dili" },
  "672": { name: "诺福克岛", tz: "Pacific/Norfolk" },
  "673": { name: "文莱", tz: "Asia/Brunei" },
  "674": { name: "瑙鲁", tz: "Pacific/Nauru" },
  "675": { name: "巴新", tz: "Pacific/Port_Moresby" },
  "676": { name: "汤加", tz: "Pacific/Tongatapu" },
  "677": { name: "所罗门群岛", tz: "Pacific/Guadalcanal" },
  "678": { name: "瓦努阿图", tz: "Pacific/Efate" },
  "679": { name: "斐济", tz: "Pacific/Fiji" },
  "680": { name: "帕劳", tz: "Pacific/Palau" },
  "681": { name: "瓦利斯和富图纳", tz: "Pacific/Wallis" },
  "682": { name: "库克群岛", tz: "Pacific/Rarotonga" },
  "683": { name: "纽埃", tz: "Pacific/Niue" },
  "685": { name: "萨摩亚", tz: "Pacific/Apia" },
  "686": { name: "基里巴斯", tz: "Pacific/Tarawa" },
  "687": { name: "新喀里多尼亚", tz: "Pacific/Noumea" },
  "688": { name: "图瓦卢", tz: "Pacific/Funafuti" },
  "689": { name: "法属波利尼西亚", tz: "Pacific/Tahiti" },
  "690": { name: "托克劳", tz: "Pacific/Fakaofo" },
  "691": { name: "密克罗尼西亚", tz: "Pacific/Pohnpei" },
  "692": { name: "马绍尔群岛", tz: "Pacific/Majuro" },
  "850": { name: "朝鲜", tz: "Asia/Pyongyang" },
  "852": { name: "香港", tz: "Asia/Hong_Kong" },
  "853": { name: "澳门", tz: "Asia/Macau" },
  "855": { name: "柬埔寨", tz: "Asia/Phnom_Penh" },
  "856": { name: "老挝", tz: "Asia/Vientiane" },
  "880": { name: "孟加拉", tz: "Asia/Dhaka" },
  "886": { name: "台湾", tz: "Asia/Taipei" },
  "960": { name: "马尔代夫", tz: "Indian/Maldives" },
  "961": { name: "黎巴嫩", tz: "Asia/Beirut" },
  "962": { name: "约旦", tz: "Asia/Amman" },
  "963": { name: "叙利亚", tz: "Asia/Damascus" },
  "964": { name: "伊拉克", tz: "Asia/Baghdad" },
  "965": { name: "科威特", tz: "Asia/Kuwait" },
  "966": { name: "沙特", tz: "Asia/Riyadh" },
  "967": { name: "也门", tz: "Asia/Aden" },
  "968": { name: "阿曼", tz: "Asia/Muscat" },
  "970": { name: "巴勒斯坦", tz: "Asia/Gaza" },
  "971": { name: "阿联酋", tz: "Asia/Dubai" },
  "972": { name: "以色列", tz: "Asia/Jerusalem" },
  "973": { name: "巴林", tz: "Asia/Bahrain" },
  "974": { name: "卡塔尔", tz: "Asia/Qatar" },
  "975": { name: "不丹", tz: "Asia/Thimphu" },
  "976": { name: "蒙古", tz: "Asia/Ulaanbaatar" },
  "977": { name: "尼泊尔", tz: "Asia/Kathmandu" },
  "992": { name: "塔吉克", tz: "Asia/Dushanbe" },
  "993": { name: "土库曼", tz: "Asia/Ashgabat" },
  "994": { name: "阿塞拜疆", tz: "Asia/Baku" },
  "995": { name: "格鲁吉亚", tz: "Asia/Tbilisi" },
  "996": { name: "吉尔吉斯", tz: "Asia/Bishkek" },
  "998": { name: "乌兹别克", tz: "Asia/Tashkent" },
  "1242": { name: "巴哈马", tz: "America/Nassau" },
  "1246": { name: "巴巴多斯", tz: "America/Barbados" },
  "1264": { name: "安圭拉", tz: "America/Anguilla" },
  "1268": { name: "安提瓜和巴布达", tz: "America/Antigua" },
  "1284": { name: "英属维尔京群岛", tz: "America/Tortola" },
  "1340": { name: "美属维尔京群岛", tz: "America/St_Thomas" },
  "1345": { name: "开曼群岛", tz: "America/Cayman" },
  "1441": { name: "百慕大", tz: "Atlantic/Bermuda" },
  "1473": { name: "格林纳达", tz: "America/Grenada" },
  "1649": { name: "特克斯和凯科斯群岛", tz: "America/Grand_Turk" },
  "1658": { name: "牙买加", tz: "America/Jamaica" },
  "1664": { name: "蒙特塞拉特", tz: "America/Montserrat" },
  "1670": { name: "北马里亚纳群岛", tz: "Pacific/Saipan" },
  "1671": { name: "关岛", tz: "Pacific/Guam" },
  "1684": { name: "美属萨摩亚", tz: "Pacific/Pago_Pago" },
  "1721": { name: "荷属圣马丁", tz: "America/Lower_Princes" },
  "1758": { name: "圣卢西亚", tz: "America/St_Lucia" },
  "1767": { name: "多米尼克", tz: "America/Dominica" },
  "1784": { name: "圣文森特和格林纳丁斯", tz: "America/St_Vincent" },
  "1787": { name: "波多黎各", tz: "America/Puerto_Rico" },
  "1809": { name: "多米尼加", tz: "America/Santo_Domingo" },
  "1829": { name: "多米尼加", tz: "America/Santo_Domingo" },
  "1849": { name: "多米尼加", tz: "America/Santo_Domingo" },
  "1868": { name: "特立尼达和多巴哥", tz: "America/Port_of_Spain" },
  "1869": { name: "圣基茨和尼维斯", tz: "America/St_Kitts" },
  "1876": { name: "牙买加", tz: "America/Jamaica" },
  "1939": { name: "波多黎各", tz: "America/Puerto_Rico" },
};

// Longest-prefix match, precomputed once instead of sorting on every call.
const SORTED_PREFIXES = Object.keys(COUNTRY_REGIONS).sort((a, b) => b.length - a.length);

const NAME_TO_CODE: Record<string, string> = {};
for (const [code, region] of Object.entries(COUNTRY_REGIONS)) {
  if (region.name) NAME_TO_CODE[region.name] = code;
}
const SORTED_NAMES = Object.keys(NAME_TO_CODE).sort((a, b) => b.length - a.length);

export function regionOf(waId: string): CountryRegion | null {
  const digits = String(waId || '').replace(/\D/g, '');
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
    if (/[\u4e00-\u9fff]/.test(key)) {
      if (text.includes(key)) return COUNTRY_REGIONS[NAME_TO_CODE[key]] ?? null;
    } else {
      try {
        if (new RegExp('\\b' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(text)) {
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
  const key = `${tz}|${withSeconds ? 1 : 0}`;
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
