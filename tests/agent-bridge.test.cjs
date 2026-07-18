const test = require('node:test');
const assert = require('node:assert/strict');
const { ClaudeBridge, claudeCommand, normalizeClaudeModel, normalizeRunnerModel, subscriptionEnv, buildSelfHealPrompt } = require('../.test-dist/agent-bridge.cjs');

test('the self-heal prompt names the event, the bridge file, and the fix steps', () => {
  const prompt = buildSelfHealPrompt('turn_summary', { type: 'turn_summary', text: 'hi' });
  assert.match(prompt, /"turn_summary"/);
  assert.match(prompt, /src\/agent-bridge\.ts/);
  assert.match(prompt, /KNOWN_EVENT_TYPES/);
  assert.match(prompt, /tests\/agent-bridge\.test\.cjs/);
  assert.match(prompt, /npm run verify/);
  assert.match(prompt, /"type": "turn_summary"/); // embeds the sample event
});

test('autoApprove allows a tool without surfacing a pending approval', async () => {
  const events = [];
  // fake spawn that stays alive so approve() can write back
  const listeners = { data: [], close: [], error: [] };
  const child = { pid: 1, _written: [], stdin: { write: (d) => child._written.push(d), end() {} },
    stdout: { on: (e, cb) => e === 'data' && listeners.data.push(cb) }, stderr: { on() {} },
    on: (e, cb) => (listeners[e] || (listeners[e] = [])).push(cb), kill() {} };
  const spawn = () => { queueMicrotask(() => { for (const cb of listeners.data)
    cb(JSON.stringify({ type: 'control_request', request_id: 'r9', request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: 'a.ts' } } }) + '\n'); }); return child; };
  const bridge = new ClaudeBridge({ spawn, cwd: '/repo', sessionId: '4b3f1a2c-9d8e-4f7a-8b6c-1a2b3c4d5e6f', hasHistory: true, autoApprove: true, emit: (e) => events.push(e) });
  bridge.sendPrompt('go', 'high');
  await new Promise((r) => setTimeout(r, 20));
  // no human-facing pending approval entry
  assert.ok(!events.some((e) => e.type === 'entry' && e.entry.kind === 'approval' && e.entry.status === 'pending'));
  // but an allow control_response was written to the CLI
  const written = child._written.map((w) => JSON.parse(w)).find((w) => w.type === 'control_response');
  assert.equal(written.response.response.behavior, 'allow');
});

