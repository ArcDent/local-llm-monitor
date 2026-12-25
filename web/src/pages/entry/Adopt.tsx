import { signal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { type MutableRef, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import { labelOf } from '../../api/label';
import type { Adoption, AdoptStep, ForwardInfo, Instance } from '../../api/types';
import { Disclosure } from '../../components/Disclosure';
import { keepFocusAway, ModalFrame } from '../../components/ModalFrame';
import { ValueList } from '../../components/ValueList';
import { t, type MessageKey } from '../../i18n';
import { useSmoothHeight } from '../../motion/hooks';
import { Stepper } from '../takeover/Stepper';
import { addressOf, adoptPhase, type Forward, idProblem, idsOf, ownerOf, reasonOf, suggestID, takenOf } from './forward';

/* ---------- 确认 ---------- */
interface AskProps {
  instance: Instance;
  info: ForwardInfo;
  nameOf: (id: string) => string;
  /** 页面上还有没保存的改动，接过地址时不会应用。 */
  draft: boolean;
  onClose: () => void;
  onAccepted: (info: ForwardInfo) => void;
}
function AskBody({ instance, info, nameOf, draft, onClose, onAccepted }: AskProps) {
  const cfg = instance.Config, name = labelOf(instance), address = addressOf(cfg), was = info.config.enabled && info.config.listen !== address ? info.config.listen : '';
  const [list, setList] = useState(() => { const had = idsOf(info.models, instance.ID); return had.length ? had : [suggestID(cfg)]; });
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLFormElement>(null);
  const ids = list.map(id => id.trim());
  const problems = ids.map((id, at) => { const own = ownerOf(info.models, id); return idProblem(id, ids, at, own && own.instance_id !== instance.ID ? nameOf(own.instance_id) : undefined); });

  async function submit(e: Event) {
    e.preventDefault();
    if (busy) return;
    setChecked(true);
    const bad = problems.findIndex(Boolean);
    if (bad >= 0) { root.current?.querySelectorAll('input')[bad]?.focus({ preventScroll: true }); return; }
    setBusy(true);
    setError('');
    try {
      const next = await api.adoptAddress(instance.ID, ids, instance.CurrentRevisionID);
      // 关掉弹窗后焦点交给进度标题，不回到原来的按钮。
      keepFocusAway();
      onAccepted(next);
    } catch (err) {
      const own = takenOf(err)?.[0];
      setError(t('adoptRefused', { reason: own ? `${own.model_id} ${t('modelIdTaken', { name: own.label || nameOf(own.instance_id) })}` : reasonOf(err) }));
      setBusy(false);
    }
  }
  useLayoutEffect(() => { if (error) root.current?.querySelector('[role="alert"].banner')?.scrollIntoView?.({ block: 'nearest' }); }, [error]);

  const fact = (label: string, body: ComponentChildren) => <><dt>{label}</dt><dd>{body}</dd></>;
  const mono = (value: string) => <span class="mono">{value}</span>;
  return <form ref={root} class="stack modal-form" onSubmit={e => void submit(e)}>
    <h2>{t('adoptTitle', { address })}</h2>
    <div class="modal-scroll stack-sm">
      <dl class="adopt-facts">
        {fact(t('adoptAddress'), <><div>{t('adoptAddressTo')}{mono(address)}{t('adoptAddressNote')}</div><div class="soft">{t('adoptDirect', { name })}{was && t('adoptOldListen', { address: was })}</div></>)}
        {fact(t('adoptModels'), <><ValueList values={list} errors={checked ? problems : undefined} label={t('modelIds')} removeLabel={t('modelIdRemove')} addLabel={t('modelIdAdd')} min={1} disabled={busy}
          onChange={next => { setList(next); setChecked(false); setError(''); }} /><div class="field-hint">{t('adoptModelsHint')}</div></>)}
        {cfg.APIKeyFile && fact(t('adoptKey'), <><div>{t('adoptKeyKeep')}{mono(cfg.APIKeyFile)}</div><div class="soft">{t('adoptKeyScope')}</div></>)}
        {fact(t('adoptDowntime'), t('adoptDowntimeNote'))}
      </dl>
      {!cfg.APIKeyFile && <div class="banner warn"><div class="banner-body">{t('adoptNoKey')}{mono(info.default_key_file)}{t('sentenceEnd')}</div></div>}
      {draft && <div class="banner warn"><div class="banner-body">{t('adoptDraft')}</div></div>}
      {error && <div class="banner bad" role="alert"><div class="banner-body">{error}</div></div>}
    </div>
    <div class="modal-actions"><button type="button" class="btn" disabled={busy} onClick={onClose}>{t('cancel')}</button>
      <button type="submit" class="btn primary" disabled={busy || !ids.some(Boolean)}>{t(busy ? 'adoptStarting' : 'adoptConfirm')}</button></div>
  </form>;
}

/** 让统一端口接过一个生产实例的地址，先把会发生什么说清楚。 */
export function AdoptDialog({ target, ...props }: Omit<AskProps, 'instance' | 'info'> & { target: Instance | null; info: ForwardInfo | null }) {
  return <ModalFrame open={Boolean(target && props.info)} label={t('adoptMenu')} className="entry-modal">
    {target && props.info && <AskBody {...props} info={props.info} instance={target} />}</ModalFrame>;
}

/* ---------- 进度 ---------- */
const STEPS: AdoptStep[] = ['prepare', 'restart', 'listen', 'verify'];
const TITLES: MessageKey[] = ['adoptPrepare', 'adoptRestart', 'adoptListen', 'adoptVerify'];
const SEEN = 'llm-monitor.adopt-seen';
const keyOf = (adopt: Adoption) => `${adopt.instance_id}|${adopt.started_at}`;
/** 点过「知道了」的那一次。同一个浏览器的其他标签页一起收起。 */
const seen = signal(localStorage.getItem(SEEN) ?? '');
window.addEventListener('storage', e => { if (e.key === SEEN) seen.value = e.newValue ?? ''; });

interface PanelProps {
  forward: Forward;
  /** 只看这一个生产实例的。设置分区里不写，都看。 */
  only?: string;
  nameOf: (id: string) => string;
  /** 生产实例现在的直连地址。 */
  addressFor: (id: string) => string;
  /** 刚在这一页确认过，出现时把焦点接过来一次。 */
  grab: MutableRef<boolean>;
  /** 收起后焦点交给附近的标题。 */
  home: () => HTMLElement | null | undefined;
  onNavigate: (path: string) => void;
}
/** 接过地址的进度和结果，放在页面里。设置分区和详情页看的是同一个任务。 */
export function AdoptPanel({ forward: { info }, only, nameOf, addressFor, grab, home, onNavigate }: PanelProps) {
  const adopt = info?.adopt ?? null, title = useRef<HTMLHeadingElement>(null), card = useRef<HTMLDivElement>(null);
  const phase = adopt && adoptPhase(adopt), open = Boolean(adopt && (!only || adopt.instance_id === only) && (adopt.state === 'running' || keyOf(adopt) !== seen.value));
  useSmoothHeight(card, `${phase}|${adopt?.step}`);
  useLayoutEffect(() => {
    if (!open || !grab.current || !title.current) return;
    grab.current = false;
    title.current.focus({ preventScroll: true });
    const { top, bottom } = title.current.getBoundingClientRect();
    if (top < 72 || bottom > innerHeight) window.scrollTo({ top: window.scrollY + top - 120, behavior: 'instant' });
  });
  // 读到状态以前什么都不放，刷新页面时进度直接排好，不再展开一遍。
  if (!info) return null;
  if (!adopt) return <Disclosure open={false}>{null}</Disclosure>;

  const { listen, instance_id: id } = adopt, name = nameOf(id), failed = phase !== 'running' && phase !== 'done';
  const stage = STEPS.indexOf((failed ? adopt.failed_step : adopt.step) as AdoptStep);
  const badge: Record<string, [string, string]> = {
    running: ['accent', t('adoptStage', { stage: stage + 1 })], done: ['good', t('adoptDone')], back: ['warn', t('adoptBack')], rolled_back: ['warn', t('adoptRestored')], failed: ['bad', t('adoptBroken')],
  };
  const dismiss = () => {
    home()?.focus({ preventScroll: true });
    localStorage.setItem(SEEN, keyOf(adopt));
    seen.value = keyOf(adopt);
  };
  const ok = <button type="button" class="btn" data-verb="cancel" onClick={dismiss}>{t('gotIt')}</button>;
  const result = (tone: string, head: string, body: string, action: ComponentChildren) => <div class={`banner ${tone}`}><div class="banner-head"><div class="banner-text">
    <div class="banner-title">{head}</div><div class="banner-body">{body}</div></div>{action}</div></div>;
  const path = `/instances/${encodeURIComponent(id)}`;
  return <Disclosure open={open}><div class="pending-pad"><div ref={card} class="job-surface adopt-card">
    <div class="pick-head"><h2 ref={title} tabIndex={-1}>{t('adoptProgress', { name, address: listen })}</h2><span class={`badge ${badge[phase!][0]}`}>{badge[phase!][1]}</span></div>
    {phase !== 'done' && stage >= 0 && <Stepper titles={TITLES} label={t('adoptSteps')} stage={stage} failed={failed} />}
    <div aria-live="polite">
      {phase === 'running' && <p class="field-hint">{t(adopt.step === 'restart' ? 'adoptWaiting' : 'adoptLeave')}</p>}
      {phase === 'done' && result('good', t('adoptDoneTitle'), t('adoptDoneBody', { name, address: addressFor(id) }), ok)}
      {phase === 'back' && <div class="rollback-strip"><div class="stack-xs"><strong class="warn-fg">{t('adoptBackTitle')}</strong><span>{t('adoptReason', { reason: adopt.error })}</span></div></div>}
      {phase === 'rolled_back' && result('warn', t('adoptRestoredTitle'), t('adoptRestoredBody', { address: listen, reason: adopt.error }), ok)}
      {phase === 'failed' && result('bad', t('adoptBrokenTitle'), t('adoptReason', { reason: adopt.error }), <div class="row">
        {!only && <button type="button" class="btn" onClick={() => onNavigate(path)}>{t('adoptOpen')}</button>}{ok}</div>)}
    </div></div></div></Disclosure>;
}
