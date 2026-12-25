import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ApiKey } from '../../api/types';
import { CopyButton } from '../../components/CopyCmd';
import { Disclosure } from '../../components/Disclosure';
import { Icon } from '../../components/Icon';
import { hold } from '../../components/leaveGuard';
import { ModalFrame } from '../../components/ModalFrame';
import { t } from '../../i18n';
import { quoted } from '../entry/forward';
import { bindText } from './apiAccess';
import { CopyRow, CopyWell } from './ApiCall';
import { qrMatrix } from './qr';
import { QrCode } from './QrCode';

export interface Minted {
  key: ApiKey;
  /** 密钥原文，只在这个弹窗开着时留着。 */
  secret: string;
  machine: string;
  /** 交给手机的地址，给程序用时是空的。 */
  addrs: string[];
  /** 给程序用的基础地址。 */
  base: string;
}
interface Props {
  result: Minted | null;
  /** 清单读不到。 */
  stale: boolean;
  /** 吊销，返回没成的原因。 */
  revoke: (id: string) => Promise<string>;
  onClose: () => void;
  onRevoked: (name: string) => void;
}

/** 新密钥只显示这一次。点外面和按 Esc 都不关，离开前先问。 */
export function ApiResult({ result, ...rest }: Props) {
  return <ModalFrame open={result !== null} label={result?.key.name ?? ''} className="entry-modal key-modal" locked>{result && <Body key={result.key.id} result={result} {...rest} />}</ModalFrame>;
}

