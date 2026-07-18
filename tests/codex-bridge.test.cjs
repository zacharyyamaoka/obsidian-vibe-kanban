const test = require('node:test');
const assert = require('node:assert/strict');
const { CodexBridge, KNOWN_CODEX_METHODS } = require('../.test-dist/codex-bridge.cjs');

const CARD_SESSION = '4b3f1a2c-9d8e-4f7a-8b6c-1a2b3c4d5e6f';
const THREAD = '019f72de-0b94-7842-849d-c61547cb9b52';

/**
 * A fake `codex app-server`: it parses each JSON-RPC frame the bridge writes and
 * replies the way the real 0.144.x app server does — an `initialize` result, a
 * `thread/start` result carrying a thread id, then for `turn/start` a result plus
 * the notification stream a simple turn produces. `scripted` lets a test inject its
 * own turn notifications (e.g. an approval request).
 */
function fakeCodex({ turnNotifications, resumeError } = {}) {
  const listeners = { data: [], close: [], error: [] };
  const child = {
    pid: 4242,
    _written: [],
    stdin: {
      write(data) {
        child._written.push(data);
        for (const frame of String(data).split('\n')) {
          const line = frame.trim();
          if (line) onWrite(JSON.parse(line));
        }
      },
      end() {}
    },
    stdout: { on(ev, cb) { if (ev === 'data') listeners.data.push(cb); } },
    stderr: { on() {} },
    on(ev, cb) { (listeners[ev] || (listeners[ev] = [])).push(cb); },
    kill() {}
  };
  const push = (obj) => {
    const line = JSON.stringify(obj) + '\n';
    for (const cb of listeners.data) cb(line);
  };
  const defaultTurn = (turnId) => [
    { method: 'turn/started', params: { turn: { id: turnId } } },
    { method: 'item/started', params: { item: { id: 'i1', type: 'agentMessage', text: '' } } },
    { method: 'item/agentMessage/delta', params: { itemId: 'i1', delta: 'Hello ' } },
    { method: 'item/agentMessage/delta', params: { itemId: 'i1', delta: 'world' } },
    { method: 'item/completed', params: { item: { id: 'i1', type: 'agentMessage', text: 'Hello world' } } },
    { method: 'thread/tokenUsage/updated', params: { turnId, tokenUsage: { total: { totalTokens: 5 } } } },
    { method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } }
  ];
  function onWrite(msg) {
    queueMicrotask(() => {
      if (msg.method === 'initialize') push({ id: msg.id, result: { userAgent: 'fake/0.144.5' } });
      else if (msg.method === 'thread/start') push({ id: msg.id, result: { thread: { id: THREAD }, model: 'gpt-5.6-sol' } });
      else if (msg.method === 'thread/resume') {
        if (resumeError) push({ id: msg.id, error: { code: -32001, message: resumeError } });
        else push({ id: msg.id, result: { thread: { id: msg.params.threadId }, model: 'gpt-5.6-terra' } });
      }
      else if (msg.method === 'turn/start') {
        const turnId = 'turn-1';
        push({ id: msg.id, result: { turn: { id: turnId } } });
        for (const notification of (turnNotifications ? turnNotifications(turnId) : defaultTurn(turnId))) push(notification);
      }
    });
  }
  const spawn = () => child;
  return { spawn, child };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

test('KNOWN_CODEX_METHODS covers the streamed turn lifecycle', () => {
  for (const method of ['turn/started', 'item/completed', 'item/agentMessage/delta', 'turn/completed', 'thread/tokenUsage/updated']) {
    assert.ok(KNOWN_CODEX_METHODS.has(method), `${method} should be known`);
  }
});