test('subscriptionEnv strips metered/cloud keys but keeps PATH and OAuth', () => {
  const cleaned = subscriptionEnv({ PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-x', OPENAI_API_KEY: 'sk-y', CLAUDE_CODE_OAUTH_TOKEN: 'tok', HOME: '/home/bam' });
  assert.equal(cleaned.PATH, '/usr/bin');
  assert.equal(cleaned.HOME, '/home/bam');
  assert.equal(cleaned.CLAUDE_CODE_OAUTH_TOKEN, 'tok');
  assert.equal(cleaned.ANTHROPIC_API_KEY, undefined);
  assert.equal(cleaned.OPENAI_API_KEY, undefined);
});

const SID = '4b3f1a2c-9d8e-4f7a-8b6c-1a2b3c4d5e6f';

// A fake child process we can feed canned stream-json lines into. It stays
// "alive" (does not emit close) so approvals can still write back, like a real
// turn — the done phase comes from the `result` event, not process exit.
function fakeSpawn(lines) {
  const listeners = { data: [], close: [], error: [] };
  const child = {
    pid: 4242,
    _written: [],
    stdin: { write(d) { child._written.push(d); }, end() {} },
    stdout: { on(ev, cb) { if (ev === 'data') listeners.data.push(cb); } },
    stderr: { on() {} },
    on(ev, cb) { (listeners[ev] || (listeners[ev] = [])).push(cb); },
    kill() {}
  };
  const spawn = (command, args) => {
    child._command = command;
    child._args = args;
    queueMicrotask(() => {
      for (const cb of listeners.data) cb(lines.join('\n') + '\n');
    });
    return child;
  };
  return { spawn, child };
}

test('claudeCommand uses --session-id first, --resume after, no API key flags', () => {
  const first = claudeCommand(SID, false, 'high');
  assert.ok(first.includes('--output-format=stream-json') && first.includes('--input-format=stream-json'));
  assert.deepEqual(first.slice(-2), ['--session-id', SID]);
  const later = claudeCommand(SID, true, 'high');
  assert.deepEqual(later.slice(-2), ['--resume', SID]);
  assert.ok(!first.join(' ').match(/api[_-]?key/i));
});

test('runner model handling forwards explicit slugs and omits the default sentinel', () => {
  assert.equal(normalizeRunnerModel('  claude-opus-4-6  '), 'claude-opus-4-6');
  assert.equal(normalizeRunnerModel('default'), undefined);
  assert.equal(normalizeRunnerModel(' DEFAULT '), undefined);
  assert.equal(normalizeRunnerModel('  '), undefined);
  assert.equal(normalizeClaudeModel('Opus 4.8'), 'opus');
  assert.equal(normalizeClaudeModel('Sonnet 5'), 'sonnet');
  assert.equal(normalizeClaudeModel('Haiku 4.5'), 'haiku');
  assert.equal(normalizeClaudeModel('Fable 5'), 'fable');
  assert.equal(normalizeClaudeModel('claude-opus-4-6'), 'claude-opus-4-6');

  const explicit = claudeCommand(SID, false, 'high', 'bypass', 'claude-opus-4-6');
  assert.deepEqual(explicit.slice(explicit.indexOf('--model'), explicit.indexOf('--model') + 2), ['--model', 'claude-opus-4-6']);
  assert.deepEqual(explicit.slice(-2), ['--session-id', SID]);

  const friendly = claudeCommand(SID, false, 'high', 'bypass', 'Opus 4.8');
  assert.deepEqual(friendly.slice(friendly.indexOf('--model'), friendly.indexOf('--model') + 2), ['--model', 'opus']);

  for (const selected of [undefined, '', 'default']) {
    const command = claudeCommand(SID, false, 'high', 'bypass', selected);
    assert.equal(command.includes('--model'), false, `${String(selected)} should let Claude resolve its configured default`);
  }
});

test('ClaudeBridge forwards its selected model and reports provider-native identity', async () => {
  const events = [];
  const { spawn, child } = fakeSpawn([
    JSON.stringify({ type: 'system', session_id: SID, model: 'claude-opus-4-6' }),
    JSON.stringify({ type: 'result', session_id: SID, is_error: false })
  ]);
  const bridge = new ClaudeBridge({ spawn, cwd: '/repo', sessionId: SID, hasHistory: false, model: 'claude-opus-4-6', emit: (event) => events.push(event) });
  bridge.sendPrompt('use the selected model', 'high');
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(child._command, 'claude');
  assert.deepEqual(child._args.slice(child._args.indexOf('--model'), child._args.indexOf('--model') + 2), ['--model', 'claude-opus-4-6']);
  const session = events.find((event) => event.type === 'session');
  assert.equal(session.provider, 'claude-code');
  assert.equal(session.providerSessionId, SID);
  assert.equal(session.resumed, false);
});

test('claudeCommand defaults to bypass mode (no approval prompt tool)', () => {
  const cmd = claudeCommand(SID, false, 'high');
  assert.ok(cmd.includes('--permission-mode=bypassPermissions'), 'default is bypass');
  assert.ok(!cmd.includes('--permission-prompt-tool=stdio'), 'bypass raises no can_use_tool request');
  // explicit bypass matches the default
  assert.deepEqual(claudeCommand(SID, false, 'high', 'bypass'), cmd);
});

test('claudeCommand supervised mode routes tool permission through stdio', () => {
  const cmd = claudeCommand(SID, false, 'high', 'supervised');
  assert.ok(cmd.includes('--permission-prompt-tool=stdio'));
  assert.ok(cmd.includes('--permission-mode=default'));
  assert.ok(!cmd.includes('--permission-mode=bypassPermissions'));
  assert.deepEqual(cmd.slice(-2), ['--session-id', SID]);
});

test('streaming deltas accumulate into one assistant entry, then a done phase', async () => {
  const events = [];
  const { spawn } = fakeSpawn([
    JSON.stringify({ type: 'system', session_id: SID, model: 'claude-opus' }),
    JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } }),
    JSON.stringify({ type: 'stream_event', index: 0, event: { type: 'content_block_start', content_block: { type: 'text' } } }),
    JSON.stringify({ type: 'stream_event', index: 0, event: { type: 'content_block_delta', delta: { text: 'Hel' } } }),
    JSON.stringify({ type: 'stream_event', index: 0, event: { type: 'content_block_delta', delta: { text: 'lo' } } }),
    JSON.stringify({ type: 'stream_event', index: 0, event: { type: 'content_block_stop' } }),
    JSON.stringify({ type: 'result', session_id: SID, is_error: false, usage: { output_tokens: 3 } })
  ]);
  const bridge = new ClaudeBridge({ spawn, cwd: '/repo', sessionId: SID, hasHistory: false, emit: (e) => events.push(e) });
  bridge.sendPrompt('hi', 'high');
  await new Promise((r) => setTimeout(r, 20));

  const session = events.find((e) => e.type === 'session');
  assert.equal(session.sessionId, SID);
  const forBlock = events.filter((e) => e.type === 'entry' && e.entry.id === 'm1:0');
  assert.equal(forBlock[0].mode, 'merge', 'block opens with a merge');
  const appends = forBlock.filter((e) => e.mode === 'append');
  assert.deepEqual(appends.map((e) => e.entry.content), ['Hel', 'lo'], 'deltas append in order');
  assert.ok(forBlock.some((e) => e.entry.status === 'complete'), 'block closes complete');
  const phases = events.filter((e) => e.type === 'phase').map((e) => e.phase);
  assert.ok(phases.includes('running') && phases.includes('done'));
  assert.ok(events.some((e) => e.type === 'entry' && e.entry.kind === 'usage'));
});

