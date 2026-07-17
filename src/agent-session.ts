import type { AgentKind } from './types';

/**
 * Per-agent session coupling. Vibe Kanban's #1 job is managing AI *sessions* and
 * letting you seamlessly return to the one for a card — which is inherently
 * agent-specific (you resume a Claude Code session differently from a Codex one).
 * This module owns that per-agent knowledge as small, pure adapters so several
 * agents can coexist behind one "start / resume" verb. No process is spawned here
 * (the host does that); everything is deterministic and unit-tested.
 *
 * Grounded in the real CLIs:
 *  - Claude Code: `claude --session-id <uuid> "<prompt>"` starts a session with a
 *    known id; `claude --resume <uuid>` returns to it. Sessions persist on disk.
 *  - Codex: `codex "<prompt>"` starts; `codex resume <id>` / `codex resume --last`
 *    returns.
 */

export interface SessionContext {
  agent: AgentKind;
  workspace: string;
  sessionId: string;
  prompt?: string;
}

export type SessionPlan =
  | { kind: 'command'; program: string; args: string[]; cwd: string; label: string }
  | { kind: 'unsupported'; reason: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isSessionId(value: string): boolean {
  return UUID_RE.test((value ?? '').trim());
}

/** A v4 UUID, used as a Claude Code `--session-id` so the card can resume it later. */
export function newSessionId(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const rand = Math.floor(Math.random() * 16);
    const value = ch === 'x' ? rand : (rand & 0x3) | 0x8;
    return value.toString(16);
  });
}

/** POSIX-quote a token so it survives a `bash -lc` shell one-liner. */
export function shQuote(value: string): string {
  if (value === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Minimal shell-style tokenizer for a user terminal-command template. */
export function splitArgs(value: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(value)) !== null) {
    out.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return out;
}

export function startPlan(ctx: SessionContext): SessionPlan {
  const cwd = ctx.workspace;
  if (ctx.agent === 'claude-code') {
    if (!isSessionId(ctx.sessionId)) {
      return { kind: 'unsupported', reason: 'A session id is required to start a Claude Code session.' };
    }
    const args = ['--session-id', ctx.sessionId];
    if (ctx.prompt) args.push(ctx.prompt);
    return { kind: 'command', program: 'claude', args, cwd, label: 'Claude Code' };
  }
  if (ctx.agent === 'codex') {
    const args = ctx.prompt ? [ctx.prompt] : [];
    return { kind: 'command', program: 'codex', args, cwd, label: 'Codex' };
  }
  return { kind: 'unsupported', reason: 'Manual cards have no CLI session — use Copy agent prompt.' };
}

export function resumePlan(ctx: SessionContext): SessionPlan {
  const cwd = ctx.workspace;
  if (ctx.agent === 'claude-code') {
    if (!isSessionId(ctx.sessionId)) {
      return { kind: 'unsupported', reason: 'No Claude Code session id on this card yet — start a session first.' };
    }
    return { kind: 'command', program: 'claude', args: ['--resume', ctx.sessionId], cwd, label: 'Claude Code' };
  }
  if (ctx.agent === 'codex') {
    const args = ctx.sessionId ? ['resume', ctx.sessionId] : ['resume', '--last'];
    return { kind: 'command', program: 'codex', args, cwd, label: 'Codex' };
  }
  return { kind: 'unsupported', reason: 'Manual cards have no CLI session — use Copy agent prompt.' };
}

/** A shell one-liner that enters the workspace and runs the agent. */
export function sessionShellCommand(plan: Extract<SessionPlan, { kind: 'command' }>): string {
  const invocation = [plan.program, ...plan.args].map(shQuote).join(' ');
  return plan.cwd ? `cd ${shQuote(plan.cwd)} && ${invocation}` : invocation;
}

/**
 * Wrap the shell one-liner in a terminal launch. `template` (from settings) uses
 * `{cmd}` for the command and `{cwd}` for the directory; empty falls back to the
 * Linux gnome-terminal default. The command is kept alive with `exec "$SHELL"` so
 * the interactive session stays open after the agent exits.
 */
export function terminalArgv(shellCommand: string, cwd: string, template: string): { program: string; args: string[] } {
  const keepOpen = `${shellCommand}; exec "$SHELL"`;
  if (template.trim()) {
    const parts = splitArgs(template).map((part) => part.replaceAll('{cwd}', cwd).replaceAll('{cmd}', keepOpen));
    return { program: parts[0] ?? '', args: parts.slice(1) };
  }
  return { program: 'gnome-terminal', args: [`--working-directory=${cwd || '.'}`, '--', 'bash', '-lc', keepOpen] };
}
