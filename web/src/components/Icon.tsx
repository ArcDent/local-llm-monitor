import { useId } from 'preact/hooks';

const PATHS = {
  chevDown: 'M4 6l4 4 4-4',
  chevRight: 'M6 4l4 4-4 4',
  ext: 'M10 3h3v3M6 10l7-7M12 9v3.5a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1H7',
  lock: 'M4 7.2h8v5.6H4zM5.7 7.2V5.3a2.3 2.3 0 0 1 4.6 0v1.9',
  edit: 'M10.9 3l2.1 2.1-7.4 7.4-2.7.6.6-2.7zM9.4 4.5l2.1 2.1',
  copy: 'M6 5.5V3.5a1 1 0 0 1 1-1h5.5a1 1 0 0 1 1 1V9a1 1 0 0 1-1 1h-2M3.5 6H9a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1',
  plus: 'M8 3v10M3 8h10',
  more: 'M3.4 8h.01M8 8h.01M12.6 8h.01',
  up: 'M8 13V3.5M4 7.2l4-4 4 4',
  down: 'M8 3v9.5M4 8.8l4 4 4-4',
  alert: 'M8 2.8v6.4M8 12.8v.1',
  check: 'M3 8.6l3.2 3.2L13 4.6',
  settings: 'M2 4.8h6.2M12 4.8h2M2 11.2h2M7.8 11.2H14M10.1 2.9a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8M5.9 9.3a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8',
  leave: 'M6.5 2.8H3.4v10.4h3.1M10 5l3 3-3 3M13 8H6.8',
  restart: 'M12.5 8a4.5 4.5 0 1 1-1.4-3.3M12.6 2.6v2.6H10',
  stop: 'M4.5 4.5h7v7h-7z',
} as const;
export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 15, class: cls }: { name: IconName; size?: number; class?: string }) {
  return <svg class={cls} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor"
    stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={PATHS[name]} /></svg>;
}

/** 圆环里的水面，和浏览器标签页上的图标是同一个图形，这里不带方块底。圆环跟着文字颜色走。 */
export function BrandMark() {
  return <svg class="brand-mark" width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path fill="#A79CFF" d="M3.02 10.54C4.71 9.51 6.64 8.91 8.78 8.91S13.93 10.97 16.5 10.97S19.51 10.63 20.9 10.11A9.1 9.1 0 1 1 3.02 10.54Z" />
    <path fill="#5B67F0" d="M3.1 13.89C4.71 12.86 6.64 12.26 8.78 12.26S13.93 14.32 16.5 14.32S19.51 13.89 21.01 13.29A9.1 9.1 0 0 1 3.1 13.89Z" />
    <path stroke="currentColor" stroke-width="2.7" stroke-linecap="round" d="M19.6 6.06A9.65 9.65 0 1 1 14.98 2.82" />
  </svg>;
}

/** 三种外观是同一个圆变出来的：小圆加光芒是浅色，咬掉一块是深色，一半空一半实是跟随系统。样式按根元素的 data-theme 决定停在哪一种。 */
export function ThemeIcon() {
  const id = useId();
  return <svg class="theme-ico" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
    <mask id={id} maskUnits="userSpaceOnUse" x="0" y="0" width="20" height="20">
      <rect width="20" height="20" fill="#fff" />
      <circle class="bite" cx="10" cy="10" r="6.4" fill="#000" />
      <path class="half" d="M10 4.6A5.4 5.4 0 0 0 10 15.4Z" fill="#000" />
    </mask>
    <g mask={`url(#${id})`}><circle class="core" cx="10" cy="10" r="7" fill="currentColor" /></g>
    <g class="rays" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
      {Array.from({ length: 8 }, (_, i) => <path key={i} d="M10 1.9V3.6" transform={`rotate(${i * 45} 10 10)`} />)}
    </g>
  </svg>;
}
