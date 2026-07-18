/**
 * In-plugin Codex bridge — the sibling of `ClaudeBridge`, ported from the same
 * proven like_keras Agent Console backend (`gui/server/agents.py`). It drives the
 * user's *installed, already-authenticated* `codex` CLI through its App Server
 * JSON-RPC protocol (`codex app-server`, stdio framed as newline-delimited JSON);
 * no API key is ever used or sent.
 *
 * Unlike Claude Code (a fresh `-p` process per turn), the Codex app server is a
 * long-lived process: one `initialize` + `thread/start` or `thread/resume` handshake
 * sets up a durable thread, then each turn is a `turn/start` request whose progress
 * streams back as JSON-RPC notifications. This bridge owns that lifecycle and normalizes every event into
 * the exact same `BridgeEvent` / `TimelineEntry` stream the panel already renders
 * for Claude, so the card timeline, transcript store, and approval UI are shared.
 *
 * Like `agent-bridge.ts`, this module is free of any `obsidian` import so it can be
 * unit-tested from node; the host injects `spawn` and receives events via `emit`.
 */

import { normalizeRunnerModel, type AgentBridge, type ChildProcessLike, type Emit, type PermissionMode, type SpawnLike, type TimelineEntry } from './agent-bridge';

/**
 * JSON-RPC methods this bridge understands. Anything outside the set still shows in
 * the panel's raw-events drawer (flagged unknown) so a Codex protocol change is
 * visible instead of silently dropped — the same drift defense the Claude bridge
 * has, minus the Claude-only self-heal dispatch.
 */
export const KNOWN_CODEX_METHODS = new Set([
  'thread/started',
  'thread/settings/updated',
  'thread/status/changed',
  'thread/tokenUsage/updated',
  'turn/started',
  'turn/completed',
  'turn/plan/updated',
  'turn/diff/updated',
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
  'item/commandExecution/outputDelta',
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/tool/requestUserInput',
  'account/rateLimits/updated',
  'mcpServer/startupStatus/updated',
  'remoteControl/status/changed',
  'error',
  'warning',
  'configWarning',
  'deprecationNotice'
]);

export interface CodexBridgeOptions {
  spawn: SpawnLike;
  cwd: string;
  /** The card's stable transcript key. It is never replaced by Codex's thread id. */
  sessionId: string;
  /** Persisted Codex App Server thread id from a prior bridge process. */
  threadId?: string | null;
  hasHistory: boolean;
  emit: Emit;
  env?: Record<string, string | undefined>;
  /** 'bypass' → run every command without asking (approvalPolicy "never"); this is
   *  the default so a card's agent "just runs". 'supervised' → route each command /
   *  file write through the panel's Approve/Deny card (approvalPolicy "untrusted"). */
  permissionMode?: PermissionMode;
  /** Optional concrete model slug. `default`/blank deliberately means omit. */
  model?: string;
}

let counter = 0;
function uid(prefix: string): string {
  counter += 1;
  return `${prefix}:${counter}`;
}

export class CodexBridge implements AgentBridge {
  readonly provider = 'codex' as const;
  sessionId: string;
  get providerSessionId(): string | undefined {
    return this.threadId ?? undefined;
  }
  active = false;
  private proc: ChildProcessLike | null = null;
  private buffer = '';
  private started = false;
  private starting: Promise<void> | null = null;
  private threadId: string | null;
  private turnId: string | null = null;
  private requestNumber = 0;
  private startedAt = 0;
  private readonly pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  private readonly approvals = new Map<string, { rawId: unknown; method: string }>();
  /** Aggregated stdout per command item, so a stream of `outputDelta`s renders as
   *  one growing tool output (the panel's tool row merges on a stable id). */
  private readonly outputs = new Map<string, string>();

  constructor(private readonly opts: CodexBridgeOptions) {
    this.sessionId = opts.sessionId;
    this.threadId = cleanId(opts.threadId);
  }

