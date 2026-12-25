import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { t } from '../../i18n';
import { still, tween, TURN_MS, type Handle } from '../../motion/core';
import { qrPath } from './qr';

/** 每格至少这么多个物理像素，再小手机扫不出来。 */
const LEAST = 4;

/** 二维码。每格都是整数个物理像素，放大只换成更大的整数，静止时不缩放图形。onTight 表示窗口太窄放不下。 */
export function QrCode({ grid, onTight }: { grid: number[][]; onTight: () => void }) {
  const { size, d } = useMemo(() => qrPath(grid), [grid]);
  const stage = useRef<HTMLDivElement>(null), plate = useRef<HTMLDivElement>(null), svg = useRef<SVGSVGElement>(null), button = useRef<HTMLButtonElement>(null);
  const big = useRef(false), run = useRef<Handle | null>(null), loose = useRef<AbortController | null>(null);
  const [view, setView] = useState({ tight: false, zoom: false, big: false });

  /** 平时和放大后每格的 CSS 像素，放不下时返回 null。 */
  function cells() {
    const el = stage.current!, card = el.closest<HTMLElement>('.modal-card')!, scroll = el.closest<HTMLElement>('.modal-scroll')!, dpr = window.devicePixelRatio || 1;
    const tall = Number.parseFloat(getComputedStyle(card).maxHeight) - (card.offsetHeight - scroll.offsetHeight) - 56, most = Math.floor((el.clientWidth - 2) * dpr / size);
    if (!(most >= LEAST)) return null;
    const normal = Math.min(most, Math.max(LEAST, Math.round(4 * dpr)));
    return { normal: normal / dpr, large: Math.max(normal, Math.min(most, Math.floor(tall * dpr / size))) / dpr };
  }
  /** base 是图形自己的大小，途中一直用大的那张跟着外框缩放，到位才换成目标大小。 */
  function put(side: number, base = side) {
    for (const [el, px] of [[plate.current!, side], [svg.current!, base]] as const) Object.assign(el.style, { width: `${px}px`, height: `${px}px` });
    svg.current!.style.transform = side === base ? '' : `scale(${side / base})`;
  }
  function halt() {
    run.current?.cancel();
    run.current = null;
    loose.current?.abort();
  }
  function fit(moving = false) {
    const at = cells();
    if (!at) { halt(); big.current = false; setView({ tight: true, zoom: false, big: false }); onTight(); return; }
    // 变大不到一成半就不给放大。
    const zoom = at.large / at.normal >= 1.15;
    if (!zoom) {
      big.current = false;
      if (document.activeElement === button.current) stage.current!.closest('.modal-card')!.querySelector<HTMLElement>('.manual-bar [data-verb="copy"], [data-verb="copy"]')?.focus({ preventScroll: true });
    }
    setView({ tight: false, zoom, big: big.current });
    const side = (big.current ? at.large : at.normal) * size, from = Number.parseFloat(plate.current!.style.width) || side, most = Math.max(from, side);
    halt();
    if (!moving || still()) { put(side); return; }
    put(from, most);
    // 用户自己滚了就不再替他滚。
    const scroll = stage.current!.closest<HTMLElement>('.modal-scroll')!, off = loose.current = new AbortController();
    for (const type of ['wheel', 'touchstart', 'keydown']) scroll.addEventListener(type, () => off.abort(), { signal: off.signal, passive: true });
    run.current = tween(TURN_MS, p => {
      put(from + (side - from) * p, most);
      if (off.signal.aborted || !big.current) return;
      // 尽量露出「缩小」，但二维码的上边不能滚出去。
      const box = scroll.getBoundingClientRect(), low = button.current!.getBoundingClientRect().bottom - box.bottom + 4, top = plate.current!.getBoundingClientRect().top - box.top - 2;
      if (low > 0) scroll.scrollTop += Math.max(0, Math.min(low, top));
    }, () => { run.current = null; off.abort(); put(side); });
  }
  useLayoutEffect(() => {
    fit();
    const again = () => fit();
    window.addEventListener('resize', again);
    return () => { window.removeEventListener('resize', again); halt(); };
  }, []);

  return <div ref={stage} class="qr-stage">
    <div ref={plate} class="qr-plate" hidden={view.tight}><svg ref={svg} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={t('qrLabel')} shape-rendering="crispEdges">
      <rect width={size} height={size} fill="#FFFFFF" /><path d={d} fill="#151B2B" /></svg></div>
    {view.tight && <p class="field-hint">{t('qrNarrow')}</p>}
    <button ref={button} type="button" class="btn sm" hidden={!view.zoom} aria-expanded={view.big} onClick={() => { big.current = !big.current; fit(true); }}>{t(view.big ? 'qrShrink' : 'qrZoom')}</button>
  </div>;
}
