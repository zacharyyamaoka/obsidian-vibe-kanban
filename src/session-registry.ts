import type { AgentKind, Effort } from './types';

/**
 * A card can own more than one agent conversation.  The old `vibe-session`
 * field remains the selected session for compatibility; `vibe-sessions` is the
 * durable, YAML-native session index rendered as tabs and history in the dock.
 */
export type AgentSessionPhase = 'idle' | 'running' | 'done' | 'error' | 'stopped';

export interface AgentSessionRecord {
  id: string;
  title: string;
  agent: AgentKind;
  model: string;
  effort: Effort;
  /** Has this UUID ever been handed to an agent CLI? */
  started: boolean;
  phase: AgentSessionPhase;
  created: string;
  updated: string;
  archived?: boolean;
}

export interface SessionDefaults {
  session: string;
  agent: AgentKind;
  model: string;
  effort: Effort;
}

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHASES = new Set<AgentSessionPhase>(['idle', 'running', 'done', 'error', 'stopped']);
const AGENTS = new Set<AgentKind>(['claude-code', 'codex', 'manual']);
const EFFORTS = new Set<Effort>(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : fallback;
}

function agent(value: unknown, fallback: AgentKind): AgentKind {
  const candidate = text(value);
  return AGENTS.has(candidate as AgentKind) ? candidate as AgentKind : fallback;
}

function effort(value: unknown, fallback: Effort): Effort {
  const candidate = text(value);
  return EFFORTS.has(candidate as Effort) ? candidate as Effort : fallback;
}

function phase(value: unknown): AgentSessionPhase {
  const candidate = text(value);
  return PHASES.has(candidate as AgentSessionPhase) ? candidate as AgentSessionPhase : 'idle';
}

export function isAgentSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_RE.test(value.trim());
}

/** A concise, tab-safe title derived from the first user request. */
export function sessionTitle(value: string, fallback = 'New agent'): string {
  const firstLine = value.replace(/\s+/g, ' ').trim();
  if (!firstLine) return fallback;
  return firstLine.slice(0, 56);
}

/**
 * Parse the YAML value defensively.  A pre-refactor card has only `vibe-session`;
 * surface that historic conversation as a readable Main tab rather than losing it.
 */
export function readAgentSessions(value: unknown, defaults: SessionDefaults): AgentSessionRecord[] {
  const raw = Array.isArray(value) ? value : [];
  const records: AgentSessionRecord[] = [];
  const seen = new Set<string>();
  for (const candidate of raw) {
    if (!candidate || typeof candidate !== 'object') continue;
    const row = candidate as Record<string, unknown>;
    const id = text(row.id);
    if (!isAgentSessionId(id) || seen.has(id)) continue;
    seen.add(id);
    records.push({
      id,
      title: sessionTitle(text(row.title), 'New agent'),
      agent: agent(row.agent, defaults.agent),
      model: text(row.model, defaults.model) || defaults.model,
      effort: effort(row.effort, defaults.effort),
      // Records created before this field existed necessarily refer to a session
      // that was started already; treat them as resumable.
      started: typeof row.started === 'boolean' ? row.started : true,
      phase: phase(row.phase),
      created: text(row.created),
      updated: text(row.updated),
      archived: row.archived === true
    });
  }
  if (!records.length && isAgentSessionId(defaults.session)) {
    records.push({
      id: defaults.session,
      title: 'Main',
      agent: defaults.agent,
      model: defaults.model,
      effort: defaults.effort,
      started: true,
      phase: 'idle',
      created: '',
      updated: ''
    });
  }
  return records;
}

export function newAgentSession(input: {
  id: string;
  agent: AgentKind;
  model: string;
  effort: Effort;
  now: string;
  title?: string;
}): AgentSessionRecord {
  return {
    id: input.id,
    title: sessionTitle(input.title ?? '', 'New agent'),
    agent: input.agent,
    model: input.model || 'default',
    effort: input.effort,
    started: false,
    phase: 'idle',
    created: input.now,
    updated: input.now
  };
}

export function replaceAgentSession(
  sessions: AgentSessionRecord[],
  id: string,
  patch: Partial<Omit<AgentSessionRecord, 'id'>>
): AgentSessionRecord[] {
  return sessions.map((session) => session.id === id ? { ...session, ...patch } : session);
}

export function visibleAgentSessions(sessions: AgentSessionRecord[]): AgentSessionRecord[] {
  return sessions.filter((session) => !session.archived);
}

/** A card is genuinely live only while one of its durable session records is live. */
export function hasRunningAgentSession(sessions: AgentSessionRecord[]): boolean {
  return sessions.some((session) => !session.archived && session.phase === 'running');
}

/**
 * Epoch-ms anchor for "how long has this card been working" — the instant the
 * live session entered its current running turn. `updated` is stamped exactly
 * when a session transitions into `running` (dispatch / reconcile) and is not
 * rewritten while it stays running, so it resets per turn like Claude Code's own
 * clock. Returns null when nothing is running or the timestamp is unparseable, so
 * a caller can simply hide the timer.
 */
export function runningSince(sessions: AgentSessionRecord[]): number | null {
  const running = sessions.find((session) => !session.archived && session.phase === 'running');
  if (!running) return null;
  const ts = Date.parse(running.updated || running.created);
  return Number.isFinite(ts) ? ts : null;
}

/**
 * A compact elapsed label matching Claude Code's working clock: `9s`, `11m 27s`,
 * `1h 04m`. Seconds pad to two digits only once minutes are shown; minutes pad
 * only once hours are shown. Negative/NaN inputs clamp to `0s`.
 */
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

/** Terminal phases need a human decision; `running` is the only active phase. */
export function isTerminalAgentSessionPhase(phase: AgentSessionPhase): boolean {
  return phase === 'done' || phase === 'error' || phase === 'stopped';
}

/**
 * Move a card into review only after the last active agent has stopped. This keeps
 * parallel agent tabs honest: one finished worker cannot hide another live one.
 */
export function shouldMoveIssueToReview(
  status: string,
  completedPhase: AgentSessionPhase,
  sessions: AgentSessionRecord[]
): boolean {
  return isTerminalAgentSessionPhase(completedPhase)
    && (status === 'todo' || status === 'in-progress')
    && !hasRunningAgentSession(sessions);
}
