import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import type { ResourceBreakdown, ResourceUsage } from '../../api/types';
import { SegmentBar, formatSample } from '../../charts';
import { OdometerText } from '../../components/OdometerText';
import {
  canAnimateInBrowser,
  captureBox,
  elementCenterX,
  resolveHorizontalDirection,
  type BoxRect,
} from '../../components/motion';
import { createSurfaceMorphController, type SurfaceMorphController } from '../../components/surfaceMorph';
import { t } from '../../i18n';
import { GB, latest, numberText, type Model } from './model';

export type ResourceKind = 'memory' | 'vram';
interface Props { kind: ResourceKind; model: Model }
const amount = (bytes: number | null) => bytes === null ? t('unavailable') : `${numberText(bytes / GB)} GB`;
const POP_CLOSE_MS = 165;
const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 8;

function Parts({ usage }: { usage: ResourceUsage }) {
  const { MeasuredBytes: measured, Weights, KV } = usage;
  if (measured === null) return null;
  // Round cumulative boundaries so all three displayed amounts still add up.
  const cents = (bytes: number) => Math.round(bytes * 100 / GB);
  if (!Weights.Estimated && !KV.Estimated && Weights.Bytes === 0 && KV.Bytes === 0) {
    return <div class="parts">
      {t('estimateUnavailable')}
      {' · '}{t('overhead')} <em>{cents(measured) / 100}</em>
    </div>;
  }
  const weights = cents(Weights.Bytes);
  const allocated = cents(Weights.Bytes + KV.Bytes);
  return <div class="parts">
    {t('weights')} <em>{formatSample({ value: weights / 100, estimated: Weights.Estimated })}</em>
    {' · '}{t('cache')} <em>{formatSample({ value: (allocated - weights) / 100, estimated: KV.Estimated })}</em>
    {' · '}{t('overhead')} <em>{(cents(measured) - allocated) / 100}</em>
  </div>;
}

function Breakdown({ kind, model, info, error }: Props & { info?: ResourceBreakdown; error: boolean }) {
  if (!info) return <span>{t(error ? 'unavailable' : 'loading')}</span>;
  const ram = kind === 'memory';
  const mem = info.Memory;
  const total = ram ? mem.TotalBytes : model.vram * GB;
  const free = ram ? info.FreeMemoryBytes : info.FreeVRAMBytes;
  const available = ram ? mem.AvailableBytes : free;
  const other = ram ? info.OtherMemoryBytes : info.OtherVRAMBytes;
  const instances = info.Instances ?? [];
  const colors = model.breakdownColors(instances.map(i => i.InstanceID));
  const parts = instances.map(i => {
    const usage = ram ? i.Memory : i.VRAM;
    return {
      name: model.names.get(i.InstanceID) ?? i.InstanceID,
      color: colors.get(i.InstanceID)!,
      value: usage.MeasuredBytes,
      usage,
    };
  });
  const rest = { name: t('other'), value: other, color: 'var(--other)' };
  return <>
    <header><b>{t('current', { kind: t(kind) })}</b>
      <b>{available === null ? t('unavailable') : `${numberText((total - available) / GB)} / ${amount(total)}`}</b>
    </header>
    <SegmentBar parts={[...parts, rest]} total={total} tall />
    <ul>
      {parts.map(p => <li><i class="key" style={{ color: p.color }} /><span>{p.name}</span><b>{amount(p.value)}</b>
        <Parts usage={p.usage} /></li>)}
      <li><i class="key" style={{ color: rest.color }} />{rest.name}<b>{amount(other)}</b></li>
      {ram && <>
        <li class="sep"><i />{t('available')}<b>{amount(available)}</b></li>
        <li><i />{t('cached')}<b>{amount(mem.CachedBytes)}</b></li>
      </>}
      <li class={ram ? '' : 'sep'}><i />{t('free')}<b>{amount(free)}</b></li>
      {ram && <li><i />swap<b>{numberText(mem.SwapUsedBytes / GB)} / {amount(mem.SwapTotalBytes)}</b></li>}
    </ul>
  </>;
}

