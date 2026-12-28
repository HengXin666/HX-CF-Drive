// 可缩放的图片: 滚轮缩放 (以指针为中心), 双击在适应窗口与 100% 之间切换, 拖动平移, 双指缩放, + / - / 0 键
// 换图 (src 变) 时复位; 适应窗口状态下横向滑动交给 onSwipe (画廊切换)
import { type KeyboardEvent, type PointerEvent as RPointerEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '../../ui';
import { Icon } from '../Icon';

interface View { s: number; x: number; y: number }
const MAX = 8;

export function ZoomImage({ src, alt, onSwipe, onError }: { src: string; alt: string; onSwipe?: (d: number) => void; onError?: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const [fit, setFit] = useState(1);
  const [v, setV] = useState<View>({ s: 1, x: 0, y: 0 });
  const vRef = useRef(v);
  vRef.current = v;
  const atFit = Math.abs(v.s - fit) < 1e-3;

  // 平移不越界: 图比窗口小的方向居中
  const clamp = useCallback((n: View): View => {
    const b = box.current;
    if (!b || !nat) return n;
    const mx = Math.max(0, (nat.w * n.s - b.clientWidth) / 2);
    const my = Math.max(0, (nat.h * n.s - b.clientHeight) / 2);
    return { s: n.s, x: Math.min(mx, Math.max(-mx, n.x)), y: Math.min(my, Math.max(-my, n.y)) };
  }, [nat]);

  /** 缩放到 s, 保持窗口里 (px, py) 这一点不动; 坐标相对窗口中心 */
  const zoomTo = useCallback((s: number, px = 0, py = 0) => {
    const c = vRef.current;
    const ns = Math.min(Math.max(s, fit), Math.max(MAX, fit));
    const k = ns / c.s;
    setV(clamp({ s: ns, x: px - (px - c.x) * k, y: py - (py - c.y) * k }));
  }, [fit, clamp]);

  const fitRef = useRef(fit);
  const measure = useCallback((reset: boolean) => {
    const b = box.current;
    if (!b || !nat) return;
    const f = Math.min(1, b.clientWidth / nat.w, b.clientHeight / nat.h);
    // 原来就是适应窗口的, 窗口变了继续适应
    const was = Math.abs(vRef.current.s - fitRef.current) < 1e-3;
    fitRef.current = f;
    setFit(f);
    if (reset || was) setV({ s: f, x: 0, y: 0 });
  }, [nat]);
  useLayoutEffect(() => { setNat(null); }, [src]);
  useLayoutEffect(() => { measure(true); }, [measure]);
  useEffect(() => {
    const b = box.current;
    if (!b) return;
    const ro = new ResizeObserver(() => measure(false));
    ro.observe(b);
    return () => ro.disconnect();
  }, [measure]);

  // 滚轮要 preventDefault, React 的 onWheel 是被动监听, 只能手动挂
  useEffect(() => {
    const b = box.current;
    if (!b) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = b.getBoundingClientRect();
      zoomTo(vRef.current.s * Math.exp(-e.deltaY * 0.0015), e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2);
    };
    b.addEventListener('wheel', onWheel, { passive: false });
    return () => b.removeEventListener('wheel', onWheel);
  }, [zoomTo]);

  const rel = (e: { clientX: number; clientY: number }) => {
    const r = box.current!.getBoundingClientRect();
    return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 };
  };
  const toggle = (e: { clientX: number; clientY: number }) => {
    const p = rel(e);
    if (atFit) zoomTo(fit < 1 ? 1 : Math.min(MAX, fit * 2), p.x, p.y);
    else setV({ s: fit, x: 0, y: 0 });
  };

  // 指针: 一指拖动, 两指缩放
  const pts = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ x: number; y: number; vx: number; vy: number; d?: number; s?: number; moved: boolean } | null>(null);
  const start = () => {
    const [a, b] = [...pts.current.values()];
    const c = vRef.current;
    gesture.current = b
      ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, vx: c.x, vy: c.y, d: Math.hypot(a.x - b.x, a.y - b.y), s: c.s, moved: true }
      : { x: a.x, y: a.y, vx: c.x, vy: c.y, moved: false };
  };
  const down = (e: RPointerEvent) => {
    if (e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    pts.current.set(e.pointerId, rel(e));
    start();
  };
  const move = (e: RPointerEvent) => {
    if (!pts.current.has(e.pointerId) || !gesture.current) return;
    pts.current.set(e.pointerId, rel(e));
    const g = gesture.current;
    const [a, b] = [...pts.current.values()];
    if (b && g.d) {
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const ns = Math.min(Math.max(g.s! * (Math.hypot(a.x - b.x, a.y - b.y) / g.d), fit), Math.max(MAX, fit));
      const k = ns / g.s!;
      setV(clamp({ s: ns, x: mid.x - (g.x - g.vx) * k, y: mid.y - (g.y - g.vy) * k }));
    } else if (!b) {
      if (Math.abs(a.x - g.x) + Math.abs(a.y - g.y) > 4) g.moved = true;
      if (!atFit) setV(clamp({ s: vRef.current.s, x: g.vx + a.x - g.x, y: g.vy + a.y - g.y }));
    }
  };
  const up = (e: RPointerEvent) => {
    const p = pts.current.get(e.pointerId);
    pts.current.delete(e.pointerId);
    const g = gesture.current;
    if (p && g && !g.d && atFit && onSwipe && Math.abs(p.x - g.x) > 60 && Math.abs(p.x - g.x) > Math.abs(p.y - g.y) * 1.5) onSwipe(p.x < g.x ? 1 : -1);
    if (pts.current.size) start(); else gesture.current = null;
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === '+' || e.key === '=') zoomTo(vRef.current.s * 1.25);
    else if (e.key === '-') zoomTo(vRef.current.s / 1.25);
    else if (e.key === '0') setV({ s: fit, x: 0, y: 0 });
    else return;
    e.preventDefault();
  };

  const pct = Math.round(v.s * 100);
  return (
    <div className="group relative">
      <div
        ref={box}
        tabIndex={0}
        aria-label={`${alt}, 滚轮或 + / - 缩放, 双击切换适应窗口与 100%`}
        className="relative h-[72vh] touch-none select-none overflow-hidden rounded-lg bg-muted/30 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        style={{ cursor: atFit ? (fit < 1 ? 'zoom-in' : 'default') : gesture.current ? 'grabbing' : 'grab' }}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
        onDoubleClick={toggle} onKeyDown={onKey}
      >
        <img
          src={src} alt={alt} draggable={false} onError={onError}
          onLoad={(e) => setNat({ w: e.currentTarget.naturalWidth || 1, h: e.currentTarget.naturalHeight || 1 })}
          className="absolute top-1/2 left-1/2 max-w-none"
          style={nat
            ? { width: nat.w, height: nat.h, transform: `translate(-50%, -50%) translate(${v.x}px, ${v.y}px) scale(${v.s})`, imageRendering: v.s > 2 ? 'pixelated' : undefined }
            : { maxWidth: '100%', maxHeight: '100%', transform: 'translate(-50%, -50%)' }}
        />
      </div>
      {nat && (
        <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border bg-background/85 px-1 py-0.5 text-xs shadow-sm backdrop-blur">
          <Button size="icon-sm" variant="ghost" aria-label="缩小 (-)" title="缩小 (-)" onClick={() => zoomTo(v.s / 1.25)}><Icon name="zoomOut" /></Button>
          <button type="button" className="min-w-12 rounded px-1 tabular-nums text-muted-foreground hover:text-foreground" title="适应窗口 / 100% (0)"
            onClick={() => (atFit ? zoomTo(1) : setV({ s: fit, x: 0, y: 0 }))}>{pct}%</button>
          <Button size="icon-sm" variant="ghost" aria-label="放大 (+)" title="放大 (+)" onClick={() => zoomTo(v.s * 1.25)}><Icon name="zoomIn" /></Button>
        </div>
      )}
    </div>
  );
}
