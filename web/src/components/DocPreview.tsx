import { useEffect, useRef, useState } from 'react';
import { IconSearch, IconX } from './ui';

type DocKind = 'pdf' | 'docx' | 'sheet' | 'text' | 'none';

function DocZoomBar({
  zoom,
  onChange,
  min = 0.5,
  max = 4,
  step = 0.15,
}: {
  zoom: number;
  onChange: (next: number) => void;
  min?: number;
  max?: number;
  step?: number;
}) {
  const apply = (value: number) => onChange(Math.min(max, Math.max(min, +value.toFixed(2))));
  return (
    <span className="doc-preview-zoom" role="group" aria-label="文档缩放">
      <button type="button" className="doc-zoom-out" aria-label="缩小" title="缩小" onClick={() => apply(zoom - step)}>
        −
      </button>
      <span>{Math.round(zoom * 100)}%</span>
      <button type="button" className="doc-zoom-in" aria-label="放大" title="放大" onClick={() => apply(zoom + step)}>
        +
      </button>
      <button type="button" className="doc-zoom-reset" aria-label="重置缩放" title="恢复 100%" onClick={() => apply(1)}>
        适应
      </button>
    </span>
  );
}

/** Extension wins over MIME: gateways mislabel office files constantly. */
export function docKindOf(name: string, type: string): DocKind {
  const ext = (/\.([A-Za-z0-9]{1,8})$/.exec(name || '')?.[1] ?? '').toLowerCase();
  const mime = (type || '').toLowerCase();
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (ext === 'docx' || mime.includes('wordprocessingml')) return 'docx';
  if (['xlsx', 'xls', 'xlsm', 'ods', 'csv'].includes(ext) || /spreadsheet|ms-excel|text\/csv/.test(mime)) return 'sheet';
  if (['txt', 'md', 'json', 'log', 'xml', 'html', 'htm'].includes(ext) || mime.startsWith('text/')) return 'text';
  return 'none';
}

/* ------------------------------------------------------------------ PDF -- */

