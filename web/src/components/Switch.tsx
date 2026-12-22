/** 拨动即生效的开关。要和其他字段一起提交时用勾选框。 */
export function Switch({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: (next: boolean) => void }) {
  return <button type="button" role="switch" class="switch-btn" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)} />;
}
