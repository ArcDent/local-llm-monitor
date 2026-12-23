// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, expect, it } from 'vitest';
import { ModalFrame } from '../../src/components/ModalFrame';

afterEach(cleanup);

/** 页面里的弹窗先打开，外壳的弹窗叠在上面，和删除确认上面再出现离开确认一样。 */
function Stacked() {
  const [lower, setLower] = useState(false);
  const [upper, setUpper] = useState(false);
  return <>
    <button type="button" onClick={() => setLower(true)}>打开下面</button>
    <button type="button" onClick={() => setUpper(true)}>打开上面</button>
    <button type="button" onClick={() => setLower(false)}>关掉下面</button>
    <ModalFrame open={lower} label="下面"><div class="modal-actions">
      <button type="button" onClick={() => setLower(false)}>下面取消</button><button type="button" class="primary">下面确认</button></div></ModalFrame>
    <ModalFrame open={upper} label="上面"><div class="modal-actions">
      <button type="button" onClick={() => setUpper(false)}>上面取消</button><button type="button" class="primary">上面确认</button></div></ModalFrame>
  </>;
}

function openBoth() {
  const errors: unknown[] = [];
  const onError = (e: ErrorEvent) => { errors.push(e.error); e.preventDefault(); };
  window.addEventListener('error', onError);
  render(<Stacked />);
  screen.getByText('打开下面').focus();
  fireEvent.click(screen.getByText('打开下面'));
  expect(document.activeElement).toBe(screen.getByText('下面取消'));
  fireEvent.click(screen.getByText('打开上面'));
  return { errors, done: () => window.removeEventListener('error', onError) };
}

it('keeps focus in the top modal when two are open', () => {
  const { errors, done } = openBoth();
  expect(document.activeElement).toBe(screen.getByText('上面取消'));
  screen.getByText('下面确认').focus();
  expect(document.activeElement).toBe(screen.getByText('上面取消'));
  fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
  expect(document.activeElement).toBe(screen.getByText('上面确认'));
  expect(errors).toEqual([]);
  done();
});

it('closes only the top modal on Escape and hands focus back to the one below', () => {
  const { errors, done } = openBoth();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: '上面' })).toBeNull();
  expect(screen.getByRole('dialog', { name: '下面' })).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByText('下面取消'));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(screen.getByText('打开下面'));
  expect(errors).toEqual([]);
  done();
});

it('keeps focus in the top modal when the one below closes first', () => {
  const { errors, done } = openBoth();
  fireEvent.click(screen.getByText('关掉下面'));
  expect(screen.queryByRole('dialog', { name: '下面' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByText('上面取消'));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(errors).toEqual([]);
  done();
});

it('leaves focus in the top modal when one opens underneath it later', () => {
  render(<Stacked />);
  screen.getByText('打开上面').focus();
  fireEvent.click(screen.getByText('打开上面'));
  fireEvent.click(screen.getByText('打开下面'));
  expect(document.activeElement).toBe(screen.getByText('上面取消'));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.getByRole('dialog', { name: '下面' })).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByText('下面取消'));
});

it('does not move focus in the top modal when one underneath opens or closes', () => {
  render(<Stacked />);
  screen.getByText('打开上面').focus();
  fireEvent.click(screen.getByText('打开上面'));
  screen.getByText('上面确认').focus();
  fireEvent.click(screen.getByText('打开下面'));
  expect(document.activeElement).toBe(screen.getByText('上面确认'));
  fireEvent.click(screen.getByText('关掉下面'));
  expect(document.activeElement).toBe(screen.getByText('上面确认'));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(document.activeElement).toBe(screen.getByText('打开上面'));
});

it('returns focus to the page after the lower modal closes before the top one', () => {
  const { done } = openBoth();
  fireEvent.click(screen.getByText('关掉下面'));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(document.activeElement).toBe(screen.getByText('打开下面'));
  done();
});
