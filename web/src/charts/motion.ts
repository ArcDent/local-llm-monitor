/**
 * Smooth 240ms normalized cubic-Bezier chain subdivision morphing for SVG line and area charts,
 * adapted from antigravity-usage-monitor's chartMotion.js.
 *
 * Strictly preserves missing-data honesty: series containing internal missing gaps skip curve
 * interpolation and snap directly to exact broken paths so gaps are never bridged.
 */

import { canAnimateInBrowser } from '../components/motion';
import type { Sample, Scale } from './geometry';

export const CHART_CURVE_MORPH_MS = 240;

export interface Point2D {
  x: number;
  y: number;
}

export interface CubicSeg {
  u0: number;
  y0: number;
  cu1: number;
  cy1: number;
  cu2: number;
  cy2: number;
  u3: number;
  y3: number;
}

export function evalCubicBezier(x1: number, y1: number, x2: number, y2: number, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 16; i++) {
    const s = (lo + hi) * 0.5;
    const inv = 1 - s;
    const bx = 3 * inv * inv * s * x1 + 3 * inv * s * s * x2 + s * s * s;
    if (bx < t) lo = s;
    else hi = s;
  }
  const s = (lo + hi) * 0.5;
  const inv = 1 - s;
  return 3 * inv * inv * s * y1 + 3 * inv * s * s * y2 + s * s * s;
}

export function pointsToNormalizedCubicSegs(
  pts: Point2D[],
  bottomY: number,
  { leftX = 0, spanX = 0, tension = 0.36 }: { leftX?: number; spanX?: number; tension?: number } = {},
): CubicSeg[] {
  const n = pts.length;
  const invT = 1 - tension;
  if (n === 0) {
    return [{ u0: 0, y0: bottomY, cu1: tension, cy1: bottomY, cu2: invT, cy2: bottomY, u3: 1, y3: bottomY }];
  }
  if (n === 1) {
    const py = pts[0].y;
    const uMid = spanX > 0 && Number.isFinite(pts[0].x)
      ? Math.max(0, Math.min(1, (pts[0].x - leftX) / spanX))
      : 0.5;
    return [
      { u0: uMid, y0: py, cu1: uMid, cy1: py, cu2: uMid, cy2: py, u3: uMid, y3: py },
    ];
  }

  const useCoordU = spanX > 0 && Number.isFinite(pts[0].x);
  const segs: CubicSeg[] = [];
  let prevU = useCoordU ? Math.max(0, Math.min(1, (pts[0].x - leftX) / spanX)) : 0;
  let prevY = pts[0].y;

  for (let i = 1; i < n; i++) {
    const rawU = useCoordU
      ? Math.max(0, Math.min(1, (pts[i].x - leftX) / spanX))
      : i / (n - 1);
    const u3 = Math.max(prevU, rawU);
    const y3 = pts[i].y;
    if (u3 - prevU <= 1e-6 && i < n - 1 && Math.abs(y3 - prevY) < 0.05) {
      continue;
    }
    const safeU3 = u3 - prevU <= 1e-6 ? Math.min(1, prevU + 1e-5) : u3;
    const du = safeU3 - prevU;
    segs.push({
      u0: prevU,
      y0: prevY,
      cu1: prevU + du * tension,
      cy1: prevY,
      cu2: safeU3 - du * tension,
      cy2: y3,
      u3: safeU3,
      y3,
    });
    prevU = safeU3;
    prevY = y3;
  }

  if (segs.length === 0) {
    return [{ u0: prevU, y0: prevY, cu1: prevU, cy1: prevY, cu2: prevU, cy2: prevY, u3: prevU, y3: prevY }];
  }
  return segs;
}

function solveCubicParamForU(seg: CubicSeg, targetU: number): number {
  if (targetU <= seg.u0) return 0;
  if (targetU >= seg.u3) return 1;
  let lo = 0;
  let hi = 1;
  for (let it = 0; it < 20; it++) {
    const s = (lo + hi) * 0.5;
    const inv = 1 - s;
    const u =
      inv * inv * inv * seg.u0 +
      3 * inv * inv * s * seg.cu1 +
      3 * inv * s * s * seg.cu2 +
      s * s * s * seg.u3;
    if (u < targetU) lo = s;
    else hi = s;
  }
  return (lo + hi) * 0.5;
}

