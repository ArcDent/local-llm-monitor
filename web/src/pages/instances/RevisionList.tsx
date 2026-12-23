import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { FrameworkVersion, Instance, Revision } from '../../api/types';
import { Disclosure } from '../../components/Disclosure';
import { t } from '../../i18n';
import { appear } from '../../motion/changes';
import { useSmoothHeight } from '../../motion/hooks';
import { diffConfig, type ConfigChange } from './configDraft';

const FIRST = 6;

export function ChangeList({ changes, notes = [] }: { changes: ConfigChange[]; notes?: string[] }) {
  return <div class="change-list">
    {changes.map(({ label, from, to }) => <div key={label}><span>{label}</span><span class="mono pre">{from}</span><span aria-label={t('changedTo')}>→</span><strong class="mono pre">{to}</strong></div>)}
    {!changes.length && <p>{t('rollbackSame')}</p>}
    {notes.map(note => <p key={note} class="field-hint">{note}</p>)}
  </div>;
}

export function revisionNote(rev: Revision, all: Revision[]): string {
  // 后端自动写的说明带的是修订编号，换成看得懂的序号。
  const target = /^回退至修订 (\S+)$/.exec(rev.Summary)?.[1], num = target && all.find(item => item.ID === target)?.RevNum;
  return num ? t('rollbackNote', { num }) : rev.Summary || t('none');
}

interface Props {
  instance: Instance;
  revisions: Revision[];
  frameworks: FrameworkVersion[];
  busy: boolean;
  dirty: boolean;
  /** 正在对照的修订。 */
  target?: string;
  onOpen: (id: string) => void;
  onClose: () => void;
  onRollback: (rev: Revision) => void;
}

/** 修订历史。对照就在所点那一行下面展开。 */
export function RevisionList({ instance, revisions, frameworks, busy, dirty, target, onOpen, onClose, onRollback }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [all, setAll] = useState(false);
  const newest = revisions[0]?.ID, last = useRef(newest);
  useSmoothHeight(box, `${revisions.length}|${all}`);
  useLayoutEffect(() => {
    if (last.current !== newest) appear(box.current?.querySelector<HTMLElement>('.line-item'), 0, -7);
    last.current = newest;
  }, [newest]);
  const framework = frameworks.find(item => item.id === instance.Config.FrameworkVersionID);
  const versionName = (id: string) => { const found = frameworks.find(item => item.id === id); return found ? `${found.framework} ${found.version}` : id; };

  return <section class="detail-revs" aria-label={t('revisionsTitle')}><div class="pick-head"><h2>{t('revisionsTitle')}</h2></div>
    <div ref={box} class="line-list">{(all ? revisions : revisions.slice(0, FIRST)).map(rev => {
      const current = rev.ID === instance.CurrentRevisionID, open = target === rev.ID, id = `rev-${rev.ID}`;
      return <div key={rev.ID} class="line-item" role="group" aria-label={t('revisionName', { num: rev.RevNum })}><div class="line-row rev-row">
        <span class="rev-no"><b class="num">#{rev.RevNum}</b>{current && <span class="badge accent">{t('revCurrent')}</span>}{rev.ID === instance.LastHealthyRevisionID && <span class="badge good">{t('revLastHealthy')}</span>}</span>
        <span class="line-main">{revisionNote(rev, revisions)}</span><span class="soft num">{new Date(rev.CreatedAt).toLocaleString('zh-CN', { hour12: false })}</span>
        {!current && <button type="button" class="btn ghost sm" aria-expanded={open} aria-controls={id} data-op={rev.ID} disabled={busy} onClick={() => (open ? onClose() : onOpen(rev.ID))}>{t(open ? 'collapse' : 'rollbackToRev')}</button>}</div>
        <Disclosure open={open} id={id}><div class="rev-compare" onKeyDown={e => {
          if (e.key === 'Escape' && !busy) { e.preventDefault(); e.stopPropagation(); onClose(); }
        }}>
          <ChangeList changes={diffConfig(instance.Config, rev.Config, framework, { schedule: true, versionName })}
            notes={[!rev.StartSucceeded && t('revStartUnverified'), dirty && t('rollbackDropsDraft')].filter((note): note is string => Boolean(note))} />
          <div class="row"><button type="button" class="btn" data-verb="cancel" disabled={busy} onClick={onClose}>{t('cancel')}</button>
            <button type="button" class="btn" data-verb="commit" disabled={busy} onClick={() => onRollback(rev)}>{t('rollbackConfirm')}</button></div></div></Disclosure>
      </div>;
    })}</div>
    {!all && revisions.length > FIRST && <button type="button" class="btn ghost sm more-revs" onClick={() => setAll(true)}>{t('moreRevisions', { count: revisions.length - FIRST })}</button>}
  </section>;
}
