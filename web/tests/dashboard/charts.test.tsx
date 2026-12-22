import { expect, it, vi } from 'vitest';
import type { RangeResponse } from '../../src/api/types';
import {
  type Sample, areaPath, assignInstanceColors, axisScale, formatSample, instanceColor,
  latencySeries, linePath, niceTicks, readAt, stackLayers, tableRows,
} from '../../src/charts';

const points: Sample[] = [4, 5, null, 7, 0].map((value, ts) => ({ ts, value }));
const identity = (n: number) => n;

it('keeps each color after filtering and breaks paths at missing samples', () => {
  const names = ['a', 'b', 'c', 'd'];
  const colors = names.map(instanceColor);
  expect(new Set(colors).size).toBe(4);
  expect(['d', 'b'].map(instanceColor)).toEqual([colors[3], colors[1]]);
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
  expect(series.map(s => s.kind)).toEqual(['scatter', 'P50', 'P95', 'P50', 'P95']);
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
    return css.match(new RegExp(`${name}: light-dark\\((#[a-f0-9]{6}), (#[a-f0-9]{6})\\)`, 'i'))!.slice(1);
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
  expect([...palette.values()].slice(12).every(color => color.startsWith('light-dark(hsl('))).toBe(true);
  const prior = assignInstanceColors([repeated[1]]);
  expect(assignInstanceColors(repeated, prior).get(repeated[1])).toBe(prior.get(repeated[1]));
  expect(new Set(assignInstanceColors(repeated, prior).values()).size).toBe(repeated.length);
});

it('propagates native overflow lower bounds as ≥', () => {
  expect(formatSample({ value: 2500, lowerBound: true })).toBe('≥2500');
  expect(formatSample({ value: 2500, lowerBound: true, noQueue: true })).toBe('≥2500 不含排队');
  expect(formatSample({ value: 12.5, estimated: true, lowerBound: true })).toBe('≈≥12.5');

  const lbRange: RangeResponse = {
    StartTS: 0,
    EndTS: 4000,
    StepMs: 2000,
    Series: null,
    Requests: null,
    Latency: [
      {
        InstanceID: 'v',
        TS: 2000,
        TTFTP50: 120,
        TTFTP95: 10000,
        ITLP50: 18,
        ITLP95: 500,
        TTFTNoQueue: false,
        TTFTP95LowerBound: true,
        ITLP95LowerBound: true,
      },
    ],
  };
  const [p50, p95] = latencySeries(lbRange, '15m', 'ITL', new Map([['v', 'vllm-svc']]));
  expect(p50.points[0].lowerBound).toBeUndefined();
  expect(p95.points[0].lowerBound).toBe(true);
  expect(formatSample(p95.points[0])).toBe('≥500');
});

it('coexists per-request scatter and native histogram quantiles in the same minute when an instance switches frameworks', () => {
  const mixed: RangeResponse = {
    StartTS: 0,
    EndTS: 300000,
    StepMs: 2000,
    Series: null,
    Requests: [
      { ...req, InstanceID: 'a', FinishedTS: 12000, TTFTMs: 25, ITLMs: 8 },
    ],
    Latency: [
      // Same minute as per-request record (minute 0) -> retained because backend short-window Latency only emits native histograms.
      { TS: 0, InstanceID: 'a', TTFTP50: 30, TTFTP95: 90, ITLP50: 9, ITLP95: 18, TTFTNoQueue: false },
      // Later minutes (minutes 2 and 3, e.g. after switching to vLLM) -> retained as P50/P95.
      { TS: 120000, InstanceID: 'a', TTFTP50: 110, TTFTP95: 240, ITLP50: 15, ITLP95: 42, TTFTNoQueue: false },
      { TS: 180000, InstanceID: 'a', TTFTP50: 130, TTFTP95: 310, ITLP50: 17, ITLP95: 48, TTFTNoQueue: false },
    ],
  };

  const ttft = latencySeries(mixed, '15m', 'TTFT', new Map([['a', 'hybrid']]));
  expect(ttft.map(s => s.kind)).toEqual(['scatter', 'P50', 'P95']);
  expect(ttft[0].points.map(p => [p.ts, p.value])).toEqual([[12000, 25]]);
  expect(ttft[1].points.map(p => [p.ts, p.value])).toEqual([[0, 30], [120000, 110], [180000, 130]]);
  expect(ttft[2].points.map(p => [p.ts, p.value])).toEqual([[0, 90], [120000, 240], [180000, 310]]);

  const itl = latencySeries(mixed, '15m', 'ITL', new Map([['a', 'hybrid']]));
  expect(itl.map(s => s.kind)).toEqual(['scatter', 'P50', 'P95']);
  expect(itl[0].points.map(p => [p.ts, p.value])).toEqual([[12000, 8]]);
  expect(itl[1].points.map(p => [p.ts, p.value])).toEqual([[0, 9], [120000, 15], [180000, 17]]);
  expect(itl[2].points.map(p => [p.ts, p.value])).toEqual([[0, 18], [120000, 42], [180000, 48]]);
});

it('rounds the axis to steps of 1, 2, 2.5 or 5 and always reaches the highest value', () => {
  expect(niceTicks(100)).toEqual([0, 25, 50, 75, 100]);
  for (const max of [.3, 7, 42, 187, 1035, 65536]) {
    const ticks = niceTicks(max), step = ticks[1] - ticks[0], lead = step / 10 ** Math.floor(Math.log10(step));
    expect([1, 2, 2.5, 5].some(n => Math.abs(lead - n) < 1e-9)).toBe(true);
    expect(ticks.at(-1)).toBeGreaterThanOrEqual(max);
    expect(ticks[0]).toBe(0);
  }
});
