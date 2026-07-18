/**
 * Detached owner of one Claude Code turn.
 *
 * This process intentionally has no Obsidian dependency. The plugin writes a
 * short-lived job descriptor, starts this worker in its own process group, and can
 * then close without terminating the agent. The worker reduces every normalized
 * bridge event into the same transcript JSON consumed by the panel.
 */

import { ClaudeBridge, subscriptionEnv, type BridgeEvent, type SpawnLike } from './agent-bridge';
import { applyTranscriptEvent, emptyModel, type TranscriptEvent, type TranscriptModel } from './transcript-store';
import { isBackgroundFollowUpQueue, type BackgroundNativeEvent, type BackgroundQueuedMessage, type BackgroundRunJob, type BackgroundRunPhase, type BackgroundRunState } from './agent-background';

declare const module: unknown;
declare const require: {
  (name: string): unknown;
  main?: unknown;
};
declare const process: {
  argv: string[];
  env: Record<string, string | undefined>;
  pid: number;
  exitCode?: number;
  on(event: 'SIGTERM' | 'SIGINT' | 'uncaughtException' | 'unhandledRejection', listener: (reason: unknown) => void): void;
};

type Fs = {
  readFileSync(path: string, encoding: string): string;
  writeFileSync(path: string, data: string, encoding: string): void;
  mkdirSync(path: string, options: { recursive: boolean }): void;
  renameSync(oldPath: string, newPath: string): void;
  unlinkSync(path: string): void;
};
type Path = { dirname(path: string): string };
type ChildProcess = { spawn: SpawnLike };

const fs = require('node:fs') as Fs;
const path = require('node:path') as Path;
const childProcess = require('node:child_process') as ChildProcess;

function now(): number {
  return Date.now();
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${now()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), 'utf8');
  fs.renameSync(temporary, file);
}

function readTranscript(file: string, session: string, issuePath: string): TranscriptModel {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as TranscriptModel;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.items) && parsed.session === session) return parsed;
  } catch {
    // No prior transcript is the normal first-turn case.
  }
  return emptyModel(session, issuePath);
}

function readJob(file: string): BackgroundRunJob {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as BackgroundRunJob;
  if (!parsed || parsed.version !== 1 || !parsed.session || !parsed.transcriptPath || !parsed.runtimePath) {
    throw new Error('Invalid Vibe Kanban background-agent job descriptor.');
  }
  return parsed;
}

function compactUnknownEvent(event: Record<string, unknown>): Record<string, unknown> {
  try {
    const serialized = JSON.stringify(event);
    if (serialized.length <= 4_000) return event;
    return { type: String(event.type ?? 'unknown'), truncated: serialized.slice(0, 4_000) };
  } catch {
    return { type: String(event.type ?? 'unknown'), truncated: 'Event could not be serialized.' };
  }
}

/**
 * Atomically move the producer-written FIFO out of the way before reading it.
 * A follow-up arriving during the rename creates a new queue file, which the
 * worker sees on its next pass rather than losing a message to a read/write race.
 */
function claimQueuedMessages(queuePath: string, session: string, issuePath: string): BackgroundQueuedMessage[] {
  const claimedPath = `${queuePath}.${process.pid}.${now()}.claim`;
  try {
    fs.renameSync(queuePath, claimedPath);
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(claimedPath, 'utf8')) as unknown;
    if (!isBackgroundFollowUpQueue(parsed) || parsed.session !== session || parsed.issuePath !== issuePath) return [];
    return parsed.messages;
  } catch {
    return [];
  } finally {
    try { fs.unlinkSync(claimedPath); } catch { /* already cleaned up — fine */ }
  }
}

/**
 * Execute one descriptor. Exported for a real-filesystem integration test; normal
 * production execution uses the small CLI entry point below.
 */
