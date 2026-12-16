import type { ComponentChildren, VNode } from 'preact';
import { computed, signal, type ReadonlySignal, type Signal } from '@preact/signals';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  canAnimateInBrowser,
  captureBox,
  elementCenterX,
  resolveHorizontalDirection,
  type BoxRect,
} from './motion';
import { createSurfaceMorphController, type SurfaceMorphController } from './surfaceMorph';
import '../styles/motion.css';

export const HOVER_BRIDGE_MS = 85;
export const HOVER_CLOSE_MS = 165;

const DEFAULT_KEY = 'default';
const DEFAULT_VIEWPORT_MARGIN = 12;
const DEFAULT_ANCHOR_GAP = 8;
const MIN_POPOVER_HEIGHT = 120;
const TOUCH_COMPAT_WINDOW_MS = 500;

let nextSurfaceSeq = 0;

export type HoverSurfaceMode = 'tooltip' | 'dialog';

export type HoverPlacement =
  | 'bottom-start'
  | 'bottom-end'
  | 'top-start'
  | 'top-end'
  | 'right-start'
  | 'right-end'
  | 'left-start'
  | 'left-end';

export interface ComputedHoverPosition {
  left: number;
  top: number;
  maxHeight: number;
  side: 'top' | 'bottom' | 'left' | 'right';
  align: 'start' | 'end';
}

/**
 * Global counter of view-freezing contributors (e.g. chart cursor, resource/throughput
 * breakdown popovers, user manual pause). Non-freezing action popovers (GPU controls,
 * topbar identity/status capsule, instance quick actions, HelpTip) must not increment this.
 */
export const samplingFreezeCount: Signal<number> = signal(0);

/** Derived global flag indicating whether dashboard live sampling is currently frozen. */
export const isSamplingFrozen: ReadonlySignal<boolean> = computed(() => samplingFreezeCount.value > 0);

/**
 * Registers a view-freeze contributor while `active` is true.
 * Closing a non-freezing action popover never touches this counter or clears manual pause.
 */
export function useSamplingFreeze(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    samplingFreezeCount.value += 1;
    return () => {
      samplingFreezeCount.value = Math.max(0, samplingFreezeCount.value - 1);
    };
  }, [active]);
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

function parsePlacement(placement: HoverPlacement): {
  side: 'top' | 'bottom' | 'left' | 'right';
  align: 'start' | 'end';
} {
  const [side, align] = placement.split('-') as ['top' | 'bottom' | 'left' | 'right', 'start' | 'end'];
  return { side, align };
}

export function computeHoverPosition(
  anchor: BoxRect,
  popSize: { width: number; height: number },
  viewport: { width: number; height: number },
  placement: HoverPlacement = 'bottom-end',
  opts?: { margin?: number; gap?: number },
): ComputedHoverPosition {
  const margin = opts?.margin ?? DEFAULT_VIEWPORT_MARGIN;
  const gap = opts?.gap ?? DEFAULT_ANCHOR_GAP;
  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);
  const popW = Math.min(Math.max(1, popSize.width), Math.max(1, vw - margin * 2));
  const popH = Math.max(1, popSize.height);
  const maxViewportH = Math.max(MIN_POPOVER_HEIGHT, vh - margin * 2);

  const parsed = parsePlacement(placement);
  let side = parsed.side;
  let align = parsed.align;

  const spaceBelow = vh - margin - (anchor.top + anchor.height + gap);
  const spaceAbove = anchor.top - gap - margin;
  const spaceRight = vw - margin - (anchor.left + anchor.width + gap);
  const spaceLeft = anchor.left - gap - margin;

  if (side === 'left' || side === 'right') {
    if (popW > spaceRight && popW > spaceLeft) {
      side = spaceBelow >= spaceAbove ? 'bottom' : 'top';
    } else if (side === 'right' && popW > spaceRight && spaceLeft > spaceRight) {
      side = 'left';
    } else if (side === 'left' && popW > spaceLeft && spaceRight > spaceLeft) {
      side = 'right';
    }
  }

  if (side === 'bottom' || side === 'top') {
    if (side === 'bottom' && popH > spaceBelow && spaceAbove > spaceBelow) {
      side = 'top';
    } else if (side === 'top' && popH > spaceAbove && spaceBelow > spaceAbove) {
      side = 'bottom';
    }

    const startLeft = anchor.left;
    const endLeft = anchor.left + anchor.width - popW;
    if (align === 'start' && startLeft + popW > vw - margin && endLeft >= margin) {
      align = 'end';
    } else if (align === 'end' && endLeft < margin && startLeft + popW <= vw - margin) {
      align = 'start';
    }

    const rawLeft = align === 'start' ? startLeft : endLeft;
    const left = clamp(rawLeft, margin, vw - popW - margin);

    const sideSpace = side === 'bottom' ? spaceBelow : spaceAbove;
    const maxHeight = sideSpace >= MIN_POPOVER_HEIGHT
      ? Math.min(maxViewportH, sideSpace)
      : maxViewportH;
    const effH = Math.min(popH, maxHeight);
    const rawTop = side === 'bottom'
      ? anchor.top + anchor.height + gap
      : anchor.top - gap - effH;
    const top = clamp(rawTop, margin, vh - effH - margin);

    return { left, top, maxHeight, side, align };
  }

  // Horizontal side ('left' | 'right')
  const startTop = anchor.top;
  const endTop = anchor.top + anchor.height - popH;
  if (align === 'start' && startTop + popH > vh - margin && endTop >= margin) {
    align = 'end';
  } else if (align === 'end' && endTop < margin && startTop + popH <= vh - margin) {
    align = 'start';
  }

  const maxHeight = maxViewportH;
  const effH = Math.min(popH, maxHeight);
  const rawTop = align === 'start'
    ? startTop
    : anchor.top + anchor.height - effH;
  const top = clamp(rawTop, margin, vh - effH - margin);
  const rawLeft = side === 'right'
    ? anchor.left + anchor.width + gap
    : anchor.left - gap - popW;
  const left = clamp(rawLeft, margin, vw - popW - margin);

  return { left, top, maxHeight, side, align };
}

