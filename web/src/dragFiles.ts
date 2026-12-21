/**
 * File drag-and-drop is not uniform across browsers: Chrome/Edge expose the
 * "Files" type, Firefox uses "application/x-moz-file", and some Windows apps
 * (Outlook, 7-Zip, network shares) only publish a proprietary MIME type until
 * the drop happens. Checking only for "Files" made those drags show the
 * browser's forbidden cursor, so accept any file-looking payload.
 */
export function isFileDrag(data: DataTransfer | null | undefined): boolean {
  if (!data) return false;
  let types: string[] = [];
  try {
    types = Array.from(data.types ?? []).map((type) => String(type).toLowerCase());
  } catch {
    types = [];
  }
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
  // No text/link payload means it is almost certainly an OS file drag whose
  // MIME type we do not recognise yet.
  return types.length > 0 && !types.some((type) => type.startsWith('text/'));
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
