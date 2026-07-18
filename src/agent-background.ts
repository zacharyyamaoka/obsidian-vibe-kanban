/**
 * Durable state shared by the in-app agent panel and its detached worker.
 *
 * A chat turn must outlive Obsidian itself: the worker owns the CLI process and
 * updates the card's persisted transcript, while the UI is only a viewer that can
 * reconnect at any time. This file deliberately has no Obsidian or Node imports so
 * the contract is easy to test on both sides of that boundary.
 */

export type BackgroundRunPhase = 'starting' | 'running' | 'done' | 'error' | 'stopped';

/** A compact diagnostic copy of a provider event while the UI is disconnected. */
export interface BackgroundNativeEvent {
  sequence: number;
  type: string;
  known: boolean;
  /** Unknown events retain a bounded sample so the self-heal path can inspect it. */
  sample?: Record<string, unknown>;
}

export interface BackgroundRunState {
  version: 1;
  session: string;
  issuePath: string;
  phase: BackgroundRunPhase;
  /** PID of the detached worker, once it has started. */
  pid?: number;
  updated: number;
  error?: string;
  nativeEvents?: BackgroundNativeEvent[];
}

/**
 * Written by the plugin before it detaches the worker. The descriptor is short
 * lived: the worker reads it, removes it, and then owns the turn.
 */
export interface BackgroundRunJob {
  version: 1;
  session: string;
  issuePath: string;
  /** What appears in the human-facing transcript. */
  userText: string;
  /** Full CLI prompt, including the card contract and attached context. */
  prompt: string;
  effort: string;
  cwd: string;
  hasHistory: boolean;
  transcriptPath: string;
  runtimePath: string;
  /** Durable FIFO for follow-ups typed while this detached turn is running. */
  queuePath: string;
  permissionMode: 'bypass' | 'supervised';
}

/** One user follow-up waiting behind the current detached Claude turn. */
export interface BackgroundQueuedMessage {
  /** What the human sees in the transcript once the worker begins this turn. */
  userText: string;
  /** Full prompt, including any newly attached card context. */
  prompt: string;
  effort: string;
  queuedAt: number;
}

/**
 * Kept separately from the worker-owned run state so a UI write cannot be
 * overwritten by the worker's frequent runtime snapshots. The worker atomically
 * claims this file between turns, then drains the messages in order.
 */
export interface BackgroundFollowUpQueue {
  version: 1;
  session: string;
  issuePath: string;
  messages: BackgroundQueuedMessage[];
  updated: number;
}

function trimTrailingSlash(path: string): string {
  return path.replace(/\/+$/, '');
}

export function backgroundRunsDir(transcriptDir: string): string {
  return `${trimTrailingSlash(transcriptDir)}/runs`;
}

export function backgroundRunPath(transcriptDir: string, session: string): string {
  return `${backgroundRunsDir(transcriptDir)}/${session}.run.json`;
}

export function backgroundJobPath(transcriptDir: string, session: string): string {
  return `${backgroundRunsDir(transcriptDir)}/${session}.job.json`;
}

export function backgroundQueuePath(transcriptDir: string, session: string): string {
  return `${backgroundRunsDir(transcriptDir)}/${session}.queue.json`;
}

/** A turn can be reattached while it is being spawned or actively streaming. */
export function isBackgroundRunActive(run: BackgroundRunState | null | undefined): boolean {
  return run?.phase === 'starting' || run?.phase === 'running';
}

export function isBackgroundRunState(value: unknown): value is BackgroundRunState {
  if (!value || typeof value !== 'object') return false;
  const run = value as Partial<BackgroundRunState>;
  return run.version === 1
    && typeof run.session === 'string'
    && typeof run.issuePath === 'string'
    && typeof run.updated === 'number'
    && ['starting', 'running', 'done', 'error', 'stopped'].includes(String(run.phase));
}

export function isBackgroundFollowUpQueue(value: unknown): value is BackgroundFollowUpQueue {
  if (!value || typeof value !== 'object') return false;
  const queue = value as Partial<BackgroundFollowUpQueue>;
  return queue.version === 1
    && typeof queue.session === 'string'
    && typeof queue.issuePath === 'string'
    && typeof queue.updated === 'number'
    && Array.isArray(queue.messages)
    && queue.messages.every((message) => !!message
      && typeof message === 'object'
      && typeof (message as Partial<BackgroundQueuedMessage>).userText === 'string'
      && typeof (message as Partial<BackgroundQueuedMessage>).prompt === 'string'
      && typeof (message as Partial<BackgroundQueuedMessage>).effort === 'string'
      && typeof (message as Partial<BackgroundQueuedMessage>).queuedAt === 'number');
}
