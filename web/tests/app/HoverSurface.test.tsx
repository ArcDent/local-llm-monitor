import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HOVER_BRIDGE_MS,
  HoverSurface,
  computeHoverPosition,
  isSamplingFrozen,
  samplingFreezeCount,
  useHoverPopover,
  useSamplingFreeze,
} from '../../src/components/HoverSurface';
import { HelpTip } from '../../src/components/HelpTip';

function dispatchPointer(el: Element, type: string, pointerType: 'mouse' | 'pen' | 'touch') {
  const bubbles = type !== 'pointerenter' && type !== 'pointerleave';
  const event = new MouseEvent(type, { bubbles, cancelable: true });
  Object.defineProperty(event, 'pointerType', { value: pointerType });
  fireEvent(el, event);
}

function resetFreeze() {
  samplingFreezeCount.value = 0;
}

afterEach(() => {
  cleanup();
  resetFreeze();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('computeHoverPosition', () => {
  it('supports 8-direction placements and flips cleanly at viewport edges', () => {
    const viewport = { width: 800, height: 600 };
    const size = { width: 240, height: 180 };

    // Bottom-end fits normally when space below and left is sufficient.
    const normal = computeHoverPosition({ left: 400, top: 100, width: 120, height: 32 }, size, viewport, 'bottom-end');
    expect(normal.side).toBe('bottom');
    expect(normal.align).toBe('end');
    expect(normal.left).toBe(280);
    expect(normal.top).toBe(140);

    // Near bottom edge: bottom-start flips to top-start.
    const flipUp = computeHoverPosition({ left: 100, top: 500, width: 100, height: 32 }, size, viewport, 'bottom-start');
    expect(flipUp.side).toBe('top');
    expect(flipUp.align).toBe('start');
    expect(flipUp.top).toBe(500 - 8 - 180);

    // Near right edge: bottom-start flips horizontal align to end.
    const flipAlignEnd = computeHoverPosition({ left: 680, top: 100, width: 100, height: 32 }, size, viewport, 'bottom-start');
    expect(flipAlignEnd.side).toBe('bottom');
    expect(flipAlignEnd.align).toBe('end');
    expect(flipAlignEnd.left).toBe(540);

    // Near left edge: bottom-end flips horizontal align to start.
    const flipAlignStart = computeHoverPosition({ left: 20, top: 100, width: 100, height: 32 }, size, viewport, 'bottom-end');
    expect(flipAlignStart.side).toBe('bottom');
    expect(flipAlignStart.align).toBe('start');
    expect(flipAlignStart.left).toBe(20);

    // Near right edge: right-start flips to left-start.
    const flipLeft = computeHoverPosition({ left: 650, top: 120, width: 100, height: 32 }, size, viewport, 'right-start');
    expect(flipLeft.side).toBe('left');
    expect(flipLeft.left).toBe(650 - 8 - 240);

    // Near left edge: left-end flips to right-end.
    const flipRight = computeHoverPosition({ left: 40, top: 300, width: 80, height: 32 }, size, viewport, 'left-end');
    expect(flipRight.side).toBe('right');
    expect(flipRight.left).toBe(40 + 80 + 8);

    // Tall content exceeding viewport clamps maxHeight and keeps top inside viewport margin.
    const tall = computeHoverPosition({ left: 200, top: 260, width: 120, height: 32 }, { width: 240, height: 900 }, viewport, 'bottom-start');
    expect(tall.maxHeight).toBeLessThanOrEqual(viewport.height - 24);
    expect(tall.top).toBeGreaterThanOrEqual(12);
  });
});

describe('HoverSurface and useHoverPopover', () => {
  it('keeps interactive dialog open across 85ms bridge when Tab moves focus inside, and restores focus on Escape', () => {
    vi.useFakeTimers();

    function Demo() {
      const pop = useHoverPopover({ mode: 'dialog' });
      return <div>
        <button type="button" {...pop.getTriggerProps('panel')}>打开面板</button>
        <button type="button">外部按钮</button>
        <HoverSurface controller={pop} mode="dialog" label="快捷控制">
          <button type="button">重启实例</button>
          <input aria-label="备注" />
        </HoverSurface>
      </div>;
    }

    render(<Demo />);
    const trigger = screen.getByRole('button', { name: '打开面板' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.pointerEnter(trigger, { pointerType: 'mouse' });
    const dialog = screen.getByRole('dialog', { name: '快捷控制' });
    expect(dialog.getAttribute('aria-modal')).toBe('false');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    // Moving focus from trigger into an inner button must not close the dialog even after 85ms pointer leave.
    const innerBtn = screen.getByRole('button', { name: '重启实例' });
    trigger.focus();
    fireEvent.pointerLeave(trigger, { pointerType: 'mouse' });
    innerBtn.focus();
    fireEvent.blur(trigger, { relatedTarget: innerBtn });

    act(() => { vi.advanceTimersByTime(HOVER_BRIDGE_MS + 50); });
    expect(screen.getByRole('dialog', { name: '快捷控制' })).toBe(dialog);

    // Pressing Escape closes the dialog and returns focus to the trigger without immediately reopening it.
    fireEvent.keyDown(innerBtn, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('ignores touch pointerenter hover and toggles cleanly on click and outside click', () => {
    function Demo() {
      const pop = useHoverPopover({ mode: 'dialog' });
      return <div>
        <button type="button" {...pop.getTriggerProps('card')}>显卡 0</button>
        <div data-testid="outside">空白区域</div>
        <HoverSurface controller={pop} mode="dialog" label="显卡面板">
          <span>RTX 4080</span>
        </HoverSurface>
      </div>;
    }

    render(<Demo />);
    const trigger = screen.getByRole('button', { name: '显卡 0' });

    // Touch pointerenter must NOT open the hover surface, even if followed by compat mouseenter.
    dispatchPointer(trigger, 'pointerdown', 'touch');
    dispatchPointer(trigger, 'pointerenter', 'touch');
    fireEvent.mouseEnter(trigger);
    expect(screen.queryByRole('dialog')).toBeNull();

    // Explicit click opens and pins it.
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: '显卡面板' })).toBeTruthy();

    // Clicking outside closes it.
    fireEvent.pointerDown(screen.getByTestId('outside'));
    expect(screen.queryByRole('dialog')).toBeNull();

    // Second click on trigger opens, third click closes.
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: '显卡面板' })).toBeTruthy();
    fireEvent.click(trigger);
    expect(screen.queryByRole('dialog')).toBeNull();

    // Stylus (pen) pointerenter DOES open on hover.
    dispatchPointer(trigger, 'pointerenter', 'pen');
    expect(screen.getByRole('dialog', { name: '显卡面板' })).toBeTruthy();
  });

  it('supports shared morph group handoff, reduced-motion 85ms bridge, and ResizeObserver reclamping', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }));
    const observers: Array<{ el: Element; cb: ResizeObserverCallback }> = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(private cb: ResizeObserverCallback) {}
      observe(el: Element) { observers.push({ el, cb: this.cb }); }
      disconnect() {
        for (let i = observers.length - 1; i >= 0; i--) {
          if (observers[i].cb === this.cb) observers.splice(i, 1);
        }
      }
    });

    vi.useFakeTimers();
    let surfaceHeight = 140;

    function GroupDemo() {
      const pop = useHoverPopover<'vram' | 'memory'>({ mode: 'tooltip' });
      return <div>
        <button type="button" {...pop.getTriggerProps('vram')}>显存</button>
        <button type="button" {...pop.getTriggerProps('memory')}>内存</button>
        <HoverSurface controller={pop} mode="tooltip" placement="bottom-end" freezeSampling>
          {key => <span>{key === 'vram' ? '显存明细' : '内存明细'}</span>}
        </HoverSurface>
      </div>;
    }

    render(<GroupDemo />);
    const vramBtn = screen.getByRole('button', { name: '显存' });
    const memBtn = screen.getByRole('button', { name: '内存' });
    vi.spyOn(vramBtn, 'getBoundingClientRect').mockReturnValue(new DOMRect(420, 480, 120, 32));
    vi.spyOn(memBtn, 'getBoundingClientRect').mockReturnValue(new DOMRect(560, 480, 120, 32));
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(800);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(600);

    fireEvent.mouseEnter(vramBtn);
    const tip = screen.getByRole('tooltip');
    expect(tip.textContent).toBe('显存明细');
    expect(samplingFreezeCount.value).toBe(1);
    expect(isSamplingFrozen.value).toBe(true);

    // ResizeObserver recalculates vertical placement when content grows near bottom edge.
    Object.defineProperty(tip, 'offsetWidth', { get: () => 260, configurable: true });
    Object.defineProperty(tip, 'offsetHeight', { get: () => surfaceHeight, configurable: true });
    surfaceHeight = 260;
    expect(observers.length).toBeGreaterThan(0);
    act(() => {
      observers[0].cb([] as ResizeObserverEntry[], {} as ResizeObserver);
    });
    expect(tip.classList.contains('is-above')).toBe(true);
    expect(parseInt(tip.style.top, 10)).toBeLessThan(480);

    // Handoff to sibling anchor within 85ms bridge stays open and keeps freeze count at 1.
    fireEvent.mouseLeave(vramBtn);
    act(() => { vi.advanceTimersByTime(50); });
    expect(screen.getByRole('tooltip')).toBe(tip);
    fireEvent.mouseEnter(memBtn);
    act(() => { vi.advanceTimersByTime(100); });
    expect(screen.getByRole('tooltip').textContent).toBe('内存明细');
    expect(samplingFreezeCount.value).toBe(1);

    // Leaving surface closes after 85ms even under reduced motion and unfreezes sampling.
    fireEvent.mouseLeave(memBtn);
    act(() => { vi.advanceTimersByTime(HOVER_BRIDGE_MS); });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(samplingFreezeCount.value).toBe(0);
    expect(isSamplingFrozen.value).toBe(false);
  });

  it('decouples non-freezing action popovers from manual pause and view-freeze contributors', () => {
    function FreezeDemo({ manualPaused }: { manualPaused: boolean }) {
      useSamplingFreeze(manualPaused);
      const actionPop = useHoverPopover({ mode: 'dialog' });
      return <div>
        <button type="button" {...actionPop.getTriggerProps('status')}>状态胶囊</button>
        <HoverSurface controller={actionPop} mode="dialog" label="连接状态" freezeSampling={false}>
          <span>已暂停</span>
        </HoverSurface>
      </div>;
    }

    const { rerender } = render(<FreezeDemo manualPaused={true} />);
    expect(samplingFreezeCount.value).toBe(1);
    expect(isSamplingFrozen.value).toBe(true);

    // Opening and closing a non-freezing action popover never alters samplingFreezeCount or clears manual pause.
    const trigger = screen.getByRole('button', { name: '状态胶囊' });
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: '连接状态' })).toBeTruthy();
    expect(samplingFreezeCount.value).toBe(1);

    fireEvent.click(trigger);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(samplingFreezeCount.value).toBe(1);
    expect(isSamplingFrozen.value).toBe(true);

    rerender(<FreezeDemo manualPaused={false} />);
    expect(samplingFreezeCount.value).toBe(0);
    expect(isSamplingFrozen.value).toBe(false);
  });

  it('tabs into shared dialog from trigger, returns on Shift+Tab, closes past last control, and preserves pinned panel on sibling focus', () => {
    function MultiTriggerDemo() {
      const pop = useHoverPopover<'first' | 'second'>({ mode: 'dialog' });
      return <div>
        <button type="button" {...pop.getTriggerProps('first')}>触发器 1</button>
        <button type="button" {...pop.getTriggerProps('second')}>触发器 2</button>
        <HoverSurface controller={pop} mode="dialog" label="共享操作面板">
          {key => <>
            <button type="button">{key === 'first' ? '卡 1 按钮' : '卡 2 按钮'}</button>
            <input aria-label={key === 'first' ? '卡 1 备注' : '卡 2 备注'} />
          </>}
        </HoverSurface>
      </div>;
    }

    render(<MultiTriggerDemo />);
    const firstTrigger = screen.getByRole('button', { name: '触发器 1' });
    const secondTrigger = screen.getByRole('button', { name: '触发器 2' });

    // Focusing trigger 1 opens dialog; pressing Tab enters its first focusable control rather than jumping to trigger 2.
    act(() => { firstTrigger.focus(); });
    fireEvent.focus(firstTrigger);
    const dialog = screen.getByRole('dialog', { name: '共享操作面板' });
    const firstInnerBtn = screen.getByRole('button', { name: '卡 1 按钮' });
    const firstInput = screen.getByLabelText('卡 1 备注');

    fireEvent.keyDown(firstTrigger, { key: 'Tab' });
    expect(document.activeElement).toBe(firstInnerBtn);
    expect(screen.getByRole('dialog', { name: '共享操作面板' })).toBe(dialog);

    // Shift+Tab on first focusable control returns focus to trigger 1 without closing.
    fireEvent.keyDown(firstInnerBtn, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(firstTrigger);
    expect(screen.getByRole('dialog', { name: '共享操作面板' })).toBe(dialog);

    // Tab on last focusable control closes the dialog so focus can leave cleanly.
    act(() => { firstInput.focus(); });
    fireEvent.keyDown(firstInput, { key: 'Tab' });
    expect(screen.queryByRole('dialog')).toBeNull();

    // Pinning trigger 1 protects the dialog from being overwritten when trigger 2 receives focus.
    fireEvent.click(firstTrigger);
    expect(screen.getByRole('button', { name: '卡 1 按钮' })).toBeTruthy();
    act(() => { secondTrigger.focus(); });
    fireEvent.focus(secondTrigger);
    expect(screen.getByRole('button', { name: '卡 1 按钮' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '卡 2 按钮' })).toBeNull();
  });
});