function positionPopover(popEl: HTMLElement, anchorEl: HTMLElement | null) {
  if (!anchorEl || typeof anchorEl.getBoundingClientRect !== 'function') return;
  const anchor = anchorEl.getBoundingClientRect();
  if (!(anchor.width > 0) || !(anchor.height > 0)) return;
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const popW = popEl.offsetWidth || Math.min(392, vw - VIEWPORT_MARGIN * 2);
  const popH = popEl.offsetHeight || 120;

  let left = anchor.right - popW;
  left = Math.max(VIEWPORT_MARGIN, Math.min(vw - popW - VIEWPORT_MARGIN, left));

  let top = anchor.bottom + ANCHOR_GAP;
  let above = false;
  if (top + popH > vh - VIEWPORT_MARGIN && anchor.top - ANCHOR_GAP - popH >= VIEWPORT_MARGIN) {
    top = anchor.top - ANCHOR_GAP - popH;
    above = true;
  } else {
    top = Math.max(VIEWPORT_MARGIN, Math.min(vh - popH - VIEWPORT_MARGIN, top));
  }

  popEl.style.left = `${Math.round(left)}px`;
  popEl.style.top = `${Math.round(top)}px`;
  popEl.classList.toggle('is-above', above);
}

export interface ResourcePopoverProps {
  kind: ResourceKind | null;
  model: Model;
  anchors: Record<ResourceKind, HTMLElement | null>;
  onHoverEnter: () => void;
  onHoverLeave: () => void;
}

/**
 * Shared floating breakdown window for VRAM and Memory cards:
 * - Pop-in on fresh open, soft retract fade-out on close;
 * - Smooth geometry morphing + directional content swap on direct VRAM <-> Memory handoff;
 * - Smooth height morph when async breakdown payload finishes loading.
 */
