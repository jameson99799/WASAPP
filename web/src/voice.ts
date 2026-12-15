import { Capacitor } from '@capacitor/core';

interface KeepAliveMicPlugin {
  requestMicrophone?: () => Promise<{ granted?: boolean }>;
}

/**
 * Android WebView denies getUserMedia unless the app holds RECORD_AUDIO at
 * runtime. Ask through the existing KeepAlive native bridge; on the web the
 * browser prompts by itself when getUserMedia is called.
 *
 * Read the plugin from Capacitor.Plugins like App.tsx does instead of calling
 * registerPlugin('KeepAlive'): a second registration would replace the native
 * bridge proxy (and the test fixture's stand-in) for every other caller.
 */
export async function ensureMicrophoneAccess(): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return true;
  try {
    const plugin = (globalThis as any).Capacitor?.Plugins?.KeepAlive as KeepAliveMicPlugin | undefined;
    if (!plugin?.requestMicrophone) return true;
    const result = await plugin.requestMicrophone();
    return result?.granted !== false;
  } catch {
    return true;
  }
}

export async function microphonePermissionState(): Promise<'granted' | 'prompt' | 'denied' | 'unknown'> {
  try {
    const permissions = (navigator as any).permissions;
    if (!permissions?.query) return 'unknown';
    const status = await permissions.query({ name: 'microphone' });
    return status?.state ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Turn a getUserMedia failure into instructions the operator can act on. */
export function describeMicError(error: any, state: string): string {
  const name = String(error?.name ?? '');
  const message = String(error?.message ?? '');
  if (
    typeof window !== 'undefined' &&
    !window.isSecureContext &&
    !/^(localhost|127\.)/.test(location.hostname) &&
    !Capacitor.isNativePlatform()
  ) {
    return '录音需要 HTTPS 安全连接：请通过 https:// 地址打开客服台后再试';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return '没有检测到麦克风设备，请连接麦克风后重试';
  if (name === 'NotReadableError' || name === 'TrackStartError') return '麦克风被其他程序占用，请关闭占用麦克风的程序后重试';
  if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') return '麦克风不支持当前录音参数，请换一个设备重试';
  if (name === 'AbortError') return '录音启动被中断，请重试';
  if (/NotAllowed|Permission|Security/i.test(name) || /denied|permission|not allowed/i.test(message)) {
    if (state === 'denied') {
      return '浏览器已禁止本站使用麦克风：请点击地址栏左侧的锁/设置图标 → 麦克风 → 允许，然后刷新页面（Windows 还需在 设置 → 隐私和安全性 → 麦克风 中允许浏览器访问）';
    }
    return '没有拿到麦克风权限：请在浏览器弹出的提示里点「允许」；如果没弹出提示，请点地址栏左侧的权限图标允许麦克风，或在系统隐私设置中允许浏览器使用麦克风后重试';
  }
  return message || '无法打开麦克风';
}

/** Pick the container the current browser can record, preferring Ogg/Opus (a real voice note). */
export function pickVoiceMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'audio/ogg;codecs=opus',
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4;codecs=mp4a.40.2',
    'audio/mp4',
  ];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) ?? '';
}

export function voiceExtension(mime: string): string {
  const type = (mime || '').toLowerCase();
  if (type.includes('ogg') || type.includes('opus')) return 'ogg';
  if (type.includes('mp4') || type.includes('m4a') || type.includes('aac')) return 'm4a';
  if (type.includes('mpeg') || type.includes('mp3')) return 'mp3';
  if (type.includes('wav')) return 'wav';
  return 'webm';
}

export function formatRecTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