function positionSurfaceEl(
  popEl: HTMLElement,
  anchorEl: HTMLElement | null,
  placement: HoverPlacement,
): void {
  if (!anchorEl || typeof anchorEl.getBoundingClientRect !== 'function') return;
  const anchor = anchorEl.getBoundingClientRect();
  if (!(anchor.width > 0) || !(anchor.height > 0)) return;
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;

  // Measure unconstrained content height before clamping maxHeight.
  const prevMaxH = popEl.style.maxHeight;
  popEl.style.maxHeight = '';
  const popW = popEl.offsetWidth || Math.min(392, vw - DEFAULT_VIEWPORT_MARGIN * 2);
  const popH = popEl.offsetHeight || 120;
  popEl.style.maxHeight = prevMaxH;

  const pos = computeHoverPosition(
    { left: anchor.left, top: anchor.top, width: anchor.width, height: anchor.height },
    { width: popW, height: popH },
    { width: vw, height: vh },
    placement,
  );

  popEl.style.left = `${Math.round(pos.left)}px`;
  popEl.style.top = `${Math.round(pos.top)}px`;
  popEl.style.maxHeight = `${Math.round(pos.maxHeight)}px`;
  popEl.dataset.side = pos.side;
  popEl.dataset.align = pos.align;
  popEl.classList.toggle('is-above', pos.side === 'top');
}

export interface UseHoverPopoverOptions<K extends string = string> {
  mode?: HoverSurfaceMode;
  bridgeDelayMs?: number;
  disabled?: boolean;
  onOpenChange?: (activeKey: K | null, pinned: boolean) => void;
}

export interface HoverTriggerProps {
  ref: (el: HTMLElement | null) => void;
  onTouchStart: () => void;
  onPointerDown: (e: PointerEvent) => void;
  onPointerEnter: (e: PointerEvent) => void;
  onPointerLeave: (e: PointerEvent) => void;
  onMouseEnter: (e: MouseEvent) => void;
  onMouseLeave: (e: MouseEvent) => void;
  onFocus: (e: FocusEvent) => void;
  onBlur: (e: FocusEvent) => void;
  onClick: (e: MouseEvent) => void;
  onKeyDown: (e: KeyboardEvent) => void;
  'aria-expanded'?: 'true' | 'false';
  'aria-haspopup'?: 'dialog';
  'aria-controls'?: string;
  'aria-describedby'?: string;
}

export interface HoverSurfaceBindings<K extends string = string> {
  activeKey: K | null;
  open: boolean;
  pinned: boolean;
  mode: HoverSurfaceMode;
  surfaceId: string;
  anchorsRef: { current: Map<K, HTMLElement> };
  surfaceRef: { current: HTMLElement | null };
  setSurfaceEl: (el: HTMLElement | null) => void;
  openFor: (key: K, opts?: { pin?: boolean }) => void;
  close: (opts?: { restoreFocus?: boolean }) => void;
  togglePin: (key: K) => void;
  cancelCloseTimer: () => void;
  scheduleClose: () => void;
  onSurfacePointerEnter: (e: PointerEvent) => void;
  onSurfacePointerLeave: (e: PointerEvent) => void;
  onSurfaceMouseEnter: (e: MouseEvent) => void;
  onSurfaceMouseLeave: (e: MouseEvent) => void;
  onSurfaceFocusOut: (e: FocusEvent) => void;
  onSurfaceKeyDown: (e: KeyboardEvent) => void;
  getTriggerProps: (
    key?: K,
    opts?: {
      disabled?: boolean;
      ref?: (el: HTMLElement | null) => void;
      shouldIgnoreLeave?: (e: PointerEvent | MouseEvent) => boolean;
    },
  ) => HoverTriggerProps;
}

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(el => {
    if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') return false;
    if (el.closest('[inert], [hidden]')) return false;
    return true;
  });
}