function splitCubicAt(seg: CubicSeg, s: number): [CubicSeg, CubicSeg] {
  const u01 = seg.u0 + (seg.cu1 - seg.u0) * s;
  const y01 = seg.y0 + (seg.cy1 - seg.y0) * s;
  const u12 = seg.cu1 + (seg.cu2 - seg.cu1) * s;
  const y12 = seg.cy1 + (seg.cy2 - seg.cy1) * s;
  const u23 = seg.cu2 + (seg.u3 - seg.cu2) * s;
  const y23 = seg.cy2 + (seg.y3 - seg.cy2) * s;

  const u012 = u01 + (u12 - u01) * s;
  const y012 = y01 + (y12 - y01) * s;
  const u123 = u12 + (u23 - u12) * s;
  const y123 = y12 + (y23 - y12) * s;

  const u0123 = u012 + (u123 - u012) * s;
  const y0123 = y012 + (y123 - y012) * s;

  return [
    { u0: seg.u0, y0: seg.y0, cu1: u01, cy1: y01, cu2: u012, cy2: y012, u3: u0123, y3: y0123 },
    { u0: u0123, y0: y0123, cu1: u123, cy1: y123, cu2: u23, cy2: y23, u3: seg.u3, y3: seg.y3 },
  ];
}

function extractCubicSubsegment(seg: CubicSeg, uStart: number, uEnd: number): CubicSeg {
  const s0 = solveCubicParamForU(seg, uStart);
  const s1 = solveCubicParamForU(seg, uEnd);
  if (s0 <= 1e-7 && s1 >= 1 - 1e-7) return { ...seg };
  const right = s0 <= 1e-7 ? seg : splitCubicAt(seg, s0)[1];
  const remSpan = 1 - s0;
  const localS1 = remSpan > 1e-9 ? Math.min(1, Math.max(0, (s1 - s0) / remSpan)) : 1;
  const sub = localS1 >= 1 - 1e-7 ? { ...right } : splitCubicAt(right, localS1)[0];
  sub.u0 = uStart;
  sub.u3 = uEnd;
  return sub;
}

export function alignCubicChainsForMorph(fromSegs: CubicSeg[], toSegs: CubicSeg[]): {
  alignedFrom: CubicSeg[];
  alignedTo: CubicSeg[];
} {
  const fStart = fromSegs[0].u0;
  const fEnd = fromSegs[fromSegs.length - 1].u3;
  const fSpan = fEnd - fStart;

  const tStart = toSegs[0].u0;
  const tEnd = toSegs[toSegs.length - 1].u3;
  const tSpan = tEnd - tStart;

  const rawTau = [0, 1];
  const pushKnots = (segs: CubicSeg[], start: number, span: number) => {
    if (!(span > 1e-6)) return;
    for (let i = 0; i < segs.length; i++) {
      rawTau.push(Math.max(0, Math.min(1, (segs[i].u0 - start) / span)));
      rawTau.push(Math.max(0, Math.min(1, (segs[i].u3 - start) / span)));
    }
  };
  pushKnots(toSegs, tStart, tSpan);
  pushKnots(fromSegs, fStart, fSpan);

  rawTau.sort((a, b) => a - b);
  const tauKnots = [0];
  for (let i = 1; i < rawTau.length; i++) {
    if (rawTau[i] - tauKnots[tauKnots.length - 1] > 1e-5) {
      tauKnots.push(rawTau[i]);
    }
  }
  if (tauKnots.length === 1) tauKnots.push(1);
  else tauKnots[tauKnots.length - 1] = 1;

  const subdivide = (segs: CubicSeg[], start: number, span: number) => {
    const out: CubicSeg[] = new Array(tauKnots.length - 1);
    let j = 0;
    for (let k = 0; k < tauKnots.length - 1; k++) {
      const ta = tauKnots[k];
      const tb = tauKnots[k + 1];
      if (!(span > 1e-6)) {
        const s0 = segs[0];
        out[k] = { u0: start, y0: s0.y0, cu1: start, cy1: s0.y0, cu2: start, cy2: s0.y3, u3: start, y3: s0.y3 };
        continue;
      }
      const ua = start + ta * span;
      const ub = start + tb * span;
      const umid = (ua + ub) * 0.5;
      while (j < segs.length - 1 && segs[j].u3 < umid) j++;
      out[k] = extractCubicSubsegment(segs[j], ua, ub);
    }
    return out;
  };

  return {
    alignedFrom: subdivide(fromSegs, fStart, fSpan),
    alignedTo: subdivide(toSegs, tStart, tSpan),
  };
}

