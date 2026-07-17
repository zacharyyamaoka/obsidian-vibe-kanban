const test = require('node:test');
const assert = require('node:assert/strict');
const s = require('../.test-dist/agent-session.cjs');

const ID = '4b3f1a2c-9d8e-4f7a-8b6c-1a2b3c4d5e6f';

test('recognises a real session id and rejects non-uuids', () => {
  assert.equal(s.isSessionId(ID), true);
  assert.equal(s.isSessionId(''), false);
  assert.equal(s.isSessionId('OVK-7'), false);
  assert.equal(s.isSessionId('not-a-uuid'), false);
});

test('newSessionId produces a resumable v4 uuid', () => {
  const id = s.newSessionId();
  assert.equal(s.isSessionId(id), true);
});

test('Claude Code starts with a pre-set --session-id so the card can resume it', () => {
  const plan = s.startPlan({ agent: 'claude-code', workspace: '/repo/like_keras', sessionId: ID, prompt: 'Do the thing' });
  assert.equal(plan.kind, 'command');
  assert.equal(plan.program, 'claude');
  assert.deepEqual(plan.args, ['--session-id', ID, 'Do the thing']);
  assert.equal(plan.cwd, '/repo/like_keras');
});

test('Claude Code resume returns to the exact session by id', () => {
  const plan = s.resumePlan({ agent: 'claude-code', workspace: '/repo/like_keras', sessionId: ID });
  assert.deepEqual(plan.args, ['--resume', ID]);
});

test('resuming Claude Code without a bound id is unsupported (must start first)', () => {
  const plan = s.resumePlan({ agent: 'claude-code', workspace: '/repo', sessionId: '' });
  assert.equal(plan.kind, 'unsupported');
});

test('Codex resumes by id, or falls back to --last', () => {
  assert.deepEqual(s.resumePlan({ agent: 'codex', workspace: '/repo', sessionId: 'my-run' }).args, ['resume', 'my-run']);
  assert.deepEqual(s.resumePlan({ agent: 'codex', workspace: '/repo', sessionId: '' }).args, ['resume', '--last']);
});

test('a manual card has no CLI session', () => {
  assert.equal(s.startPlan({ agent: 'manual', workspace: '/repo', sessionId: '' }).kind, 'unsupported');
  assert.equal(s.resumePlan({ agent: 'manual', workspace: '/repo', sessionId: '' }).kind, 'unsupported');
});

test('the shell command cd-s into the workspace and quotes unsafe tokens', () => {
  const plan = { kind: 'command', program: 'claude', args: ['--resume', ID], cwd: '/repo/like keras', label: 'Claude Code' };
  const cmd = s.sessionShellCommand(plan);
  assert.equal(cmd, `cd '/repo/like keras' && claude --resume ${ID}`);
});

test('the shell command omits cd when there is no workspace', () => {
  const plan = { kind: 'command', program: 'claude', args: ['--continue'], cwd: '', label: 'Claude Code' };
  assert.equal(s.sessionShellCommand(plan), 'claude --continue');
});

test('the default Linux terminal launch runs the command in gnome-terminal and stays open', () => {
  const { program, args } = s.terminalArgv('cd /repo && claude --resume x', '/repo', '');
  assert.equal(program, 'gnome-terminal');
  assert.deepEqual(args, ['--working-directory=/repo', '--', 'bash', '-lc', 'cd /repo && claude --resume x; exec "$SHELL"']);
});

test('a custom terminal template substitutes {cmd} and {cwd}', () => {
  const { program, args } = s.terminalArgv('claude --resume x', '/w', 'konsole --workdir {cwd} -e bash -lc "{cmd}"');
  assert.equal(program, 'konsole');
  assert.deepEqual(args, ['--workdir', '/w', '-e', 'bash', '-lc', 'claude --resume x; exec "$SHELL"']);
});