function hasDomProp(target: object, prop: string): boolean {
  return prop in target;
}

function isFocusableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.matches('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]')) {
    return true;
  }
  const tabIndex = target.getAttribute('tabindex');
  return tabIndex !== null && Number(tabIndex) >= 0;
}

export function useHoverPopover<K extends string = string>(
  options: UseHoverPopoverOptions<K> = {},
): HoverSurfaceBindings<K> {
  const mode: HoverSurfaceMode = options.mode ?? 'tooltip';
  const bridgeDelayMs = options.bridgeDelayMs ?? HOVER_BRIDGE_MS;
  const globalDisabled = Boolean(options.disabled);

  const [state, setState] = useState<{ activeKey: K | null; pinned: boolean }>({
    activeKey: null,
    pinned: false,
  });

  const surfaceIdRef = useRef('');
  if (!surfaceIdRef.current) surfaceIdRef.current = `hover-surface-${++nextSurfaceSeq}`;

  const anchorsRef = useRef<Map<K, HTMLElement>>(new Map());
  const anchorCleanupsRef = useRef<Map<K, { el: HTMLElement; cleanup: () => void }>>(new Map());
  const triggerDisabledRef = useRef<Map<K, boolean>>(new Map());
  const triggerIgnoreLeaveRef = useRef<Map<K, ((e: PointerEvent | MouseEvent) => boolean) | undefined>>(new Map());
  const surfaceRef = useRef<HTMLElement | null>(null);
  const activeKeyRef = useRef<K | null>(state.activeKey);
  const pinnedRef = useRef(state.pinned);
  const lastTriggerRef = useRef<HTMLElement | null>(null);
  const leaveTimerRef = useRef(0);
  const pointerInsideRef = useRef(false);
  const lastTouchAtRef = useRef(-Infinity);
  const suppressFocusOpenRef = useRef(false);
  const onOpenChangeRef = useRef(options.onOpenChange);
  onOpenChangeRef.current = options.onOpenChange;
  const globalDisabledRef = useRef(globalDisabled);
  globalDisabledRef.current = globalDisabled;

  activeKeyRef.current = state.activeKey;
  pinnedRef.current = state.pinned;

  const isRecentTouch = useCallback(() => {
    const delta = Date.now() - lastTouchAtRef.current;
    return delta >= 0 && delta < TOUCH_COMPAT_WINDOW_MS;
  }, []);

  const cancelCloseTimer = useCallback(() => {
    if (leaveTimerRef.current) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = 0;
    }
  }, []);

  const isNodeWithinDomain = useCallback((node: Node | null): boolean => {
    if (!node) return false;
    if (surfaceRef.current?.contains(node)) return true;
    for (const anchor of anchorsRef.current.values()) {
      if (anchor.contains(node)) return true;
    }
    return false;
  }, []);

  const isEventWithinDomain = useCallback((e: Event): boolean => {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    for (const item of path) {
      if (item === surfaceRef.current) return true;
      if (item instanceof Node) {
        if (surfaceRef.current?.contains(item)) return true;
        for (const anchor of anchorsRef.current.values()) {
          if (anchor === item || anchor.contains(item)) return true;
        }
      }
    }
    return false;
  }, []);

  const isFocusWithinDomain = useCallback((): boolean => {
    if (typeof document === 'undefined') return false;
    return isNodeWithinDomain(document.activeElement);
  }, [isNodeWithinDomain]);

  const commitState = useCallback((nextKey: K | null, nextPinned: boolean) => {
    const prevKey = activeKeyRef.current;
    const prevPinned = pinnedRef.current;
    if (prevKey === nextKey && prevPinned === nextPinned) return;
    activeKeyRef.current = nextKey;
    pinnedRef.current = nextPinned;
    if (nextKey !== null) {
      const anchor = anchorsRef.current.get(nextKey);
      if (anchor) lastTriggerRef.current = anchor;
    }
    setState({ activeKey: nextKey, pinned: nextPinned });
    onOpenChangeRef.current?.(nextKey, nextPinned);
  }, []);

  const restoreFocusToTrigger = useCallback((key: K | null) => {
    const trigger = (key !== null ? anchorsRef.current.get(key) : null) ?? lastTriggerRef.current;
    if (trigger && trigger.isConnected && !trigger.matches(':disabled')) {
      suppressFocusOpenRef.current = true;
      trigger.focus();
      queueMicrotask(() => {
        suppressFocusOpenRef.current = false;
      });
    }
  }, []);

  const close = useCallback((opts?: { restoreFocus?: boolean }) => {
    cancelCloseTimer();
    const prevKey = activeKeyRef.current;
    if (prevKey === null) return;
    pointerInsideRef.current = false;
    commitState(null, false);
    if (opts?.restoreFocus) {
      restoreFocusToTrigger(prevKey);
    }
  }, [cancelCloseTimer, commitState, restoreFocusToTrigger]);

  const openFor = useCallback((key: K, opts?: { pin?: boolean }) => {
    if (globalDisabled) return;
    cancelCloseTimer();
    const nextPinned = opts?.pin !== undefined
      ? opts.pin
      : (activeKeyRef.current === key ? pinnedRef.current : false);
    commitState(key, nextPinned);
  }, [cancelCloseTimer, commitState, globalDisabled]);

  const togglePin = useCallback((key: K) => {
    if (globalDisabled) return;
    cancelCloseTimer();
    if (activeKeyRef.current === key && pinnedRef.current) {
      commitState(null, false);
      return;
    }
    commitState(key, true);
  }, [cancelCloseTimer, commitState, globalDisabled]);

  const scheduleClose = useCallback(() => {
    cancelCloseTimer();
    pointerInsideRef.current = false;
    if (pinnedRef.current || activeKeyRef.current === null) return;
    // Crossing the gap between trigger and surface takes time even with reduced motion.
    leaveTimerRef.current = window.setTimeout(() => {
      leaveTimerRef.current = 0;
      if (pinnedRef.current || pointerInsideRef.current || isFocusWithinDomain()) return;
      commitState(null, false);
    }, bridgeDelayMs);
  }, [bridgeDelayMs, cancelCloseTimer, commitState, isFocusWithinDomain]);

  const handleDomainFocusLeave = useCallback((e: FocusEvent) => {
    const next = e.relatedTarget as Node | null;
    if (isNodeWithinDomain(next)) {
      cancelCloseTimer();
      return;
    }
    if (pinnedRef.current) {
      if (next === null || next === document.body || next === document.documentElement) {
        return;
      }
      close({ restoreFocus: false });
      return;
    }
    if (next !== null) {
      close({ restoreFocus: false });
      return;
    }
    if (!pointerInsideRef.current) {
      close({ restoreFocus: false });
    }
  }, [cancelCloseTimer, close, isNodeWithinDomain]);

  const onSurfaceKeyDown = useCallback((e: KeyboardEvent) => {
    if (mode !== 'dialog' || e.key !== 'Tab' || activeKeyRef.current === null) return;
    const focusables = getFocusableElements(surfaceRef.current);
    if (e.shiftKey) {
      if (!focusables.length || e.target === focusables[0] || e.target === surfaceRef.current) {
        const trigger = anchorsRef.current.get(activeKeyRef.current) ?? lastTriggerRef.current;
        if (trigger && trigger.isConnected && !trigger.matches(':disabled')) {
          e.preventDefault();
          cancelCloseTimer();
          trigger.focus();
        }
      }
      return;
    }
    if (!focusables.length || e.target === focusables[focusables.length - 1]) {
      close({ restoreFocus: false });
    }
  }, [cancelCloseTimer, close, mode]);

  const setSurfaceEl = useCallback((el: HTMLElement | null) => {
    surfaceRef.current = el;
  }, []);

  const onSurfacePointerEnter = useCallback((e: PointerEvent) => {
    if (e.pointerType === 'touch') {
      lastTouchAtRef.current = Date.now();
      return;
    }
    pointerInsideRef.current = true;
    cancelCloseTimer();
  }, [cancelCloseTimer]);

  const onSurfacePointerLeave = useCallback((e: PointerEvent) => {
    if (e.pointerType === 'touch') return;
    pointerInsideRef.current = false;
    scheduleClose();
  }, [scheduleClose]);

  const onSurfaceMouseEnter = useCallback(() => {
    if (isRecentTouch()) return;
    pointerInsideRef.current = true;
    cancelCloseTimer();
  }, [cancelCloseTimer, isRecentTouch]);

  const onSurfaceMouseLeave = useCallback(() => {
    if (isRecentTouch()) return;
    pointerInsideRef.current = false;
    scheduleClose();
  }, [isRecentTouch, scheduleClose]);

  // Global Escape and outside-click dismissal while open.
  useEffect(() => {
    if (state.activeKey === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close({ restoreFocus: true });
    };
    const onOutsidePointer = (e: Event) => {
      if (activeKeyRef.current === null) return;
      if (isEventWithinDomain(e)) return;
      const focusInsideSurface = Boolean(
        typeof document !== 'undefined' && surfaceRef.current?.contains(document.activeElement),
      );
      const shouldRestore = focusInsideSurface && !isFocusableElement(e.target);
      close({ restoreFocus: shouldRestore });
    };
    const hasNativePointerDown = hasDomProp(document, 'onpointerdown');
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onOutsidePointer, true);
    if (!hasNativePointerDown) document.addEventListener('PointerDown', onOutsidePointer, true);
    document.addEventListener('mousedown', onOutsidePointer, true);
    document.addEventListener('click', onOutsidePointer, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onOutsidePointer, true);
      if (!hasNativePointerDown) document.removeEventListener('PointerDown', onOutsidePointer, true);
      document.removeEventListener('mousedown', onOutsidePointer, true);
      document.removeEventListener('click', onOutsidePointer, true);
    };
  }, [close, isEventWithinDomain, state.activeKey]);

  useEffect(() => {
    if (globalDisabled && activeKeyRef.current !== null) {
      close({ restoreFocus: false });
    }
  }, [close, globalDisabled]);

  useEffect(() => () => {
    cancelCloseTimer();
    for (const entry of anchorCleanupsRef.current.values()) {
      entry.cleanup();
    }
    anchorCleanupsRef.current.clear();
    anchorsRef.current.clear();
    triggerDisabledRef.current.clear();
    triggerIgnoreLeaveRef.current.clear();
  }, [cancelCloseTimer]);

  const handleHoverOpenKey = useCallback((key: K) => {
    if (globalDisabledRef.current || triggerDisabledRef.current.get(key)) return;
    pointerInsideRef.current = true;
    cancelCloseTimer();
    // Keep a pinned sibling panel intact while pointer brushes past other anchors.
    if (pinnedRef.current && activeKeyRef.current !== null && activeKeyRef.current !== key) {
      return;
    }
    openFor(key);
  }, [cancelCloseTimer, openFor]);

  const handleTriggerPointerDown = useCallback((e: PointerEvent) => {
    if (e.pointerType === 'touch') lastTouchAtRef.current = Date.now();
  }, []);

  const handleTriggerPointerEnter = useCallback((key: K, e: PointerEvent) => {
    if (e.pointerType === 'touch') {
      lastTouchAtRef.current = Date.now();
      return;
    }
    if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
    handleHoverOpenKey(key);
  }, [handleHoverOpenKey]);

  const handleTriggerPointerLeave = useCallback((key: K, e: PointerEvent) => {
    if (e.pointerType === 'touch') return;
    if (triggerIgnoreLeaveRef.current.get(key)?.(e)) return;
    pointerInsideRef.current = false;
    scheduleClose();
  }, [scheduleClose]);

  const hoverActionsRef = useRef({
    handleTriggerPointerDown,
    handleTriggerPointerEnter,
    handleTriggerPointerLeave,
  });
  hoverActionsRef.current = {
    handleTriggerPointerDown,
    handleTriggerPointerEnter,
    handleTriggerPointerLeave,
  };

  const getTriggerProps = useCallback((
    keyArg?: K,
    triggerOpts?: {
      disabled?: boolean;
      ref?: (el: HTMLElement | null) => void;
      shouldIgnoreLeave?: (e: PointerEvent | MouseEvent) => boolean;
    },
  ): HoverTriggerProps => {
    const key = (keyArg ?? (DEFAULT_KEY as K));
    const triggerDisabled = globalDisabled || Boolean(triggerOpts?.disabled);
    triggerDisabledRef.current.set(key, triggerDisabled);
    triggerIgnoreLeaveRef.current.set(key, triggerOpts?.shouldIgnoreLeave);
    const isCurrent = state.activeKey === key;

    const props: HoverTriggerProps = {
      ref: (el: HTMLElement | null) => {
        const existing = anchorCleanupsRef.current.get(key);
        if (existing?.el === el) {
          triggerOpts?.ref?.(el);
          return;
        }
        if (existing) {
          existing.cleanup();
          anchorCleanupsRef.current.delete(key);
          anchorsRef.current.delete(key);
        }
        if (el) {
          anchorsRef.current.set(key, el);
          if (!hasDomProp(el, 'onpointerenter')) {
            const onPD = (e: Event) => hoverActionsRef.current.handleTriggerPointerDown(e as PointerEvent);
            const onPE = (e: Event) => hoverActionsRef.current.handleTriggerPointerEnter(key, e as PointerEvent);
            const onPL = (e: Event) => hoverActionsRef.current.handleTriggerPointerLeave(key, e as PointerEvent);
            el.addEventListener('pointerdown', onPD);
            el.addEventListener('pointerenter', onPE);
            el.addEventListener('pointerleave', onPL);
            anchorCleanupsRef.current.set(key, {
              el,
              cleanup: () => {
                el.removeEventListener('pointerdown', onPD);
                el.removeEventListener('pointerenter', onPE);
                el.removeEventListener('pointerleave', onPL);
              },
            });
          } else {
            anchorCleanupsRef.current.set(key, { el, cleanup: () => {} });
          }
        }
        triggerOpts?.ref?.(el);
      },
      onTouchStart: () => { lastTouchAtRef.current = Date.now(); },
      onPointerDown: handleTriggerPointerDown,
      onPointerEnter: e => handleTriggerPointerEnter(key, e),
      onPointerLeave: e => handleTriggerPointerLeave(key, e),
      onMouseEnter: () => {
        if (isRecentTouch()) return;
        handleHoverOpenKey(key);
      },
      onMouseLeave: (e: MouseEvent) => {
        if (isRecentTouch()) return;
        if (triggerIgnoreLeaveRef.current.get(key)?.(e)) return;
        pointerInsideRef.current = false;
        scheduleClose();
      },
      onFocus: () => {
        if (triggerDisabled || isRecentTouch()) return;
        if (suppressFocusOpenRef.current) {
          suppressFocusOpenRef.current = false;
          return;
        }
        if (pinnedRef.current && activeKeyRef.current !== null && activeKeyRef.current !== key) {
          return;
        }
        openFor(key);
      },
      onBlur: handleDomainFocusLeave,
      onClick: () => {
        if (triggerDisabled) return;
        togglePin(key);
      },
      onKeyDown: (e: KeyboardEvent) => {
        if (e.key === 'Escape' && activeKeyRef.current !== null) {
          e.preventDefault();
          e.stopPropagation();
          close({ restoreFocus: true });
          return;
        }
        if (mode === 'dialog' && e.key === 'Tab' && !e.shiftKey && activeKeyRef.current === key) {
          const focusables = getFocusableElements(surfaceRef.current);
          if (focusables.length > 0) {
            e.preventDefault();
            cancelCloseTimer();
            focusables[0].focus();
            return;
          }
        }
        if ((e.key === 'Enter' || e.key === ' ') && !(e.currentTarget instanceof HTMLAnchorElement)) {
          if (triggerDisabled) return;
          e.preventDefault();
          togglePin(key);
        }
      },
    };

    if (mode === 'dialog') {
      props['aria-expanded'] = isCurrent ? 'true' : 'false';
      props['aria-haspopup'] = 'dialog';
      if (isCurrent) props['aria-controls'] = surfaceIdRef.current;
    } else if (isCurrent) {
      props['aria-describedby'] = surfaceIdRef.current;
    }

    return props;
  }, [
    cancelCloseTimer,
    close,
    globalDisabled,
    handleDomainFocusLeave,
    handleHoverOpenKey,
    handleTriggerPointerDown,
    handleTriggerPointerEnter,
    handleTriggerPointerLeave,
    isRecentTouch,
    mode,
    openFor,
    scheduleClose,
    state.activeKey,
    togglePin,
  ]);

  return useMemo(() => ({
    activeKey: state.activeKey,
    open: state.activeKey !== null,
    pinned: state.pinned,
    mode,
    surfaceId: surfaceIdRef.current,
    anchorsRef,
    surfaceRef,
    setSurfaceEl,
    openFor,
    close,
    togglePin,
    cancelCloseTimer,
    scheduleClose,
    onSurfacePointerEnter,
    onSurfacePointerLeave,
    onSurfaceMouseEnter,
    onSurfaceMouseLeave,
    onSurfaceFocusOut: handleDomainFocusLeave,
    onSurfaceKeyDown,
    getTriggerProps,
  }), [
    state.activeKey,
    state.pinned,
    mode,
    setSurfaceEl,
    openFor,
    close,
    togglePin,
    cancelCloseTimer,
    scheduleClose,
    onSurfacePointerEnter,
    onSurfacePointerLeave,
    onSurfaceMouseEnter,
    onSurfaceMouseLeave,
    handleDomainFocusLeave,
    onSurfaceKeyDown,
    getTriggerProps,
  ]);
}

