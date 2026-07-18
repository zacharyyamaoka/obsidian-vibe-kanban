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
  /** Detached today; explicit so restart reconciliation never guesses ownership. */
  owner?: 'detached';
  provider?: 'claude-code' | 'codex';
  /** Provider-native resumable identity, distinct from the transcript session. */
  providerSessionId?: string;
  /** UI selection (`default` is allowed) and actual provider resolution. */
  requestedModel?: string;
  resolvedModel?: string;
  resumed?: boolean;
  pendingApproval?: {
    requestId: string;
    title: string;
    content?: string;
    requestedAt: number;
  };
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
  /** Concrete model slug or the `default` sentinel captured when Send was pressed. */
  model?: string;
  provider?: 'claude-code' | 'codex';
  providerSessionId?: string;
  /** Profile environment is consumed by the worker and never copied to runtime metadata. */
  environment?: Record<string, string>;
  cwd: string;
  hasHistory: boolean;
  transcriptPath: string;
  runtimePath: string;
  /** Durable FIFO for follow-ups typed while this detached turn is running. */
  queuePath: string;
  decisionPath: string;
  permissionMode: 'bypass' | 'supervised';
}

/** One user follow-up waiting behind the current detached Claude turn. */
export interface BackgroundQueuedMessage {
  /** Stable identity used by edit/cancel/reorder operations. Legacy rows omit it. */
  id?: string;
  /** What the human sees in the transcript once the worker begins this turn. */
  userText: string;
  /** Full prompt, including any newly attached card context. */
  prompt: string;
  effort: string;
  /** Captured per-message so later profile changes do not rewrite queued intent. */
  model?: string;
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
  /** Monotonic UI-side mutation counter; optional for legacy queue files. */
  revision?: number;
}

export type BackgroundQueuedMessageEdit = Partial<Pick<BackgroundQueuedMessage, 'userText' | 'prompt' | 'effort' | 'model'>>;

export interface IdentifiedBackgroundQueuedMessage extends BackgroundQueuedMessage {
  id: string;
}

/** Stable legacy fallback; new producers should persist the returned id. */
export function backgroundQueuedMessageId(message: BackgroundQueuedMessage): string {
  const explicit = typeof message.id === 'string' ? message.id.trim() : '';
  if (explicit) return explicit;
  return `queued:${message.queuedAt}:${hashText(`${message.userText}\u0000${message.prompt}`)}`;
}

export function createBackgroundQueuedMessage(
  input: BackgroundQueuedMessage,
  id?: string
): IdentifiedBackgroundQueuedMessage {
  const candidate = typeof id === 'string' ? id.trim() : (typeof input.id === 'string' ? input.id.trim() : '');
  const row: BackgroundQueuedMessage = { ...input, ...(candidate ? { id: candidate } : {}) };
  return { ...row, id: backgroundQueuedMessageId(row) };
}

/** Snapshot the editable, still-unclaimed FIFO without exposing mutable internals. */
export function listBackgroundQueuedMessages(
  queue: BackgroundFollowUpQueue | null | undefined
): IdentifiedBackgroundQueuedMessage[] {
  return (queue?.messages ?? []).map((message) => ({ ...message, id: backgroundQueuedMessageId(message) }));
}

export function appendBackgroundQueuedMessage(
  queue: BackgroundFollowUpQueue,
  message: BackgroundQueuedMessage,
  updated = Date.now()
): BackgroundFollowUpQueue {
  return mutateQueue(queue, [...listBackgroundQueuedMessages(queue), createBackgroundQueuedMessage(message)], updated);
}

/** Edit only messages the worker has not atomically claimed yet. */
export function editBackgroundQueuedMessage(
  queue: BackgroundFollowUpQueue,
  id: string,
  patch: BackgroundQueuedMessageEdit,
  updated = Date.now()
): BackgroundFollowUpQueue {
  const messages = listBackgroundQueuedMessages(queue);
  const index = messages.findIndex((message) => message.id === id);
  if (index < 0) return queue;
  const next = { ...messages[index], ...patch, id: messages[index].id };
  if (!next.userText.trim() || !next.prompt.trim() || !next.effort.trim()) return queue;
  messages[index] = next;
  return mutateQueue(queue, messages, updated);
}

