import { Capacitor, registerPlugin } from '@capacitor/core';

interface SaveMediaPlugin {
  save(options: { base64: string; filename: string; mime: string }): Promise<{ path: string; uri: string }>;
  open(options: { path?: string; uri?: string; filename?: string; mime?: string }): Promise<void>;
}

const nativeSave = registerPlugin<SaveMediaPlugin>('SaveMedia');

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/ogg': 'ogg',
  'audio/opus': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/x-7z-compressed': '7z',
  'application/x-rar-compressed': 'rar',
  'application/vnd.rar': 'rar',
  'application/gzip': 'gz',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.android.package-archive': 'apk',
  'text/plain': 'txt',
  'text/csv': 'csv',
};

/** Any extension already present on the name ("报表.xlsx" -> "xlsx"). */
function extOfName(name: string): string {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(name);
  return match ? match[1].toLowerCase() : '';
}

function safeName(name: string, mime: string): string {
  const cleaned = (name || 'file')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  // 1) A real filename with its own extension wins — never rewrite it.
  if (cleaned && extOfName(cleaned)) return cleaned;
  // 2) Otherwise derive the extension from the MIME type.
  const ext = MIME_EXT[mime] || '';
  if (ext) return `${cleaned || 'file'}.${ext}`;
  // 3) Last resort: a generic extension by category so the saved file at least opens.
  if (mime.startsWith('image/')) return `${cleaned || 'file'}.jpg`;
  if (mime.startsWith('video/')) return `${cleaned || 'file'}.mp4`;
  if (mime.startsWith('audio/')) return `${cleaned || 'file'}.ogg`;
  return `${cleaned || 'file'}.bin`;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsDataURL(blob);
  });
}

export interface SaveResult {
  result: 'saved' | 'shared' | 'downloaded' | 'cancelled';
  /** Android：MediaStore/文件的实际位置，用于"打开"功能。 */
  path?: string;
  uri?: string;
}

/**
 * Save/share media. Android WebView ignores `<a download>` for blob URLs, so native builds
 * write the file to the app cache and open the system share/save sheet.
 */
export async function saveMedia(
  source: string | Blob,
  name: string,
  mime: string,
): Promise<SaveResult> {
  // Some Chromium builds refuse fetch() on blob: URLs — accept the Blob directly.
  const blob = source instanceof Blob ? source : await (await fetch(source)).blob();
  const type = mime || blob.type || 'application/octet-stream';
  const filename = safeName(name, type);

  if (Capacitor.isNativePlatform()) {
    const base64 = await blobToBase64(blob);
    try {
      const saved = await nativeSave.save({ base64, filename, mime: type });
      return { result: 'saved', path: saved?.path, uri: saved?.uri };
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
      return { result: 'shared', path: written.uri, uri: written.uri };
    } catch (error: any) {
      if (/cancel/i.test(String(error?.message ?? ''))) return { result: 'cancelled' };
    }
  }

  const file = new File([blob], filename, { type });
  const nav = navigator as Navigator & {
    canShare?: (data: { files: File[] }) => boolean;
    share?: (data: { files: File[]; title?: string }) => Promise<void>;
  };
  // On desktop, "share" opens a Windows/macOS sheet that does not put the file
  // in the download folder — operators read that as "保存没反应". Only touch
  // devices get the share sheet; desktop always downloads.
  // lib.dom types declare share() unconditionally, so read it through an
  // optional function value rather than testing the property.
  const shareFn = (nav as any).share as
    | ((data: { files: File[]; title?: string }) => Promise<void>)
    | undefined;
  const touch = typeof window !== 'undefined'
    && (window.matchMedia?.('(pointer: coarse)').matches || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent));
  let canShare = false;
  if (touch && shareFn) {
    try {
      canShare = Boolean(nav.canShare?.({ files: [file] }));
    } catch {
      canShare = false;
    }
  }
  if (canShare && shareFn) {
    try {
      await shareFn({ files: [file], title: filename });
      return { result: 'shared' };
    } catch (error: any) {
      if (/abort|cancel/i.test(String(error?.name ?? error?.message ?? ''))) return { result: 'cancelled' };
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
  return { result: 'downloaded' };
}

/** 用系统默认应用打开已保存的文件（WPS/360压缩/播放器…），系统会记住选择。 */
export async function openSaved(saved: SaveResult, mime: string, filename: string): Promise<void> {
  if (!saved.path && !saved.uri) throw new Error('文件还没有保存到手机');
  await nativeSave.open({
    path: saved.path,
    uri: saved.uri,
    mime: mime && mime !== 'application/octet-stream' ? mime : undefined,
    filename,
  });
}
