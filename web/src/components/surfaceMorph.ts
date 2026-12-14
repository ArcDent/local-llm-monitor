import { canAnimateInBrowser, captureBox, type BoxRect } from './motion';

const MORPH_FALLBACK_MS = 245;
const CONTENT_SWAP_FALLBACK_MS = 225;
const CONTENT_SHIFT_PX = 8;

export interface SurfaceMorphController {
  morphFrom(
    el: HTMLElement,
    fromRect: BoxRect | null,
    opts: {
      contentEl?: HTMLElement | null;
      direction?: -1 | 0 | 1;
      animateContent?: boolean;
      measureTarget: () => void;
    },
  ): boolean;
  cancel(el?: HTMLElement | null): void;
}

/**
 * Geometry morph & directional content-swap controller for floating hover cards,
 * directly adapted from antigravity-usage-monitor's overlayHoverMotion.js.
 */
export function createSurfaceMorphController(): SurfaceMorphController {
  let morphTimer = 0;
  let contentTimer = 0;
  let morphRaf = 0;
  let activeEl: HTMLElement | null = null;
  let lockedContent: HTMLElement | null = null;
  let animatedContent: HTMLElement | null = null;
  let pendingProps = new Set<string>();
  let onEndHandler: ((e: TransitionEvent) => void) | null = null;

  function clearContentLock() {
    if (lockedContent) {
      lockedContent.style.width = '';
      lockedContent.style.flexShrink = '';
      lockedContent = null;
    }
  }

  function clearContentSwap() {
    if (contentTimer) {
      window.clearTimeout(contentTimer);
      contentTimer = 0;
    }
    if (animatedContent) {
      animatedContent.classList.remove('is-content-enter-from', 'is-content-entering');
      animatedContent.style.removeProperty('--llm-swap-x');
      animatedContent = null;
    }
  }

  function finishMorph(el?: HTMLElement | null) {
    const target = el ?? activeEl;
    if (morphRaf) {
      window.cancelAnimationFrame(morphRaf);
      morphRaf = 0;
    }
    if (morphTimer) {
      window.clearTimeout(morphTimer);
      morphTimer = 0;
    }
    pendingProps.clear();
    if (target) {
      if (onEndHandler) {
        target.removeEventListener('transitionend', onEndHandler);
        onEndHandler = null;
      }
      target.classList.remove('is-morphing');
      target.style.width = '';
      target.style.height = '';
    }
    activeEl = null;
    clearContentLock();
  }

  function cancel(el?: HTMLElement | null) {
    finishMorph(el);
    clearContentSwap();
  }

  function morphFrom(
    el: HTMLElement,
    fromRect: BoxRect | null,
    {
      contentEl = null,
      direction = 0,
      animateContent = true,
      measureTarget,
    }: {
      contentEl?: HTMLElement | null;
      direction?: -1 | 0 | 1;
      animateContent?: boolean;
      measureTarget: () => void;
    },
  ): boolean {
    cancel(el);
    el.classList.remove('is-closing', 'is-morphing');
    el.classList.add('is-instant');

    measureTarget();

    if (!canAnimateInBrowser(el)) {
      return false;
    }

    const parsedLeft = parseFloat(el.style.left);
    const parsedTop = parseFloat(el.style.top);
    const measured = captureBox(el);
    const targetLeft = Number.isFinite(parsedLeft) ? parsedLeft : measured?.left ?? 0;
    const targetTop = Number.isFinite(parsedTop) ? parsedTop : measured?.top ?? 0;
    const targetW = el.offsetWidth || measured?.width || 0;
    const targetH = el.offsetHeight || measured?.height || 0;
    if (!(targetW > 0) || !(targetH > 0)) {
      return false;
    }

    const validFrom = Boolean(fromRect && fromRect.width > 0 && fromRect.height > 0);
    const changed: string[] = [];
    if (validFrom && fromRect) {
      if (Math.abs(targetLeft - fromRect.left) >= 1) changed.push('left');
      if (Math.abs(targetTop - fromRect.top) >= 1) changed.push('top');
      if (Math.abs(targetW - fromRect.width) >= 1) changed.push('width');
      if (Math.abs(targetH - fromRect.height) >= 1) changed.push('height');
    }

    const shouldMorphFrame = validFrom && changed.length > 0;
    const shouldSwapContent = Boolean(animateContent && contentEl);
    if (!shouldMorphFrame && !shouldSwapContent) {
      return false;
    }

    let contentW = 0;
    if (shouldMorphFrame && fromRect && Math.abs(targetW - fromRect.width) >= 2 && contentEl) {
      contentW = contentEl.offsetWidth || contentEl.getBoundingClientRect().width || 0;
    }

    if (shouldMorphFrame && fromRect) {
      el.style.left = `${fromRect.left}px`;
      el.style.top = `${fromRect.top}px`;
      el.style.width = `${fromRect.width}px`;
      el.style.height = `${fromRect.height}px`;
      if (contentEl && contentW > 0) {
        contentEl.style.width = `${contentW}px`;
        contentEl.style.flexShrink = '0';
        lockedContent = contentEl;
      }
    }

    if (shouldSwapContent && contentEl) {
      const shiftX = direction > 0 ? CONTENT_SHIFT_PX : direction < 0 ? -CONTENT_SHIFT_PX : 0;
      contentEl.style.setProperty('--llm-swap-x', `${shiftX}px`);
      contentEl.classList.add('is-content-enter-from');
      contentEl.classList.remove('is-content-entering');
      animatedContent = contentEl;
    }

    // Commit starting geometry and content offset in one synchronous reflow.
    void el.offsetWidth;

    if (shouldMorphFrame) {
      activeEl = el;
      pendingProps = new Set(changed);
      onEndHandler = (e: TransitionEvent) => {
        if (e.target !== el) return;
        if (pendingProps.has(e.propertyName)) {
          pendingProps.delete(e.propertyName);
          if (pendingProps.size === 0) finishMorph(el);
        }
      };
      el.addEventListener('transitionend', onEndHandler);
    }

    morphRaf = window.requestAnimationFrame(() => {
      morphRaf = 0;
      if (shouldMorphFrame) {
        el.classList.add('is-morphing');
        el.style.left = `${targetLeft}px`;
        el.style.top = `${targetTop}px`;
        el.style.width = `${targetW}px`;
        el.style.height = `${targetH}px`;
        morphTimer = window.setTimeout(() => {
          morphTimer = 0;
          finishMorph(el);
        }, MORPH_FALLBACK_MS);
      }
      if (shouldSwapContent && animatedContent) {
        animatedContent.classList.remove('is-content-enter-from');
        animatedContent.classList.add('is-content-entering');
        contentTimer = window.setTimeout(() => {
          contentTimer = 0;
          clearContentSwap();
        }, CONTENT_SWAP_FALLBACK_MS);
      }
    });

    return true;
  }

  return { morphFrom, cancel };
}
