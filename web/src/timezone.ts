// Ported from the user's WhatsApp Web extension (countryTimezones + countryNameToCode).
export interface CountryRegion {
  name: string;
  tz: string;
  utcOffset: string;
  label: string;
}

export const COUNTRY_REGIONS: Record<string, CountryRegion> = {
  "1": {
    "name": "美国",
    "tz": "America/New_York",
    "utcOffset": "-05:00",
    "label": "东部时间 (EST)"
  },
  "7": {
    "name": "俄罗斯",
    "tz": "Europe/Moscow",
    "utcOffset": "+03:00",
    "label": "莫斯科时间 (MSK)"
  },
  "20": {
    "name": "埃及",
    "tz": "Africa/Cairo",
    "utcOffset": "+02:00",
    "label": "埃及时间 (EET)"
  },
  "27": {
    "name": "南非",
    "tz": "Africa/Johannesburg",
    "utcOffset": "+02:00",
    "label": "南非时间 (SAST)"
  },
  "30": {
    "name": "希腊",
    "tz": "Europe/Athens",
    "utcOffset": "+02:00",
    "label": "东欧时间 (EET)"
  },
  "31": {
    "name": "荷兰",
    "tz": "Europe/Amsterdam",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "32": {
    "name": "比利时",
    "tz": "Europe/Brussels",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "33": {
    "name": "法国",
    "tz": "Europe/Paris",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "34": {
    "name": "西班牙",
    "tz": "Europe/Madrid",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "36": {
    "name": "匈牙利",
    "tz": "Europe/Budapest",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "39": {
    "name": "意大利",
    "tz": "Europe/Rome",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "40": {
    "name": "罗马尼亚",
    "tz": "Europe/Bucharest",
    "utcOffset": "+02:00",
    "label": "东欧时间 (EET)"
  },
  "41": {
    "name": "瑞士",
    "tz": "Europe/Zurich",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "43": {
    "name": "奥地利",
    "tz": "Europe/Vienna",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "44": {
    "name": "英国",
    "tz": "Europe/London",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "45": {
    "name": "丹麦",
    "tz": "Europe/Copenhagen",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "46": {
    "name": "瑞典",
    "tz": "Europe/Stockholm",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "47": {
    "name": "挪威",
    "tz": "Europe/Oslo",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "48": {
    "name": "波兰",
    "tz": "Europe/Warsaw",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "49": {
    "name": "德国",
    "tz": "Europe/Berlin",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "51": {
    "name": "秘鲁",
    "tz": "America/Lima",
    "utcOffset": "-05:00",
    "label": "秘鲁时间 (PET)"
  },
  "52": {
    "name": "墨西哥",
    "tz": "America/Mexico_City",
    "utcOffset": "-06:00",
    "label": "中部时间 (CST)"
  },
  "53": {
    "name": "古巴",
    "tz": "America/Havana",
    "utcOffset": "-05:00",
    "label": "古巴时间 (CST)"
  },
  "54": {
    "name": "阿根廷",
    "tz": "America/Argentina/Buenos_Aires",
    "utcOffset": "-03:00",
    "label": "阿根廷时间 (ART)"
  },
  "55": {
    "name": "巴西",
    "tz": "America/Sao_Paulo",
    "utcOffset": "-03:00",
    "label": "巴西时间 (BRT)"
  },
  "56": {
    "name": "智利",
    "tz": "America/Santiago",
    "utcOffset": "-03:00",
    "label": "智利时间 (CLT)"
  },
  "57": {
    "name": "哥伦比亚",
    "tz": "America/Bogota",
    "utcOffset": "-05:00",
    "label": "哥伦比亚时间 (COT)"
  },
  "58": {
    "name": "委内瑞拉",
    "tz": "America/Caracas",
    "utcOffset": "-04:00",
    "label": "委内瑞拉时间 (VET)"
  },
  "60": {
    "name": "马来西亚",
    "tz": "Asia/Kuala_Lumpur",
    "utcOffset": "+08:00",
    "label": "马来西亚时间 (MYT)"
  },
  "61": {
    "name": "澳大利亚",
    "tz": "Australia/Sydney",
    "utcOffset": "+10:00",
    "label": "澳东时间 (AEST)"
  },
  "62": {
    "name": "印度尼西亚",
    "tz": "Asia/Jakarta",
    "utcOffset": "+07:00",
    "label": "印尼时间 (WIB)"
  },
  "63": {
    "name": "菲律宾",
    "tz": "Asia/Manila",
    "utcOffset": "+08:00",
    "label": "菲律宾时间 (PST)"
  },
  "64": {
    "name": "新西兰",
    "tz": "Pacific/Auckland",
    "utcOffset": "+12:00",
    "label": "新西兰时间 (NZST)"
  },
  "65": {
    "name": "新加坡",
    "tz": "Asia/Singapore",
    "utcOffset": "+08:00",
    "label": "新加坡时间 (SGT)"
  },
  "66": {
    "name": "泰国",
    "tz": "Asia/Bangkok",
    "utcOffset": "+07:00",
    "label": "泰国时间 (ICT)"
  },
  "76": {
    "name": "哈萨克斯坦",
    "tz": "Asia/Almaty",
    "utcOffset": "+05:00",
    "label": "哈萨克斯坦时间 (ALMT)"
  },
  "77": {
    "name": "哈萨克斯坦",
    "tz": "Asia/Almaty",
    "utcOffset": "+05:00",
    "label": "哈萨克斯坦时间 (ALMT)"
  },
  "81": {
    "name": "日本",
    "tz": "Asia/Tokyo",
    "utcOffset": "+09:00",
    "label": "日本标准时间 (JST)"
  },
  "82": {
    "name": "韩国",
    "tz": "Asia/Seoul",
    "utcOffset": "+09:00",
    "label": "韩国标准时间 (KST)"
  },
  "84": {
    "name": "越南",
    "tz": "Asia/Ho_Chi_Minh",
    "utcOffset": "+07:00",
    "label": "越南时间 (ICT)"
  },
  "86": {
    "name": "中国",
    "tz": "Asia/Shanghai",
    "utcOffset": "+08:00",
    "label": "北京时间 (CST)"
  },
  "90": {
    "name": "土耳其",
    "tz": "Europe/Istanbul",
    "utcOffset": "+03:00",
    "label": "土耳其时间 (TRT)"
  },
  "91": {
    "name": "印度",
    "tz": "Asia/Kolkata",
    "utcOffset": "+05:30",
    "label": "印度标准时间 (IST)"
  },
  "92": {
    "name": "巴基斯坦",
    "tz": "Asia/Karachi",
    "utcOffset": "+05:00",
    "label": "巴基斯坦时间 (PKT)"
  },
  "93": {
    "name": "阿富汗",
    "tz": "Asia/Kabul",
    "utcOffset": "+04:30",
    "label": "阿富汗时间 (AFT)"
  },
  "94": {
    "name": "斯里兰卡",
    "tz": "Asia/Colombo",
    "utcOffset": "+05:30",
    "label": "斯里兰卡时间 (SLST)"
  },
  "95": {
    "name": "缅甸",
    "tz": "Asia/Yangon",
    "utcOffset": "+06:30",
    "label": "缅甸时间 (MMT)"
  },
  "98": {
    "name": "伊朗",
    "tz": "Asia/Tehran",
    "utcOffset": "+03:30",
    "label": "伊朗时间 (IRST)"
  },
  "211": {
    "name": "南苏丹",
    "tz": "Africa/Juba",
    "utcOffset": "+02:00",
    "label": "中非时间 (CAT)"
  },
  "212": {
    "name": "摩洛哥",
    "tz": "Africa/Casablanca",
    "utcOffset": "+01:00",
    "label": "摩洛哥时间 (WEST)"
  },
  "213": {
    "name": "阿尔及利亚",
    "tz": "Africa/Algiers",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "216": {
    "name": "突尼斯",
    "tz": "Africa/Tunis",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "218": {
    "name": "利比亚",
    "tz": "Africa/Tripoli",
    "utcOffset": "+02:00",
    "label": "东欧时间 (EET)"
  },
  "220": {
    "name": "冈比亚",
    "tz": "Africa/Banjul",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "221": {
    "name": "塞内加尔",
    "tz": "Africa/Dakar",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "222": {
    "name": "毛里塔尼亚",
    "tz": "Africa/Nouakchott",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "223": {
    "name": "马里",
    "tz": "Africa/Bamako",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "224": {
    "name": "几内亚",
    "tz": "Africa/Conakry",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "225": {
    "name": "科特迪瓦",
    "tz": "Africa/Abidjan",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "226": {
    "name": "布基纳法索",
    "tz": "Africa/Ouagadougou",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "227": {
    "name": "尼日尔",
    "tz": "Africa/Niamey",
    "utcOffset": "+01:00",
    "label": "中非西部时间 (WAT)"
  },
  "228": {
    "name": "多哥",
    "tz": "Africa/Lome",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "229": {
    "name": "贝宁",
    "tz": "Africa/Porto-Novo",
    "utcOffset": "+01:00",
    "label": "中非西部时间 (WAT)"
  },
  "230": {
    "name": "毛里求斯",
    "tz": "Indian/Mauritius",
    "utcOffset": "+04:00",
    "label": "毛里求斯时间 (MUT)"
  },
  "231": {
    "name": "利比里亚",
    "tz": "Africa/Monrovia",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "232": {
    "name": "塞拉利昂",
    "tz": "Africa/Freetown",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "233": {
    "name": "加纳",
    "tz": "Africa/Accra",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "234": {
    "name": "尼日利亚",
    "tz": "Africa/Lagos",
    "utcOffset": "+01:00",
    "label": "西非时间 (WAT)"
  },
  "235": {
    "name": "乍得",
    "tz": "Africa/Ndjamena",
    "utcOffset": "+01:00",
    "label": "中非西部时间 (WAT)"
  },
  "236": {
    "name": "中非共和国",
    "tz": "Africa/Bangui",
    "utcOffset": "+01:00",
    "label": "中非西部时间 (WAT)"
  },
  "237": {
    "name": "喀麦隆",
    "tz": "Africa/Douala",
    "utcOffset": "+01:00",
    "label": "中非西部时间 (WAT)"
  },
  "238": {
    "name": "佛得角",
    "tz": "Atlantic/Cape_Verde",
    "utcOffset": "-01:00",
    "label": "佛得角时间 (CVT)"
  },
  "239": {
    "name": "圣多美和普林西比",
    "tz": "Africa/Sao_Tome",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "240": {
    "name": "赤道几内亚",
    "tz": "Africa/Malabo",
    "utcOffset": "+01:00",
    "label": "中非西部时间 (WAT)"
  },
  "241": {
    "name": "加蓬",
    "tz": "Africa/Libreville",
    "utcOffset": "+01:00",
    "label": "中非西部时间 (WAT)"
  },
  "242": {
    "name": "刚果（布）",
    "tz": "Africa/Brazzaville",
    "utcOffset": "+01:00",
    "label": "中非西部时间 (WAT)"
  },
  "243": {
    "name": "刚果（金）",
    "tz": "Africa/Kinshasa",
    "utcOffset": "+01:00",
    "label": "中非西部时间 (WAT)"
  },
  "244": {
    "name": "安哥拉",
    "tz": "Africa/Luanda",
    "utcOffset": "+01:00",
    "label": "中非西部时间 (WAT)"
  },
  "245": {
    "name": "几内亚比绍",
    "tz": "Africa/Bissau",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "246": {
    "name": "英属印度洋领地",
    "tz": "Indian/Chagos",
    "utcOffset": "+06:00",
    "label": "印度洋时间 (IOT)"
  },
  "247": {
    "name": "阿森松岛",
    "tz": "Atlantic/St_Helena",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "248": {
    "name": "塞舌尔",
    "tz": "Indian/Mahe",
    "utcOffset": "+04:00",
    "label": "塞舌尔时间 (SCT)"
  },
  "249": {
    "name": "苏丹",
    "tz": "Africa/Khartoum",
    "utcOffset": "+02:00",
    "label": "中非时间 (CAT)"
  },
  "250": {
    "name": "卢旺达",
    "tz": "Africa/Kigali",
    "utcOffset": "+02:00",
    "label": "中非时间 (CAT)"
  },
  "251": {
    "name": "埃塞俄比亚",
    "tz": "Africa/Addis_Ababa",
    "utcOffset": "+03:00",
    "label": "东非时间 (EAT)"
  },
  "252": {
    "name": "索马里",
    "tz": "Africa/Mogadishu",
    "utcOffset": "+03:00",
    "label": "东非时间 (EAT)"
  },
  "253": {
    "name": "吉布提",
    "tz": "Africa/Djibouti",
    "utcOffset": "+03:00",
    "label": "东非时间 (EAT)"
  },
  "254": {
    "name": "肯尼亚",
    "tz": "Africa/Nairobi",
    "utcOffset": "+03:00",
    "label": "东非时间 (EAT)"
  },
  "255": {
    "name": "坦桑尼亚",
    "tz": "Africa/Dar_es_Salaam",
    "utcOffset": "+03:00",
    "label": "东非时间 (EAT)"
  },
  "256": {
    "name": "乌干达",
    "tz": "Africa/Kampala",
    "utcOffset": "+03:00",
    "label": "东非时间 (EAT)"
  },
  "257": {
    "name": "布隆迪",
    "tz": "Africa/Bujumbura",
    "utcOffset": "+02:00",
    "label": "中非时间 (CAT)"
  },
  "258": {
    "name": "莫桑比克",
    "tz": "Africa/Maputo",
    "utcOffset": "+02:00",
    "label": "中非时间 (CAT)"
  },
  "260": {
    "name": "赞比亚",
    "tz": "Africa/Lusaka",
    "utcOffset": "+02:00",
    "label": "中非时间 (CAT)"
  },
  "261": {
    "name": "马达加斯加",
    "tz": "Indian/Antananarivo",
    "utcOffset": "+03:00",
    "label": "东非时间 (EAT)"
  },
  "262": {
    "name": "留尼汪",
    "tz": "Indian/Reunion",
    "utcOffset": "+04:00",
    "label": "留尼汪时间 (RET)"
  },
  "263": {
    "name": "津巴布韦",
    "tz": "Africa/Harare",
    "utcOffset": "+02:00",
    "label": "中非时间 (CAT)"
  },
  "264": {
    "name": "纳米比亚",
    "tz": "Africa/Windhoek",
    "utcOffset": "+02:00",
    "label": "中非时间 (CAT)"
  },
  "265": {
    "name": "马拉维",
    "tz": "Africa/Blantyre",
    "utcOffset": "+02:00",
    "label": "中非时间 (CAT)"
  },
  "266": {
    "name": "莱索托",
    "tz": "Africa/Maseru",
    "utcOffset": "+02:00",
    "label": "南非时间 (SAST)"
  },
  "267": {
    "name": "博茨瓦纳",
    "tz": "Africa/Gaborone",
    "utcOffset": "+02:00",
    "label": "中非时间 (CAT)"
  },
  "268": {
    "name": "斯威士兰",
    "tz": "Africa/Mbabane",
    "utcOffset": "+02:00",
    "label": "南非时间 (SAST)"
  },
  "269": {
    "name": "科摩罗",
    "tz": "Indian/Comoro",
    "utcOffset": "+03:00",
    "label": "东非时间 (EAT)"
  },
  "290": {
    "name": "圣赫勒拿",
    "tz": "Atlantic/St_Helena",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "291": {
    "name": "厄立特里亚",
    "tz": "Africa/Asmara",
    "utcOffset": "+03:00",
    "label": "东非时间 (EAT)"
  },
  "297": {
    "name": "阿鲁巴",
    "tz": "America/Aruba",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "298": {
    "name": "法罗群岛",
    "tz": "Atlantic/Faroe",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "299": {
    "name": "格陵兰",
    "tz": "America/Nuuk",
    "utcOffset": "-02:00",
    "label": "格陵兰时间 (WGT)"
  },
  "350": {
    "name": "直布罗陀",
    "tz": "Europe/Gibraltar",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "351": {
    "name": "葡萄牙",
    "tz": "Europe/Lisbon",
    "utcOffset": "+00:00",
    "label": "西欧时间 (WET)"
  },
  "352": {
    "name": "卢森堡",
    "tz": "Europe/Luxembourg",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "353": {
    "name": "爱尔兰",
    "tz": "Europe/Dublin",
    "utcOffset": "+00:00",
    "label": "爱尔兰时间 (GMT)"
  },
  "354": {
    "name": "冰岛",
    "tz": "Atlantic/Reykjavik",
    "utcOffset": "+00:00",
    "label": "格林威治时间 (GMT)"
  },
  "355": {
    "name": "阿尔巴尼亚",
    "tz": "Europe/Tirane",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "356": {
    "name": "马耳他",
    "tz": "Europe/Malta",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "357": {
    "name": "塞浦路斯",
    "tz": "Asia/Nicosia",
    "utcOffset": "+02:00",
    "label": "东欧时间 (EET)"
  },
  "358": {
    "name": "芬兰",
    "tz": "Europe/Helsinki",
    "utcOffset": "+02:00",
    "label": "东欧时间 (EET)"
  },
  "359": {
    "name": "保加利亚",
    "tz": "Europe/Sofia",
    "utcOffset": "+02:00",
    "label": "东欧时间 (EET)"
  },
  "370": {
    "name": "立陶宛",
    "tz": "Europe/Vilnius",
    "utcOffset": "+02:00",
    "label": "东欧时间 (EET)"
  },
  "371": {
    "name": "拉脱维亚",
    "tz": "Europe/Riga",
    "utcOffset": "+02:00",
    "label": "东欧时间 (EET)"
  },
  "372": {
    "name": "爱沙尼亚",
    "tz": "Europe/Tallinn",
    "utcOffset": "+02:00",
    "label": "东欧时间 (EET)"
  },
  "373": {
    "name": "摩尔多瓦",
    "tz": "Europe/Chisinau",
    "utcOffset": "+02:00",
    "label": "东欧时间 (EET)"
  },
  "374": {
    "name": "亚美尼亚",
    "tz": "Asia/Yerevan",
    "utcOffset": "+04:00",
    "label": "亚美尼亚时间 (AMT)"
  },
  "375": {
    "name": "白俄罗斯",
    "tz": "Europe/Minsk",
    "utcOffset": "+03:00",
    "label": "莫斯科时间 (MSK)"
  },
  "376": {
    "name": "安道尔",
    "tz": "Europe/Andorra",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "377": {
    "name": "摩纳哥",
    "tz": "Europe/Monaco",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "378": {
    "name": "圣马力诺",
    "tz": "Europe/San_Marino",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "380": {
    "name": "乌克兰",
    "tz": "Europe/Kiev",
    "utcOffset": "+02:00",
    "label": "东欧时间 (EET)"
  },
  "381": {
    "name": "塞尔维亚",
    "tz": "Europe/Belgrade",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "382": {
    "name": "黑山",
    "tz": "Europe/Podgorica",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "383": {
    "name": "科索沃",
    "tz": "Europe/Belgrade",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "385": {
    "name": "克罗地亚",
    "tz": "Europe/Zagreb",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "386": {
    "name": "斯洛文尼亚",
    "tz": "Europe/Ljubljana",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "387": {
    "name": "波黑",
    "tz": "Europe/Sarajevo",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "389": {
    "name": "北马其顿",
    "tz": "Europe/Skopje",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "420": {
    "name": "捷克",
    "tz": "Europe/Prague",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "421": {
    "name": "斯洛伐克",
    "tz": "Europe/Bratislava",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "423": {
    "name": "列支敦士登",
    "tz": "Europe/Vaduz",
    "utcOffset": "+01:00",
    "label": "中欧时间 (CET)"
  },
  "500": {
    "name": "福克兰群岛",
    "tz": "Atlantic/Stanley",
    "utcOffset": "-03:00",
    "label": "福克兰群岛时间 (FKT)"
  },
  "501": {
    "name": "伯利兹",
    "tz": "America/Belize",
    "utcOffset": "-06:00",
    "label": "伯利兹时间 (CST)"
  },
  "502": {
    "name": "危地马拉",
    "tz": "America/Guatemala",
    "utcOffset": "-06:00",
    "label": "危地马拉时间 (CST)"
  },
  "503": {
    "name": "萨尔瓦多",
    "tz": "America/El_Salvador",
    "utcOffset": "-06:00",
    "label": "萨尔瓦多时间 (CST)"
  },
  "504": {
    "name": "洪都拉斯",
    "tz": "America/Tegucigalpa",
    "utcOffset": "-06:00",
    "label": "洪都拉斯时间 (CST)"
  },
  "505": {
    "name": "尼加拉瓜",
    "tz": "America/Managua",
    "utcOffset": "-06:00",
    "label": "尼加拉瓜时间 (CST)"
  },
  "506": {
    "name": "哥斯达黎加",
    "tz": "America/Costa_Rica",
    "utcOffset": "-06:00",
    "label": "哥斯达黎加时间 (CST)"
  },
  "507": {
    "name": "巴拿马",
    "tz": "America/Panama",
    "utcOffset": "-05:00",
    "label": "巴拿马时间 (EST)"
  },
  "508": {
    "name": "圣皮埃尔和密克隆",
    "tz": "America/Miquelon",
    "utcOffset": "-03:00",
    "label": "圣皮埃尔时间 (PMST)"
  },
  "509": {
    "name": "海地",
    "tz": "America/Port-au-Prince",
    "utcOffset": "-05:00",
    "label": "海地时间 (EST)"
  },
  "590": {
    "name": "瓜德罗普",
    "tz": "America/Guadeloupe",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "591": {
    "name": "玻利维亚",
    "tz": "America/La_Paz",
    "utcOffset": "-04:00",
    "label": "玻利维亚时间 (BOT)"
  },
  "592": {
    "name": "圭亚那",
    "tz": "America/Guyana",
    "utcOffset": "-04:00",
    "label": "圭亚那时间 (GYT)"
  },
  "593": {
    "name": "厄瓜多尔",
    "tz": "America/Guayaquil",
    "utcOffset": "-05:00",
    "label": "厄瓜多尔时间 (ECT)"
  },
  "594": {
    "name": "法属圭亚那",
    "tz": "America/Cayenne",
    "utcOffset": "-03:00",
    "label": "法属圭亚那时间 (GFT)"
  },
  "595": {
    "name": "巴拉圭",
    "tz": "America/Asuncion",
    "utcOffset": "-03:00",
    "label": "巴拉圭时间 (PYT)"
  },
  "596": {
    "name": "马提尼克",
    "tz": "America/Martinique",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "597": {
    "name": "苏里南",
    "tz": "America/Paramaribo",
    "utcOffset": "-03:00",
    "label": "苏里南时间 (SRT)"
  },
  "598": {
    "name": "乌拉圭",
    "tz": "America/Montevideo",
    "utcOffset": "-03:00",
    "label": "乌拉圭时间 (UYT)"
  },
  "599": {
    "name": "库拉索",
    "tz": "America/Curacao",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "670": {
    "name": "东帝汶",
    "tz": "Asia/Dili",
    "utcOffset": "+09:00",
    "label": "东帝汶时间 (TLT)"
  },
  "672": {
    "name": "诺福克岛",
    "tz": "Pacific/Norfolk",
    "utcOffset": "+11:00",
    "label": "诺福克时间 (NFT)"
  },
  "673": {
    "name": "文莱",
    "tz": "Asia/Brunei",
    "utcOffset": "+08:00",
    "label": "文莱时间 (BNT)"
  },
  "674": {
    "name": "瑙鲁",
    "tz": "Pacific/Nauru",
    "utcOffset": "+12:00",
    "label": "瑙鲁时间 (NRT)"
  },
  "675": {
    "name": "巴新",
    "tz": "Pacific/Port_Moresby",
    "utcOffset": "+10:00",
    "label": "巴新时间 (PGT)"
  },
  "676": {
    "name": "汤加",
    "tz": "Pacific/Tongatapu",
    "utcOffset": "+13:00",
    "label": "汤加时间 (TOT)"
  },
  "677": {
    "name": "所罗门群岛",
    "tz": "Pacific/Guadalcanal",
    "utcOffset": "+11:00",
    "label": "所罗门群岛时间 (SBT)"
  },
  "678": {
    "name": "瓦努阿图",
    "tz": "Pacific/Efate",
    "utcOffset": "+11:00",
    "label": "瓦努阿图时间 (VUT)"
  },
  "679": {
    "name": "斐济",
    "tz": "Pacific/Fiji",
    "utcOffset": "+12:00",
    "label": "斐济时间 (FJT)"
  },
  "680": {
    "name": "帕劳",
    "tz": "Pacific/Palau",
    "utcOffset": "+09:00",
    "label": "帕劳时间 (PWT)"
  },
  "681": {
    "name": "瓦利斯和富图纳",
    "tz": "Pacific/Wallis",
    "utcOffset": "+12:00",
    "label": "瓦利斯时间 (WFT)"
  },
  "682": {
    "name": "库克群岛",
    "tz": "Pacific/Rarotonga",
    "utcOffset": "-10:00",
    "label": "库克群岛时间 (CKT)"
  },
  "683": {
    "name": "纽埃",
    "tz": "Pacific/Niue",
    "utcOffset": "-11:00",
    "label": "纽埃时间 (NUT)"
  },
  "685": {
    "name": "萨摩亚",
    "tz": "Pacific/Apia",
    "utcOffset": "+13:00",
    "label": "萨摩亚时间 (WSST)"
  },
  "686": {
    "name": "基里巴斯",
    "tz": "Pacific/Tarawa",
    "utcOffset": "+12:00",
    "label": "基里巴斯时间 (GILT)"
  },
  "687": {
    "name": "新喀里多尼亚",
    "tz": "Pacific/Noumea",
    "utcOffset": "+11:00",
    "label": "新喀里多尼亚时间 (NCT)"
  },
  "688": {
    "name": "图瓦卢",
    "tz": "Pacific/Funafuti",
    "utcOffset": "+12:00",
    "label": "图瓦卢时间 (TVT)"
  },
  "689": {
    "name": "法属波利尼西亚",
    "tz": "Pacific/Tahiti",
    "utcOffset": "-10:00",
    "label": "塔希提时间 (TAHT)"
  },
  "690": {
    "name": "托克劳",
    "tz": "Pacific/Fakaofo",
    "utcOffset": "+13:00",
    "label": "托克劳时间 (TKT)"
  },
  "691": {
    "name": "密克罗尼西亚",
    "tz": "Pacific/Pohnpei",
    "utcOffset": "+11:00",
    "label": "波纳佩时间 (PONT)"
  },
  "692": {
    "name": "马绍尔群岛",
    "tz": "Pacific/Majuro",
    "utcOffset": "+12:00",
    "label": "马绍尔时间 (MHT)"
  },
  "850": {
    "name": "朝鲜",
    "tz": "Asia/Pyongyang",
    "utcOffset": "+09:00",
    "label": "朝鲜时间 (KST)"
  },
  "852": {
    "name": "香港",
    "tz": "Asia/Hong_Kong",
    "utcOffset": "+08:00",
    "label": "香港时间 (HKT)"
  },
  "853": {
    "name": "澳门",
    "tz": "Asia/Macau",
    "utcOffset": "+08:00",
    "label": "澳门时间 (MOT)"
  },
  "855": {
    "name": "柬埔寨",
    "tz": "Asia/Phnom_Penh",
    "utcOffset": "+07:00",
    "label": "柬埔寨时间 (ICT)"
  },
  "856": {
    "name": "老挝",
    "tz": "Asia/Vientiane",
    "utcOffset": "+07:00",
    "label": "老挝时间 (ICT)"
  },
  "880": {
    "name": "孟加拉",
    "tz": "Asia/Dhaka",
    "utcOffset": "+06:00",
    "label": "孟加拉时间 (BST)"
  },
  "886": {
    "name": "台湾",
    "tz": "Asia/Taipei",
    "utcOffset": "+08:00",
    "label": "台湾时间 (CST)"
  },
  "960": {
    "name": "马尔代夫",
    "tz": "Indian/Maldives",
    "utcOffset": "+05:00",
    "label": "马尔代夫时间 (MVT)"
  },
  "961": {
    "name": "黎巴嫩",
    "tz": "Asia/Beirut",
    "utcOffset": "+03:00",
    "label": "黎巴嫩时间 (EET)"
  },
  "962": {
    "name": "约旦",
    "tz": "Asia/Amman",
    "utcOffset": "+03:00",
    "label": "约旦时间 (EET)"
  },
  "963": {
    "name": "叙利亚",
    "tz": "Asia/Damascus",
    "utcOffset": "+03:00",
    "label": "叙利亚时间 (EET)"
  },
  "964": {
    "name": "伊拉克",
    "tz": "Asia/Baghdad",
    "utcOffset": "+03:00",
    "label": "伊拉克时间 (AST)"
  },
  "965": {
    "name": "科威特",
    "tz": "Asia/Kuwait",
    "utcOffset": "+03:00",
    "label": "科威特时间 (AST)"
  },
  "966": {
    "name": "沙特",
    "tz": "Asia/Riyadh",
    "utcOffset": "+03:00",
    "label": "沙特时间 (AST)"
  },
  "967": {
    "name": "也门",
    "tz": "Asia/Aden",
    "utcOffset": "+03:00",
    "label": "也门时间 (AST)"
  },
  "968": {
    "name": "阿曼",
    "tz": "Asia/Muscat",
    "utcOffset": "+04:00",
    "label": "阿曼时间 (GST)"
  },
  "970": {
    "name": "巴勒斯坦",
    "tz": "Asia/Gaza",
    "utcOffset": "+03:00",
    "label": "巴勒斯坦时间 (EET)"
  },
  "971": {
    "name": "阿联酋",
    "tz": "Asia/Dubai",
    "utcOffset": "+04:00",
    "label": "海湾标准时间 (GST)"
  },
  "972": {
    "name": "以色列",
    "tz": "Asia/Jerusalem",
    "utcOffset": "+03:00",
    "label": "以色列时间 (IST)"
  },
  "973": {
    "name": "巴林",
    "tz": "Asia/Bahrain",
    "utcOffset": "+03:00",
    "label": "巴林时间 (AST)"
  },
  "974": {
    "name": "卡塔尔",
    "tz": "Asia/Qatar",
    "utcOffset": "+03:00",
    "label": "卡塔尔时间 (AST)"
  },
  "975": {
    "name": "不丹",
    "tz": "Asia/Thimphu",
    "utcOffset": "+06:00",
    "label": "不丹时间 (BTT)"
  },
  "976": {
    "name": "蒙古",
    "tz": "Asia/Ulaanbaatar",
    "utcOffset": "+08:00",
    "label": "蒙古时间 (ULAT)"
  },
  "977": {
    "name": "尼泊尔",
    "tz": "Asia/Kathmandu",
    "utcOffset": "+05:45",
    "label": "尼泊尔时间 (NPT)"
  },
  "992": {
    "name": "塔吉克",
    "tz": "Asia/Dushanbe",
    "utcOffset": "+05:00",
    "label": "塔吉克时间 (TJT)"
  },
  "993": {
    "name": "土库曼",
    "tz": "Asia/Ashgabat",
    "utcOffset": "+05:00",
    "label": "土库曼时间 (TMT)"
  },
  "994": {
    "name": "阿塞拜疆",
    "tz": "Asia/Baku",
    "utcOffset": "+04:00",
    "label": "阿塞拜疆时间 (AZT)"
  },
  "995": {
    "name": "格鲁吉亚",
    "tz": "Asia/Tbilisi",
    "utcOffset": "+04:00",
    "label": "格鲁吉亚时间 (GET)"
  },
  "996": {
    "name": "吉尔吉斯",
    "tz": "Asia/Bishkek",
    "utcOffset": "+06:00",
    "label": "吉尔吉斯时间 (KGT)"
  },
  "998": {
    "name": "乌兹别克",
    "tz": "Asia/Tashkent",
    "utcOffset": "+05:00",
    "label": "乌兹别克时间 (UZT)"
  },
  "1242": {
    "name": "巴哈马",
    "tz": "America/Nassau",
    "utcOffset": "-05:00",
    "label": "东部标准时间 (EST)"
  },
  "1246": {
    "name": "巴巴多斯",
    "tz": "America/Barbados",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1264": {
    "name": "安圭拉",
    "tz": "America/Anguilla",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1268": {
    "name": "安提瓜和巴布达",
    "tz": "America/Antigua",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1284": {
    "name": "英属维尔京群岛",
    "tz": "America/Tortola",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1340": {
    "name": "美属维尔京群岛",
    "tz": "America/St_Thomas",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1345": {
    "name": "开曼群岛",
    "tz": "America/Cayman",
    "utcOffset": "-05:00",
    "label": "东部标准时间 (EST)"
  },
  "1441": {
    "name": "百慕大",
    "tz": "Atlantic/Bermuda",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1473": {
    "name": "格林纳达",
    "tz": "America/Grenada",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1649": {
    "name": "特克斯和凯科斯群岛",
    "tz": "America/Grand_Turk",
    "utcOffset": "-05:00",
    "label": "东部标准时间 (EST)"
  },
  "1658": {
    "name": "牙买加",
    "tz": "America/Jamaica",
    "utcOffset": "-05:00",
    "label": "东部标准时间 (EST)"
  },
  "1664": {
    "name": "蒙特塞拉特",
    "tz": "America/Montserrat",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1670": {
    "name": "北马里亚纳群岛",
    "tz": "Pacific/Saipan",
    "utcOffset": "+10:00",
    "label": "查莫罗标准时间 (ChST)"
  },
  "1671": {
    "name": "关岛",
    "tz": "Pacific/Guam",
    "utcOffset": "+10:00",
    "label": "查莫罗标准时间 (ChST)"
  },
  "1684": {
    "name": "美属萨摩亚",
    "tz": "Pacific/Pago_Pago",
    "utcOffset": "-11:00",
    "label": "萨摩亚标准时间 (SST)"
  },
  "1721": {
    "name": "荷属圣马丁",
    "tz": "America/Lower_Princes",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1758": {
    "name": "圣卢西亚",
    "tz": "America/St_Lucia",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1767": {
    "name": "多米尼克",
    "tz": "America/Dominica",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1784": {
    "name": "圣文森特和格林纳丁斯",
    "tz": "America/St_Vincent",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1787": {
    "name": "波多黎各",
    "tz": "America/Puerto_Rico",
    "utcOffset": "-04:00",
    "label": "波多黎各时间 (AST)"
  },
  "1809": {
    "name": "多米尼加",
    "tz": "America/Santo_Domingo",
    "utcOffset": "-04:00",
    "label": "多米尼加时间 (AST)"
  },
  "1829": {
    "name": "多米尼加",
    "tz": "America/Santo_Domingo",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1849": {
    "name": "多米尼加",
    "tz": "America/Santo_Domingo",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1868": {
    "name": "特立尼达和多巴哥",
    "tz": "America/Port_of_Spain",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1869": {
    "name": "圣基茨和尼维斯",
    "tz": "America/St_Kitts",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  },
  "1876": {
    "name": "牙买加",
    "tz": "America/Jamaica",
    "utcOffset": "-05:00",
    "label": "东部标准时间 (EST)"
  },
  "1939": {
    "name": "波多黎各",
    "tz": "America/Puerto_Rico",
    "utcOffset": "-04:00",
    "label": "大西洋标准时间 (AST)"
  }
};

export const COUNTRY_NAME_TO_CODE: Record<string, string> = {
  "中国": "86",
  "China": "86",
  "香港": "852",
  "Hong Kong": "852",
  "HK": "852",
  "澳门": "853",
  "Macau": "853",
  "台湾": "886",
  "Taiwan": "886",
  "日本": "81",
  "Japan": "81",
  "韩国": "82",
  "Korea": "82",
  "South Korea": "82",
  "印度": "91",
  "India": "91",
  "巴基斯坦": "92",
  "Pakistan": "92",
  "泰国": "66",
  "Thailand": "66",
  "越南": "84",
  "Vietnam": "84",
  "马来西亚": "60",
  "Malaysia": "60",
  "新加坡": "65",
  "Singapore": "65",
  "印尼": "62",
  "Indonesia": "62",
  "菲律宾": "63",
  "Philippines": "63",
  "土耳其": "90",
  "Turkey": "90",
  "阿联酋": "971",
  "UAE": "971",
  "Dubai": "971",
  "英国": "44",
  "UK": "44",
  "United Kingdom": "44",
  "Britain": "44",
  "法国": "33",
  "France": "33",
  "德国": "49",
  "Germany": "49",
  "意大利": "39",
  "Italy": "39",
  "西班牙": "34",
  "Spain": "34",
  "荷兰": "31",
  "Netherlands": "31",
  "美国": "1",
  "USA": "1",
  "United States": "1",
  "America": "1",
  "Canada": "1",
  "加拿大": "1",
  "墨西哥": "52",
  "Mexico": "52",
  "巴西": "55",
  "Brazil": "55",
  "阿根廷": "54",
  "Argentina": "54",
  "南非": "27",
  "South Africa": "27",
  "埃及": "20",
  "Egypt": "20",
  "澳大利亚": "61",
  "Australia": "61",
  "新西兰": "64",
  "New Zealand": "64",
  "俄罗斯": "7",
  "Russia": "7",
  "哈萨克": "77",
  "哈萨克斯坦": "77",
  "Kazakhstan": "77",
  "东部时间 (EST)": "1",
  "莫斯科时间 (MSK)": "375",
  "埃及时间 (EET)": "20",
  "南非时间 (SAST)": "268",
  "希腊": "30",
  "东欧时间 (EET)": "380",
  "中欧时间 (CET)": "423",
  "比利时": "32",
  "匈牙利": "36",
  "罗马尼亚": "40",
  "瑞士": "41",
  "奥地利": "43",
  "格林威治时间 (GMT)": "354",
  "丹麦": "45",
  "瑞典": "46",
  "挪威": "47",
  "波兰": "48",
  "秘鲁": "51",
  "秘鲁时间 (PET)": "51",
  "中部时间 (CST)": "52",
  "古巴": "53",
  "古巴时间 (CST)": "53",
  "阿根廷时间 (ART)": "54",
  "巴西时间 (BRT)": "55",
  "智利": "56",
  "智利时间 (CLT)": "56",
  "哥伦比亚": "57",
  "哥伦比亚时间 (COT)": "57",
  "委内瑞拉": "58",
  "委内瑞拉时间 (VET)": "58",
  "马来西亚时间 (MYT)": "60",
  "澳东时间 (AEST)": "61",
  "印度尼西亚": "62",
  "印尼时间 (WIB)": "62",
  "菲律宾时间 (PST)": "63",
  "新西兰时间 (NZST)": "64",
  "新加坡时间 (SGT)": "65",
  "泰国时间 (ICT)": "66",
  "哈萨克斯坦时间 (ALMT)": "77",
  "日本标准时间 (JST)": "81",
  "韩国标准时间 (KST)": "82",
  "越南时间 (ICT)": "84",
  "北京时间 (CST)": "86",
  "土耳其时间 (TRT)": "90",
  "印度标准时间 (IST)": "91",
  "巴基斯坦时间 (PKT)": "92",
  "阿富汗": "93",
  "阿富汗时间 (AFT)": "93",
  "斯里兰卡": "94",
  "斯里兰卡时间 (SLST)": "94",
  "缅甸": "95",
  "缅甸时间 (MMT)": "95",
  "伊朗": "98",
  "伊朗时间 (IRST)": "98",
  "南苏丹": "211",
  "中非时间 (CAT)": "267",
  "摩洛哥": "212",
  "摩洛哥时间 (WEST)": "212",
  "阿尔及利亚": "213",
  "突尼斯": "216",
  "利比亚": "218",
  "冈比亚": "220",
  "塞内加尔": "221",
  "毛里塔尼亚": "222",
  "马里": "223",
  "几内亚": "224",
  "科特迪瓦": "225",
  "布基纳法索": "226",
  "尼日尔": "227",
  "中非西部时间 (WAT)": "244",
  "多哥": "228",
  "贝宁": "229",
  "毛里求斯": "230",
  "毛里求斯时间 (MUT)": "230",
  "利比里亚": "231",
  "塞拉利昂": "232",
  "加纳": "233",
  "尼日利亚": "234",
  "西非时间 (WAT)": "234",
  "乍得": "235",
  "中非共和国": "236",
  "喀麦隆": "237",
  "佛得角": "238",
  "佛得角时间 (CVT)": "238",
  "圣多美和普林西比": "239",
  "赤道几内亚": "240",
  "加蓬": "241",
  "刚果（布）": "242",
  "刚果（金）": "243",
  "安哥拉": "244",
  "几内亚比绍": "245",
  "英属印度洋领地": "246",
  "印度洋时间 (IOT)": "246",
  "阿森松岛": "247",
  "塞舌尔": "248",
  "塞舌尔时间 (SCT)": "248",
  "苏丹": "249",
  "卢旺达": "250",
  "埃塞俄比亚": "251",
  "东非时间 (EAT)": "291",
  "索马里": "252",
  "吉布提": "253",
  "肯尼亚": "254",
  "坦桑尼亚": "255",
  "乌干达": "256",
  "布隆迪": "257",
  "莫桑比克": "258",
  "赞比亚": "260",
  "马达加斯加": "261",
  "留尼汪": "262",
  "留尼汪时间 (RET)": "262",
  "津巴布韦": "263",
  "纳米比亚": "264",
  "马拉维": "265",
  "莱索托": "266",
  "博茨瓦纳": "267",
  "斯威士兰": "268",
  "科摩罗": "269",
  "圣赫勒拿": "290",
  "厄立特里亚": "291",
  "阿鲁巴": "297",
  "大西洋标准时间 (AST)": "1939",
  "法罗群岛": "298",
  "格陵兰": "299",
  "格陵兰时间 (WGT)": "299",
  "直布罗陀": "350",
  "葡萄牙": "351",
  "西欧时间 (WET)": "351",
  "卢森堡": "352",
  "爱尔兰": "353",
  "爱尔兰时间 (GMT)": "353",
  "冰岛": "354",
  "阿尔巴尼亚": "355",
  "马耳他": "356",
  "塞浦路斯": "357",
  "芬兰": "358",
  "保加利亚": "359",
  "立陶宛": "370",
  "拉脱维亚": "371",
  "爱沙尼亚": "372",
  "摩尔多瓦": "373",
  "亚美尼亚": "374",
  "亚美尼亚时间 (AMT)": "374",
  "白俄罗斯": "375",
  "安道尔": "376",
  "摩纳哥": "377",
  "圣马力诺": "378",
  "乌克兰": "380",
  "塞尔维亚": "381",
  "黑山": "382",
  "科索沃": "383",
  "克罗地亚": "385",
  "斯洛文尼亚": "386",
  "波黑": "387",
  "北马其顿": "389",
  "捷克": "420",
  "斯洛伐克": "421",
  "列支敦士登": "423",
  "福克兰群岛": "500",
  "福克兰群岛时间 (FKT)": "500",
  "伯利兹": "501",
  "伯利兹时间 (CST)": "501",
  "危地马拉": "502",
  "危地马拉时间 (CST)": "502",
  "萨尔瓦多": "503",
  "萨尔瓦多时间 (CST)": "503",
  "洪都拉斯": "504",
  "洪都拉斯时间 (CST)": "504",
  "尼加拉瓜": "505",
  "尼加拉瓜时间 (CST)": "505",
  "哥斯达黎加": "506",
  "哥斯达黎加时间 (CST)": "506",
  "巴拿马": "507",
  "巴拿马时间 (EST)": "507",
  "圣皮埃尔和密克隆": "508",
  "圣皮埃尔时间 (PMST)": "508",
  "海地": "509",
  "海地时间 (EST)": "509",
  "瓜德罗普": "590",
  "玻利维亚": "591",
  "玻利维亚时间 (BOT)": "591",
  "圭亚那": "592",
  "圭亚那时间 (GYT)": "592",
  "厄瓜多尔": "593",
  "厄瓜多尔时间 (ECT)": "593",
  "法属圭亚那": "594",
  "法属圭亚那时间 (GFT)": "594",
  "巴拉圭": "595",
  "巴拉圭时间 (PYT)": "595",
  "马提尼克": "596",
  "苏里南": "597",
  "苏里南时间 (SRT)": "597",
  "乌拉圭": "598",
  "乌拉圭时间 (UYT)": "598",
  "库拉索": "599",
  "东帝汶": "670",
  "东帝汶时间 (TLT)": "670",
  "诺福克岛": "672",
  "诺福克时间 (NFT)": "672",
  "文莱": "673",
  "文莱时间 (BNT)": "673",
  "瑙鲁": "674",
  "瑙鲁时间 (NRT)": "674",
  "巴新": "675",
  "巴新时间 (PGT)": "675",
  "汤加": "676",
  "汤加时间 (TOT)": "676",
  "所罗门群岛": "677",
  "所罗门群岛时间 (SBT)": "677",
  "瓦努阿图": "678",
  "瓦努阿图时间 (VUT)": "678",
  "斐济": "679",
  "斐济时间 (FJT)": "679",
  "帕劳": "680",
  "帕劳时间 (PWT)": "680",
  "瓦利斯和富图纳": "681",
  "瓦利斯时间 (WFT)": "681",
  "库克群岛": "682",
  "库克群岛时间 (CKT)": "682",
  "纽埃": "683",
  "纽埃时间 (NUT)": "683",
  "萨摩亚": "685",
  "萨摩亚时间 (WSST)": "685",
  "基里巴斯": "686",
  "基里巴斯时间 (GILT)": "686",
  "新喀里多尼亚": "687",
  "新喀里多尼亚时间 (NCT)": "687",
  "图瓦卢": "688",
  "图瓦卢时间 (TVT)": "688",
  "法属波利尼西亚": "689",
  "塔希提时间 (TAHT)": "689",
  "托克劳": "690",
  "托克劳时间 (TKT)": "690",
  "密克罗尼西亚": "691",
  "波纳佩时间 (PONT)": "691",
  "马绍尔群岛": "692",
  "马绍尔时间 (MHT)": "692",
  "朝鲜": "850",
  "朝鲜时间 (KST)": "850",
  "香港时间 (HKT)": "852",
  "澳门时间 (MOT)": "853",
  "柬埔寨": "855",
  "柬埔寨时间 (ICT)": "855",
  "老挝": "856",
  "老挝时间 (ICT)": "856",
  "孟加拉": "880",
  "孟加拉时间 (BST)": "880",
  "台湾时间 (CST)": "886",
  "马尔代夫": "960",
  "马尔代夫时间 (MVT)": "960",
  "黎巴嫩": "961",
  "黎巴嫩时间 (EET)": "961",
  "约旦": "962",
  "约旦时间 (EET)": "962",
  "叙利亚": "963",
  "叙利亚时间 (EET)": "963",
  "伊拉克": "964",
  "伊拉克时间 (AST)": "964",
  "科威特": "965",
  "科威特时间 (AST)": "965",
  "沙特": "966",
  "沙特时间 (AST)": "966",
  "也门": "967",
  "也门时间 (AST)": "967",
  "阿曼": "968",
  "阿曼时间 (GST)": "968",
  "巴勒斯坦": "970",
  "巴勒斯坦时间 (EET)": "970",
  "海湾标准时间 (GST)": "971",
  "以色列": "972",
  "以色列时间 (IST)": "972",
  "巴林": "973",
  "巴林时间 (AST)": "973",
  "卡塔尔": "974",
  "卡塔尔时间 (AST)": "974",
  "不丹": "975",
  "不丹时间 (BTT)": "975",
  "蒙古": "976",
  "蒙古时间 (ULAT)": "976",
  "尼泊尔": "977",
  "尼泊尔时间 (NPT)": "977",
  "塔吉克": "992",
  "塔吉克时间 (TJT)": "992",
  "土库曼": "993",
  "土库曼时间 (TMT)": "993",
  "阿塞拜疆": "994",
  "阿塞拜疆时间 (AZT)": "994",
  "格鲁吉亚": "995",
  "格鲁吉亚时间 (GET)": "995",
  "吉尔吉斯": "996",
  "吉尔吉斯时间 (KGT)": "996",
  "乌兹别克": "998",
  "乌兹别克时间 (UZT)": "998",
  "巴哈马": "1242",
  "东部标准时间 (EST)": "1876",
  "巴巴多斯": "1246",
  "安圭拉": "1264",
  "安提瓜和巴布达": "1268",
  "英属维尔京群岛": "1284",
  "美属维尔京群岛": "1340",
  "开曼群岛": "1345",
  "百慕大": "1441",
  "格林纳达": "1473",
  "特克斯和凯科斯群岛": "1649",
  "牙买加": "1876",
  "蒙特塞拉特": "1664",
  "北马里亚纳群岛": "1670",
  "查莫罗标准时间 (ChST)": "1671",
  "关岛": "1671",
  "美属萨摩亚": "1684",
  "萨摩亚标准时间 (SST)": "1684",
  "荷属圣马丁": "1721",
  "圣卢西亚": "1758",
  "多米尼克": "1767",
  "圣文森特和格林纳丁斯": "1784",
  "波多黎各": "1939",
  "波多黎各时间 (AST)": "1787",
  "多米尼加": "1849",
  "多米尼加时间 (AST)": "1809",
  "特立尼达和多巴哥": "1868",
  "圣基茨和尼维斯": "1869"
};

export function regionOf(waId: string): CountryRegion | null {
  const digits = String(waId || '').replace(/\D/g, '');
  if (!digits) return null;
  const prefixes = Object.keys(COUNTRY_REGIONS).sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (digits.startsWith(prefix)) return COUNTRY_REGIONS[prefix];
  }
  return null;
}

/** Country from a contact name, like the extension's name fallback. */
export function regionOfName(name: string): CountryRegion | null {
  const text = String(name || '');
  if (!text) return null;
  const keys = Object.keys(COUNTRY_NAME_TO_CODE).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (key.length < 2) continue;
    if (/[\u4e00-\u9fff]/.test(key)) {
      if (text.includes(key)) return COUNTRY_REGIONS[COUNTRY_NAME_TO_CODE[key]] ?? null;
    } else {
      try {
        if (new RegExp('\\b' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(text)) {
          return COUNTRY_REGIONS[COUNTRY_NAME_TO_CODE[key]] ?? null;
        }
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

export function localTime(tz: string, withSeconds = false): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      ...(withSeconds ? { second: '2-digit' } : {}),
      hour12: false,
    }).format(new Date());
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
