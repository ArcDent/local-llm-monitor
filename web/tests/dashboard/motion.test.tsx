import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/preact';
import { useRef } from 'preact/hooks';
import { OdometerText, tokenizeOdometerText } from '../../src/components/OdometerText';
import { useSlidingGlider } from '../../src/components/useSlidingGlider';
import { createSurfaceMorphController } from '../../src/components/surfaceMorph';
import {
  alignCubicChainsForMorph,
  buildPathFromNormalizedSegs,
  createMultiSeriesMorphController,
  evalCubicBezier,
  extractContinuousPoints,
  pointsToNormalizedCubicSegs,
} from '../../src/charts/motion';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('OdometerText', () => {
  it('preserves pure textContent and keeps right-to-left integer keys stable across magnitude changes', () => {
    const a = tokenizeOdometerText('9.8');
    const b = tokenizeOdometerText('10.2');
    expect(a.map(t => t.key)).toEqual(['int-0', 'dot', 'frac-0']);
    expect(b.map(t => t.key)).toEqual(['int-1', 'int-0', 'dot', 'frac-0']);

    const { container, rerender } = render(<OdometerText value="22.5" />);
    expect(container.textContent).toBe('22.5');
    const reels = [...container.querySelectorAll<HTMLElement>('.od-reel')];
    expect(reels.map(el => el.style.getPropertyValue('--od-val'))).toEqual(['2', '2', '5']);

    rerender(<OdometerText value="不可用" />);
    expect(container.textContent).toBe('不可用');
    expect(container.querySelector('.od-reel')).toBeNull();
  });
});

describe('useSlidingGlider', () => {
  it('syncs active item geometry into CSS variables and updates on selection change', () => {
    function Harness({ active }: { active: string }) {
      const trackRef = useRef<HTMLDivElement>(null);
      const gliderRef = useRef<HTMLSpanElement>(null);
      useSlidingGlider(trackRef, gliderRef, 'button[aria-pressed="true"]', active);
      return <div ref={trackRef} class="seg">
        <span ref={gliderRef} class="seg-glider" />
        <button aria-pressed={active === 'a'}>A</button>
        <button aria-pressed={active === 'b'}>B</button>
      </div>;
    }

    const { container, rerender } = render(<Harness active="a" />);
    const buttons = container.querySelectorAll('button');
    Object.defineProperty(buttons[0], 'offsetLeft', { value: 2, configurable: true });
    Object.defineProperty(buttons[0], 'offsetTop', { value: 2, configurable: true });
    Object.defineProperty(buttons[0], 'offsetWidth', { value: 48, configurable: true });
    Object.defineProperty(buttons[0], 'offsetHeight', { value: 26, configurable: true });
    Object.defineProperty(buttons[1], 'offsetLeft', { value: 52, configurable: true });
    Object.defineProperty(buttons[1], 'offsetTop', { value: 2, configurable: true });
    Object.defineProperty(buttons[1], 'offsetWidth', { value: 64, configurable: true });
    Object.defineProperty(buttons[1], 'offsetHeight', { value: 26, configurable: true });

    rerender(<Harness active="b" />);
    const track = container.querySelector('.seg')!;
    const glider = container.querySelector<HTMLElement>('.seg-glider')!;
    expect(track.classList.contains('has-glider')).toBe(true);
    expect(glider.style.getPropertyValue('--glider-x')).toBe('52px');
    expect(glider.style.getPropertyValue('--glider-w')).toBe('64px');
    expect(glider.style.getPropertyValue('--glider-h')).toBe('26px');
  });
});

