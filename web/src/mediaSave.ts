import { Capacitor, registerPlugin } from '@capacitor/core';

interface SaveMediaPlugin {
  save(options: { base64: string; filename: string; mime: string }): Promise<{ path: string; uri: string }>;
}

const nativeSave = registerPlugin<SaveMediaPlugin>('SaveMedia');

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'application/pdf': 'pdf',
};

function safeName(name: string, mime: string): string {
  const cleaned = (name || 'file')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  const ext = MIME_EXT[mime] || '';
  if (ext && !cleaned.toLowerCase().endsWith(`.${ext}`)) return `${cleaned || 'file'}.${ext}`;
  return cleaned || `file${ext ? `.${ext}` : ''}`;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Save/share media. Android WebView ignores `<a download>` for blob URLs, so native builds
 * write the file to the app cache and open the system share/save sheet.
 */
export async function saveMedia(
  url: string,
  name: string,
  mime: string,
): Promise<'saved' | 'shared' | 'downloaded' | 'cancelled'> {
  const res = await fetch(url);
  if (!res.ok) throw new Error('文件读取失败');
  const blob = await res.blob();
  const type = mime || blob.type || 'application/octet-stream';
  const filename = safeName(name, type);

  if (Capacitor.isNativePlatform()) {
    const base64 = await blobToBase64(blob);
    try {
      await nativeSave.save({ base64, filename, mime: type });
      return 'saved';
    } catch {
      // Older APK without the native plugin: fall through to the share sheet.
    }
    try {
      const [{ Filesystem, Directory }, { Share }] = await Promise.all([
        import('@capacitor/filesystem'),
        import('@capacitor/share'),
      ]);
      const path = `downloads/${Date.now()}-${filename}`;
      const written = await Filesystem.writeFile({
        path,
        data: base64,
        directory: Directory.Cache,
        recursive: true,
      });
      await Share.share({
        title: filename,
        files: [written.uri],
        dialogTitle: '保存或分享文件',
      });
      return 'shared';
    } catch (error: any) {
      if (/cancel/i.test(String(error?.message ?? ''))) return 'cancelled';
    }
  }

  const file = new File([blob], filename, { type });
  const nav = navigator as Navigator & {
    canShare?: (data: { files: File[] }) => boolean;
    share?: (data: { files: File[]; title?: string }) => Promise<void>;
  };
  if (nav.canShare?.({ files: [file] }) && nav.share) {
    try {
      await nav.share({ files: [file], title: filename });
      return 'shared';
    } catch (error: any) {
      if (/abort|cancel/i.test(String(error?.name ?? error?.message ?? ''))) return 'cancelled';
    }
  }

  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  return 'downloaded';
}