export interface HoverSurfaceProps<K extends string = string> {
  controller?: HoverSurfaceBindings<K>;
  open?: boolean;
  activeKey?: K | null;
  anchor?: HTMLElement | null;
  anchors?: Partial<Record<K, HTMLElement | null>> | Map<K, HTMLElement>;
  mode?: HoverSurfaceMode;
  label?: string;
  id?: string;
  placement?: HoverPlacement;
  className?: string;
  freezeSampling?: boolean;
  morphKey?: string | number | boolean;
  onHoverEnter?: () => void;
  onHoverLeave?: () => void;
  onFocusOut?: (e: FocusEvent) => void;
  children: ComponentChildren | ((activeKey: K) => ComponentChildren);
}

function resolveAnchor<K extends string>(
  key: K,
  controller?: HoverSurfaceBindings<K>,
  anchor?: HTMLElement | null,
  anchors?: Partial<Record<K, HTMLElement | null>> | Map<K, HTMLElement>,
): HTMLElement | null {
  if (controller) {
    return controller.anchorsRef.current.get(key) ?? anchor ?? null;
  }
  if (anchors instanceof Map) {
    return anchors.get(key) ?? anchor ?? null;
  }
  if (anchors) {
    return anchors[key] ?? anchor ?? null;
  }
  return anchor ?? null;
}