test('a turn does the app-server handshake and streams the assistant reply', async () => {
  const events = [];
  const { spawn, child } = fakeCodex();
  const bridge = new CodexBridge({ spawn, cwd: '/repo', sessionId: CARD_SESSION, hasHistory: false, emit: (e) => events.push(e) });
  bridge.sendPrompt('say hi', 'high');
  await settle();

  // Handshake frames the bridge wrote, in order.
  const methods = child._written.map((w) => JSON.parse(w.trim())).map((m) => m.method).filter(Boolean);
  assert.deepEqual(methods.slice(0, 4), ['initialize', 'initialized', 'thread/start', 'turn/start']);

  // thread/start used the card's cwd and the non-interactive default (bypass).
  const threadStart = child._written.map((w) => JSON.parse(w.trim())).find((m) => m.method === 'thread/start');
  assert.equal(threadStart.params.cwd, '/repo');
  assert.equal(threadStart.params.approvalPolicy, 'never');
  assert.equal(threadStart.params.ephemeral, false, 'new threads persist so a later bridge can resume them');

  // turn/start carried the prompt and effort.
  const turnStart = child._written.map((w) => JSON.parse(w.trim())).find((m) => m.method === 'turn/start');
  assert.equal(turnStart.params.threadId, THREAD);
  assert.equal(turnStart.params.input[0].text, 'say hi');
  assert.equal(turnStart.params.effort, 'high');

  // The card session is marked started without being re-keyed onto the thread id.
  const session = events.find((e) => e.type === 'session');
  assert.equal(session.sessionId, CARD_SESSION);
  assert.equal(session.provider, 'codex');
  assert.equal(session.providerSessionId, THREAD);
  assert.equal(session.resumed, false);
  assert.equal(session.model, 'gpt-5.6-sol');

  // The reply streamed, then merged to the final text and completed.
  const assistant = events.filter((e) => e.type === 'entry' && e.entry.kind === 'assistant');
  assert.ok(assistant.some((e) => e.mode === 'append' && e.entry.content === 'Hello '));
  const finalMessage = assistant.reverse().find((e) => e.entry.status === 'complete');
  assert.equal(finalMessage.entry.content, 'Hello world');
  assert.equal(finalMessage.entry.title, 'Codex');

  // Token usage and a clean done phase closed the turn.
  assert.ok(events.some((e) => e.type === 'entry' && e.entry.kind === 'usage'));
  const phases = events.filter((e) => e.type === 'phase').map((e) => e.phase);
  assert.ok(phases.includes('running'));
  assert.equal(phases[phases.length - 1], 'done');
  assert.equal(bridge.active, false);
});

test('selected Codex model is forwarded, while default is honestly omitted', async () => {
  const explicit = fakeCodex();
  const explicitBridge = new CodexBridge({
    spawn: explicit.spawn,
    cwd: '/repo',
    sessionId: CARD_SESSION,
    hasHistory: false,
    model: 'gpt-5.6-terra',
    emit: () => {}
  });
  explicitBridge.sendPrompt('use terra', 'ultra');
  await settle();
  const explicitFrames = explicit.child._written.map((frame) => JSON.parse(frame.trim()));
  assert.equal(explicitFrames.find((frame) => frame.method === 'thread/start').params.model, 'gpt-5.6-terra');
  assert.equal(explicitFrames.find((frame) => frame.method === 'turn/start').params.model, 'gpt-5.6-terra');

  const defaults = fakeCodex();
  const defaultBridge = new CodexBridge({
    spawn: defaults.spawn,
    cwd: '/repo',
    sessionId: CARD_SESSION,
    hasHistory: false,
    model: 'default',
    emit: () => {}
  });
  defaultBridge.sendPrompt('use provider default', 'high');
  await settle();
  const defaultFrames = defaults.child._written.map((frame) => JSON.parse(frame.trim()));
  assert.equal(Object.hasOwn(defaultFrames.find((frame) => frame.method === 'thread/start').params, 'model'), false);
  assert.equal(Object.hasOwn(defaultFrames.find((frame) => frame.method === 'turn/start').params, 'model'), false);
});

test('a persisted Codex thread resumes without changing transcript identity', async () => {
  const events = [];
  const { spawn, child } = fakeCodex();
  const bridge = new CodexBridge({
    spawn,
    cwd: '/repo',
    sessionId: CARD_SESSION,
    threadId: THREAD,
    hasHistory: true,
    model: 'gpt-5.6-terra',
    emit: (event) => events.push(event)
  });
  bridge.sendPrompt('continue the real thread', 'high');
  await settle();

  const frames = child._written.map((frame) => JSON.parse(frame.trim()));
  assert.ok(frames.some((frame) => frame.method === 'thread/resume'));
  assert.equal(frames.some((frame) => frame.method === 'thread/start'), false);
  const resume = frames.find((frame) => frame.method === 'thread/resume');
  assert.equal(resume.params.threadId, THREAD);
  assert.equal(resume.params.model, 'gpt-5.6-terra');
  assert.equal(frames.find((frame) => frame.method === 'turn/start').params.threadId, THREAD);

  const session = events.find((event) => event.type === 'session');
  assert.equal(session.sessionId, CARD_SESSION, 'the vault transcript remains keyed by the card session');
  assert.equal(session.providerSessionId, THREAD, 'the provider thread is exposed separately for YAML persistence');
  assert.equal(session.resumed, true);
  assert.equal(session.model, 'gpt-5.6-terra');
  assert.equal(bridge.providerSessionId, THREAD);
});

