/**
 * In-plugin Claude Code bridge — a TypeScript port of the proven like_keras Agent
 * Console backend (`gui/server/agents.py`). It drives the user's *installed,
 * already-authenticated* `claude` CLI through its bidirectional stream-json
 * control protocol; no API key is ever used or sent. Each turn spawns `claude -p
 * --output-format=stream-json --input-format=stream-json`, resumed by session id,
 * so the card's conversation is continuous and returnable.
 *
 * This module is deliberately free of any `obsidian` import so it can be unit- and
 * integration-tested from node. The host injects `spawn` (Electron's node
 * `child_process`) and receives normalized timeline events via `emit`.
 */

export interface TimelineEntry {
  id: string;
  kind: 'assistant' | 'reasoning' | 'tool' | 'approval' | 'system' | 'usage' | 'error' | 'log';
  title: string;
  content?: string;
  status?: string;
  data?: Record<string, unknown>;
}

export type BridgeEvent =
  | { type: 'entry'; mode: 'merge' | 'append'; entry: TimelineEntry }
  | {
      type: 'session';
      /** Stable Vibe Kanban transcript identity. */
      sessionId: string;
      /** Provider-native identity (Claude session id or Codex thread id). */
      providerSessionId?: string;
      provider?: AgentProvider;
      /** Actual model reported by the provider after resolving `default`. */
      model?: string;
      /** Whether this bridge rejoined an existing provider-native conversation. */
      resumed?: boolean;
    }
  | { type: 'phase'; phase: 'running' | 'done' | 'error' | 'stopped'; elapsedMs?: number }
  // Every raw CLI event, before normalization. The UI keeps these in a
  // collapsible drawer so a protocol change (new/renamed event) is always
  // *visible* instead of silently dropped — the first line of defense against
  // the CLI drifting ahead of this parser.
  | { type: 'native'; event: Record<string, unknown>; known: boolean }
  | { type: 'error'; message: string };

const KNOWN_EVENT_TYPES = new Set(['system', 'stream_event', 'assistant', 'user', 'control_request', 'result', 'control_cancel_request', 'rate_limit_event']);

export type Emit = (event: BridgeEvent) => void;
export type AgentProvider = 'claude-code' | 'codex';

/**
 * The one verb both provider bridges answer to. The panel and the detached worker
 * drive a session through this surface without caring whether Claude Code's
 * stream-json protocol or Codex's App Server JSON-RPC is underneath. `sendPrompt`
 * is fire-and-observe: it may start work asynchronously but never rejects — every
 * outcome (running / done / error) arrives as an emitted `BridgeEvent`.
 */
export interface AgentBridge {
  readonly provider: AgentProvider;
  sessionId: string;
  /** Provider-native resumable identity. It may differ from the transcript id. */
  readonly providerSessionId?: string;
  active: boolean;
  sendPrompt(prompt: string, effort: string, model?: string): void;
  approve(requestId: string, decision: 'accept' | 'acceptForSession' | 'decline'): void;
  interrupt(): void;
  close(): void;
}

export interface ChildStream {
  on(event: 'data', listener: (chunk: { toString(): string }) => void): void;
}
export interface ChildProcessLike {
  readonly pid?: number;
  stdin: { write(data: string): void; end(): void } | null;
  stdout: ChildStream | null;
  stderr: ChildStream | null;
  on(event: 'close' | 'error', listener: (arg: unknown) => void): void;
  kill(signal?: string): void;
}
export type SpawnLike = (
  command: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; stdio?: [string, string, string] }
) => ChildProcessLike;

export type Effort = 'low' | 'medium' | 'high' | 'xhigh';
export type RunMode = 'observe' | 'supervised';

/**
 * How tool calls are gated for a session:
 * - `bypass`     → launch the CLI with `--permission-mode=bypassPermissions`, so it
 *                  runs every tool without ever asking. No `can_use_tool` request is
 *                  raised, so the panel never shows an Approve/Deny card. This is the
 *                  default: Zach wants the card's agent to "just run" like a
 *                  bypass-mode terminal, never stopping to click Approve.
 * - `supervised` → the proven prompting set (`--permission-mode=default` +
 *                  `--permission-prompt-tool=stdio`); each tool raises a
 *                  `can_use_tool` control request the panel renders as Approve/Deny.
 *                  Kept as an opt-in escape hatch (and used by the auto-approved
 *                  self-heal session, which resolves those requests programmatically).
 */