export function buildPathFromNormalizedSegs(segs: CubicSeg[], leftX: number, spanX: number): string {
  const xAt = (u: number) => +(leftX + u * spanX).toFixed(1);
  let d = `M${xAt(segs[0].u0)} ${+segs[0].y0.toFixed(1)}`;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    d += `C${xAt(s.cu1)} ${+s.cy1.toFixed(1)},${xAt(s.cu2)} ${+s.cy2.toFixed(1)},${xAt(s.u3)} ${+s.y3.toFixed(1)}`;
  }
  return d;
}

function buildReverseCubicToPath(segs: CubicSeg[], leftX: number, spanX: number): string {
  const xAt = (u: number) => +(leftX + u * spanX).toFixed(1);
  let d = '';
  for (let i = segs.length - 1; i >= 0; i--) {
    const s = segs[i];
    d += `C${xAt(s.cu2)} ${+s.cy2.toFixed(1)},${xAt(s.cu1)} ${+s.cy1.toFixed(1)},${xAt(s.u0)} ${+s.y0.toFixed(1)}`;
  }
  return d;
}

/**
 * Extracts a single contiguous valid run from points. Returns null if fewer than 2 valid points
 * exist or if any internal missing-value/time gap splits the series into multiple runs.
 */
export function extractContinuousPoints(
  points: Sample[],
  x: Scale,
  y: Scale,
  maxGap = Infinity,
): Point2D[] | null {
  const pts: Point2D[] = [];
  let lastValidTS = -Infinity;
  let sawGapAfterValid = false;

  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.value === null) {
      if (pts.length > 0) sawGapAfterValid = true;
      continue;
    }
    if (sawGapAfterValid || (lastValidTS !== -Infinity && p.ts - lastValidTS > maxGap)) {
      return null;
    }
    pts.push({ x: x(p.ts), y: y(p.value) });
    lastValidTS = p.ts;
  }
  return pts.length >= 2 ? pts : null;
}

export function extractContinuousBand(
  points: (Sample & { base: number })[],
  x: Scale,
  y: Scale,
  maxGap = Infinity,
): { top: Point2D[]; base: Point2D[] } | null {
  const top: Point2D[] = [];
  const base: Point2D[] = [];
  let lastValidTS = -Infinity;
  let sawGapAfterValid = false;

  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.value === null) {
      if (top.length > 0) sawGapAfterValid = true;
      continue;
    }
    if (sawGapAfterValid || (lastValidTS !== -Infinity && p.ts - lastValidTS > maxGap)) {
      return null;
    }
    const px = x(p.ts);
    top.push({ x: px, y: y(p.value) });
    base.push({ x: px, y: y(p.base) });
    lastValidTS = p.ts;
  }
  return top.length >= 2 ? { top, base } : null;
}

export interface SeriesMorphItem {
  key: string;
  lineEl: SVGPathElement | null;
  areaEl: SVGPathElement | null;
  nextTopSegs: CubicSeg[] | null;
  nextBaseSegs: CubicSeg[] | null;
  finalLineD: string;
  finalAreaD: string;
}

interface StoredSeries {
  committedTop: CubicSeg[];
  liveTop: CubicSeg[] | null;
  committedBase: CubicSeg[] | null;
  liveBase: CubicSeg[] | null;
}

export interface MultiSeriesMorphController {
  morphSeries(opts: {
    containerEl: Element | null;
    items: SeriesMorphItem[];
    leftX: number;
    spanX: number;
    bottomY: number;
    skipMorph?: boolean;
  }): void;
  cancel(): void;
  reset(): void;
}