  /** Begin one turn. Returns synchronously (like ClaudeBridge); the handshake and
   *  streaming happen asynchronously and surface only as emitted events. */
  sendPrompt(prompt: string, effort: string, model = this.opts.model): void {
    if (this.active) throw new Error('Codex already has an active turn');
    this.active = true;
    this.startedAt = nowMs();
    void this.runTurn(prompt, effort, model).catch((error) => {
      this.active = false;
      this.opts.emit({ type: 'error', message: `Codex turn failed: ${message(error)}` });
      this.opts.emit({ type: 'phase', phase: 'error', elapsedMs: Math.round(nowMs() - this.startedAt) });
    });
  }

  private async runTurn(prompt: string, effort: string, model?: string): Promise<void> {
    await this.ensureStarted(model);
    if (!this.threadId) throw new Error('Codex did not return a thread id');
    const selectedModel = normalizeRunnerModel(model);
    const result = await this.request('turn/start', {
      threadId: this.threadId,
      input: [{ type: 'text', text: prompt, text_elements: [] }],
      effort,
      summary: 'detailed',
      ...(selectedModel ? { model: selectedModel } : {})
    });
    const turn = asObject(result.turn);
    this.turnId = asString(turn.id) ?? this.turnId;
    // The `running` phase is emitted from the `turn/started` notification, not here:
    // emitting after this await could land *after* the streamed `turn/completed` and
    // wrongly leave the phase at running.
  }

  /** Spawn `codex app-server` once and start/resume a persisted thread.
   *  Idempotent: repeated turns reuse the same live process and thread. */
  private ensureStarted(model?: string): Promise<void> {
    if (this.started && this.proc) return Promise.resolve();
    if (this.starting) return this.starting;
    const starting = this.startProcess(model);
    this.starting = starting;
    void starting.catch(() => {
      if (this.starting === starting) this.starting = null;
    });
    return starting;
  }

  private async startProcess(model?: string): Promise<void> {
    const ambient = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    const env = { ...ambient, ...(this.opts.env ?? {}), NO_COLOR: '1', TERM: 'dumb' };
    const cwd = this.resolvedCwd();
    this.proc = this.opts.spawn('codex', ['app-server'], { cwd: cwd || undefined, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout?.on('data', (chunk) => this.onStdout(chunk.toString()));
    this.proc.stderr?.on('data', (chunk) => this.onStderr(chunk.toString()));
    this.proc.on('error', (error) => this.opts.emit({ type: 'error', message: `Could not launch codex: ${String(error)}` }));
    this.proc.on('close', () => this.onClose());

    await this.request('initialize', {
      clientInfo: { name: 'obsidian-vibe-kanban', title: 'Obsidian Vibe Kanban', version: '0.1.0' },
      capabilities: { experimentalApi: true }
    });
    this.write({ method: 'initialized' });

    const supervised = (this.opts.permissionMode ?? 'bypass') === 'supervised';
    const selectedModel = normalizeRunnerModel(model);
    const common = {
      cwd,
      runtimeWorkspaceRoots: cwd ? [cwd] : [],
      approvalPolicy: supervised ? 'untrusted' : 'never',
      sandbox: 'workspace-write',
      ...(selectedModel ? { model: selectedModel } : {})
    };
    const savedThreadId = this.threadId;
    if (this.opts.hasHistory && !savedThreadId) {
      this.emitEntry('merge', {
        id: uid('resume-warning'),
        kind: 'system',
        title: 'Codex context',
        content: 'A saved transcript exists, but this legacy session has no Codex thread id. Starting a new durable Codex thread; prior text remains in the transcript but is not provider context.',
        status: 'warning'
      });
    }
    const resumed = !!savedThreadId;
    const result = savedThreadId
      ? await this.request('thread/resume', { threadId: savedThreadId, ...common })
      : await this.request('thread/start', { ...common, ephemeral: false });
    const thread = asObject(result.thread);
    this.threadId = asString(thread.id) ?? null;
    if (!this.threadId) throw new Error(`Codex ${resumed ? 'resume' : 'start'} did not return a thread id`);
    this.started = true;
    // Transcript identity remains the card UUID; providerSessionId is the separate,
    // durable App Server identity the registry must persist for the next process.
    this.opts.emit({
      type: 'session',
      sessionId: this.sessionId,
      providerSessionId: this.threadId,
      provider: this.provider,
      model: asString(result.model),
      resumed
    });
  }

  private resolvedCwd(): string {
    const configured = (this.opts.cwd ?? '').trim();
    if (configured) return configured;
    const proc = (globalThis as { process?: { cwd?: () => string } }).process;
    try {
      return proc?.cwd?.() ?? '';
    } catch {
      return '';
    }
  }

  approve(requestId: string, decision: 'accept' | 'acceptForSession' | 'decline'): void {
    const pending = this.approvals.get(requestId);
    if (!pending) throw new Error('Approval is no longer pending');
    this.approvals.delete(requestId);
    const allowed = new Set(['accept', 'acceptForSession', 'decline']);
    const chosen = allowed.has(decision) ? decision : 'decline';
    this.write({ id: pending.rawId, result: { decision: chosen } });
    this.emitEntry('merge', { id: `approval:${requestId}`, kind: 'approval', title: 'Approval resolved', status: chosen === 'decline' ? 'declined' : chosen, data: { requestId } });
  }

  interrupt(): void {
    if (this.threadId && this.turnId && this.active) {
      void this.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }).catch(() => { /* the turn is going away regardless */ });
    }
    this.active = false;
    this.opts.emit({ type: 'phase', phase: 'stopped' });
  }

