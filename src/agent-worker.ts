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
import type { BackgroundNativeEvent, BackgroundRunJob, BackgroundRunPhase, BackgroundRunState } from './agent-background';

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
 * Execute one descriptor. Exported for a real-filesystem integration test; normal
 * production execution uses the small CLI entry point below.
 */
export function runBackgroundAgent(job: BackgroundRunJob): Promise<void> {
  return new Promise((resolve) => {
    const transcript = readTranscript(job.transcriptPath, job.session, job.issuePath);
    let finished = false;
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
      resolve();
    };
    const fail = (reason: unknown): void => {
      const message = reason instanceof Error ? reason.message : String(reason);
      record({ type: 'system', text: `Background Claude turn failed: ${message}`, level: 'error' });
      record({ type: 'phase', phase: 'error' });
      finish('error', message);
    };

    try {
      persistRun();
      // The UI intentionally does not write this first message. That makes the
      // detached worker the single writer from the instant a turn starts, removing
      // a lost-update race if Obsidian closes during launch.
      record({ type: 'user', text: job.userText });
      record({ type: 'phase', phase: 'running' });
      run.phase = 'running';
      persistRun();

      const onEvent = (event: BridgeEvent): void => {
        if (event.type === 'entry') {
          record({ type: 'entry', mode: event.mode, entry: event.entry });
        } else if (event.type === 'phase') {
          record({ type: 'phase', phase: event.phase });
          if (event.phase === 'done') finish('done');
          else if (event.phase === 'error') finish('error', 'Claude turn failed');
          else if (event.phase === 'stopped') finish('stopped');
        } else if (event.type === 'error') {
          fail(event.message);
        } else if (event.type === 'native') {
          recordNative(event.event, event.known);
        }
      };

      bridge = new ClaudeBridge({
        spawn: childProcess.spawn,
        cwd: job.cwd,
        sessionId: job.session,
        hasHistory: job.hasHistory,
        env: subscriptionEnv(process.env),
        // A detached job can continue without Obsidian only when permission flow is
        // non-interactive. The panel preserves supervised mode in-process instead.
        permissionMode: job.permissionMode,
        emit: onEvent
      });
      bridge.sendPrompt(job.prompt, job.effort);
    } catch (error) {
      fail(error);
    }

    const stop = (): void => {
      if (finished) return;
      bridge?.interrupt();
      record({ type: 'system', text: 'Background Claude turn stopped by the user.', level: 'system' });
      record({ type: 'phase', phase: 'stopped' });
      finish('stopped');
    };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    process.on('uncaughtException', fail);
    process.on('unhandledRejection', fail);
  });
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
