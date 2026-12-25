import type { ModelIDOwner } from '../../api/types';
import { ModalFrame } from '../../components/ModalFrame';
import { t } from '../../i18n';

export interface Move {
  /** 要换过来的标识和它们现在的归属。 */
  from: ModelIDOwner[];
  /** 换给谁，写界面上的名称。 */
  to: string;
  /** 换给的那个没在运行。 */
  idle: boolean;
}

/** 把别的生产实例正在用的标识换过来，再问一次。 */
export function MoveDialog({ move, nameOf, busy, onCancel, onConfirm }: { move: Move | null; nameOf: (id: string) => string; busy: boolean; onCancel: () => void; onConfirm: () => void }) {
  const title = move ? t('moveTitle', { id: move.from.map(item => item.model_id).join(t('listSeparator')), name: move.to }) : '';
  return <ModalFrame open={Boolean(move)} label={title}>{move && <>
    <h2>{title}</h2>
    {move.from.map(item => <p key={item.model_id}>{t('moveBody', { id: item.model_id, name: move.to, from: nameOf(item.instance_id) })}</p>)}
    {move.idle && <div class="banner warn"><div class="banner-body">{t('moveIdle', { name: move.to })}</div></div>}
    <div class="modal-actions"><button type="button" class="btn" disabled={busy} onClick={onCancel}>{t('cancel')}</button>
      <button type="button" class="btn primary" disabled={busy} onClick={onConfirm}>{t('moveConfirm')}</button></div></>}
  </ModalFrame>;
}