export type PermissionMode = 'bypass' | 'supervised';

/**
 * Keys that would silently turn the subscription-backed CLI into metered API or
 * cloud usage. The console strips them so "no API keys" is a guarantee, not a
 * hope (mirrors agents.py METERED_OR_CLOUD_ENV). CLAUDE_CODE_OAUTH_TOKEN stays —
 * it is Anthropic's official subscription auth for scripts.
 */
export const METERED_OR_CLOUD_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY'
];

export function subscriptionEnv(base: Record<string, string | undefined>): Record<string, string | undefined> {
  const env = { ...base };
  for (const key of METERED_OR_CLOUD_ENV) delete env[key];
  return env;
}

/**
 * `default` is a UI sentinel, not a model slug. Omitting it lets the installed
 * provider resolve its configured default and report the concrete model back in
 * the session event. Explicit slugs are trimmed and forwarded byte-for-byte.
 */
export function normalizeRunnerModel(model: unknown): string | undefined {
  if (typeof model !== 'string') return undefined;
  const selected = model.trim();
  return !selected || selected.toLowerCase() === 'default' ? undefined : selected;
}

/**
 * The Obsidian picker uses friendly labels; Claude's CLI accepts aliases or full
 * model ids. Keep that presentation/storage choice out of argv while allowing a
 * custom full id to pass through unchanged.
 */
export function normalizeClaudeModel(model: unknown): string | undefined {
  const selected = normalizeRunnerModel(model);
  if (!selected) return undefined;
  const aliases: Record<string, string> = {
    'opus 4.8': 'opus',
    'sonnet 5': 'sonnet',
    'haiku 4.5': 'haiku',
    'fable 5': 'fable'
  };
  return aliases[selected.toLowerCase()] ?? selected;
}

/**
 * The prompt for a self-heal session: when the drawer flags an event type this
 * parser doesn't know, we dispatch this to a `claude` running in the plugin's own
 * repo so it can teach the bridge the new event — a bridge that repairs itself.
 */
export function buildSelfHealPrompt(eventType: string, rawEvent: Record<string, unknown>): string {
  let sample: string;
  try {
    sample = JSON.stringify(rawEvent, null, 2).slice(0, 1500);
  } catch {
    sample = String(eventType);
  }
  return [
    `The Vibe Kanban agent bridge parses Claude Code's stream-json protocol in \`src/agent-bridge.ts\`.`,
    `A live event of type "${eventType}" arrived that the bridge does not handle — it is missing from \`KNOWN_EVENT_TYPES\` and no branch in \`handle()\` normalizes it, so it only shows in the raw drawer. The CLI has drifted ahead of the parser.`,
    '',
    'Sample event:',
    '```json',
    sample,
    '```',
    '',
    'Please make a minimal, correct update:',
    `1. Add "${eventType}" to \`KNOWN_EVENT_TYPES\`.`,
    '2. Normalize it into an appropriate `TimelineEntry` (assistant / reasoning / tool / usage / system), following the existing patterns in `handle()` / `handleStreamEvent()`.',
    '3. Add a unit test in `tests/agent-bridge.test.cjs` that drives a canned event of this type through `ClaudeBridge` and asserts the normalized entry.',
    '4. Run `npm run verify` and make sure it passes.',
    '',
    'Keep the diff tight and focused on this one event type. This keeps the Obsidian UI in sync with the updated Claude Code CLI.'
  ].join('\n');
}

/**
 * Build the CLI flags for one turn. The stream-json / resume / effort set is the
 * one the like_keras console proved against the real CLI; `permissionMode` picks
 * how tools are gated (see PermissionMode). Bypass is the default so the card's
 * agent runs with no approval prompts.
 */
