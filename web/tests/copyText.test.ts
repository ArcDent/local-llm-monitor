import { afterEach, expect, it, vi } from 'vitest';
import { copyText } from '../src/components/copyText';

const doc = document as unknown as { execCommand?: (name: string) => boolean };
afterEach(() => { vi.unstubAllGlobals(); delete doc.execCommand; document.body.replaceChildren(); });

it('有剪贴板接口时直接写', async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await copyText('chat');
  expect(writeText).toHaveBeenCalledWith('chat');
});
it('没有接口时选中再复制，焦点还给原来的按钮，不留下多余的元素', async () => {
  vi.stubGlobal('navigator', {});
  document.body.innerHTML = '<div role="dialog"><button>复制</button></div>';
  const button = document.querySelector('button')!;
  button.focus();
  let seen = '';
  doc.execCommand = () => { const box = document.activeElement as HTMLTextAreaElement; seen = box.value; expect(box.closest('[role="dialog"]')).toBeTruthy(); return true; };
  await copyText('llmon_x');
  expect(seen).toBe('llmon_x');
  expect(document.activeElement).toBe(button);
  expect(document.querySelector('textarea')).toBeNull();
});
it('两种办法都不行时报错', async () => {
  vi.stubGlobal('navigator', { clipboard: { writeText: async () => { throw new Error('no'); } } });
  doc.execCommand = () => false;
  await expect(copyText('x')).rejects.toThrow();
});