test('a stale Codex thread fails visibly instead of silently replacing context', async () => {
  const events = [];
  const { spawn, child } = fakeCodex({ resumeError: 'thread not found' });
  const bridge = new CodexBridge({
    spawn,
    cwd: '/repo',
    sessionId: CARD_SESSION,
    threadId: THREAD,
    hasHistory: true,
    emit: (event) => events.push(event)
  });
  bridge.sendPrompt('continue', 'high');
  await settle();

  const methods = child._written.map((frame) => JSON.parse(frame.trim()).method).filter(Boolean);
  assert.ok(methods.includes('thread/resume'));
  assert.equal(methods.includes('thread/start'), false, 'the bridge never fabricates a replacement conversation');
  assert.match(events.find((event) => event.type === 'error').message, /thread not found/);
  assert.equal(events.filter((event) => event.type === 'phase').at(-1).phase, 'error');
});

test('legacy Codex transcript without a thread id starts durable context with an honest warning', async () => {
  const events = [];
  const { spawn, child } = fakeCodex();
  const bridge = new CodexBridge({ spawn, cwd: '/repo', sessionId: CARD_SESSION, hasHistory: true, emit: (event) => events.push(event) });
  bridge.sendPrompt('continue legacy history', 'high');
  await settle();
  const start = child._written.map((frame) => JSON.parse(frame.trim())).find((frame) => frame.method === 'thread/start');
  assert.equal(start.params.ephemeral, false);
  const warning = events.find((event) => event.type === 'entry' && event.entry.title === 'Codex context');
  assert.match(warning.entry.content, /no Codex thread id/);
});

test('supervised mode surfaces a command approval and the decision is written back', async () => {
  const turnNotifications = (turnId) => [
    { method: 'turn/started', params: { turn: { id: turnId } } },
    { id: 77, method: 'item/commandExecution/requestApproval', params: { command: 'rm -rf build', cwd: '/repo' } }
  ];
  const events = [];
  const { spawn, child } = fakeCodex({ turnNotifications });
  const bridge = new CodexBridge({ spawn, cwd: '/repo', sessionId: CARD_SESSION, hasHistory: false, permissionMode: 'supervised', emit: (e) => events.push(e) });
  bridge.sendPrompt('clean the build', 'high');
  await settle();

  // supervised → untrusted approval policy so the app server actually asks.
  const threadStart = child._written.map((w) => JSON.parse(w.trim())).find((m) => m.method === 'thread/start');
  assert.equal(threadStart.params.approvalPolicy, 'untrusted');

  // A pending approval entry was surfaced with the request id the panel echoes back.
  const pending = events.find((e) => e.type === 'entry' && e.entry.kind === 'approval' && e.entry.status === 'pending');
  assert.ok(pending, 'a pending approval should be emitted');
  assert.equal(pending.entry.content, 'rm -rf build');
  const requestId = pending.entry.data.requestId;

  bridge.approve(requestId, 'accept');
  // The bridge answered the server request with the raw id and the decision.
  const decision = child._written.map((w) => JSON.parse(w.trim())).find((m) => m.id === 77 && m.result);
  assert.equal(decision.result.decision, 'accept');
});

test('an unknown notification is left for the raw drawer and never crashes the turn', async () => {
  const turnNotifications = (turnId) => [
    { method: 'turn/started', params: { turn: { id: turnId } } },
    { method: 'some/futureEvent', params: { whatever: true } },
    { method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } }
  ];
  const events = [];
  const { spawn } = fakeCodex({ turnNotifications });
  const bridge = new CodexBridge({ spawn, cwd: '/repo', sessionId: CARD_SESSION, hasHistory: false, emit: (e) => events.push(e) });
  bridge.sendPrompt('go', 'high');
  await settle();

  const nativeUnknown = events.find((e) => e.type === 'native' && e.event.method === 'some/futureEvent');
  assert.ok(nativeUnknown, 'the unknown frame is forwarded raw');
  assert.equal(nativeUnknown.known, false);
  assert.equal(events.filter((e) => e.type === 'phase').pop().phase, 'done');
});
