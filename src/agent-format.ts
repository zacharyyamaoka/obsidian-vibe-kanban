/**
 * Pure presentation helpers for the agent chat panel — no `obsidian` import so they
 * are unit-testable from node. They turn a raw tool call / usage record into the
 * *compact* one-line summary Cursor shows ("Read foo.md", "Ran npm test", "1.2k in ·
 * 340 out") instead of dumping the full input/output. The firehose (full args, full
 * file contents, full token record) still exists — it lives behind an expandable
 * disclosure — but the timeline leads with just the important line.
 */

/** A tool call reduced to a human verb + a single target, e.g. `Read` + `foo.md`. */
export interface ToolLabel {
  verb: string;
  target: string;
}

/** Best-effort parse of a tool input that may arrive as an object or a JSON string. */
function asRecord(input: unknown): Record<string, unknown> {
  if (input && typeof input === 'object') return input as Record<string, unknown>;
  if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {
      /* partial / non-JSON input — no fields to pull */
    }
  }
  return {};
}

function basename(path: string): string {
  const clean = path.replace(/[\\/]+$/, '');
  const cut = clean.lastIndexOf('/');
  const win = clean.lastIndexOf('\\');
  return clean.slice(Math.max(cut, win) + 1) || clean;
}

/** First non-empty line, whitespace-collapsed and clipped — for shell commands etc. */
function firstLine(text: string, max = 72): string {
  const line = String(text).split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  const collapsed = line.replace(/\s+/g, ' ');
  return collapsed.length > max ? collapsed.slice(0, max - 1) + '…' : collapsed;
}

/**
 * Map a raw tool name to a natural verb (Cursor uses "Ran", "Searched", "Read").
 * Unknown tools keep their own name as the verb so nothing is mislabeled.
 */
export function toolVerb(tool: string): string {
  const name = tool.toLowerCase();
  if (name.includes('bash') || name.includes('command') || name.includes('shell')) return 'Ran';
  if (name.includes('multiedit') || name.includes('edit')) return 'Edited';
  if (name.includes('write')) return 'Wrote';
  if (name.includes('read') || name.includes('cat') || name.includes('open')) return 'Read';
  if (name.includes('glob') || name.includes('grep') || name.includes('search') || name.includes('find')) return 'Searched';
  if (name.includes('web') || name.includes('fetch') || name.includes('http')) return 'Fetched';
  if (name.includes('todo')) return 'Updated plan';
  if (name.includes('task') || name.includes('agent')) return 'Delegated';
  return tool;
}

/**
 * Reduce a tool call to `{ verb, target }` — the single line that stands in for the
 * whole call. `target` may be empty (e.g. before streamed input has parsed), in
 * which case the caller shows just the verb.
 */
export function toolLabel(tool: string, input: unknown): ToolLabel {
  const rec = asRecord(input);
  const verb = toolVerb(tool);
  const pick = (...keys: string[]): string => {
    for (const key of keys) {
      const value = rec[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
  };

  // Note: not `path` — search tools (Grep/Glob) use `path` for their scope, so it
  // is resolved below as the search target, not mistaken for a file read.
  const filePath = pick('file_path', 'notebook_path', 'filename');
  if (filePath) return { verb, target: basename(filePath) };

  const command = pick('command', 'cmd', 'script');
  if (command) return { verb, target: firstLine(command) };

  const pattern = pick('pattern', 'query', 'q', 'regex');
  if (pattern) {
    const scope = pick('path', 'glob', 'include');
    return { verb, target: scope ? `${firstLine(pattern, 40)} in ${basename(scope)}` : firstLine(pattern) };
  }

  const url = pick('url');
  if (url) return { verb, target: url.replace(/^https?:\/\//, '') };

  const description = pick('description', 'prompt', 'title');
  if (description) return { verb, target: firstLine(description) };

  return { verb, target: '' };
}

function compact(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (n >= 1000) {
    const k = n / 1000;
    return (k >= 10 ? Math.round(k).toString() : k.toFixed(1).replace(/\.0$/, '')) + 'k';
  }
  return String(Math.round(n));
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * A one-line, Cursor-subtle token summary from a `result.usage` record, e.g.
 * `1.2k in · 340 out` (+ ` · 5.0k cached` when the cache actually did work).
 * Returns '' when there is nothing meaningful to show.
 */
export function formatUsage(usage: Record<string, unknown>): string {
  const input = num(usage.input_tokens);
  const output = num(usage.output_tokens);
  const cached = num(usage.cache_read_input_tokens);
  if (input + output + cached === 0) return '';
  const parts = [`${compact(input)} in`, `${compact(output)} out`];
  if (cached > 0) parts.push(`${compact(cached)} cached`);
  return parts.join(' · ');
}

/** Lucide icon name for a tool row (kept here so the view stays presentation-thin). */
export function toolIcon(tool: string): string {
  const name = tool.toLowerCase();
  if (name.includes('bash') || name.includes('command') || name.includes('shell')) return 'terminal';
  if (name.includes('read') || name.includes('cat')) return 'file-text';
  if (name.includes('write') || name.includes('edit')) return 'pencil';
  if (name.includes('glob') || name.includes('grep') || name.includes('search') || name.includes('find')) return 'search';
  if (name.includes('web') || name.includes('fetch') || name.includes('http')) return 'globe';
  if (name.includes('todo')) return 'list-checks';
  if (name.includes('task') || name.includes('agent')) return 'bot';
  return 'wrench';
}
