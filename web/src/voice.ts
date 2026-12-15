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
