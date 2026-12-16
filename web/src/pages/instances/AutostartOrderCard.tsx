import { useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { InstanceInfo } from '../../api/types';
import { HelpTip } from '../../components/HelpTip';
import { t } from '../../i18n';

interface OrderRow {
  id: string;
  revisionId: string;
  name: string;
  unitName: string;
  autostart: boolean;
}

interface Props {
  currentInstanceId: string;
  instances: InstanceInfo[];
  onSaved: () => Promise<void>;
}

function buildRows(instances: InstanceInfo[]): OrderRow[] {
  return [...instances]
    .filter(item => !item.instance.DeletedAt)
    .sort((a, b) => {
      const diff = a.instance.Config.StartOrder - b.instance.Config.StartOrder;
      return diff !== 0 ? diff : a.instance.Config.Name.localeCompare(b.instance.Config.Name);
    })
    .map(item => ({
      id: item.instance.ID,
      revisionId: item.instance.CurrentRevisionID,
      name: item.instance.Config.Name,
      unitName: item.instance.UnitName,
      autostart: item.instance.Config.Autostart,
    }));
}

function formatOrderError(err: unknown): string {
  if (!(err instanceof ApiError)) return t('requestFailed');
  if (err.status !== 409) return err.message;
  let guidance = '';
  if (err.code === 'revision_conflict') {
    guidance = t('autostartOrderRevisionConflict');
  } else if (err.code === 'conflict') {
    guidance = t('autostartOrderBusyConflict');
  } else if (err.code === 'manual_edit') {
    guidance = t('autostartOrderManualEditConflict');
  } else {
    return t('autostartOrderConflict', { reason: err.message });
  }
  return err.message && err.message !== guidance ? `${guidance}\n${err.message}` : guidance;
}

export function AutostartOrderCard({ currentInstanceId, instances, onSaved }: Props) {
  const [rows, setRows] = useState<OrderRow[]>(() => buildRows(instances));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const prevInstances = useRef(instances);

  useEffect(() => {
    if (prevInstances.current === instances) return;
    prevInstances.current = instances;
    setRows(buildRows(instances));
    setError('');
  }, [instances]);

  function toggleAutostart(index: number, checked: boolean) {
    setRows(prev => prev.map((row, idx) => (idx === index ? { ...row, autostart: checked } : row)));
    setMessage('');
  }

  function moveRow(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= rows.length) return;
    setRows(prev => {
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
    setMessage('');
  }

  async function saveOrder() {
    if (!rows.length) return;
    setSaving(true);
    setError('');
    setMessage('');
    try {
      await api.setAutostartOrder(rows.map((row, idx) => ({
        InstanceID: row.id,
        BaseRevisionID: row.revisionId,
        Autostart: row.autostart,
        StartOrder: idx + 1,
      })));
      setMessage(t('autostartOrderSaved'));
      await onSaved();
    } catch (err) {
      setError(formatOrderError(err));
    } finally {
      setSaving(false);
    }
  }

  return <section class="card stack-sm" aria-label={t('autostartOrderTitle')}>
    <div class="section-head">
      <div class="row">
        <h2>{t('autostartOrderTitle')}</h2>
        <HelpTip label={t('autostartOrderHelpLabel')}>{t('autostartOrderHint')}</HelpTip>
      </div>
      <button type="button" class="btn primary sm" disabled={saving || !rows.length} onClick={() => void saveOrder()}>
        {saving ? t('saving') : t('saveAutostartOrder')}
      </button>
    </div>
    {error && <div class="banner critical" role="alert">{error}</div>}
    {message && <div class="banner good" role="status">{message}</div>}

    <div class="table-wrap">
      <table class="tbl">
        <thead>
          <tr>
            <th>{t('orderPosition')}</th>
            <th>{t('autostart')}</th>
            <th>{t('instanceName')}</th>
            <th>{t('instanceUnit')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((row, idx) => <tr
            key={row.id}
            style={row.id === currentInstanceId ? { background: 'var(--wash)' } : undefined}
          >
            <td class="num">{idx + 1}</td>
            <td>
              <input
                type="checkbox"
                aria-label={`${row.name} ${t('autostart')}`}
                checked={row.autostart}
                disabled={saving}
                onChange={e => toggleAutostart(idx, e.currentTarget.checked)}
              />
            </td>
            <td><strong>{row.name}</strong></td>
            <td class="mono">{row.unitName}</td>
            <td>
              <div class="row">
                <button
                  type="button"
                  class="btn sm"
                  disabled={saving || idx === 0}
                  onClick={() => moveRow(idx, -1)}
                >
                  {t('moveUp')}
                </button>
                <button
                  type="button"
                  class="btn sm"
                  disabled={saving || idx === rows.length - 1}
                  onClick={() => moveRow(idx, 1)}
                >
                  {t('moveDown')}
                </button>
              </div>
            </td>
          </tr>)}
        </tbody>
      </table>
    </div>
  </section>;
}
