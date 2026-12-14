/**
 * Shared browser animation capability checks and surface geometry morph helpers,
 * adapted from antigravity-usage-monitor's overlayHoverMotion.
 */

export interface BoxRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return Boolean(window.matchMedia('(prefers-reduced-motion: reduce)')?.matches);
}

export function canAnimateInBrowser(el?: Element | null): boolean {
  if (
    typeof window === 'undefined' ||
    typeof window.requestAnimationFrame !== 'function' ||
    typeof window.getComputedStyle !== 'function' ||
    prefersReducedMotion()
  ) {
    return false;
  }
  if (el && typeof el.getBoundingClientRect === 'function') {
    const r = el.getBoundingClientRect();
    if (!(r.width > 0) || !(r.height > 0)) {
      return false;
    }
  }
  return true;
}

export function canAnimateLayout(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof window.requestAnimationFrame !== 'function' ||
    typeof window.getComputedStyle !== 'function' ||
    prefersReducedMotion()
  ) {
    return false;
  }
  // jsdom reports zero layout boxes on body/root; skip async transition delays in headless DOM tests.
  const bodyRect = typeof document !== 'undefined' ? document.body?.getBoundingClientRect?.() : null;
  if (!bodyRect || !(bodyRect.width > 0)) {
    return false;
  }
  return true;
}

export function captureBox(el: Element | null): BoxRect | null {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null;
  const r = el.getBoundingClientRect();
  if (!(r.width > 0) || !(r.height > 0)) return null;
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

export function resolveHorizontalDirection(prevX: number, nextX: number): -1 | 0 | 1 {
  if (!Number.isFinite(prevX) || !Number.isFinite(nextX)) return 0;
  const delta = nextX - prevX;
  if (Math.abs(delta) < 2) return 0;
  return delta > 0 ? 1 : -1;
}

export function elementCenterX(el: Element | null): number {
  const r = el?.getBoundingClientRect?.();
  if (!r || !(r.width > 0)) return NaN;
  return r.left + r.width / 2;
}
