/** Turns internal media placeholders from storage into a readable preview. */
export function humanizeMessageText(value: unknown): string {
  const raw = String(value ?? '');
  if (/BEGIN:VCARD/i.test(raw)) return '联系人名片';
  const match = /^\[([^\]]{1,12})\]$/.exec(raw.trim());
  if (!match) return raw;
  const map: Record<string, string> = {
    图片: '图片',
    视频: '视频',
    语音: '语音',
    音频: '语音',
    文件: '文件',
    贴纸: '贴纸',
    位置: '位置',
    联系人: '联系人',
    投票: '投票',
    商品: '商品',
    模板消息: '模板消息',
  };
  return map[match[1]] || match[1];
}