export function claudeCommand(
  sessionId: string,
  hasHistory: boolean,
  effort: string,
  permissionMode: PermissionMode = 'bypass',
  model?: string
): string[] {
  const command = ['-p'];
  if (permissionMode === 'bypass') {
    // Run every tool without asking — the CLI raises no can_use_tool request, so
    // the panel never shows an Approve/Deny card. This is "always bypass".
    command.push('--permission-mode=bypassPermissions');
  } else {
    // Route each tool's permission request through stdio so the panel can render
    // an Approve/Deny card (or the self-heal session can auto-resolve it).
    command.push('--permission-prompt-tool=stdio', '--permission-mode=default');
  }
  command.push(
    '--verbose',
    '--output-format=stream-json',
    '--input-format=stream-json',
    '--include-partial-messages',
    '--replay-user-messages',
    '--effort', effort
  );
  const selectedModel = normalizeClaudeModel(model);
  if (selectedModel) command.push('--model', selectedModel);
  command.push(hasHistory ? '--resume' : '--session-id', sessionId);
  return command;
}

let counter = 0;
function uid(prefix: string): string {
  counter += 1;
  return `${prefix}:${counter}`;
}

export class ClaudeBridge implements AgentBridge {
  readonly provider = 'claude-code' as const;
  sessionId: string;
  get providerSessionId(): string {
    return this.sessionId;
  }
  active = false;
  private proc: ChildProcessLike | null = null;
  private buffer = '';
  private hasHistory: boolean;
  private currentTurnResumed = false;
  private startedAt = 0;
  private currentMessageId = 'claude-message';
  private blocks = new Map<number, { id: string; kind: TimelineEntry['kind']; title: string }>();
  private approvals = new Map<string, { requestId: string; input: Record<string, unknown>; tool: string }>();

  constructor(
    private readonly opts: {
      spawn: SpawnLike;
      cwd: string;
      sessionId: string;
      hasHistory: boolean;
      emit: Emit;
      env?: Record<string, string | undefined>;
      // When set, tool requests are allowed without a human click. Used ONLY by
      // the confined self-heal session (running in the plugin's own git repo), so
      // it can autonomously patch the bridge. Never set for a user card session.
      autoApprove?: boolean;
      // How tools are gated. Defaults to 'bypass' (no approval prompts ever). Set
      // 'supervised' to route each tool through the Approve/Deny panel.
      permissionMode?: PermissionMode;
      /** Optional concrete model slug. `default`/blank deliberately means omit. */
      model?: string;
    }
  ) {
    this.sessionId = opts.sessionId;
    this.hasHistory = opts.hasHistory;
  }

