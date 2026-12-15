import { signal } from '@preact/signals';
import { api, ApiError } from '../api/client';
import { session } from '../auth/session';

export const hiddenCharts = signal<string[]>([]);
let saving: ReturnType<typeof api.setDashboardCharts> | null = null;
let revision = 0;

session.subscribe(() => {
  revision++;
  saving = null;
  hiddenCharts.value = [];
});

export async function loadChartPreferences() {
  if (saving) return saving;
  const id = ++revision;
  const result = await api.dashboardCharts();
  // A read started on the previous page must not overwrite a later save.
  if (id === revision) hiddenCharts.value = result.hidden;
  return result;
}

export async function saveChartPreferences(hidden: string[]) {
  const id = ++revision;
  const previous = hiddenCharts.peek();
  saving = api.setDashboardCharts(hidden);
  hiddenCharts.value = hidden;
  try {
    const result = await saving;
    if (id === revision) {
      saving = null;
      hiddenCharts.value = result.hidden;
    }
    return result;
  } catch (err) {
    if (id === revision) {
      saving = null;
      hiddenCharts.value = previous;
      // A lost response can follow a committed write. Reuse the session-scoped read, never retry the write.
      if (session.peek() && !(err instanceof ApiError && err.status >= 400)) {
        void loadChartPreferences().catch(() => { /* Keep the rollback if verification also fails. */ });
      }
    }
    throw err;
  }
}
