/** 复制一段文字，不成时抛错。用 http 从别的设备打开时浏览器不给剪贴板接口，改用选中再复制的老办法。
    wanted 返回 false 表示要复制的东西已经关掉了，不再往页面里放。 */
export async function copyText(value: string, wanted = () => true): Promise<void> {
  try {
    if (navigator.clipboard) return await navigator.clipboard.writeText(value);
  } catch { /* 被拒绝时走下面的办法 */ }
  if (!wanted()) throw new Error('copy');
  const from = document.activeElement as HTMLElement | null, box = document.createElement('textarea');
  box.value = value;
  box.readOnly = true;
  box.setAttribute('aria-hidden', 'true');
  box.style.cssText = 'position:fixed;top:0;opacity:0;pointer-events:none';
  // 弹窗打开时只有弹窗里的内容能选中。
  (from?.closest('dialog, [role="dialog"]') ?? document.body).append(box);
  let done: boolean | undefined;
  try {
    box.focus({ preventScroll: true });
    box.select();
    done = document.execCommand?.('copy');
  } finally {
    box.remove();
    from?.focus({ preventScroll: true });
  }
  if (!done) throw new Error('copy');
}