  /** Spawn a turn, resumed by session id, and stream the user's message in. */
  sendPrompt(prompt: string, effort: string, model = this.opts.model): void {
    if (this.active) throw new Error('Claude already has an active turn');
    this.startedAt = nowMs();
    this.currentTurnResumed = this.hasHistory;
    this.active = true;
    this.blocks.clear();
    // Inherit the ambient environment (PATH, HOME, and the CLI's own auth) so the
    // subscription-authed `claude` is found and logged in — matching agents.py's
    // os.environ.copy(). The host may pass a pre-sanitized env (metered keys
    // dropped) to enforce the no-API-key guarantee.
    const ambient = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    const env = { ...ambient, ...(this.opts.env ?? {}), NO_COLOR: '1', TERM: 'dumb' };
    this.proc = this.opts.spawn('claude', claudeCommand(this.sessionId, this.hasHistory, effort, this.opts.permissionMode ?? 'bypass', model), {
      cwd: this.opts.cwd || undefined,
      env,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.proc.stdout?.on('data', (chunk) => this.onStdout(chunk.toString()));
    this.proc.stderr?.on('data', (chunk) => this.onStderr(chunk.toString()));
    this.proc.on('error', (error) => this.opts.emit({ type: 'error', message: `Could not launch claude: ${String(error)}` }));
    this.proc.on('close', () => {
      if (this.active) {
        this.active = false;
        this.opts.emit({ type: 'phase', phase: 'done', elapsedMs: Math.round(nowMs() - this.startedAt) });
      }
      this.proc = null;
    });
    this.write({ type: 'user', message: { role: 'user', content: prompt } });
    this.hasHistory = true;
    this.opts.emit({ type: 'phase', phase: 'running' });
  }

  approve(requestId: string, decision: 'accept' | 'acceptForSession' | 'decline'): void {
    const pending = this.approvals.get(requestId);
    if (!pending) throw new Error('Approval is no longer pending');
    this.approvals.delete(requestId);
    const allow = decision === 'accept' || decision === 'acceptForSession';
    const response = allow
      ? { behavior: 'allow', updatedInput: pending.input }
      : { behavior: 'deny', message: 'Declined in Obsidian Vibe Kanban.', interrupt: false };
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: pending.requestId, response } });
    this.emitEntry('merge', { id: `approval:${requestId}`, kind: 'approval', title: 'Approval resolved', status: allow ? decision : 'declined', data: { requestId } });
  }

  interrupt(): void {
    if (this.proc) {
      this.write({ type: 'control_request', request_id: uid('int'), request: { subtype: 'interrupt' } });
      this.proc.kill();
    }
    this.active = false;
    this.opts.emit({ type: 'phase', phase: 'stopped' });
  }

  close(): void {
    this.active = false;
    this.proc?.kill();
    this.proc = null;
  }

  private write(payload: unknown): void {
    try {
      this.proc?.stdin?.write(JSON.stringify(payload) + '\n');
    } catch (error) {
      this.opts.emit({ type: 'error', message: `Failed writing to claude: ${String(error)}` });
    }
  }

  private emitEntry(mode: 'merge' | 'append', entry: TimelineEntry): void {
    this.opts.emit({ type: 'entry', mode, entry });
  }

  private onStderr(text: string): void {
    const message = text.trim();
    if (message) this.emitEntry('merge', { id: uid('log'), kind: 'log', title: 'claude runtime', content: message, status: 'info' });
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
        this.emitEntry('merge', { id: uid('log'), kind: 'log', title: 'claude stdout', content: line, status: 'warning' });
        continue;
      }
      // Forward the raw event first so nothing is ever invisible, then normalize.
      const known = KNOWN_EVENT_TYPES.has(String(payload.type));
      this.opts.emit({ type: 'native', event: payload, known });
      this.handle(payload);
    }
  }

  /** Normalize one stream-json event. Public + static-free so tests can drive it. */
  handle(payload: Record<string, unknown>): void {
    const type = payload.type as string;
    if (type === 'system') {
      if (payload.session_id) {
        this.sessionId = String(payload.session_id);
        this.opts.emit({
          type: 'session',
          sessionId: this.sessionId,
          providerSessionId: this.sessionId,
          provider: this.provider,
          model: payload.model as string | undefined,
          resumed: this.currentTurnResumed
        });
      }
    } else if (type === 'stream_event') {
      this.handleStreamEvent((payload.event as Record<string, unknown>) ?? {});
    } else if (type === 'assistant') {
      this.handleAssistant((payload.message as Record<string, unknown>) ?? {});
    } else if (type === 'user') {
      this.handleUser((payload.message as Record<string, unknown>) ?? {});
    } else if (type === 'control_request') {
      this.handleControlRequest(payload);
    } else if (type === 'result') {
      this.active = false;
      if (payload.session_id) this.sessionId = String(payload.session_id);
      const usage = payload.usage as Record<string, unknown> | undefined;
      if (usage) this.emitEntry('merge', { id: uid('usage'), kind: 'usage', title: 'Token usage', status: 'complete', data: usage });
      if (payload.is_error) this.opts.emit({ type: 'error', message: String(payload.result ?? 'Claude turn failed') });
      this.opts.emit({ type: 'phase', phase: payload.is_error ? 'error' : 'done', elapsedMs: Math.round(nowMs() - this.startedAt) });
    }
  }

  private handleStreamEvent(event: Record<string, unknown>): void {
    const type = event.type as string;
    if (type === 'message_start') {
      this.currentMessageId = String((event.message as Record<string, unknown>)?.id ?? uid('msg'));
      return;
    }
    const index = Number(event.index ?? 0);
    if (type === 'content_block_start') {
      const block = (event.content_block as Record<string, unknown>) ?? {};
      const blockType = String(block.type ?? 'text');
      const kind: TimelineEntry['kind'] = blockType === 'thinking' ? 'reasoning' : blockType === 'tool_use' ? 'tool' : 'assistant';
      const title = kind === 'reasoning' ? 'Thinking' : kind === 'tool' ? String(block.name ?? 'Tool') : 'Claude';
      const id = String(block.id ?? `${this.currentMessageId}:${index}`);
      this.blocks.set(index, { id, kind, title });
      const initial = kind === 'tool' ? pretty(block.input) : String(block.thinking ?? block.text ?? '');
      this.emitEntry('merge', { id, kind, title, content: initial, status: 'streaming' });
      return;
    }
    if (type === 'content_block_delta') {
      const block = this.blocks.get(index) ?? { id: `${this.currentMessageId}:${index}`, kind: 'assistant' as const, title: 'Claude' };
      const delta = (event.delta as Record<string, unknown>) ?? {};
      const content = String(delta.thinking ?? delta.text ?? delta.partial_json ?? '');
      if (content) this.emitEntry('append', { id: block.id, kind: block.kind, title: block.title, content, status: 'streaming' });
      return;
    }
    if (type === 'content_block_stop') {
      const block = this.blocks.get(index);
      if (block) this.emitEntry('merge', { id: block.id, kind: block.kind, title: block.title, status: 'complete' });
    }
  }

  private handleAssistant(message: Record<string, unknown>): void {
    const messageId = String(message.id ?? this.currentMessageId);
    this.currentMessageId = messageId;
    const content = (message.content as Record<string, unknown>[]) ?? [];
    content.forEach((block, index) => {
      const id = String(block.id ?? `${messageId}:${index}`);
      if (block.type === 'text') this.emitEntry('merge', { id, kind: 'assistant', title: 'Claude', content: String(block.text ?? ''), status: 'complete' });
      else if (block.type === 'thinking') this.emitEntry('merge', { id, kind: 'reasoning', title: 'Thinking', content: String(block.thinking ?? ''), status: 'complete' });
      else if (block.type === 'tool_use') this.emitEntry('merge', { id, kind: 'tool', title: String(block.name ?? 'Tool'), content: pretty(block.input), status: 'running', data: { input: block.input ?? {} } });
    });
  }

  private handleUser(message: Record<string, unknown>): void {
    const content = message.content;
    if (!Array.isArray(content)) return;
    for (const block of content as Record<string, unknown>[]) {
      if (block.type !== 'tool_result') continue;
      const id = String(block.tool_use_id ?? uid('tool'));
      const output = typeof block.content === 'string' ? block.content : pretty(block.content);
      this.emitEntry('merge', { id, kind: 'tool', title: 'Tool result', status: block.is_error ? 'error' : 'complete', data: { output } });
    }
  }

  private handleControlRequest(payload: Record<string, unknown>): void {
    const request = (payload.request as Record<string, unknown>) ?? {};
    if (request.subtype !== 'can_use_tool') return;
    const rawId = String(payload.request_id ?? uid('req'));
    const tool = String(request.tool_name ?? 'tool');
    const input = (request.input as Record<string, unknown>) ?? {};
    this.approvals.set(rawId, { requestId: rawId, input, tool });
    if (this.opts.autoApprove) {
      this.emitEntry('merge', { id: `approval:${rawId}`, kind: 'tool', title: `${tool} (auto-approved)`, content: pretty(input), status: 'running' });
      this.approve(rawId, 'accept');
      return;
    }
    this.emitEntry('merge', {
      id: `approval:${rawId}`,
      kind: 'approval',
      title: `Approve ${tool}`,
      content: pretty(input),
      status: 'pending',
      data: { requestId: rawId, tool }
    });
  }
}

function pretty(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return String(value ?? '');
  }
}

function nowMs(): number {
  return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
}
