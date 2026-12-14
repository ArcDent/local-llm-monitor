import type { RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { canAnimateInBrowser } from './motion';

/**
 * Measures the active item inside a nav/segmented track and drives a GPU-composited sliding
 * background glider via CSS custom properties (`--glider-x/y/w/h`), arming `.is-ready` on the
 * next frame so initial placement snaps cleanly without gliding from (0, 0).
 */
export function useSlidingGlider(
  trackRef: RefObject<HTMLElement>,
  gliderRef: RefObject<HTMLElement>,
  activeSelector: string,
  activeKey: string | null,
) {
  const readyArmed = useRef(false);
  const rafId = useRef(0);

  const sync = () => {
    const track = trackRef.current;
    const glider = gliderRef.current;
    if (!track || !glider) return;
    const target = track.querySelector<HTMLElement>(activeSelector);
    if (!target || target.offsetWidth <= 0 || target.offsetHeight <= 0) {
      track.classList.remove('has-glider');
      return;
    }
    glider.style.setProperty('--glider-x', `${target.offsetLeft}px`);
    glider.style.setProperty('--glider-y', `${target.offsetTop}px`);
    glider.style.setProperty('--glider-w', `${target.offsetWidth}px`);
    glider.style.setProperty('--glider-h', `${target.offsetHeight}px`);
    track.classList.add('has-glider');

    if (!readyArmed.current) {
      readyArmed.current = true;
      if (canAnimateInBrowser(track)) {
        rafId.current = window.requestAnimationFrame(() => {
          rafId.current = 0;
          glider.classList.add('is-ready');
        });
      } else {
        glider.classList.add('is-ready');
      }
    }
  };

  useLayoutEffect(sync, [activeKey, activeSelector]);

  useEffect(() => {
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(track);
    window.addEventListener('resize', sync);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', sync);
      if (rafId.current) {
        window.cancelAnimationFrame(rafId.current);
        rafId.current = 0;
      }
    };
  }, [activeSelector]);
}
