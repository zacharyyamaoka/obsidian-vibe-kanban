/**
 * Live transcript persistence for a card's AI session.
 *
 * The chat timeline used to live *only* in the panel's DOM. There is a single
 * agent dock (right sidebar), reused across cards, so switching to another card
 * tears the panel down and re-binds it — discarding the whole conversation. Return
 * to the previous card and it was blank, even though the CLI session was still
 * resumable. A failed turn's error vanished the same way. That is the bug Zach hit:
 * "I went back to the previous kanban card and now I cannot see anything."
 *
 * His fix (correct): record the transcript to the vault *live* as the agent works,
 * so "you always have the full transcript and you can rerender it at any time." This
 * module does exactly that — it reduces the normalized `TimelineEntry` stream into a
 * compact, ordered model keyed by the card's resumable session id, and writes it as
 * a JSON file under the plugin's own folder (inside the vault, out of the note
 * graph). On render the panel replays it, so the history is always visible.
 *
 * The reducer (`applyTranscriptEvent` / `reduceTranscript`) is free of any
 * `obsidian` import so it is unit-testable from node; the host injects a minimal
 * file adapter and (for tests) the clock + timer.
 */

import type { TimelineEntry } from './agent-bridge';

/** What the panel feeds the store — the same shapes the bridge emits, plus the
 *  user's own messages and local system lines (errors, "interrupted"). */
export type TranscriptEvent =
  | { type: 'user'; text: string; ts?: number }
  | { type: 'entry'; mode: 'merge' | 'append'; entry: TimelineEntry; ts?: number }
  | { type: 'system'; text: string; level?: 'system' | 'error'; ts?: number }
  | { type: 'phase'; phase: 'running' | 'done' | 'error' | 'stopped'; ts?: number };

/** One resolved row in the persisted timeline, in display order. */
export type TranscriptItem =
  | { kind: 'user'; text: string; ts: number }
  | { kind: 'entry'; entry: TimelineEntry; ts: number }
  | { kind: 'system'; text: string; level: 'system' | 'error'; ts: number };

export type TranscriptPhase = 'idle' | 'running' | 'done' | 'error' | 'stopped';

export interface TranscriptModel {
  version: 1;
  session: string;
  issuePath: string;
  items: TranscriptItem[];
  phase: TranscriptPhase;
  updated: number;
}

export function emptyModel(session: string, issuePath: string): TranscriptModel {
  return { version: 1, session, issuePath, items: [], phase: 'idle', updated: 0 };
}

function cloneEntry(entry: TimelineEntry): TimelineEntry {
  return { ...entry, data: entry.data ? { ...entry.data } : undefined };
}

/**
 * Fold one event into the model *in place*, mirroring the panel's DOM merge/append
 * so a replayed transcript is identical to the live one. Streamed entries share a
 * stable id: `append` accumulates content, `merge` overrides the fields it carries
 * and shallow-merges `data` (so a tool's input then its output both survive).
 */
export function applyTranscriptEvent(model: TranscriptModel, event: TranscriptEvent): void {
  const ts = event.ts ?? 0;
  if (event.type === 'phase') {
    model.phase = event.phase;
    return;
  }
  if (event.type === 'user') {
    model.items.push({ kind: 'user', text: event.text, ts });
    return;
  }
  if (event.type === 'system') {
    model.items.push({ kind: 'system', text: event.text, level: event.level ?? 'system', ts });
    return;
  }
  const incoming = event.entry;
  let target: Extract<TranscriptItem, { kind: 'entry' }> | null = null;
  for (let index = model.items.length - 1; index >= 0; index -= 1) {
    const item = model.items[index];
    if (item.kind === 'entry' && item.entry.id === incoming.id) {
      target = item;
      break;
    }
  }
  if (!target) {
    model.items.push({ kind: 'entry', entry: cloneEntry(incoming), ts });
    return;
  }
  if (event.mode === 'append') {
    target.entry.content = (target.entry.content ?? '') + (incoming.content ?? '');
  } else if (incoming.content !== undefined) {
    target.entry.content = incoming.content;
  }
  if (incoming.title !== undefined) target.entry.title = incoming.title;
  if (incoming.status !== undefined) target.entry.status = incoming.status;
  if (incoming.kind !== undefined) target.entry.kind = incoming.kind;
  if (incoming.data) target.entry.data = { ...(target.entry.data ?? {}), ...incoming.data };
}

/** Build a model from scratch (used by tests + replay). */
export function reduceTranscript(session: string, issuePath: string, events: TranscriptEvent[]): TranscriptModel {
  const model = emptyModel(session, issuePath);
  for (const event of events) applyTranscriptEvent(model, event);
  return model;
}

/** Last completed assistant response, usable by restart reconciliation without a live chat DOM. */
export function lastAssistantText(model: TranscriptModel | null | undefined): string {
  for (let index = (model?.items.length ?? 0) - 1; index >= 0; index -= 1) {
    const item = model?.items[index];
    if (item?.kind === 'entry' && item.entry.kind === 'assistant' && item.entry.status === 'complete') {
      return item.entry.content ?? '';
    }
  }
  return '';
}