function PdfView({ blob }: { blob: Blob }) {
  const [pdf, setPdf] = useState<any>(null);
  const [pageCount, setPageCount] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const hostRef = useRef<HTMLDivElement>(null);
  const pdfRef = useRef<any>(null);

  useEffect(() => {
    let cancelled = false;
    setPdf(null);
    setPageCount(0);
    setError('');
    setLoading(true);
    (async () => {
      try {
        const pdfjsLib: any = await import('pdfjs-dist');
        // Served as plain .js from public/: .mjs is rejected by some static
        // servers and by Android WebView MIME sniffing.
        pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.js';
        const data = new Uint8Array(await blob.arrayBuffer());
        const doc = await pdfjsLib.getDocument({ data }).promise;
        if (cancelled) {
          void doc.destroy();
          return;
        }
        pdfRef.current = doc;
        setPdf(doc);
        setPageCount(doc.numPages);
        setLoading(false);
      } catch (e: any) {
        if (!cancelled) {
          setError(String(e?.message ?? e ?? 'PDF 解析失败'));
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      try {
        void pdfRef.current?.destroy?.();
      } catch {
        /* ignore */
      }
      pdfRef.current = null;
    };
  }, [blob]);

  useEffect(() => {
    if (!pdf) return;
    let cancelled = false;
    const host = hostRef.current;
    if (!host) return;
    host.innerHTML = '';
    let observer: IntersectionObserver | null = null;
    const running = new Set<{ cancel?: () => void }>();
    const renderPage = async (n: number, placeholder: HTMLElement) => {
      if (cancelled) return;
      let task: any = null;
      try {
        const page = await pdf.getPage(n);
        if (cancelled) return;
        const unscaled = page.getViewport({ scale: 1 });
        const baseWidth = Math.min(920, Math.max(320, host.clientWidth - 24 || 720));
        const viewport = page.getViewport({ scale: (baseWidth * zoom) / unscaled.width });
        // Chromium canvas area is limited; cap DPR for large zoomed pages so a
        // 300% PDF never allocates a 100-megapixel bitmap.
        const areaBudget = 16_000_000;
        const wantDpr = Math.min(window.devicePixelRatio || 1, 2);
        const maxDpr = Math.sqrt(areaBudget / Math.max(1, viewport.width * viewport.height));
        const dpr = Math.max(1, Math.min(wantDpr, maxDpr));
        const canvas = document.createElement('canvas');
        canvas.className = 'doc-pdf-page';
        canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
        canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        placeholder.replaceWith(canvas);
        task = page.render({
          canvasContext: ctx,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        });
        running.add(task);
        try { await task.promise; } catch { /* canceled/unrenderable page */ }
        running.delete(task);
      } catch {
        running.delete(task);
      }
    };
    (async () => {
      try {
        const first = await pdf.getPage(1);
        if (cancelled) return;
        const firstVp = first.getViewport({ scale: 1 });
        const baseWidth = Math.min(920, Math.max(320, host.clientWidth - 24 || 720));
        const estimate = Math.max(120, Math.round((baseWidth * zoom * firstVp.height) / firstVp.width));
        const maxPages = Math.min(pdf.numPages, 80);
        const placeholders: HTMLElement[] = [];
        for (let n = 1; n <= maxPages; n += 1) {
          const holder = document.createElement('div');
          holder.className = 'doc-pdf-page doc-pdf-placeholder';
          holder.dataset.page = String(n);
          holder.style.width = `${Math.floor(baseWidth * zoom)}px`;
          holder.style.height = `${estimate}px`;
          holder.textContent = `第 ${n} 页`;
          host.appendChild(holder);
          placeholders.push(holder);
        }
        observer = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (!entry.isIntersecting) continue;
              const holder = entry.target as HTMLElement;
              observer?.unobserve(holder);
              void renderPage(Number(holder.dataset.page), holder);
            }
          },
          { root: host.closest('.doc-preview-scroll'), rootMargin: '600px 0px' },
        );
        placeholders.forEach((holder) => observer?.observe(holder));
      } catch {
        /* one broken page must not hide the rest */
      }
    })();
    return () => {
      cancelled = true;
      observer?.disconnect();
      for (const task of running) {
        try { task.cancel?.(); } catch { /* ignore */ }
      }
      running.clear();
      host.innerHTML = '';
    };
  }, [pdf, zoom]);

  if (loading) return <div className="doc-preview-state"><span className="spinner" /> 正在解析 PDF…</div>;
  if (error) return <div className="doc-preview-state doc-preview-error">{error}</div>;
  return (
    <div className="doc-preview">
      <div className="doc-preview-toolbar">
        <span className="doc-preview-info">{pageCount} 页{pageCount > 80 ? ' · 仅显示前 80 页' : ''}</span>
        <DocZoomBar zoom={zoom} onChange={setZoom} min={0.5} max={3} step={0.15} />
      </div>
      <div className="doc-preview-scroll doc-preview-pdf">
        <div ref={hostRef} className="doc-pdf-pages" />
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------- DOCX -- */

const ALLOWED_TAGS = new Set([
  'p', 'div', 'span', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'ul', 'ol', 'li',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'img',
  'sup', 'sub', 'blockquote', 'pre', 'code', 'hr', 'a',
]);

/** Mammoth output is derived from an untrusted file: rebuild it allow-list only. */
function sanitizeHtml(html: string): string {
  const doc = new DOMParser().parseFromString(`<div id="doc-root">${html}</div>`, 'text/html');
  const root = doc.getElementById('doc-root');
  if (!root) return '';
  const walk = (node: Element) => {
    for (const child of Array.from(node.children)) {
      const tag = child.tagName.toLowerCase();
      if (!ALLOWED_TAGS.has(tag)) {
        // Keep the text of unknown wrappers, drop the element, then recurse
        // into the promoted children — they were never checked before.
        const frag = doc.createDocumentFragment();
        while (child.firstChild) frag.appendChild(child.firstChild);
        child.replaceWith(frag);
        walk(node);
        continue;
      }
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase();
        const keep =
          (tag === 'img' && name === 'src' && /^data:image\/(png|jpe?g|gif|webp);base64,/i.test(attr.value)) ||
          (tag === 'a' && (name === 'href' || name === 'title')) ||
          ((tag === 'td' || tag === 'th') && (name === 'colspan' || name === 'rowspan'));
        if (!keep) child.removeAttribute(attr.name);
      }
      if (tag === 'a' && child.getAttribute('href') && !/^https?:/i.test(child.getAttribute('href')!)) {
        child.removeAttribute('href');
      }
      if (tag === 'a') {
        child.setAttribute('target', '_blank');
        child.setAttribute('rel', 'noopener noreferrer');
      }
      walk(child);
    }
  };
  walk(root);
  return root.innerHTML;
}

function DocxView({ blob }: { blob: Blob }) {
  const [html, setHtml] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    (async () => {
      try {
        const mammoth: any = await import('mammoth');
        const result = await (mammoth.default ?? mammoth).convertToHtml({
          arrayBuffer: await blob.arrayBuffer(),
        });
        if (!cancelled) setHtml(sanitizeHtml(String(result?.value ?? '')));
      } catch (e: any) {
        if (!cancelled) setError(String(e?.message ?? e ?? 'Word 文档解析失败'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [blob]);

  if (loading) return <div className="doc-preview-state"><span className="spinner" /> 正在解析 Word 文档…</div>;
  if (error) return <div className="doc-preview-state doc-preview-error">{error}</div>;
  return (
    <div className="doc-preview">
      <div className="doc-preview-toolbar">
        <span className="doc-preview-info">Word 文档</span>
        <DocZoomBar zoom={zoom} onChange={setZoom} />
      </div>
      <div className="doc-preview-scroll">
        <div className="doc-docx-page" style={{ zoom } as any} dangerouslySetInnerHTML={{ __html: html || '<p>（空文档）</p>' }} />
      </div>
    </div>
  );
}

/* --------------------------------------------------------- XLSX / CSV -- */

const MAX_ROWS = 500;
const MAX_COLS = 60;

function SheetView({ blob }: { blob: Blob }) {
  const [sheets, setSheets] = useState<{ name: string; rows: string[][]; truncated: boolean }[]>([]);
  const [active, setActive] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    setSheets([]);
    (async () => {
      try {
        const XLSX: any = await import('xlsx');
        const lib = XLSX.default ?? XLSX;
        const wb = lib.read(await blob.arrayBuffer(), { type: 'array', sheetRows: MAX_ROWS + 1 });
        const parsed = (wb.SheetNames as string[]).map((name: string) => {
          const ws = wb.Sheets[name];
          const all = lib.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' }) as unknown[][];
          const truncated = all.length > MAX_ROWS || all.some((r) => Array.isArray(r) && r.length > MAX_COLS);
          const rows = all.slice(0, MAX_ROWS).map((r) =>
            (Array.isArray(r) ? r : []).slice(0, MAX_COLS).map((c) => String(c ?? '')),
          );
          return { name, rows, truncated };
        });
        if (!cancelled) {
          setSheets(parsed);
          setActive(0);
        }
      } catch (e: any) {
        if (!cancelled) setError(String(e?.message ?? e ?? '表格解析失败'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [blob]);

  if (loading) return <div className="doc-preview-state"><span className="spinner" /> 正在解析表格…</div>;
  if (error) return <div className="doc-preview-state doc-preview-error">{error}</div>;
  const sheet = sheets[active];
  const q = query.trim().toLowerCase();
  const rows = sheet ? (q ? sheet.rows.filter((r) => r.some((c) => c.toLowerCase().includes(q))) : sheet.rows) : [];
  const colCount = Math.max(1, ...rows.map((r) => r.length));
  return (
    <div className="doc-preview">
      <div className="doc-preview-toolbar">
        {sheets.length > 1 ? (
          <span className="doc-sheet-tabs">
            {sheets.map((s, i) => (
              <button
                key={s.name}
                type="button"
                className={i === active ? 'on' : ''}
                onClick={() => setActive(i)}
              >
                {s.name}
              </button>
            ))}
          </span>
        ) : (
          <span className="doc-preview-info">{sheet?.name || '表格'}</span>
        )}
        <span className="search doc-sheet-search">
          <IconSearch size={14} />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="查找内容" />
          {query && (
            <button type="button" className="icon-btn tiny" onClick={() => setQuery('')} aria-label="清除">
              <IconX size={13} />
            </button>
          )}
        </span>
        <DocZoomBar zoom={zoom} onChange={setZoom} />
      </div>
      <div className="doc-preview-scroll doc-sheet-scroll">
        {sheet && sheet.truncated && (
          <div className="doc-sheet-note">仅预览前 {MAX_ROWS} 行 / {MAX_COLS} 列，完整内容请点「打开」或「保存」。</div>
        )}
        <table className="doc-sheet-table" style={{ zoom } as any}>
          <tbody>
            {rows.map((row, r) => (
              <tr key={r}>
                {Array.from({ length: colCount }).map((_, c) => {
                  const Cell = r === 0 ? 'th' : 'td';
                  return <Cell key={c}>{row[c] ?? ''}</Cell>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <div className="doc-preview-state">{q ? '没有匹配的内容' : '（空表格）'}</div>}
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------- TXT -- */

function TextView({ blob }: { blob: Blob }) {
  const [text, setText] = useState('');
  const [zoom, setZoom] = useState(1);
  useEffect(() => {
    let cancelled = false;
    blob
      .slice(0, 600 * 1024)
      .text()
      .then((value) => {
        if (!cancelled) setText(value);
      })
      .catch(() => {
        if (!cancelled) setText('无法读取文本内容');
      });
    return () => {
      cancelled = true;
    };
  }, [blob]);
  return (
    <div className="doc-preview">
      <div className="doc-preview-toolbar">
        <span className="doc-preview-info">文本</span>
        <DocZoomBar zoom={zoom} onChange={setZoom} />
      </div>
      <div className="doc-preview-scroll">
        <pre className="doc-text-page" style={{ zoom } as any}>{text}</pre>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------- wrapper -- */

export function DocPreview({ blob, name, type }: { blob: Blob; name: string; type: string }) {
  const kind = docKindOf(name, type);
  if (kind === 'pdf') return <PdfView blob={blob} />;
  if (kind === 'docx') return <DocxView blob={blob} />;
  if (kind === 'sheet') return <SheetView blob={blob} />;
  if (kind === 'text') return <TextView blob={blob} />;
  return (
    <div className="media-viewer-file doc-preview-unsupported">
      <div>📄 {name}</div>
      <p className="media-viewer-hint">此格式暂不支持内置预览（支持 PDF、Word .docx、Excel/CSV、TXT）；可点「打开」用本机应用查看，或点「保存」存到本地。</p>
    </div>
  );
}
