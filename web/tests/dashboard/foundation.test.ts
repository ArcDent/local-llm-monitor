import { expect, it, vi } from 'vitest';
import { t } from '../../src/i18n';
import { setTheme, theme } from '../../src/styles/theme';

it('uses the Chinese catalog, follows the system by default and remembers a manual theme', async () => {
  expect(t('leftOver', { value: '24 GB' })).toBe('剩 24 GB');
  expect(theme.value).toBe('auto');
  expect(document.documentElement.dataset.theme).toBeUndefined();
  setTheme('dark');
  expect(document.documentElement.dataset.theme).toBe('dark');
  vi.resetModules();
  const restored = await import('../../src/styles/theme');
  expect(restored.theme.value).toBe('dark');
  restored.setTheme('light');
  expect(document.documentElement.dataset.theme).toBe('light');
  restored.setTheme('auto');
  expect(document.documentElement.dataset.theme).toBeUndefined();
});
