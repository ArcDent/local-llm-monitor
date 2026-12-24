import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, expect, it, vi } from 'vitest';
import type { FrameworkVersion, InstanceConfig, ParamDef } from '../../src/api/types';
import { diffConfig } from '../../src/pages/instances/configDraft';
import { ConfigForm } from '../../src/pages/instances/ConfigForm';

const def = (canonical: string, engines?: string[]) => ({ canonical, aliases: [], negated: [], value_type: 'int', description: `${canonical} 的说明`, enum_values: null, conflicts: null, hardware_req: null, common: true, engines }) as unknown as ParamDef;
const framework = { id: 'fw', framework: 'strata', version: '0.2.41', unknown_flags: [], capabilities: {
  '--max-context': def('--max-context', ['strata', 'q36']), '--ctx': def('--ctx', ['ling32']), '--parallel': def('--parallel', ['strata', 'q36']),
} } as unknown as FrameworkVersion;
const config = (args: [string, string][]) => ({ Name: 'ling', FrameworkVersionID: 'fw', ModelPath: '/m.json', CompanionPaths: null, ListenHost: '127.0.0.1', ListenPort: 8101, APIKeyFile: '',
  Args: args.map(([flag, value]) => ({ flag, value })), Env: [], WorkingDir: '', RestartPolicy: { RestartSec: 5, StartLimitIntervalSec: 600, StartLimitBurst: 3, TimeoutStopSec: 30, HealthTimeoutSec: 60, UMask: '' } }) as unknown as InstanceConfig;
const show = (draft: InstanceConfig, strata?: { engine: string; context_flag: string }) => {
  const onEdit = vi.fn();
  render(<ConfigForm draft={draft} framework={framework} strata={strata} disabled={false} command="" commandError="" attempt={0} filled={0} pending={{ current: null }} onEdit={onEdit} />);
  return onEdit;
};
afterEach(cleanup);

it('上下文按模型的引擎写成对应的参数，引擎不支持并发时不列并发', () => {
  const onEdit = show(config([]), { engine: 'ling32', context_flag: '--ctx' });
  const context = screen.getByLabelText<HTMLInputElement>(/^上下文/);
  expect(document.querySelector('#cfg-context')).toBe(context);
  expect(document.querySelector('#cfg-parallel')).toBeNull();
  fireEvent.input(context, { target: { value: '8192' } });
  expect(onEdit.mock.calls[0]![0](config([])).Args).toEqual([{ flag: '--ctx', value: '8192' }]);
});

it('拿不到模型配置时按已填的参数认', () => {
  show(config([['--ctx', '16384']]));
  expect(document.querySelector<HTMLInputElement>('#cfg-context')!.value).toBe('16384');
});

it('改动列表把各种写法都叫上下文', () => {
  expect(diffConfig(config([['--ctx', '8192']]), config([['--ctx', '16384']]), framework)).toEqual([{ label: '上下文', from: '8192', to: '16384' }]);
});