export function ResourcePopover({ kind, model, anchors, onHoverEnter, onHoverLeave }: ResourcePopoverProps) {
  const [renderedKind, setRenderedKind] = useState<ResourceKind | null>(kind);
  const [closing, setClosing] = useState(false);
  const [info, setInfo] = useState<ResourceBreakdown | undefined>(undefined);
  const [error, setError] = useState(false);

  const popRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const morphRef = useRef<SurfaceMorphController | null>(null);
  if (!morphRef.current) morphRef.current = createSurfaceMorphController();

  const prevKindRef = useRef<ResourceKind | null>(null);
  const prevAnchorXRef = useRef<number>(NaN);
  const prevLoadedRef = useRef(false);
  const lastRectRef = useRef<BoxRect | null>(null);
  const closeTimerRef = useRef(0);

  // Manage open/handoff/close lifecycle.
  useEffect(() => {
    if (closeTimerRef.current) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = 0;
    }
    if (kind !== null) {
      if (popRef.current) {
        lastRectRef.current = captureBox(popRef.current);
      }
      setClosing(false);
      setRenderedKind(kind);
      return;
    }
    if (renderedKind === null) return;
    if (!canAnimateInBrowser(popRef.current)) {
      morphRef.current?.cancel(popRef.current);
      setClosing(false);
      setRenderedKind(null);
      setInfo(undefined);
      setError(false);
      prevKindRef.current = null;
      prevLoadedRef.current = false;
      lastRectRef.current = null;
      return;
    }
    morphRef.current?.cancel(popRef.current);
    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = 0;
      setClosing(false);
      setRenderedKind(null);
      setInfo(undefined);
      setError(false);
      prevKindRef.current = null;
      prevLoadedRef.current = false;
      lastRectRef.current = null;
    }, POP_CLOSE_MS);
    return () => {
      if (closeTimerRef.current) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = 0;
      }
    };
  }, [kind, renderedKind]);

  // Fetch breakdown once per open session; preserve pre-load rect for smooth height expansion.
  useEffect(() => {
    if (renderedKind === null || closing) return;
    if (info !== undefined || error) return;
    let active = true;
    api.breakdown().then(
      result => {
        if (!active) return;
        if (popRef.current) lastRectRef.current = captureBox(popRef.current);
        setInfo(result);
      },
      () => {
        if (!active) return;
        if (popRef.current) lastRectRef.current = captureBox(popRef.current);
        setError(true);
      },
    );
    return () => { active = false; };
  }, [renderedKind, closing, info, error]);

  // Position & trigger smooth geometry morph on card handoff or async data arrival.
  useLayoutEffect(() => {
    const popEl = popRef.current;
    if (!popEl || renderedKind === null || closing) return;
    const anchorEl = anchors[renderedKind];
    const prevKind = prevKindRef.current;
    const loadedNow = info !== undefined || error;
    const wasLoaded = prevLoadedRef.current;
    const nextAnchorX = elementCenterX(anchorEl);

    if (prevKind === null) {
      popEl.classList.remove('is-instant', 'is-morphing', 'is-closing');
      positionPopover(popEl, anchorEl);
      lastRectRef.current = captureBox(popEl);
    } else if (prevKind !== renderedKind) {
      const fromRect = lastRectRef.current ?? captureBox(popEl);
      const direction = resolveHorizontalDirection(prevAnchorXRef.current, nextAnchorX);
      morphRef.current?.morphFrom(popEl, fromRect, {
        contentEl: contentRef.current,
        direction,
        animateContent: true,
        measureTarget: () => positionPopover(popEl, anchorEl),
      });
    } else if (!wasLoaded && loadedNow) {
      const fromRect = lastRectRef.current;
      morphRef.current?.morphFrom(popEl, fromRect, {
        contentEl: contentRef.current,
        direction: 0,
        animateContent: false,
        measureTarget: () => positionPopover(popEl, anchorEl),
      });
    } else {
      positionPopover(popEl, anchorEl);
      lastRectRef.current = captureBox(popEl);
    }

    prevKindRef.current = renderedKind;
    prevAnchorXRef.current = nextAnchorX;
    prevLoadedRef.current = loadedNow;
  }, [renderedKind, closing, info, error, anchors]);

  // Keep anchored on window resize/scroll while open.
  useEffect(() => {
    if (renderedKind === null || closing) return;
    const sync = () => {
      if (popRef.current && renderedKind) {
        positionPopover(popRef.current, anchors[renderedKind]);
        lastRectRef.current = captureBox(popRef.current);
      }
    };
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, true);
    return () => {
      window.removeEventListener('resize', sync);
      window.removeEventListener('scroll', sync, true);
    };
  }, [renderedKind, closing, anchors]);

  useEffect(() => () => {
    if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
    morphRef.current?.cancel(popRef.current);
  }, []);

  if (renderedKind === null) return null;

  const isClosing = kind === null && closing;
  return <aside
    ref={popRef}
    class={`pop${isClosing ? ' is-closing' : ''}`}
    role={isClosing ? undefined : 'tooltip'}
    aria-hidden={isClosing ? 'true' : undefined}
    onMouseEnter={onHoverEnter}
    onMouseLeave={onHoverLeave}
    onPointerEnter={onHoverEnter}
    onPointerLeave={onHoverLeave}
  >
    <div ref={contentRef} class="pop-content">
      <Breakdown kind={renderedKind} model={model} info={info} error={error} />
    </div>
  </aside>;
}

export function ResourceCard({ kind, model, open, focus, cardRef, onHoverEnter, onHoverLeave }: Props & {
  focus: string | null;
  open: boolean;
  cardRef?: (el: HTMLElement | null) => void;
  onHoverEnter: (kind: ResourceKind) => void;
  onHoverLeave: () => void;
}) {
  const used = kind === 'vram' ? model.vramUsed : model.memoryUsed;
  const parts = model.parts[kind].map(s => ({
    name: s.name, value: latest(s), color: s.id === 'other' ? 'var(--other)' : model.colorOf(s.id),
    dim: focus !== null && focus !== s.id,
  }));
  const enter = () => { if (model[kind]) onHoverEnter(kind); };
  const leave = () => onHoverLeave();
  return <section
    ref={cardRef}
    class={`card tile resource ${kind}${open ? ' is-open' : ''}`}
    tabIndex={model[kind] ? 0 : undefined}
    onMouseEnter={enter}
    onMouseLeave={leave}
    onPointerEnter={enter}
    onPointerLeave={leave}
    onFocus={enter}
    onBlur={leave}
    onKeyDown={e => { if (e.key === 'Escape') leave(); }}
  >
    <h3>{t(kind)} GB</h3>
    <div>
      <OdometerText value={numberText(used)} />
      {used !== null && <small>/ <OdometerText value={numberText(model[kind])} /></small>}
    </div>
    {used !== null && <SegmentBar parts={parts} total={model[kind]} />}
  </section>;
}
