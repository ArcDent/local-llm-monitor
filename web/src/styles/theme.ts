import { signal } from '@preact/signals';
import './theme.css';

export type Theme = 'auto' | 'light' | 'dark';
const key = 'llm-monitor.theme';
const saved = localStorage.getItem(key);
export const theme = signal<Theme>(saved === 'light' || saved === 'dark' ? saved : 'auto');

theme.subscribe(value => {
  if (value === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = value;
});

export function setTheme(value: Theme) {
  theme.value = value;
  localStorage.setItem(key, value);
}
