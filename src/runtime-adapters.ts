import type {
  CommandExecutor,
  CommandResult,
  ManagedProcessHandle,
  ManagedProcessStream,
  ProcessSpawner
} from './git-workspace';

type RuntimeStream = ManagedProcessStream & { destroy?(): void };
type RuntimeChild = ManagedProcessHandle & {
  stdin?: { write(value: string): void; end(): void } | null;
  stdout?: RuntimeStream | null;
  stderr?: RuntimeStream | null;
  kill(signal?: 'SIGTERM' | 'SIGINT'): boolean;
};

type Spawn = (
  command: string,
  args: readonly string[],
  options: Record<string, unknown>
) => RuntimeChild;

function spawnFunction(): Spawn | null {
  const nodeRequire = (globalThis as unknown as { require?: (module: string) => unknown }).require
    ?? (globalThis as unknown as { window?: { require?: (module: string) => unknown } }).window?.require;
  if (!nodeRequire) return null;
  try {
    return (nodeRequire('node:child_process') as { spawn: Spawn }).spawn;
  } catch {
    try { return (nodeRequire('child_process') as { spawn: Spawn }).spawn; } catch { return null; }
  }
}

function appendCapped(current: string, chunk: string, cap: number): { value: string; truncated: boolean } {
  if (current.length >= cap) return { value: current, truncated: true };
  const remaining = cap - current.length;
  return { value: current + chunk.slice(0, remaining), truncated: chunk.length > remaining };
}

export function createNodeCommandExecutor(): CommandExecutor | null {
  const spawn = spawnFunction();
  if (!spawn) return null;
  return (request) => new Promise<CommandResult>((resolve) => {
    const cap = Math.max(1_024, request.maxOutputBytes ?? 8_000_000);
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      resolve({ ...result, stdout, stderr, truncated: truncated || result.truncated });
    };
    let child: RuntimeChild;
    try {
      child = spawn(request.command, [...request.args], {
        cwd: request.cwd,
        env: request.env ? { ...(globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process?.env, ...request.env } : undefined,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true
      });
    } catch (error) {
      finish({ exitCode: 127, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    child.stdout?.on('data', (chunk) => {
      const next = appendCapped(stdout, chunk.toString(), cap);
      stdout = next.value;
      truncated ||= next.truncated;
    });
    child.stderr?.on('data', (chunk) => {
      const next = appendCapped(stderr, chunk.toString(), cap);
      stderr = next.value;
      truncated ||= next.truncated;
    });
    child.on('error', (error) => finish({ exitCode: 127, stdout, stderr: `${stderr}${stderr ? '\n' : ''}${error instanceof Error ? error.message : String(error)}` }));
    child.on('exit', (code, signal) => finish({ exitCode: code ?? 1, stdout, stderr, signal: signal ?? undefined }));
    if (request.stdin !== undefined && child.stdin) child.stdin.write(request.stdin);
    child.stdin?.end();
    if (request.timeoutMs && request.timeoutMs > 0) {
      timeout = setTimeout(() => {
        child.kill('SIGTERM');
        finish({ exitCode: 124, stdout, stderr: `${stderr}${stderr ? '\n' : ''}Command timed out.` });
      }, request.timeoutMs);
    }
  });
}

export function createNodeProcessSpawner(): ProcessSpawner | null {
  const spawn = spawnFunction();
  if (!spawn) return null;
  return (command, args, options) => spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env ? { ...(globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process?.env, ...options.env } : undefined,
    detached: options.detached,
    stdio: options.stdio,
    shell: false,
    windowsHide: true
  });
}

export function isRuntimePidAlive(pid: number): boolean {
  const runtime = globalThis as unknown as { process?: { kill?: (pid: number, signal: number) => void } };
  if (!runtime.process?.kill || !Number.isInteger(pid) || pid <= 0) return false;
  try { runtime.process.kill(pid, 0); return true; } catch { return false; }
}