test('a tool control_request surfaces a pending approval, and approve writes an allow control_response', async () => {
  const events = [];
  const { spawn, child } = fakeSpawn([
    JSON.stringify({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'x.txt' } } })
  ]);
  const bridge = new ClaudeBridge({ spawn, cwd: '/repo', sessionId: SID, hasHistory: true, emit: (e) => events.push(e) });
  bridge.sendPrompt('write x', 'high');
  await new Promise((r) => setTimeout(r, 20));

  const approval = events.find((e) => e.type === 'entry' && e.entry.kind === 'approval' && e.entry.status === 'pending');
  assert.equal(approval.entry.data.tool, 'Write');
  assert.equal(approval.entry.data.requestId, 'r1');

  bridge.approve('r1', 'accept');
  const written = child._written.map((w) => JSON.parse(w));
  const response = written.find((w) => w.type === 'control_response');
  assert.equal(response.response.response.behavior, 'allow');
  assert.deepEqual(response.response.response.updatedInput, { file_path: 'x.txt' });
});

test('the first user message is what gets written to the CLI stdin', async () => {
  const { spawn, child } = fakeSpawn([]);
  const bridge = new ClaudeBridge({ spawn, cwd: '/repo', sessionId: SID, hasHistory: false, emit: () => {} });
  bridge.sendPrompt('do the thing', 'high');
  await new Promise((r) => setTimeout(r, 10));
  const user = child._written.map((w) => JSON.parse(w)).find((w) => w.type === 'user');
  assert.equal(user.message.role, 'user');
  assert.equal(user.message.content, 'do the thing');
});
