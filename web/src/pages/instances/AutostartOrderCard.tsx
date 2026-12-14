import { useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { InstanceInfo } from '../../api/types';
import { session } from '../../auth/session';
import { t } from '../../i18n';

interface OrderRow {
  id: string;
  name: string;
  unitName: string;
  autostart: boolean;
}

interface Props {
  currentInstanceId: string;
  instances: InstanceInfo[];
  isRemote?: boolean;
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
      name: item.instance.Config.Name,
      unitName: item.instance.UnitName,
      autostart: item.instance.Config.Autostart,
    }));
}

export function AutostartOrderCard({ currentInstanceId, instances, isRemote, onSaved }: Props) {
  const [rows, setRows] = useState<OrderRow[]>(() => buildRows(instances));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const remote = isRemote ?? session.value?.scope === 'remote';
  const disabled = saving || remote;

  const prevInstances = useRef(instances);

  useEffect(() => {
    if (prevInstances.current === instances) return;
    prevInstances.current = instances;
    setRows(buildRows(instances));
  }, [instances]);

  function toggleAutostart(index: number, checked: boolean) {
    if (remote) return;
    setRows(prev => prev.map((row, idx) => (idx === index ? { ...row, autostart: checked } : row)));
    setMessage('');
  }

  function moveRow(index: number, delta: -1 | 1) {
    if (remote) return;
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
    if (!rows.length || remote) return;
    setSaving(true);
    setError('');
    setMessage('');
    try {
      await api.setAutostartOrder(rows.map((row, idx) => ({
        InstanceID: row.id,
        Autostart: row.autostart,
        StartOrder: idx + 1,
      })));
      setMessage(t('autostartOrderSaved'));
      await onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setSaving(false);
    }
  }

  return <section class="card stack-sm" aria-label={t('autostartOrderTitle')}>
    <div class="section-head">
      <div class="row">
        <h2>{t('autostartOrderTitle')}</h2>
        {remote && <span class="badge">{t('localOnlyBadge')}</span>}
      </div>
      <button type="button" class="btn primary sm" disabled={disabled || !rows.length} onClick={() => void saveOrder()}>
        {saving ? t('saving') : t('saveAutostartOrder')}
      </button>
    </div>
    <p class="muted">{t('autostartOrderHint')}</p>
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
                disabled={disabled}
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
                  disabled={disabled || idx === 0}
                  onClick={() => moveRow(idx, -1)}
                >
                  {t('moveUp')}
                </button>
                <button
                  type="button"
                  class="btn sm"
                  disabled={disabled || idx === rows.length - 1}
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
