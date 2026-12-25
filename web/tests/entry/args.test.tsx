import { cleanup, fireEvent, render, screen, within } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, expect, it } from 'vitest';
import type { ArgEntry, FrameworkVersion, ParamDef } from '../../src/api/types';
import { ArgTable, checkArgs } from '../../src/pages/instances/ConfigFields';
import { diffConfig } from '../../src/pages/instances/configDraft';
import { instance } from './fakeForward';

const def = (canonical: string, patch: Partial<ParamDef> = {}): ParamDef => ({
  canonical, aliases: null, negated: null, value_type: 'string', enum_values: null, min: null, max: null, repeatable: false, protected: false, remote_editable: true, conflicts: null, hardware_req: null, description: canonical, ...patch,
});
const framework = { id: 'fw', framework: 'vllm', unknown_flags: null, capabilities: {
  '--numa-bind-nodes': def('--numa-bind-nodes', { value_type: 'int', variadic: true }), '--max-model-len': def('--max-model-len', { value_type: 'int', number_format: 'human_auto' }),
  '--layers': def('--layers', { value_type: 'int', arity: 2, ordered: true }),
} } as unknown as FrameworkVersion;

let latest: ArgEntry[] = [];
function Table({ initial }: { initial: ArgEntry[] }) {
  const [args, setArgs] = useState(initial), [error, setError] = useState('');
  latest = args;
  return <ArgTable args={args} framework={framework} disabled={false} error={error} onError={setError} onChange={setArgs} />;
}
afterEach(cleanup);
const rowOf = (flag: string) => document.querySelector<HTMLElement>(`[data-arg-flag="${flag}"]`)!;

it('一个参数能填多个值，第三个值不会丢', () => {
  render(<Table initial={[{ flag: '--numa-bind-nodes', value: '0' }]} />);
  const row = within(rowOf('--numa-bind-nodes'));
  expect((row.getByRole('button', { name: '删值' }) as HTMLButtonElement).disabled).toBe(true);
  for (const value of ['1', '2']) {
    fireEvent.click(row.getByRole('button', { name: '添加值' }));
    fireEvent.input(row.getAllByLabelText('--numa-bind-nodes 参数值').at(-1)!, { target: { value } });
  }
  expect(latest).toEqual([{ flag: '--numa-bind-nodes', value: '', values: ['0', '1', '2'] }]);
  fireEvent.click(row.getAllByRole('button', { name: '删值' })[1]);
  expect(latest[0].values).toEqual(['0', '2']);
});

it('空着或不是整数的值离开输入框后报在自己下面，提交前也会拦下', () => {
  render(<Table initial={[{ flag: '--numa-bind-nodes', value: '', values: ['0', 'x'] }]} />);
  const row = within(rowOf('--numa-bind-nodes')), [, second] = row.getAllByLabelText('--numa-bind-nodes 参数值');
  expect(row.queryByText('要填整数')).toBeNull();
  fireEvent.blur(second);
  expect(row.getByText('要填整数')).toBeTruthy();
  expect(checkArgs(latest, framework)).toBe('--numa-bind-nodes 要填整数');
  expect(checkArgs([{ flag: '--numa-bind-nodes', value: '', values: ['0', ''] }], framework)).toBe('--numa-bind-nodes 不能留空');
  expect(checkArgs([{ flag: '--numa-bind-nodes', value: '0' }], framework)).toBe('');
});

it('新加多值参数先填一个值，长度参数能写 32k', () => {
  render(<Table initial={[]} />);
  const add = (flag: string, value: string) => {
    fireEvent.change(screen.getByLabelText('参数名'), { target: { value: flag } });
    fireEvent.input(screen.getByLabelText('参数值'), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: '添加参数' }));
  };
  add('--numa-bind-nodes', '');
  expect(screen.getByText('--numa-bind-nodes 不能留空')).toBeTruthy();
  add('--numa-bind-nodes', '0');
  add('--max-model-len', '32k');
  expect(latest).toEqual([{ flag: '--numa-bind-nodes', value: '', values: ['0'] }, { flag: '--max-model-len', value: '32k' }]);
  expect((within(rowOf('--max-model-len')).getByLabelText('--max-model-len 参数值') as HTMLInputElement).type).toBe('text');
  expect(checkArgs(latest, framework)).toBe('');
});

it('一个带空格的值和两个值算不同的配置', () => {
  const config = (values: string[]) => ({ ...instance('a').instance.Config, Args: [{ flag: '--ignore-patterns', value: '', values }] });
  expect(diffConfig(config(['*.pt *.bin']), config(['*.pt', '*.bin']))).toEqual([{ label: '--ignore-patterns', from: '*.pt *.bin', to: '*.pt、*.bin' }]);
  expect(diffConfig(config(['*.pt']), config(['*.pt']))).toEqual([]);
});
