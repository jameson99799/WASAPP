import { getApiBase, getToken } from './api';

/**
 * Downloads images dragged out of another web page. The browser cannot read a
 * cross-origin image into a File, so the authenticated CRM server fetches it
 * (public http/https only, raster images only, 25MB cap) and returns the bytes.
 * The resulting File goes through the same preview → 发送 / 取消 flow as local
 * files; nothing is uploaded until the operator confirms.
 */
export async function fetchRemoteImageFile(url: string): Promise<File> {
  let res: Response;
  try {
    res = await fetch(`${getApiBase()}/api/remote-image`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${getToken()}`,
      },
      body: JSON.stringify({ url }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e: any) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new Error('获取图片超时');
    throw new Error('无法连接服务器读取图片');
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const message = (data as any)?.error;
    if (res.status === 401) throw new Error('登录已过期，请刷新页面重新登录');
    throw new Error(message || `读取图片失败（${res.status}）`);
  }
  const blob = await res.blob();
  if (blob.size === 0) throw new Error('图片内容为空');
  const type = (res.headers.get('content-type') || blob.type || 'image/png').split(';')[0].trim().toLowerCase();
  let name = '';
  const rawName = res.headers.get('x-filename') || '';
  if (rawName) {
    try {
      name = decodeURIComponent(rawName);
    } catch {
      name = rawName;
    }
  }
  if (!name) {
    const ext = type === 'image/jpeg' ? 'jpg' : type.split('/')[1] || 'png';
    name = `web-image-${Date.now()}.${ext}`;
  }
  return new File([blob], name, { type, lastModified: Date.now() });
}

/** Fetches multiple images sequentially so one drag cannot flood the server. */
export async function fetchRemoteImageFiles(urls: string[]): Promise<{ files: File[]; errors: string[] }> {
  const files: File[] = [];
  const errors: string[] = [];
  for (const url of urls) {
    try {
      files.push(await fetchRemoteImageFile(url));
    } catch (e: any) {
      errors.push(String(e?.message || e || '读取图片失败'));
    }
  }
  return { files, errors };
}
