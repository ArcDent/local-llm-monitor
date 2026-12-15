export const chartGroups = [
  { title: 'throughput', charts: [
    { id: 'generation_throughput', label: 'generation' },
    { id: 'prompt_throughput', label: 'prompt' },
  ] },
  { title: 'load', charts: [
    { id: 'requests_processing', label: 'processing' },
    { id: 'requests_queued', label: 'queued' },
    { id: 'kv_ratio', label: 'kv' },
  ] },
  { title: 'latency', charts: [
    { id: 'ttft', label: 'ttft' },
    { id: 'itl', label: 'itl' },
  ] },
  { title: 'resources', charts: [
    { id: 'vram', label: 'vram' },
    { id: 'memory', label: 'memory' },
    { id: 'cpu', label: 'cpu' },
    { id: 'gpu', label: 'gpu' },
    { id: 'power', label: 'power' },
    { id: 'temp', label: 'temp' },
  ] },
] as const;
export type ChartID = typeof chartGroups[number]['charts'][number]['id'];