export async function runBackgroundAgent(job: BackgroundRunJob): Promise<void> {
  const transcript = readTranscript(job.transcriptPath, job.session, job.issuePath);
  let finished = false;
  let stopRequested = false;
  let stopRecorded = false;
  let bridge: ClaudeBridge | null = null;
  const run: BackgroundRunState = {
    version: 1,
    session: job.session,
    issuePath: job.issuePath,
    phase: 'starting',
    pid: process.pid,
    updated: now()
  };
  let nativeSequence = 0;

  const persistTranscript = (): void => {
    transcript.updated = now();
    writeJsonAtomic(job.transcriptPath, transcript);
  };
  const persistRun = (): void => {
    run.updated = now();
    writeJsonAtomic(job.runtimePath, run);
  };
  const record = (event: TranscriptEvent): void => {
    applyTranscriptEvent(transcript, { ...event, ts: now() });
    persistTranscript();
  };
  const recordNative = (event: Record<string, unknown>, known: boolean): void => {
    nativeSequence += 1;
    const row: BackgroundNativeEvent = {
      sequence: nativeSequence,
      type: String(event.type ?? 'unknown'),
      known,
      // Known events are normalized into the transcript; only preserve a raw
      // payload for an unknown event that may need self-healing after reconnect.
      sample: known ? undefined : compactUnknownEvent(event)
    };
    run.nativeEvents = [...(run.nativeEvents ?? []), row].slice(-40);
    persistRun();
  };
  const finish = (phase: Extract<BackgroundRunPhase, 'done' | 'error' | 'stopped'>, error?: string): void => {
    if (finished) return;
    finished = true;
    run.phase = phase;
    run.error = error;
    persistRun();
    process.exitCode = phase === 'error' ? 1 : 0;
  };
  const fail = (reason: unknown): void => {
    const message = reason instanceof Error ? reason.message : String(reason);
    if (!finished) {
      record({ type: 'system', text: `Background Claude turn failed: ${message}`, level: 'error' });
      record({ type: 'phase', phase: 'error' });
      bridge?.close();
      finish('error', message);
    }
  };
  const stop = (): void => {
    if (finished || stopRequested) return;
    stopRequested = true;
    if (!stopRecorded) {
      stopRecorded = true;
      record({ type: 'system', text: 'Background Claude turn stopped by the user.', level: 'system' });
    }
    if (bridge) {
      bridge.interrupt();
      return;
    }
    record({ type: 'phase', phase: 'stopped' });
    finish('stopped');
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);

  type TurnResult = { phase: Extract<BackgroundRunPhase, 'done' | 'error' | 'stopped'>; error?: string };
  const runTurn = (turn: BackgroundQueuedMessage, hasHistory: boolean): Promise<TurnResult> => new Promise((resolve) => {
    let settled = false;
    const settle = (phase: TurnResult['phase'], error?: string): void => {
      if (settled) return;
      settled = true;
      resolve({ phase, error });
    };
    const onEvent = (event: BridgeEvent): void => {
      if (event.type === 'entry') {
        record({ type: 'entry', mode: event.mode, entry: event.entry });
      } else if (event.type === 'phase') {
        record({ type: 'phase', phase: event.phase });
        if (event.phase === 'done' || event.phase === 'error' || event.phase === 'stopped') {
          settle(event.phase, event.phase === 'error' ? 'Claude turn failed' : undefined);
        }
      } else if (event.type === 'error') {
        record({ type: 'system', text: `Background Claude turn failed: ${event.message}`, level: 'error' });
        record({ type: 'phase', phase: 'error' });
        bridge?.close();
        settle('error', event.message);
      } else if (event.type === 'native') {
        recordNative(event.event, event.known);
      }
    };
    try {
      bridge = new ClaudeBridge({
        spawn: childProcess.spawn,
        cwd: job.cwd,
        sessionId: job.session,
        hasHistory,
        env: subscriptionEnv(process.env),
        // A detached job can continue without Obsidian only when permission flow is
        // non-interactive. The panel preserves supervised mode in-process instead.
        permissionMode: job.permissionMode,
        emit: onEvent
      });
      bridge.sendPrompt(turn.prompt, turn.effort);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      record({ type: 'system', text: `Background Claude turn failed: ${message}`, level: 'error' });
      record({ type: 'phase', phase: 'error' });
      settle('error', message);
    }
  });

  try {
    persistRun();
    // The UI intentionally does not write this first message. That makes the
    // detached worker the single writer from the instant a turn starts, removing
    // a lost-update race if Obsidian closes during launch.
    let next: BackgroundQueuedMessage | undefined = {
      userText: job.userText,
      prompt: job.prompt,
      effort: job.effort,
      queuedAt: now()
    };
    let hasHistory = job.hasHistory;
    const pending: BackgroundQueuedMessage[] = [];

    while (next && !finished) {
      if (stopRequested) {
        finish('stopped');
        return;
      }
      record({ type: 'user', text: next.userText });
      record({ type: 'phase', phase: 'running' });
      run.phase = 'running';
      persistRun();

      const result = await runTurn(next, hasHistory);
      bridge = null;
      if (result.phase !== 'done') {
        finish(result.phase, result.error);
        return;
      }

      // Drain every already-queued follow-up in FIFO order. A message written
      // during this atomic claim lands in a fresh queue file and is claimed after
      // the next turn, never overwritten by the worker's runtime writes.
      pending.push(...claimQueuedMessages(job.queuePath, job.session, job.issuePath));
      next = pending.shift();
      hasHistory = true;
    }
    finish('done');
  } catch (error) {
    fail(error);
  }
}

async function main(): Promise<void> {
  const jobPath = process.argv[2];
  if (!jobPath) throw new Error('Expected a Vibe Kanban background-agent job path.');
  const job = readJob(jobPath);
  // The descriptor contains the fully expanded prompt, so remove the duplicate
  // copy immediately after it has been read. The persisted transcript remains the
  // durable user-visible record.
  try { fs.unlinkSync(jobPath); } catch { /* already cleaned up — fine */ }
  await runBackgroundAgent(job);
}

if (require.main === module) {
  void main().catch((error) => {
    // We cannot know a transcript/runtime path if descriptor parsing itself failed.
    // A concise stderr line remains visible to the launcher/developer console.
    console.error('Vibe Kanban background agent failed to start:', error);
    process.exitCode = 1;
  });
}