describe('chart cubic-Bezier morphing', () => {
  it('solves cubic-bezier monotonically and aligns chains of different lengths', () => {
    expect(evalCubicBezier(0.22, 1, 0.36, 1, 0)).toBe(0);
    expect(evalCubicBezier(0.22, 1, 0.36, 1, 1)).toBe(1);
    const mid = evalCubicBezier(0.22, 1, 0.36, 1, 0.5);
    expect(mid).toBeGreaterThan(0.5);
    expect(mid).toBeLessThan(1);

    const a = pointsToNormalizedCubicSegs([{ x: 0, y: 100 }, { x: 100, y: 40 }], 140, { leftX: 0, spanX: 100 });
    const b = pointsToNormalizedCubicSegs(
      [{ x: 0, y: 80 }, { x: 25, y: 30 }, { x: 50, y: 60 }, { x: 75, y: 20 }, { x: 100, y: 50 }],
      140,
      { leftX: 0, spanX: 100 },
    );
    const { alignedFrom, alignedTo } = alignCubicChainsForMorph(a, b);
    expect(alignedFrom.length).toBe(alignedTo.length);
    expect(alignedTo.length).toBeGreaterThanOrEqual(4);
    const path = buildPathFromNormalizedSegs(alignedTo, 0, 100);
    expect(path.startsWith('M0 80C')).toBe(true);
  });

  it('refuses to bridge missing values or time gaps', () => {
    const id = (v: number) => v;
    expect(extractContinuousPoints([
      { ts: 0, value: 1 },
      { ts: 2, value: null },
      { ts: 4, value: 3 },
    ], id, id)).toBeNull();
    expect(extractContinuousPoints([
      { ts: 0, value: 1 },
      { ts: 10, value: 3 },
    ], id, id, 3)).toBeNull();
    expect(extractContinuousPoints([
      { ts: 0, value: 1 },
      { ts: 2, value: 3 },
      { ts: 4, value: 2 },
    ], id, id, 3)).toHaveLength(3);
  });

  it('morphs SVG paths over 240ms and lands on exact finalLineD', () => {
    let now = 1000;
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      frames.push(cb);
      return frames.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const container = document.createElement('div');
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, width: 400, height: 164, right: 400, bottom: 164, x: 0, y: 0, toJSON: () => ({}),
    });
    const lineEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    const areaEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');

    const ctrl = createMultiSeriesMorphController({ durationMs: 240 });
    const segs1 = pointsToNormalizedCubicSegs([{ x: 46, y: 120 }, { x: 246, y: 60 }], 142, { leftX: 46, spanX: 200 });
    const segs2 = pointsToNormalizedCubicSegs([{ x: 46, y: 40 }, { x: 246, y: 100 }], 142, { leftX: 46, spanX: 200 });

    ctrl.morphSeries({
      containerEl: container,
      leftX: 46,
      spanX: 200,
      bottomY: 142,
      items: [{ key: 's1', lineEl, areaEl, nextTopSegs: segs1, nextBaseSegs: null, finalLineD: 'M46 120L246 60', finalAreaD: 'M46 120L246 60L246 142L46 142Z' }],
    });
    expect(lineEl.getAttribute('d')).toBe('M46 120L246 60');

    ctrl.morphSeries({
      containerEl: container,
      leftX: 46,
      spanX: 200,
      bottomY: 142,
      items: [{ key: 's1', lineEl, areaEl, nextTopSegs: segs2, nextBaseSegs: null, finalLineD: 'M46 40L246 100', finalAreaD: 'M46 40L246 100L246 142L46 142Z' }],
    });
    expect(frames.length).toBe(1);
    now = 1120;
    act(() => frames.shift()!(now));
    expect(lineEl.getAttribute('d')).toContain('C');
    expect(lineEl.getAttribute('d')).not.toBe('M46 40L246 100');

    now = 1260;
    act(() => frames.shift()!(now));
    expect(lineEl.getAttribute('d')).toBe('M46 40L246 100');
    expect(areaEl.getAttribute('d')).toBe('M46 40L246 100L246 142L46 142Z');
  });
});

describe('surfaceMorph', () => {
  it('applies geometry morph and directional content swap between sibling anchors', () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      frames.push(cb);
      return frames.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const pop = document.createElement('aside');
    const content = document.createElement('div');
    pop.appendChild(content);
    vi.spyOn(pop, 'getBoundingClientRect').mockReturnValue({
      left: 520, top: 140, width: 392, height: 260, right: 912, bottom: 400, x: 520, y: 140, toJSON: () => ({}),
    });
    Object.defineProperty(pop, 'offsetWidth', { value: 392, configurable: true });
    Object.defineProperty(pop, 'offsetHeight', { value: 260, configurable: true });

    const ctrl = createSurfaceMorphController();
    const started = ctrl.morphFrom(pop, { left: 260, top: 140, width: 392, height: 180 }, {
      contentEl: content,
      direction: 1,
      animateContent: true,
      measureTarget: () => {
        pop.style.left = '520px';
        pop.style.top = '140px';
      },
    });
    expect(started).toBe(true);
    expect(pop.style.left).toBe('260px');
    expect(pop.style.height).toBe('180px');
    expect(content.style.getPropertyValue('--llm-swap-x')).toBe('8px');
    expect(content.classList.contains('is-content-enter-from')).toBe(true);

    frames.shift()!(16);
    expect(pop.classList.contains('is-morphing')).toBe(true);
    expect(pop.style.left).toBe('520px');
    expect(pop.style.height).toBe('260px');
    expect(content.classList.contains('is-content-entering')).toBe(true);

    ctrl.cancel(pop);
    expect(pop.classList.contains('is-morphing')).toBe(false);
    expect(pop.style.width).toBe('');
    expect(pop.style.height).toBe('');
  });
});