export function transcriptEndsWithQuestion(model: TranscriptModel | null | undefined): boolean {
  return /(?:\?|please (?:choose|confirm|tell me|provide)|let me know)\s*$/i.test(lastAssistantText(model).trim());
}

/** The tiny slice of Obsidian's DataAdapter the store needs — injected so the
 *  store stays obsidian-free and node-testable. */
export interface TranscriptFileAdapter {
  exists(path: string): Promise<boolean>;
  mkdir(path: string): Promise<void>;
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
}

/**
 * Records the active card's transcript, debouncing disk writes while the agent
 * streams and flushing hard on teardown. One model is active at a time — there is a
 * single agent dock, so this matches the UI exactly.
 */
export class TranscriptStore {
  private model: TranscriptModel | null = null;
  private dirty = false;
  private writing = false;
  private flushHandle: unknown = null;

  constructor(
    private readonly adapter: TranscriptFileAdapter,
    private readonly dir: string,
    private readonly opts: {
      now?: () => number;
      schedule?: (fn: () => void, ms: number) => unknown;
      cancel?: (handle: unknown) => void;
      debounceMs?: number;
    } = {}
  ) {}

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  pathFor(session: string): string {
    return `${this.dir}/${session}.json`;
  }

  /** Read a session's saved transcript, or null if none / unreadable. */
  async load(session: string): Promise<TranscriptModel | null> {
    if (!session) return null;
    try {
      const path = this.pathFor(session);
      if (!(await this.adapter.exists(path))) return null;
      const parsed = JSON.parse(await this.adapter.read(path)) as TranscriptModel;
      if (!parsed || !Array.isArray(parsed.items)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  /**
   * Make `session` the active model and return it (continuing any saved history).
   * Idempotent for the session already open, so the render-time replay and the
   * send-time bind don't reload over unflushed in-memory state.
   */
  async open(session: string, issuePath: string): Promise<TranscriptModel> {
    if (this.model && this.model.session === session) {
      if (issuePath) this.model.issuePath = issuePath;
      return this.model;
    }
    await this.close();
    const existing = await this.load(session);
    this.model = existing ?? emptyModel(session, issuePath);
    if (issuePath) this.model.issuePath = issuePath;
    return this.model;
  }

  current(): TranscriptModel | null {
    return this.model;
  }

  /**
   * Re-read a transcript that may be owned by the detached background worker.
   *
   * Normal panel events mutate the active model in memory, so we never replace a
   * dirty model (that would lose a foreground write). A background turn, however,
   * has exactly one writer — the worker — and this lets a freshly reopened panel
   * render its latest atomic snapshot without restarting Obsidian again.
   */
  async refresh(session: string, issuePath = ''): Promise<TranscriptModel | null> {
    if (!session) return null;
    if (this.model?.session === session && this.dirty) return this.model;
    const loaded = await this.load(session);
    if (!loaded) return this.model?.session === session ? this.model : null;
    if (issuePath) loaded.issuePath = issuePath;
    if (this.model?.session === session) this.model = loaded;
    return loaded;
  }

  /** Fold an event into the active model and schedule a debounced flush. */
  record(event: TranscriptEvent): void {
    if (!this.model) return;
    applyTranscriptEvent(this.model, { ...event, ts: event.ts ?? this.now() });
    this.model.updated = this.now();
    this.dirty = true;
    if (this.flushHandle != null) return;
    const schedule = this.opts.schedule ?? ((fn, ms) => setTimeout(fn, ms));
    this.flushHandle = schedule(() => {
      this.flushHandle = null;
      void this.flush();
    }, this.opts.debounceMs ?? 700);
  }

  private async ensureDir(): Promise<void> {
    if (await this.adapter.exists(this.dir)) return;
    try {
      await this.adapter.mkdir(this.dir);
    } catch {
      /* created concurrently — fine */
    }
  }

  /** Write the active model if it changed (single-writer; re-checks dirty). */
  async flush(): Promise<void> {
    if (!this.model || !this.dirty || this.writing) return;
    this.writing = true;
    try {
      while (this.model && this.dirty) {
        const model = this.model;
        this.dirty = false;
        await this.ensureDir();
        await this.adapter.write(this.pathFor(model.session), JSON.stringify(model));
      }
    } catch {
      this.dirty = true; // keep it pending for the next flush
    } finally {
      this.writing = false;
    }
  }

  /** Flush pending changes and stop recording (card switch / view close). */
  async close(): Promise<void> {
    if (this.flushHandle != null) {
      (this.opts.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)))(this.flushHandle);
      this.flushHandle = null;
    }
    const model = this.model;
    this.model = null;
    if (model && this.dirty) {
      this.dirty = false;
      try {
        await this.ensureDir();
        await this.adapter.write(this.pathFor(model.session), JSON.stringify(model));
      } catch {
        /* best effort on teardown */
      }
    }
  }
}
