import { expect, it, vi } from 'vitest';
import { signal } from '@preact/signals';
import { fireEvent, render, screen, within } from '@testing-library/preact';
import type { RangeResponse } from '../../src/api/types';
import {
  ChartCard, SegmentBar, Sparkline, type ChartFrame, type Sample,
  axisScale, areaPath, assignInstanceColors, instanceColor, linePath, placeLabels, stackLayers,
  latencySeries, readAt, tableRows, formatSample,
} from '../../src/charts';

const points: Sample[] = [4, 5, null, 7, 0].map((value, ts) => ({ ts, value }));
const identity = (n: number) => n;

it('keeps each color after filtering, moves crowded labels inside the plot and breaks paths at missing samples', () => {
  const names = ['a', 'b', 'c', 'd'];
  const colors = names.map(instanceColor);
  expect(new Set(colors).size).toBe(4);
  expect(['d', 'b'].map(instanceColor)).toEqual([colors[3], colors[1]]);
  const labels = placeLabels([95, 93, 2, 3], 10, 100, 14);
  expect(labels).toEqual([100, 86, 10, 24]);
  expect(placeLabels([1, 2, 3], 0, 10, 14)).toEqual([]);
  expect(linePath(points, identity, identity)).toBe('M0 4L1 5M3 7L4 0');
  const layers = stackLayers([points, [{ ts: 1, value: 3 }, { ts: 2, value: null }, { ts: 4, value: 2 }]]);
  expect(layers[1].map(p => [p.ts, p.base, p.value])).toEqual([[1, 5, 8], [2, 0, null], [4, 0, 2]]);
  expect(points[1].value).toBe(5);
});

const req = { InstanceID: 'a', InvocationID: 'ii', TaskID: 1, FinishedTS: 2000, TTFTMs: 10,
  ITLMs: 4, TTFTNoQueue: true, EvalMs: 35, PromptTokens: 8, PredictedTokens: 11 };
const dist = { TS: 1000, InstanceID: 'b', TTFTP50: 5, TTFTP95: 80, ITLP50: 2, ITLP95: 12, TTFTNoQueue: true };
const data: RangeResponse = { StartTS: 0, EndTS: 4000, StepMs: 2000, Series: null,
  Requests: [req, { ...req, TaskID: 2, TTFTMs: 100, TTFTNoQueue: false }],
  Latency: [{ ...dist, InstanceID: 'a' }, dist],
};
const names = new Map([['a', 'chatbot'], ['b', 'writer']]);

it('mixes request dots with distribution lines by instance and preserves both values at identical times', () => {
  const series = latencySeries(data, '15m', 'TTFT', names);
  expect(series.map(s => s.kind)).toEqual(['scatter', 'P50', 'P95']);
  const rows = tableRows(series);
  expect(rows.map(r => r.ts)).toEqual([1000, 2000]);
  expect(rows[1].cells[0].map(p => p.value)).toEqual([10, 100]);
  expect(readAt(series[0], 1000)).toEqual(rows[0].cells[0]);
  expect(readAt(series[0], 2000)).toEqual(rows[1].cells[0]);
  expect(formatSample(rows[1].cells[0][0])).toContain('不含排队');
  expect(formatSample({ value: .5, estimated: true })).toBe('≈0.5');
  expect(formatSample({ value: null })).toBe('不可用');
  const history = latencySeries(data, '24h', 'ITL', names);
  expect(history.map(s => s.kind)).toEqual(['P50', 'P95', 'P50', 'P95']);
  expect(history[1].points[0].value).toBe(12);
  expect(formatSample(history[1].points[0])).not.toContain('不含排队');
  const { y } = axisScale(series.map(s => s.points), 10, 130, true);
  expect(y(100) - y(10)).toBeCloseTo(y(10) - y(1));
  expect(y(10)).toBeCloseTo(y(rows[1].cells[0][0].value!));
  expect(areaPath(stackLayers([points])[0], identity, identity).match(/Z/g)).toHaveLength(2);
});