describe('HelpTip', () => {
  it('renders a real accessible ? button with tooltip and interactive dialog modes', () => {
    render(<div>
      <HelpTip label="开机顺序说明">后序自启实例会等待前序就绪。</HelpTip>
      <HelpTip label="远程恢复命令" mode="dialog">
        <code>local-llm-monitor open</code>
      </HelpTip>
    </div>);

    const tipBtn = screen.getByRole('button', { name: '开机顺序说明' });
    expect(tipBtn.tagName).toBe('BUTTON');
    expect(tipBtn.getAttribute('type')).toBe('button');

    // Keyboard focus opens tooltip; Escape closes and keeps focus on trigger.
    fireEvent.focus(tipBtn);
    expect(screen.getByRole('tooltip').textContent).toContain('后序自启实例会等待前序就绪。');
    fireEvent.keyDown(tipBtn, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(document.activeElement).toBe(tipBtn);

    // Dialog mode supports click pinning and non-modal role="dialog".
    const cmdBtn = screen.getByRole('button', { name: '远程恢复命令' });
    fireEvent.click(cmdBtn);
    const dialog = screen.getByRole('dialog', { name: '远程恢复命令' });
    expect(dialog.getAttribute('aria-modal')).toBe('false');
    expect(dialog.textContent).toContain('local-llm-monitor open');
    expect(samplingFreezeCount.value).toBe(0);
  });
});
