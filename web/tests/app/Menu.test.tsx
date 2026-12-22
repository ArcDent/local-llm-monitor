import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, expect, it, vi } from 'vitest';
import { HelpTip } from '../../src/components/HelpTip';
import { MenuButton } from '../../src/components/Menu';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const opened = (button: HTMLElement) => button.getAttribute('aria-expanded') === 'true';

it('opens help on click, keeps Tab inside free, and closes on Escape, on an outside press and when focus leaves', () => {
  render(<><HelpTip label="恢复命令"><button type="button">复制</button></HelpTip><button type="button">别处</button></>);
  const button = screen.getByRole('button', { name: '恢复命令' }), away = screen.getByRole('button', { name: '别处' });
  fireEvent.click(button);
  const dialog = screen.getByRole('dialog', { name: '恢复命令' });
  expect(document.activeElement).toBe(dialog);
  const copy = screen.getByRole('button', { name: '复制' });
  act(() => copy.focus());
  fireEvent.keyDown(copy, { key: 'Tab' });
  expect(opened(button)).toBe(true);
  fireEvent.keyDown(copy, { key: 'Escape' });
  expect(opened(button)).toBe(false);
  expect(document.activeElement).toBe(button);

  fireEvent.click(button);
  act(() => away.focus());
  expect(opened(button)).toBe(false);
  expect(document.activeElement).toBe(away);
  fireEvent.click(button);
  fireEvent(document.body, new MouseEvent('pointerdown', { bubbles: true }));
  expect(opened(button)).toBe(false);
});

it('moves through menu items with arrows, returns focus before running one, and closes on Tab', () => {
  const run = vi.fn(() => document.activeElement);
  render(<MenuButton label="更多操作" items={[{ label: '复制配置', onSelect: run }, false, { label: '不可用', disabled: true, onSelect: run }, { label: '删除', danger: true, onSelect: run }]} />);
  const button = screen.getByRole('button', { name: '更多操作' });
  fireEvent.click(button);
  const focused = () => document.activeElement?.textContent;
  expect(focused()).toBe('复制配置');
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  expect(focused()).toBe('删除');
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  expect(focused()).toBe('复制配置');
  fireEvent.click(document.activeElement!);
  expect(run).toHaveReturnedWith(button);
  fireEvent.click(button);
  fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
  expect(opened(button)).toBe(false);
});

it('opens upwards when there is no room below and stays inside the window', () => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(200);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(4, innerHeight - 60, 40, 32));
  render(<HelpTip label="说明">内容</HelpTip>);
  fireEvent.click(screen.getByRole('button', { name: '说明' }));
  const { left, top } = screen.getByRole('dialog').style;
  expect(left).toBe('12px');
  expect(top).toBe(`${innerHeight - 60 - 208}px`);
});