it('shares a crosshair, keeps top legends without curve end-labels, marks no-queue dots and switches each plot to its own table', () => {
  const frame: ChartFrame = { start: 0, end: 4000, range: '15m', focus: 'a', cursor: signal(null) };
  const lines = [...names].map(([id, name]) => ({ id, name, step: 1000,
    points: points.map(p => ({ ...p, ts: p.ts * 1000 })) }));
  const { container } = render(<>
    <ChartCard title="load" unit="%" series={lines} frame={frame} />
    <ChartCard title="latency" unit="ms" log series={latencySeries(data, '15m', 'TTFT', names)} frame={frame} />
    <ChartCard title="memory" unit="GB" stacked limit={20} series={lines} frame={frame} />
    <Sparkline series={lines[0]} />
    <SegmentBar parts={[{ name: 'chatbot', value: 10, color: 'red' }]} total={20} />
  </>);
  const load = screen.getByRole('region', { name: 'load' });
  expect(load.querySelector('.end-label')).toBeNull();
  expect(load.querySelector('.legend')?.textContent).toContain('chatbot');
  expect(load.querySelector('.legend')?.textContent).toContain('writer');
  expect(load.querySelector('.dim path')).not.toBeNull();
  const latency = screen.getByRole('region', { name: 'latency' });
  expect(latency.textContent).toContain('不含排队');
  expect(latency.querySelectorAll('circle.request')).toHaveLength(2);
  expect(latency.textContent).toContain('writer P95');
  expect(container.querySelectorAll('.stack-fill')).toHaveLength(2);
  expect(container.querySelector('.spark path')?.getAttribute('d')?.match(/M/g)).toHaveLength(2);
  expect(container.querySelector('.segbar rect')?.getAttribute('width')).toBe('50%');
  const svg = within(latency).getByRole('img');
  fireEvent.mouseMove(svg, { clientX: 300 });
  expect(frame.cursor.value).toBe(2000);
  expect(container.querySelectorAll('.crosshair')).toHaveLength(3);
  const readout = latency.querySelector<HTMLElement>('.readout.is-open')!;
  expect(readout.textContent).toContain('10 不含排队');
  expect(readout.style.transform).toBe('');
  expect(readout.parentElement!.style.transform).toBe('translate3d(309px, 0, 0)');
  expect(load.querySelector('.readout')?.textContent).toContain('不可用');
  fireEvent.mouseLeave(svg);
  expect(frame.cursor.value).toBeNull();
  fireEvent.click(within(latency).getByRole('button'));
  const table = within(latency).getByRole('table');
  expect(table.textContent).toContain('10 不含排队');
  expect(table.textContent).toContain('100');
  expect(within(load).getByRole('img')).toBeTruthy();
  fireEvent.click(within(latency).getByRole('button'));
  expect(within(latency).getByRole('img')).toBeTruthy();
});

it('keeps all twelve slots distinct and readable on light and dark cards', async () => {
  const ids = ['home-chatbot', 'gpt-oss-20b', 'qwen3-30b-a3b', 'qwen3-next-80b'];
  expect(new Set(ids.map(instanceColor)).size).toBe(4);
  ids.push(...Array.from({ length: 8 }, (_, i) => `instance-${i}`));
  const colors = [...assignInstanceColors(ids).values()];
  expect(new Set(colors).size).toBe(12);
  const fs = await vi.importActual<{ readFileSync(path: string, encoding: 'utf8'): string }>('node:fs');
  const css = fs.readFileSync('src/styles/theme.css', 'utf8');
  const shades = colors.map(color => {
    const name = color.slice(4, -1);
    return css.match(new RegExp(`${name}: light-dark\\((#[a-f0-9]{6}), (#[a-f0-9]{6})\\)`))!.slice(1);
  });
  for (const mode of [0, 1]) {
    expect(new Set(shades.map(pair => pair[mode])).size).toBe(12);
    for (const pair of shades) {
      const [r, g, b] = pair[mode].slice(1).match(/../g)!.map(x => parseInt(x, 16) / 255)
        .map(x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4);
      const luminance = .2126 * r + .7152 * g + .0722 * b;
      expect(mode ? (luminance + .05) / .05972 : 1.05 / (luminance + .05)).toBeGreaterThan(3);
    }
  }
});

it('probes colliding slots in sorted order, ignores duplicates and distributes overflow by golden angle', () => {
  const ids = Array.from({ length: 48 }, (_, i) => `llm-${i}`);
  const repeated = ids.filter(id => instanceColor(id) === instanceColor(ids[0]));
  expect(repeated.length).toBeGreaterThan(1);
  const palette = assignInstanceColors([...ids, ids[0]]);
  expect(palette).toEqual(assignInstanceColors([...ids].reverse()));
  expect(new Set(palette.values()).size).toBe(ids.length);
  expect([...palette.values()].slice(12).every(color => color.startsWith('hsl('))).toBe(true);
  const prior = assignInstanceColors([repeated[1]]);
  expect(assignInstanceColors(repeated, prior).get(repeated[1])).toBe(prior.get(repeated[1]));
  expect(new Set(assignInstanceColors(repeated, prior).values()).size).toBe(repeated.length);
});
