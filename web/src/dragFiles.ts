/**
 * File and rich-content drag helpers.
 *
 * Drag-and-drop payload metadata is not uniform across browsers:
 * - Chrome/Edge expose the "Files" type for OS file drags.
 * - Firefox uses "application/x-moz-file".
 * - Some Windows apps (Outlook, 7-Zip, network shares, cloud drives) only
 *   publish a proprietary MIME type — or nothing at all — until the drop.
 * - Images dragged out of another web page carry text/html ("<img src=…>") and
 *   text/uri-list instead of a File.
 * Checking only for "Files" made those drags look like non-files, so the page
 * never called preventDefault and the browser drew the forbidden cursor.
 */

function typesOf(data: DataTransfer | null | undefined): string[] {
  try {
    return Array.from(data?.types ?? []).map((type) => String(type).toLowerCase());
  } catch {
    return [];
  }
}

export function isFileDrag(data: DataTransfer | null | undefined): boolean {
  if (!data) return false;
  const types = typesOf(data);
  if (types.includes('files') || types.includes('application/x-moz-file')) return true;
  try {
    if (data.files && data.files.length > 0) return true;
  } catch {
    /* files is not readable during dragover in some browsers */
  }
  try {
    if (data.items && Array.from(data.items).some((item) => item.kind === 'file')) return true;
  } catch {
    /* items may be unavailable until drop */
  }
  // Some Windows apps / WebViews publish no types at all while hovering and
  // only fill dataTransfer.files on drop. An empty type list is therefore a
  // candidate file drag too; only text/link drags (text/* types) are skipped.
  return !types.some((type) => type.startsWith('text/'));
}

/** True when a drag may carry HTML markup or URLs (web images, links, rich text). */
export function hasRichDrag(data: DataTransfer | null | undefined): boolean {
  const types = typesOf(data);
  return types.includes('text/html') || types.includes('text/uri-list') || types.includes('application/x-moz-file-url');
}

/** Reads files from a drop, falling back to items for browsers that hide `.files`. */
export function filesFromDataTransfer(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const files: File[] = [];
  try {
    files.push(...Array.from(data.files ?? []));
  } catch {
    /* ignore */
  }
  if (files.length === 0) {
    try {
      for (const item of Array.from(data.items ?? [])) {
        if (item.kind !== 'file') continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    } catch {
      /* ignore */
    }
  }
  return files;
}

const IMAGE_EXT_RE = /\.(?:jpe?g|png|webp|gif|bmp|avif)$/i;
const DATA_IMAGE_RE = /^data:image\/(?:jpe?g|png|webp|gif|bmp|avif);base64,/i;

function absoluteUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (DATA_IMAGE_RE.test(value)) return value;
  try {
    const url = new URL(value, document.baseURI);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch {
    return null;
  }
}

function looksLikeImageUrl(raw: string): boolean {
  const value = raw.trim();
  if (DATA_IMAGE_RE.test(value)) return true;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return IMAGE_EXT_RE.test(url.pathname);
  } catch {
    return false;
  }
}

/**
 * Extracts image URLs from a non-file drag: an `<img>` dragged out of another
 * web page (text/html) or a bare image URL (text/uri-list / text/plain).
 */
export function imageUrlsFromDataTransfer(data: DataTransfer | null | undefined): string[] {
  if (!data) return [];
  const found: string[] = [];
  const add = (raw: string | null) => {
    if (raw && !found.includes(raw) && found.length < 10) found.push(raw);
  };

  let html = '';
  try {
    html = data.getData('text/html') || '';
  } catch {
    /* protected mode */
  }
  if (html) {
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const text = (doc.body?.textContent ?? '').replace(/\s+/g, '');
      const imgs = Array.from(doc.querySelectorAll('img[src]'));
      // A dragged image serializes as <img src="…"> with no visible text.
      // Selected rich text that merely contains an image keeps its text and
      // should still be inserted into the composer instead of sent as a file.
      if (imgs.length > 0 && text.length === 0) {
        for (const img of imgs) add(absoluteUrl(img.getAttribute('src') || ''));
      }
    } catch {
      /* malformed HTML */
    }
  }

  if (found.length === 0) {
    for (const type of ['text/uri-list', 'text/plain']) {
      let raw = '';
      try {
        raw = data.getData(type) || '';
      } catch {
        /* ignore */
      }
      for (const line of raw.split(/\r?\n/)) {
        const value = line.trim();
        if (!value || value.startsWith('#') || !looksLikeImageUrl(value)) continue;
        add(absoluteUrl(value));
      }
      if (found.length > 0) break;
    }
  }
  return found;
}

export function plainTextFromDataTransfer(data: DataTransfer | null | undefined): string {
  let text = '';
  try {
    text = data?.getData('text/plain') ?? '';
  } catch {
    text = '';
  }
  if (text) return text;
  try {
    const uriList = data?.getData('text/uri-list') ?? '';
    return uriList
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith('#')) ?? '';
  } catch {
    return '';
  }
}
