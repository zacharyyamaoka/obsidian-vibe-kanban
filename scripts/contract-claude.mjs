/**
 * Live contract test against the installed `claude` CLI.
 *
 * The chat bridge parses Claude Code's stream-json protocol by hand (the only way
 * to use the subscription CLI without an API key — the official Agent SDK forbids
 * subscription auth). That protocol can drift as the CLI updates. This script runs
 * the REAL cli through the ACTUAL shipped `ClaudeBridge` and fails loudly if the
 * contract breaks — run it after a `claude` update, on a schedule, or in CI.
 *
 *   npm run contract        # builds the bridge, then drives real claude
 *
 * Exit 0 = the UI is still in sync. Exit 1 = drift; read the report.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Build the test bundle so we exercise the real compiled bridge, not the source.
execFileSync('node', ['scripts/build-test.mjs'], { cwd: root, stdio: 'inherit' });
const { ClaudeBridge, subscriptionEnv } = await import(path.join(root, '.test-dist/agent-bridge.cjs'));

let version = 'unknown';
try {
  version = execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim();
} catch {
  console.error('FAIL: `claude` is not installed / not on PATH.');
  process.exit(1);
}

const seenTypes = new Set();
const unknownTypes = new Set();
let assistantText = '';
let sessionBound = false;
let phase = null;
let errored = null;

const bridge = new ClaudeBridge({
  spawn,
  cwd: root,
  sessionId: randomUUID(),
  hasHistory: false,
  env: subscriptionEnv(process.env),
  emit: (e) => {
    if (e.type === 'native') { seenTypes.add(e.event.type); if (!e.known) unknownTypes.add(e.event.type); }
    if (e.type === 'session') sessionBound = true;
    if (e.type === 'entry' && e.entry.kind === 'assistant' && e.entry.content) {
      e.mode === 'append' ? (assistantText += e.entry.content) : (assistantText = e.entry.content);
    }
    if (e.type === 'error') errored = e.message;
    if (e.type === 'phase' && (e.phase === 'done' || e.phase === 'error')) finish(e.phase);
  }
});

const timer = setTimeout(() => finish('timeout'), 90_000);

function finish(reason) {
  clearTimeout(timer);
  phase = phase ?? reason;
  const streamedReply = assistantText.trim().length > 0;
  const ok = streamedReply && sessionBound && reason === 'done' && !errored;
  console.log('\n=== Vibe Kanban ⇄ Claude Code contract ===');
  console.log('claude version   :', version);
  console.log('event types seen :', [...seenTypes].join(', ') || '(none)');
  console.log('unknown types    :', unknownTypes.size ? [...unknownTypes].join(', ') + '  ← NEW protocol events; extend the normalizer' : 'none');
  console.log('session bound    :', sessionBound);
  console.log('assistant reply  :', JSON.stringify(assistantText.trim().slice(0, 80)));
  console.log('phase / reason   :', reason);
  if (errored) console.log('error            :', errored);
  console.log(ok ? '\nPASS — the chat bridge is in sync with this claude.' : '\nFAIL — the bridge no longer parses this claude correctly.');
  process.exit(ok ? 0 : 1);
}

bridge.sendPrompt('Reply with exactly the token CONTRACT_OK and nothing else.', 'high');
