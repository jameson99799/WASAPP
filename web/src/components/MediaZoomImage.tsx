import { useEffect, useRef, useState } from 'react';

const MIN_SCALE = 0.5;
const MAX_SCALE = 5;
const clampScale = (value: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));

interface ViewState {
  scale: number;
  x: number;
  y: number;
}

type Point = { x: number; y: number };
type Gesture =
  | { mode: 'pan'; start: Point; base: ViewState }
  | { mode: 'pinch'; startDist: number; startMid: Point; base: ViewState }
  | null;

/**
 * Full-screen picture viewer with zoom + pan.
 *
 * Supports buttons (desktop + phone), mouse wheel (zooms around the pointer),
 * double click (toggle 1× / 2×), drag panning and two-finger pinch on touch
 * screens. The transform is applied around the image centre so the area under
 * the pointer/fingers stays in place while zooming.
 */
export function MediaZoomImage({ src, alt }: { src: string; alt: string }) {
  const [view, setView] = useState<ViewState>({ scale: 1, x: 0, y: 0 });
  const viewRef = useRef(view);
  const viewportRef = useRef<HTMLDivElement>(null);
  const pointersRef = useRef<Map<number, Point>>(new Map());
  const gestureRef = useRef<Gesture>(null);

  const clampView = (next: ViewState): ViewState => {
    const scale = clampScale(next.scale);
    if (scale <= 1.001) return { scale, x: 0, y: 0 };
    const rect = viewportRef.current?.getBoundingClientRect();
    const w = rect?.width ?? 0;
    const h = rect?.height ?? 0;
    const maxX = Math.max(0, (w * (scale - 1)) / 2);
    const maxY = Math.max(0, (h * (scale - 1)) / 2);
    return {
      scale,
      x: Math.min(maxX, Math.max(-maxX, next.x)),
      y: Math.min(maxY, Math.max(-maxY, next.y)),
    };
  };

  const commit = (next: ViewState) => {
    const clamped = clampView(next);
    viewRef.current = clamped;
    setView(clamped);
  };

  const zoomAt = (factor: number, clientX?: number, clientY?: number) => {
    const cur = viewRef.current;
    const nextScale = clampScale(cur.scale * factor);
    if (Math.abs(nextScale - cur.scale) < 0.0001) return;
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) {
      commit({ ...cur, scale: nextScale });
      return;
    }
    const px = clientX ?? rect.left + rect.width / 2;
    const py = clientY ?? rect.top + rect.height / 2;
    const cx = px - (rect.left + rect.width / 2);
    const cy = py - (rect.top + rect.height / 2);
    const ratio = nextScale / cur.scale;
    commit({
      scale: nextScale,
      x: cx - (cx - cur.x) * ratio,
      y: cy - (cy - cur.y) * ratio,
    });
  };

  // Native non-passive wheel listener so the viewer can own the gesture
  // (React's synthetic onWheel is passive and could not prevent page zoom).
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0015);
      zoomAt(factor, e.clientX, e.clientY);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const beginGesture = () => {
    const entries = [...pointersRef.current.entries()];
    const base = { ...viewRef.current };
    if (entries.length >= 2) {
      const a = entries[0][1];
      const b = entries[1][1];
      gestureRef.current = {
        mode: 'pinch',
        startDist: Math.hypot(b.x - a.x, b.y - a.y) || 1,
        startMid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        base,
      };
    } else if (entries.length === 1) {
      gestureRef.current = { mode: 'pan', start: { ...entries[0][1] }, base };
    } else {
      gestureRef.current = null;
    }
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.pointerType === 'mouse') e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* pointer capture is best effort */
    }
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    beginGesture();
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const gesture = gestureRef.current;
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!gesture || !rect) return;
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    if (gesture.mode === 'pan') {
      commit({
        scale: gesture.base.scale,
        x: gesture.base.x + (e.clientX - gesture.start.x),
        y: gesture.base.y + (e.clientY - gesture.start.y),
      });
      return;
    }
    const entries = [...pointersRef.current.values()];
    if (entries.length < 2) return;
    const a = entries[0];
    const b = entries[1];
    const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const nextScale = clampScale(gesture.base.scale * (dist / gesture.startDist));
    const startCx = gesture.startMid.x - centerX;
    const startCy = gesture.startMid.y - centerY;
    const ux = (startCx - gesture.base.x) / gesture.base.scale;
    const uy = (startCy - gesture.base.y) / gesture.base.scale;
    commit({
      scale: nextScale,
      x: mid.x - centerX - ux * nextScale,
      y: mid.y - centerY - uy * nextScale,
    });
  };

  const endPointer = (e: React.PointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(e.pointerId);
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      /* ignore */
    }
    if (pointersRef.current.size === 0) gestureRef.current = null;
    else beginGesture();
  };

  const reset = () => commit({ scale: 1, x: 0, y: 0 });

  return (
    <div className="media-zoom-root">
      <div
        ref={viewportRef}
        className={`media-zoom-viewport${pointersRef.current.size > 0 ? ' dragging' : ''}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onDoubleClick={(e) => {
          const cur = viewRef.current;
          if (cur.scale > 1.05) reset();
          else zoomAt(2, e.clientX, e.clientY);
        }}
      >
        <img
          className="media-zoom-img"
          src={src}
          alt={alt}
          draggable={false}
          style={{ transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})` }}
        />
      </div>
      <div className="media-zoom-bar" role="group" aria-label="图片缩放">
        <button type="button" aria-label="缩小" title="缩小（滚轮/双指也可缩放）" onClick={() => zoomAt(0.8)}>
          −
        </button>
        <span className="media-zoom-pct" aria-live="polite">{Math.round(view.scale * 100)}%</span>
        <button type="button" aria-label="放大" title="放大（滚轮/双指也可缩放）" onClick={() => zoomAt(1.25)}>
          +
        </button>
        <button type="button" className="media-zoom-reset" aria-label="重置缩放" title="恢复适应屏幕" onClick={reset}>
          适应
        </button>
      </div>
      <div className="media-zoom-hint">拖动平移 · 滚轮/双指缩放 · 双击放大或还原</div>
    </div>
  );
}