function Body({ result: { key, secret, machine, addrs, base }, stale, revoke, onClose, onRevoked }: Props & { result: Minted }) {
  // 排法按打开那一刻的宽度定，转屏不变。
  const phone = addrs.length > 0, [narrow] = useState(() => window.innerWidth <= 640);
  const grid = useMemo(() => (phone ? qrMatrix(bindText(machine, addrs, secret)) : null), []);
  const [at, setAt] = useState<'main' | 'sure' | 'drop'>('main');
  const [manual, setManual] = useState({ open: phone && !grid, direct: true });
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState('');
  const [wantSelect, setWantSelect] = useState(0);
  const copied = useRef(false), dropping = useRef(false), after = useRef<(() => void) | null>(null), was = useRef(at);
  const scroll = useRef<HTMLDivElement>(null), code = useRef<HTMLElement>(null), ask = useRef<HTMLDivElement>(null);
  const done = useRef<HTMLButtonElement>(null), drop = useRef<HTMLButtonElement>(null), safe = useRef<HTMLButtonElement>(null), sure = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    // 正在吊销时哪也不去，等出结果。
    const mine = { ask(go: () => void) { if (dropping.current) return; after.current = go; setWhy(''); setAt('sure'); } };
    hold.value = mine;
    // 自己选中密钥复制也算复制过。
    const onCopy = () => { if (String(getSelection()).includes(secret)) copied.current = true; };
    document.addEventListener('copy', onCopy);
    return () => {
      document.removeEventListener('copy', onCopy);
      getSelection()?.removeAllRanges();
      if (hold.peek() === mine) hold.value = null;
    };
  }, []);
  const select = () => { if (code.current) getSelection()?.selectAllChildren(code.current); };
  useLayoutEffect(() => { if (wantSelect) select(); }, [wantSelect]);

  // 说明从按钮行往上展开，盖住正文底部。弹窗不跟着变高，正文补上同样的高度，盖住的仍能滚出来。
  useLayoutEffect(() => {
    const el = scroll.current!;
    if (at === 'main') { el.style.height = el.style.paddingBottom = ''; return; }
    el.style.height ||= `${el.offsetHeight}px`;
    el.style.paddingBottom = `${(ask.current?.offsetHeight ?? 0) + 2}px`;
  }, [at, why]);
  useLayoutEffect(() => {
    if (was.current === at) return;
    (at !== 'main' ? safe : was.current === 'drop' ? drop : done).current?.focus({ preventScroll: true });
    was.current = at;
  }, [at]);

  function leave() {
    const go = after.current;
    hold.value = null;
    onClose();
    go?.();
  }
  async function confirmDrop() {
    dropping.current = true;
    setBusy(true);
    setWhy('');
    const reason = await revoke(key.id);
    dropping.current = false;
    setBusy(false);
    if (!reason) { onRevoked(key.name); return; }
    setWhy(reason);
    requestAnimationFrame(() => sure.current?.focus({ preventScroll: true }));
  }

  const copySecret = <CopyButton value={secret} text={t('onceCopy')} onResult={ok => {
    if (ok) { copied.current = true; return; }
    if (phone && !narrow) setManual({ open: true, direct: true });
    setWantSelect(n => n + 1);
  }} />;
  const well = (action: ComponentChildren) => <div class="well secret-well"><div class="row-between"><span class="field-label">{t('onceSecret')}</span>{action}</div>
    <code ref={code} class="mono" tabIndex={0} aria-label={t('onceSecretLabel')} onClick={select}>{secret}</code></div>;
  const rows = <div class="call-list">{addrs.map((addr, i) => <CopyRow key={addr} label={i ? '' : t('onceAddr')} value={addr} />)}</div>;
  const picture = grid ? <QrCode grid={grid} onTight={() => setManual({ open: true, direct: true })} /> : <div class="banner bad" role="alert"><div class="banner-body">{t('qrFailed')}</div></div>;

  return <>
    <h2 tabIndex={-1}>{key.name}</h2>
    <p class="field-hint">{t('onceHint')}</p>
    <div ref={scroll} class="modal-scroll stack-sm">{!phone ? <>
      <div class="call-list"><CopyRow label={t('apiBase')} value={base} /></div>{well(copySecret)}<CopyWell label={t('onceTry')} value={`curl -H "Authorization: Bearer ${t('onceSlot')}" \\\n  ${quoted(`${base}/instances`)}`} /></>
      : narrow ? <><p>{t('onceHere')}</p>{rows}{well(copySecret)}<h3 class="qr-title">{t('onceOther')}</h3>{picture}</>
        : <>{picture}<p class="field-hint qr-addrs">{t('onceGets')}<span class="mono">{addrs.join(t('listSeparator'))}</span></p>
          <div><div class="manual-bar"><button type="button" class="fold-left manual-fold" aria-expanded={manual.open} onClick={() => setManual({ open: !manual.open, direct: false })}><Icon name="chevRight" size={14} class="fold-chev" />{t('onceManual')}</button>{copySecret}</div>
            <Disclosure open={manual.open} direct={manual.direct}><div class="stack-sm manual-body">{rows}{well(null)}</div></Disclosure></div></>}</div>
    {stale && <div class="banner warn" role="status"><div class="banner-body">{t('onceStale')}</div></div>}
    <div class="key-foot"><div class="key-says"><Disclosure open={at !== 'main'}><div ref={ask} class="key-ask" id="key-ask">
      <p>{at === 'drop' ? t('keyRevokeBody') : t(phone ? 'onceAskPhone' : copied.current ? 'onceAskCopied' : 'onceAskApp')}</p>{why && <p class="bad-fg" role="alert">{why}</p>}</div></Disclosure></div>
      <div class="modal-actions is-split">{at === 'main' ? <>
        <button key="drop" ref={drop} type="button" class="btn danger-ghost" data-verb="danger" onClick={() => { after.current = null; setWhy(''); setAt('drop'); }}>{t('onceDrop')}</button>
        <button key="done" ref={done} type="button" class="btn primary" onClick={() => (copied.current ? leave() : setAt('sure'))}>{t('onceDone')}</button></>
        : at === 'sure' ? <>
          <button key="close" type="button" class="btn" aria-describedby="key-ask" onClick={leave}>{t('onceClose')}</button>
          <button key="back" ref={safe} type="button" class="btn primary" aria-describedby="key-ask" onClick={() => { after.current = null; setAt('main'); }}>{t('onceBack')}</button></>
          : <>
            <button key="keep" ref={safe} type="button" class="btn" aria-describedby="key-ask" disabled={busy} onClick={() => setAt('main')}>{t('cancel')}</button>
            <button key="revoke" ref={sure} type="button" class="btn danger-solid" data-verb="danger" aria-describedby="key-ask" disabled={busy} onClick={() => void confirmDrop()}>{t(busy ? 'keyRevoking' : 'keyRevokeConfirm')}</button></>}</div></div>
  </>;
}