export function HoverSurface<K extends string = string>({
  controller,
  open,
  activeKey,
  anchor,
  anchors,
  mode: modeProp,
  label,
  id,
  placement = 'bottom-end',
  className = '',
  freezeSampling = false,
  morphKey,
  onHoverEnter,
  onHoverLeave,
  onFocusOut,
  children,
}: HoverSurfaceProps<K>): VNode | null {
  const mode: HoverSurfaceMode = modeProp ?? controller?.mode ?? 'tooltip';
  const surfaceId = id ?? controller?.surfaceId;

  const currentKey: K | null = controller
    ? controller.activeKey
    : activeKey !== undefined
      ? activeKey
      : open
        ? (DEFAULT_KEY as K)
        : null;

  const isOpen = currentKey !== null;
  useSamplingFreeze(Boolean(freezeSampling && isOpen));

  const [renderedKey, setRenderedKey] = useState<K | null>(currentKey);
  const [closing, setClosing] = useState(false);

  const popRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const morphRef = useRef<SurfaceMorphController | null>(null);
  if (!morphRef.current) morphRef.current = createSurfaceMorphController();

  const prevKeyRef = useRef<K | null>(null);
  const prevAnchorXRef = useRef<number>(NaN);
  const prevMorphKeyRef = useRef<string | number | boolean | undefined>(morphKey);
  const lastRectRef = useRef<BoxRect | null>(null);
  const closeTimerRef = useRef(0);
  const snapshotRef = useRef<ComponentChildren>(null);

  if (currentKey !== null) {
    snapshotRef.current = typeof children === 'function' ? children(currentKey) : children;
  }

  // Manage open / sibling handoff / close animation lifecycle.
  useLayoutEffect(() => {
    if (closeTimerRef.current) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = 0;
    }
    if (currentKey !== null) {
      if (popRef.current) {
        lastRectRef.current = captureBox(popRef.current);
      }
      setClosing(false);
      setRenderedKey(currentKey);
      return;
    }
    if (renderedKey === null) return;
    if (!canAnimateInBrowser(popRef.current)) {
      morphRef.current?.cancel(popRef.current);
      setClosing(false);
      setRenderedKey(null);
      prevKeyRef.current = null;
      lastRectRef.current = null;
      return;
    }
    morphRef.current?.cancel(popRef.current);
    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = 0;
      setClosing(false);
      setRenderedKey(null);
      prevKeyRef.current = null;
      lastRectRef.current = null;
    }, HOVER_CLOSE_MS);
    return () => {
      if (closeTimerRef.current) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = 0;
      }
    };
  }, [currentKey, renderedKey]);

  // Position & trigger smooth geometry morph on sibling anchor handoff or async morphKey update.
  useLayoutEffect(() => {
    const popEl = popRef.current;
    if (!popEl || renderedKey === null || closing) return;
    const anchorEl = resolveAnchor(renderedKey, controller, anchor, anchors);
    const prevKey = prevKeyRef.current;
    const prevMorphKey = prevMorphKeyRef.current;
    const nextAnchorX = elementCenterX(anchorEl);

    if (prevKey === null) {
      popEl.classList.remove('is-instant', 'is-morphing', 'is-closing');
      positionSurfaceEl(popEl, anchorEl, placement);
      lastRectRef.current = captureBox(popEl);
    } else if (prevKey !== renderedKey) {
      const fromRect = lastRectRef.current ?? captureBox(popEl);
      const direction = resolveHorizontalDirection(prevAnchorXRef.current, nextAnchorX);
      morphRef.current?.morphFrom(popEl, fromRect, {
        contentEl: contentRef.current,
        direction,
        animateContent: true,
        measureTarget: () => positionSurfaceEl(popEl, anchorEl, placement),
      });
    } else if (morphKey !== undefined && prevMorphKey !== morphKey) {
      const fromRect = lastRectRef.current;
      morphRef.current?.morphFrom(popEl, fromRect, {
        contentEl: contentRef.current,
        direction: 0,
        animateContent: false,
        measureTarget: () => positionSurfaceEl(popEl, anchorEl, placement),
      });
    } else {
      positionSurfaceEl(popEl, anchorEl, placement);
      lastRectRef.current = captureBox(popEl);
    }

    prevKeyRef.current = renderedKey;
    prevAnchorXRef.current = nextAnchorX;
    prevMorphKeyRef.current = morphKey;
  }, [renderedKey, closing, controller, anchor, anchors, placement, morphKey]);

  // Re-clamp on ResizeObserver height changes, window resize, and scroll while open.
  useEffect(() => {
    if (renderedKey === null || closing) return;
    const sync = () => {
      const popEl = popRef.current;
      if (!popEl || popEl.classList.contains('is-morphing')) return;
      const anchorEl = resolveAnchor(renderedKey, controller, anchor, anchors);
      positionSurfaceEl(popEl, anchorEl, placement);
      lastRectRef.current = captureBox(popEl);
    };

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && contentRef.current) {
      ro = new ResizeObserver(() => { sync(); });
      ro.observe(contentRef.current);
    }

    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, true);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', sync);
      window.removeEventListener('scroll', sync, true);
    };
  }, [renderedKey, closing, controller, anchor, anchors, placement]);

  // In jsdom where onpointerenter is absent, also attach lowercase pointer listeners on the surface.
  useEffect(() => {
    const popEl = popRef.current;
    if (!popEl || renderedKey === null || closing || hasDomProp(popEl, 'onpointerenter')) return;
    const handlePointerEnter = (e: Event) => {
      const pe = e as PointerEvent;
      controller?.onSurfacePointerEnter(pe);
      if (pe.pointerType !== 'touch') onHoverEnter?.();
    };
    const handlePointerLeave = (e: Event) => {
      const pe = e as PointerEvent;
      controller?.onSurfacePointerLeave(pe);
      if (pe.pointerType !== 'touch') onHoverLeave?.();
    };
    popEl.addEventListener('pointerenter', handlePointerEnter);
    popEl.addEventListener('pointerleave', handlePointerLeave);
    return () => {
      popEl.removeEventListener('pointerenter', handlePointerEnter);
      popEl.removeEventListener('pointerleave', handlePointerLeave);
    };
  }, [renderedKey, closing, controller, onHoverEnter, onHoverLeave]);

  const controllerRef = useRef(controller);
  controllerRef.current = controller;

  useEffect(() => () => {
    if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
    morphRef.current?.cancel(popRef.current);
    controllerRef.current?.setSurfaceEl(null);
  }, []);

  const activeRenderKey = currentKey ?? renderedKey;
  if (activeRenderKey === null) return null;

  const isClosing = currentKey === null && closing;
  const content = currentKey !== null
    ? (typeof children === 'function' ? children(currentKey) : children)
    : snapshotRef.current;

  return <aside
    ref={el => {
      popRef.current = el;
      controller?.setSurfaceEl(el);
      if (!el) return;
      el.toggleAttribute('inert', isClosing);
      el.inert = isClosing;
    }}
    id={isClosing ? undefined : surfaceId}
    tabIndex={!isClosing && mode === 'dialog' ? -1 : undefined}
    class={`hover-surface${isClosing ? ' is-closing' : ''}${className ? ` ${className}` : ''}`}
    role={isClosing ? undefined : mode}
    aria-modal={!isClosing && mode === 'dialog' ? 'false' : undefined}
    aria-label={!isClosing && mode === 'dialog' ? label : undefined}
    aria-hidden={isClosing ? 'true' : undefined}
    onPointerEnter={e => {
      controller?.onSurfacePointerEnter(e);
      if (e.pointerType !== 'touch') onHoverEnter?.();
    }}
    onPointerLeave={e => {
      controller?.onSurfacePointerLeave(e);
      if (e.pointerType !== 'touch') onHoverLeave?.();
    }}
    onMouseEnter={e => {
      controller?.onSurfaceMouseEnter(e);
      onHoverEnter?.();
    }}
    onMouseLeave={e => {
      controller?.onSurfaceMouseLeave(e);
      onHoverLeave?.();
    }}
    onFocusOut={e => {
      controller?.onSurfaceFocusOut(e);
      onFocusOut?.(e);
    }}
    onKeyDown={e => {
      controller?.onSurfaceKeyDown(e);
    }}
  >
    <div ref={contentRef} class="hover-surface-content">
      {content}
    </div>
  </aside>;
}
