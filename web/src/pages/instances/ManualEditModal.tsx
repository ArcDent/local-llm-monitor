import type { ApiFailure } from '../../api/types';
import { ModalFrame } from '../../components/ModalFrame';
import { t } from '../../i18n';

interface Props {
  detail: ApiFailure | null;
  busy: boolean;
  onOverwrite: () => void;
  onAbandon: () => void;
}

export function ManualEditModal({ detail, busy, onOverwrite, onAbandon }: Props) {
  const report = detail?.manual_edit;
  const dropIns = report?.DropInPaths ?? [];
  const mainDiff = detail?.diff?.trim() ? detail.diff : '';
  const dropInDiff = report?.Diff?.trim() ? report.Diff : '';
  const bothDistinct = Boolean(mainDiff && dropInDiff && mainDiff !== dropInDiff);
  const singleDiff = mainDiff || dropInDiff;

  return <ModalFrame open={Boolean(detail)} label={t('manualEditTitle')} className="wide">
    {detail && <>
      <h2>{t('manualEditTitle')}</h2>
      <p class="soft">{t('manualEditIntro')}</p>

      <div class="banner warn">
        {detail.error && <div>{detail.error}</div>}
        <ul>
          {report?.BodyMismatch && <li>{t('manualEditBodyMismatch')}</li>}
          {report?.RecordMismatch && <li>{t('manualEditRecordMismatch')}</li>}
          {dropIns.length > 0 && <li>
            <div>{t('manualEditDropIns')}</div>
            <ul>
              {dropIns.map(p => <li key={p} class="mono">{p}</li>)}
            </ul>
          </li>}
        </ul>
      </div>

      {bothDistinct ? <>
        <div>
          <h3>{t('manualEditMainDiffTitle')}</h3>
          <pre class="well">{mainDiff}</pre>
        </div>
        <div>
          <h3>{t('manualEditDropInDiffTitle')}</h3>
          <pre class="well">{dropInDiff}</pre>
        </div>
      </> : singleDiff && <div>
        <h3>{mainDiff ? t('manualEditDiffTitle') : t('manualEditDropInDiffTitle')}</h3>
        <pre class="well">{singleDiff}</pre>
      </div>}

      <div class="modal-actions">
        <button type="button" class="btn" onClick={onAbandon} disabled={busy}>
          {t('abandon')}
        </button>
        <button type="button" class="btn primary" onClick={onOverwrite} disabled={busy}>
          {t('overwriteContinue')}
        </button>
      </div>
    </>}
  </ModalFrame>;
}
