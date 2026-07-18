import type { TimelineEntry } from './agent-bridge';
import type { TranscriptModel } from './transcript-store';

export type TaskTelemetryStatus = 'pending' | 'in-progress' | 'completed' | 'blocked';

export interface TaskTelemetryItem {
  id: string;
  label: string;
  status: TaskTelemetryStatus;
  source: 'plan' | 'todo' | 'task';
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function status(value: unknown): TaskTelemetryStatus {
  const normalized = text(value).toLowerCase().replace(/[ _]+/g, '-');
  if (['complete', 'completed', 'done', 'success', 'succeeded'].includes(normalized)) return 'completed';
  if (['in-progress', 'active', 'running', 'working'].includes(normalized)) return 'in-progress';
  if (['blocked', 'failed', 'error'].includes(normalized)) return 'blocked';
  return 'pending';
}

function parseJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return null; }
}

function taskArrays(entry: TimelineEntry): unknown[][] {
  const input = entry.data?.input;
  const parsed = typeof input === 'string' ? parseJson(input) : input;
  const payloads = [parsed, parseJson(entry.content ?? '')].map(object);
  const arrays: unknown[][] = [];
  for (const payload of payloads) {
    for (const key of ['todos', 'tasks', 'items', 'plan']) {
      if (Array.isArray(payload[key])) arrays.push(payload[key] as unknown[]);
    }
  }
  return arrays;
}

function fromStructured(entry: TimelineEntry): TaskTelemetryItem[] {
  const lowered = entry.title.toLowerCase();
  const source: TaskTelemetryItem['source'] = lowered.includes('todo') ? 'todo' : lowered.includes('plan') ? 'plan' : 'task';
  const result: TaskTelemetryItem[] = [];
  for (const rows of taskArrays(entry)) {
    for (const value of rows) {
      const row = object(value);
      const label = text(row.content) || text(row.subject) || text(row.title) || text(row.description) || text(row.text);
      if (!label) continue;
      result.push({
        id: text(row.id) || `${source}:${label.toLowerCase()}`,
        label,
        status: status(row.status ?? row.state),
        source
      });
    }
  }
  return result;
}

function fromPlanText(entry: TimelineEntry): TaskTelemetryItem[] {
  if (!/plan/i.test(entry.title) || !entry.content) return [];
  const result: TaskTelemetryItem[] = [];
  for (const line of entry.content.split('\n')) {
    const match = /^\s*([☑✅✓✔☐□◻-])\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const label = match[2].trim();
    result.push({
      id: `plan:${label.toLowerCase()}`,
      label,
      status: /[☑✅✓✔]/.test(match[1]) ? 'completed' : 'pending',
      source: 'plan'
    });
  }
  return result;
}

/** Normalize Codex plan notifications and Claude Todo/Task tool payloads. */
export function taskTelemetryFromTranscript(model: TranscriptModel | null | undefined): TaskTelemetryItem[] {
  const byId = new Map<string, TaskTelemetryItem>();
  for (const item of model?.items ?? []) {
    if (item.kind !== 'entry' || item.entry.kind !== 'tool') continue;
    for (const task of [...fromStructured(item.entry), ...fromPlanText(item.entry)]) byId.set(task.id, task);
  }
  return [...byId.values()];
}

export function taskTelemetryProgress(tasks: readonly TaskTelemetryItem[]): { completed: number; total: number } {
  return { completed: tasks.filter((task) => task.status === 'completed').length, total: tasks.length };
}