export function createMultiSeriesMorphController(
  { durationMs = CHART_CURVE_MORPH_MS }: { durationMs?: number } = {},
): MultiSeriesMorphController {
  let rafId = 0;
  const stateByKey = new Map<string, StoredSeries>();

  function cancel() {
    if (rafId && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(rafId);
    }
    rafId = 0;
  }

  function reset() {
    cancel();
    stateByKey.clear();
  }

  function patchD(el: SVGPathElement | null, d: string) {
    if (el && el.getAttribute('d') !== d) {
      el.setAttribute('d', d);
    }
  }

  function maxChainDelta(aList: CubicSeg[], bList: CubicSeg[], spanX: number): number {
    let delta = 0;
    for (let i = 0; i < bList.length; i++) {
      const a = aList[i];
      const b = bList[i];
      delta = Math.max(
        delta,
        Math.abs(b.y0 - a.y0),
        Math.abs(b.cy1 - a.cy1),
        Math.abs(b.cy2 - a.cy2),
        Math.abs(b.y3 - a.y3),
        Math.abs(b.u0 - a.u0) * spanX,
        Math.abs(b.u3 - a.u3) * spanX,
      );
    }
    return delta;
  }

  function interpChain(from: CubicSeg[], to: CubicSeg[], dst: CubicSeg[], ease: number) {
    for (let i = 0; i < to.length; i++) {
      const a = from[i];
      const b = to[i];
      const cur = dst[i];
      cur.u0 = a.u0 + (b.u0 - a.u0) * ease;
      cur.y0 = a.y0 + (b.y0 - a.y0) * ease;
      cur.cu1 = a.cu1 + (b.cu1 - a.cu1) * ease;
      cur.cy1 = a.cy1 + (b.cy1 - a.cy1) * ease;
      cur.cu2 = a.cu2 + (b.cu2 - a.cu2) * ease;
      cur.cy2 = a.cy2 + (b.cy2 - a.cy2) * ease;
      cur.u3 = a.u3 + (b.u3 - a.u3) * ease;
      cur.y3 = a.y3 + (b.y3 - a.y3) * ease;
    }
  }

  function morphSeries({
    containerEl,
    items,
    leftX,
    spanX,
    bottomY,
    skipMorph = false,
  }: {
    containerEl: Element | null;
    items: SeriesMorphItem[];
    leftX: number;
    spanX: number;
    bottomY: number;
    skipMorph?: boolean;
  }) {
    cancel();
    const canAnim = !skipMorph && canAnimateInBrowser(containerEl);
    const activeKeys = new Set<string>();

    interface Job {
      it: SeriesMorphItem;
      state: StoredSeries;
      fromTop: CubicSeg[];
      toTop: CubicSeg[];
      liveTop: CubicSeg[];
      fromBase: CubicSeg[] | null;
      toBase: CubicSeg[] | null;
      liveBase: CubicSeg[] | null;
    }
    const jobs: Job[] = [];

    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx];
      activeKeys.add(it.key);
      const prev = stateByKey.get(it.key);
      const prevTop = prev ? prev.liveTop ?? prev.committedTop : null;
      const prevBase = prev ? prev.liveBase ?? prev.committedBase : null;

      if (!it.nextTopSegs || it.nextTopSegs.length === 0) {
        stateByKey.delete(it.key);
        patchD(it.lineEl, it.finalLineD);
        patchD(it.areaEl, it.finalAreaD);
        continue;
      }

      if (!canAnim || !prevTop || prevTop.length === 0) {
        stateByKey.set(it.key, {
          committedTop: it.nextTopSegs,
          liveTop: null,
          committedBase: it.nextBaseSegs,
          liveBase: null,
        });
        patchD(it.lineEl, it.finalLineD);
        patchD(it.areaEl, it.finalAreaD);
        continue;
      }

      const { alignedFrom: fromTop, alignedTo: toTop } = alignCubicChainsForMorph(prevTop, it.nextTopSegs);
      let delta = maxChainDelta(fromTop, toTop, spanX);

      let fromBase: CubicSeg[] | null = null;
      let toBase: CubicSeg[] | null = null;
      if (it.areaEl && it.nextBaseSegs && it.nextBaseSegs.length > 0 && prevBase && prevBase.length > 0) {
        const aligned = alignCubicChainsForMorph(prevBase, it.nextBaseSegs);
        fromBase = aligned.alignedFrom;
        toBase = aligned.alignedTo;
        delta = Math.max(delta, maxChainDelta(fromBase, toBase, spanX));
      }

      if (delta < 0.25) {
        stateByKey.set(it.key, {
          committedTop: it.nextTopSegs,
          liveTop: null,
          committedBase: it.nextBaseSegs,
          liveBase: null,
        });
        patchD(it.lineEl, it.finalLineD);
        patchD(it.areaEl, it.finalAreaD);
        continue;
      }

      const liveTop = fromTop.map(s => ({ ...s }));
      const liveBase = fromBase ? fromBase.map(s => ({ ...s })) : null;
      const state: StoredSeries = {
        committedTop: it.nextTopSegs,
        liveTop,
        committedBase: it.nextBaseSegs,
        liveBase,
      };
      stateByKey.set(it.key, state);

      const writeFrame = () => {
        const topD = buildPathFromNormalizedSegs(liveTop, leftX, spanX);
        patchD(it.lineEl, topD);
        if (it.areaEl) {
          if (!it.finalAreaD) {
            patchD(it.areaEl, '');
          } else if (liveBase && liveBase.length > 0) {
            const lastBase = liveBase[liveBase.length - 1];
            const lastX = +(leftX + lastBase.u3 * spanX).toFixed(1);
            const revBase = buildReverseCubicToPath(liveBase, leftX, spanX);
            patchD(it.areaEl, `${topD}L${lastX} ${+lastBase.y3.toFixed(1)}${revBase}Z`);
          } else {
            const firstX = +(leftX + liveTop[0].u0 * spanX).toFixed(1);
            const lastX = +(leftX + liveTop[liveTop.length - 1].u3 * spanX).toFixed(1);
            patchD(it.areaEl, `${topD}L${lastX} ${bottomY}L${firstX} ${bottomY}Z`);
          }
        }
      };

      writeFrame();
      jobs.push({ it, state, fromTop, toTop, liveTop, fromBase, toBase, liveBase });
    }

    for (const k of Array.from(stateByKey.keys())) {
      if (!activeKeys.has(k)) stateByKey.delete(k);
    }

    if (jobs.length === 0) return;

    const startTs = performance.now();
    const step = (nowTs: number) => {
      const elapsed = Math.max(0, nowTs - startTs);
      const rawT = Math.min(1, elapsed / durationMs);
      if (rawT >= 1) {
        rafId = 0;
        for (let j = 0; j < jobs.length; j++) {
          const jb = jobs[j];
          jb.state.liveTop = null;
          jb.state.liveBase = null;
          patchD(jb.it.lineEl, jb.it.finalLineD);
          patchD(jb.it.areaEl, jb.it.finalAreaD);
        }
        return;
      }

      const ease = evalCubicBezier(0.22, 1, 0.36, 1, rawT);
      for (let j = 0; j < jobs.length; j++) {
        const jb = jobs[j];
        interpChain(jb.fromTop, jb.toTop, jb.liveTop, ease);
        if (jb.fromBase && jb.toBase && jb.liveBase) {
          interpChain(jb.fromBase, jb.toBase, jb.liveBase, ease);
        }
        const topD = buildPathFromNormalizedSegs(jb.liveTop, leftX, spanX);
        patchD(jb.it.lineEl, topD);
        if (jb.it.areaEl) {
          if (!jb.it.finalAreaD) {
            patchD(jb.it.areaEl, '');
          } else if (jb.liveBase && jb.liveBase.length > 0) {
            const lastBase = jb.liveBase[jb.liveBase.length - 1];
            const lastX = +(leftX + lastBase.u3 * spanX).toFixed(1);
            const revBase = buildReverseCubicToPath(jb.liveBase, leftX, spanX);
            patchD(jb.it.areaEl, `${topD}L${lastX} ${+lastBase.y3.toFixed(1)}${revBase}Z`);
          } else {
            const firstX = +(leftX + jb.liveTop[0].u0 * spanX).toFixed(1);
            const lastX = +(leftX + jb.liveTop[jb.liveTop.length - 1].u3 * spanX).toFixed(1);
            patchD(jb.it.areaEl, `${topD}L${lastX} ${bottomY}L${firstX} ${bottomY}Z`);
          }
        }
      }
      rafId = window.requestAnimationFrame(step);
    };

    rafId = window.requestAnimationFrame(step);
  }

  return { morphSeries, cancel, reset };
}