  close(): void {
    this.active = false;
    this.rejectPending(new Error('Codex bridge closed'));
    this.proc?.kill();
    this.proc = null;
    this.started = false;
    this.starting = null;
    this.turnId = null;
  }

  private request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.requestNumber += 1;
    const id = this.requestNumber;
    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) payload.params = params;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write(payload);
    });
  }

  private write(payload: unknown): void {
    try {
      this.proc?.stdin?.write(JSON.stringify(payload) + '\n');
    } catch (error) {
      this.opts.emit({ type: 'error', message: `Failed writing to codex: ${String(error)}` });
    }
  }

  private emitEntry(mode: 'merge' | 'append', entry: TimelineEntry): void {
    this.opts.emit({ type: 'entry', mode, entry });
  }

  private onStderr(text: string): void {
    const line = text.trim();
    if (line) this.emitEntry('merge', { id: uid('log'), kind: 'log', title: 'codex runtime', content: line, status: 'info' });
  }

  private onStdout(text: string): void {
    this.buffer += text;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this.emitEntry('merge', { id: uid('log'), kind: 'log', title: 'codex stdout', content: line, status: 'warning' });
        continue;
      }
      this.dispatch(payload);
    }
  }

  /** Route one framed JSON-RPC message: response → resolve a pending request;
   *  request (has id + method) → a server-side approval ask; notification → stream. */
  private dispatch(payload: Record<string, unknown>): void {
    const method = typeof payload.method === 'string' ? payload.method : undefined;
    const hasId = payload.id !== undefined && payload.id !== null;
    // Forward the raw frame first so nothing is ever invisible, then normalize.
    this.opts.emit({ type: 'native', event: payload, known: method ? KNOWN_CODEX_METHODS.has(method) : true });

    if (hasId && !method) {
      const id = Number(payload.id);
      const waiter = this.pending.get(id);
      if (waiter) {
        this.pending.delete(id);
        if (payload.error) waiter.reject(new Error(errorMessage(payload.error)));
        else waiter.resolve(asObject(payload.result));
      }
      return;
    }
    if (hasId && method) {
      this.handleServerRequest(payload, method);
      return;
    }
    if (method) this.handleNotification(method, asObject(payload.params));
  }

  private handleServerRequest(payload: Record<string, unknown>, method: string): void {
    const params = asObject(payload.params);
    const rawId = payload.id;
    const requestId = `codex:${String(rawId)}`;
    if (method !== 'item/commandExecution/requestApproval' && method !== 'item/fileChange/requestApproval') {
      // Anything else (e.g. an interactive question) has no panel affordance yet;
      // decline politely with a JSON-RPC error so Codex does not hang on us.
      this.write({ id: rawId, error: { code: -32601, message: `Unsupported client request: ${method}` } });
      return;
    }
    this.approvals.set(requestId, { rawId, method });
    const isFile = method === 'item/fileChange/requestApproval';
    const title = isFile ? 'Approve file changes' : 'Approve command';
    const content = asString(params.command) ?? asString(params.reason) ?? (isFile ? 'Codex requested workspace write access' : 'Codex requested command access');
    this.emitEntry('merge', { id: `approval:${requestId}`, kind: 'approval', title, content, status: 'pending', data: { requestId } });
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    switch (method) {
      case 'thread/started':
        this.threadId = asString(asObject(params.thread).id) ?? this.threadId;
        return;
      case 'turn/started': {
        this.turnId = asString(asObject(params.turn).id) ?? this.turnId;
        this.active = true;
        this.opts.emit({ type: 'phase', phase: 'running' });
        return;
      }
      case 'item/started':
        this.normalizeItem(asObject(params.item), 'running');
        return;
      case 'item/completed':
        this.normalizeItem(asObject(params.item), 'complete');
        return;
      case 'item/agentMessage/delta':
        this.emitEntry('append', { id: String(params.itemId), kind: 'assistant', title: 'Codex', content: asString(params.delta) ?? '', status: 'streaming' });
        return;
      case 'item/reasoning/summaryTextDelta':
        this.emitEntry('append', { id: String(params.itemId), kind: 'reasoning', title: 'Reasoning', content: asString(params.delta) ?? '', status: 'streaming' });
        return;
      // item/reasoning/textDelta is intentionally ignored: summaryTextDelta is the
      // provider's stable, display-intended reasoning surface.
      case 'item/commandExecution/outputDelta': {
        const itemId = String(params.itemId);
        const next = (this.outputs.get(itemId) ?? '') + (asString(params.delta) ?? '');
        this.outputs.set(itemId, next);
        this.emitEntry('merge', { id: itemId, kind: 'tool', title: 'Command', status: 'running', data: { output: next } });
        return;
      }
      case 'turn/plan/updated':
        this.emitEntry('merge', { id: `plan:${String(params.turnId)}`, kind: 'tool', title: 'Plan', content: planText(params), status: 'running' });
        return;
      case 'turn/diff/updated':
        this.emitEntry('merge', { id: `diff:${String(params.turnId)}`, kind: 'tool', title: 'Working diff', content: asString(params.diff) ?? '', status: 'updated' });
        return;
      case 'thread/tokenUsage/updated':
        this.emitEntry('merge', { id: `usage:${String(params.turnId)}`, kind: 'usage', title: 'Token usage', status: 'updated', data: asObject(params.tokenUsage) });
        return;
      case 'turn/completed': {
        const turn = asObject(params.turn);
        const status = asString(turn.status) ?? 'completed';
        this.active = false;
        const elapsedMs = Math.round(nowMs() - this.startedAt);
        if (status === 'failed') {
          this.opts.emit({ type: 'error', message: asString(asObject(turn.error).message) ?? 'Codex turn failed' });
        }
        this.opts.emit({ type: 'phase', phase: status === 'failed' ? 'error' : 'done', elapsedMs });
        return;
      }
      case 'error':
      case 'warning':
      case 'configWarning':
      case 'deprecationNotice': {
        const text = asString(params.message) ?? asString(params.error) ?? safeJson(params);
        this.emitEntry('merge', { id: uid('notice'), kind: 'log', title: method, content: text, status: method === 'error' ? 'error' : 'warning' });
        return;
      }
      default:
        return; // unknown notifications remain visible in the raw drawer
    }
  }

  private normalizeItem(item: Record<string, unknown>, status: string): void {
    const id = asString(item.id) ?? uid('item');
    switch (item.type) {
      case 'userMessage':
        return; // our own prompt; already shown as the user bubble
      case 'agentMessage':
        this.emitEntry('merge', { id, kind: 'assistant', title: 'Codex', content: asString(item.text) ?? '', status });
        return;
      case 'reasoning': {
        const summary = Array.isArray(item.summary) ? item.summary.map((part) => String(part)).join('\n\n') : '';
        this.emitEntry('merge', { id, kind: 'reasoning', title: 'Reasoning', content: summary, status });
        return;
      }
      case 'commandExecution':
        this.emitEntry('merge', {
          id, kind: 'tool', title: 'Command', content: asString(item.command) ?? '', status: asString(item.status) ?? status,
          data: { output: item.aggregatedOutput, exitCode: item.exitCode }
        });
        return;
      case 'fileChange':
        this.emitEntry('merge', {
          id, kind: 'tool', title: 'File changes', content: fileChangeSummary(item.changes), status: asString(item.status) ?? status,
          data: { output: safeJson(item.changes ?? []) }
        });
        return;
      case 'plan':
        this.emitEntry('merge', { id, kind: 'tool', title: 'Plan', content: asString(item.text) ?? '', status });
        return;
      case 'mcpToolCall':
      case 'dynamicToolCall':
      case 'collabAgentToolCall':
      case 'webSearch':
      case 'imageGeneration':
      case 'imageView':
        this.emitEntry('merge', { id, kind: 'tool', title: asString(item.tool) ?? String(item.type), content: safeJson(item.arguments ?? {}), status: asString(item.status) ?? status });
        return;
      default:
        this.emitEntry('merge', { id, kind: 'log', title: String(item.type ?? 'item'), content: safeJson(item), status });
        return;
    }
  }

  private onClose(): void {
    const wasActive = this.active;
    const requestWasPending = this.pending.size > 0;
    this.rejectPending(new Error('Codex process exited'));
    this.proc = null;
    this.started = false;
    this.starting = null;
    if (wasActive && !requestWasPending) {
      this.active = false;
      this.opts.emit({ type: 'error', message: 'Codex App Server exited before the active turn completed.' });
      this.opts.emit({ type: 'phase', phase: 'error', elapsedMs: Math.round(nowMs() - this.startedAt) });
    }
  }

  private rejectPending(error: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }
}

function cleanId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return id || null;
}

function planText(params: Record<string, unknown>): string {
  const explanation = asString(params.explanation) ?? '';
  const steps = Array.isArray(params.plan) ? params.plan : [];
  const lines = steps.map((step) => {
    const record = asObject(step);
    const done = record.status === 'completed' || record.completed === true;
    return `${done ? '☑' : '☐'} ${asString(record.step) ?? asString(record.text) ?? safeJson(record)}`;
  });
  return [explanation, ...lines].filter(Boolean).join('\n');
}

function fileChangeSummary(changes: unknown): string {
  if (!Array.isArray(changes)) return '';
  return changes.map((change) => {
    const record = asObject(change);
    const path = asString(record.path) ?? asString(record.file) ?? '';
    const kind = asString(record.kind) ?? asString(record.type) ?? 'change';
    return `${kind}: ${path}`.trim();
  }).join('\n');
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function errorMessage(error: unknown): string {
  const record = asObject(error);
  return asString(record.message) ?? String(error);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return String(value ?? '');
  }
}

function nowMs(): number {
  return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
}