/** Cancel removes queue metadata only; transcript history is unaffected. */
export function cancelBackgroundQueuedMessage(
  queue: BackgroundFollowUpQueue,
  id: string,
  updated = Date.now()
): BackgroundFollowUpQueue {
  const messages = listBackgroundQueuedMessages(queue);
  const index = messages.findIndex((message) => message.id === id);
  if (index < 0) return queue;
  messages.splice(index, 1);
  return mutateQueue(queue, messages, updated);
}

/** Move one unclaimed item; array order remains the worker's authoritative FIFO. */
export function reorderBackgroundQueuedMessage(
  queue: BackgroundFollowUpQueue,
  id: string,
  toIndex: number,
  updated = Date.now()
): BackgroundFollowUpQueue {
  const messages = listBackgroundQueuedMessages(queue);
  const fromIndex = messages.findIndex((message) => message.id === id);
  if (fromIndex < 0 || !Number.isFinite(toIndex)) return queue;
  const [message] = messages.splice(fromIndex, 1);
  const destination = Math.max(0, Math.min(messages.length, Math.trunc(toIndex)));
  messages.splice(destination, 0, message);
  if (destination === fromIndex) return queue;
  return mutateQueue(queue, messages, updated);
}

function mutateQueue(
  queue: BackgroundFollowUpQueue,
  messages: BackgroundQueuedMessage[],
  updated: number
): BackgroundFollowUpQueue {
  return {
    ...queue,
    messages: messages.map((message) => ({ ...message, id: backgroundQueuedMessageId(message) })),
    updated,
    revision: (queue.revision ?? 0) + 1
  };
}

function hashText(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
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

export function backgroundDecisionPath(transcriptDir: string, session: string): string {
  return `${backgroundRunsDir(transcriptDir)}/${session}.decision.json`;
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
    && (run.owner === undefined || run.owner === 'detached')
    && (run.provider === undefined || run.provider === 'claude-code' || run.provider === 'codex')
    && (run.providerSessionId === undefined || typeof run.providerSessionId === 'string')
    && (run.requestedModel === undefined || typeof run.requestedModel === 'string')
    && (run.resolvedModel === undefined || typeof run.resolvedModel === 'string')
    && ['starting', 'running', 'done', 'error', 'stopped'].includes(String(run.phase));
}

export function isBackgroundFollowUpQueue(value: unknown): value is BackgroundFollowUpQueue {
  if (!value || typeof value !== 'object') return false;
  const queue = value as Partial<BackgroundFollowUpQueue>;
  return queue.version === 1
    && typeof queue.session === 'string'
    && typeof queue.issuePath === 'string'
    && typeof queue.updated === 'number'
    && (queue.revision === undefined || (typeof queue.revision === 'number' && Number.isInteger(queue.revision) && queue.revision >= 0))
    && Array.isArray(queue.messages)
    && queue.messages.every((message) => !!message
      && typeof message === 'object'
      && typeof (message as Partial<BackgroundQueuedMessage>).userText === 'string'
      && typeof (message as Partial<BackgroundQueuedMessage>).prompt === 'string'
      && typeof (message as Partial<BackgroundQueuedMessage>).effort === 'string'
      && ((message as Partial<BackgroundQueuedMessage>).id === undefined || typeof (message as Partial<BackgroundQueuedMessage>).id === 'string')
      && ((message as Partial<BackgroundQueuedMessage>).model === undefined || typeof (message as Partial<BackgroundQueuedMessage>).model === 'string')
      && typeof (message as Partial<BackgroundQueuedMessage>).queuedAt === 'number');
}
