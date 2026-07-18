const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const t = require('../.test-dist/transcript-store.cjs');

test('completed assistant text drives restart-safe question attention', () => {
  const model = t.reduceTranscript('session', 'issue.md', [
    { type: 'entry', mode: 'merge', entry: { id: 'a', kind: 'assistant', title: 'Agent', content: 'Implemented it.', status: 'complete' } },
    { type: 'entry', mode: 'merge', entry: { id: 'b', kind: 'assistant', title: 'Agent', content: 'Which target should I use?', status: 'complete' } }
  ]);
  assert.equal(t.lastAssistantText(model), 'Which target should I use?');
  assert.equal(t.transcriptEndsWithQuestion(model), true);
  model.items.at(-1).entry.content = 'Ready for review.';
  assert.equal(t.transcriptEndsWithQuestion(model), false);
});
const { ClaudeBridge } = require('../.test-dist/agent-bridge.cjs');

const SID = '4b3f1a2c-9d8e-4f7a-8b6c-1a2b3c4d5e6f';

// A fake child process fed canned stream-json lines (mirrors agent-bridge.test.cjs).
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
  const spawn = () => {
    queueMicrotask(() => { for (const cb of listeners.data) cb(lines.join('\n') + '\n'); });
    return child;
  };
  return { spawn, child };
}

// A stream that mirrors what the bridge emits for one turn: a user message, a
// streamed-then-finalized assistant reply, a tool call whose input then output
// arrive as separate merges, a token-usage line, and a done phase.
function sampleTurn() {
  return [
    { type: 'user', text: 'Fix the bug' },
    { type: 'phase', phase: 'running' },
    { type: 'entry', mode: 'merge', entry: { id: 'a1', kind: 'assistant', title: 'Claude', content: '', status: 'streaming' } },
    { type: 'entry', mode: 'append', entry: { id: 'a1', kind: 'assistant', title: 'Claude', content: 'On ', status: 'streaming' } },
    { type: 'entry', mode: 'append', entry: { id: 'a1', kind: 'assistant', title: 'Claude', content: 'it.', status: 'streaming' } },
    { type: 'entry', mode: 'merge', entry: { id: 'a1', kind: 'assistant', title: 'Claude', content: 'On it.', status: 'complete' } },
    { type: 'entry', mode: 'merge', entry: { id: 'tool1', kind: 'tool', title: 'Read', content: '{"file":"x"}', status: 'running', data: { input: { file: 'x' } } } },
    { type: 'entry', mode: 'merge', entry: { id: 'tool1', kind: 'tool', title: 'Tool result', status: 'complete', data: { output: 'file body' } } },
    { type: 'entry', mode: 'merge', entry: { id: 'u1', kind: 'usage', title: 'Token usage', status: 'complete', data: { input_tokens: 12 } } },
    { type: 'phase', phase: 'done' }
  ];
}

test('reduces a streamed turn into ordered, fully-resolved items', () => {
  const model = t.reduceTranscript('sess', 'Cards/OVK-1.md', sampleTurn());
  assert.equal(model.phase, 'done');
  assert.deepEqual(model.items.map((i) => i.kind), ['user', 'entry', 'entry', 'entry']);

  const user = model.items[0];
  assert.equal(user.text, 'Fix the bug');

  // Streamed deltas accumulate, then the final merge replaces with the full text.
  const assistant = model.items[1].entry;
  assert.equal(assistant.content, 'On it.');
  assert.equal(assistant.status, 'complete');

  // A tool's input (first merge) and output (second merge) both survive.
  const tool = model.items[2].entry;
  assert.equal(tool.content, '{"file":"x"}');
  assert.equal(tool.status, 'complete');
  assert.deepEqual(tool.data, { input: { file: 'x' }, output: 'file body' });

  assert.equal(model.items[3].entry.kind, 'usage');
});

test('an error turn records the failure so it is visible on return', () => {
  const model = t.reduceTranscript('sess', 'p.md', [
    { type: 'user', text: 'go' },
    { type: 'entry', mode: 'merge', entry: { id: 'a', kind: 'assistant', title: 'Claude', content: 'partial', status: 'streaming' } },
    { type: 'system', text: 'Claude turn failed', level: 'error' },
    { type: 'phase', phase: 'error' }
  ]);
  assert.equal(model.phase, 'error');
  const sys = model.items.find((i) => i.kind === 'system');
  assert.ok(sys, 'error line is persisted');
  assert.equal(sys.level, 'error');
  assert.equal(sys.text, 'Claude turn failed');
});

// A fake in-memory adapter + synchronous timer, so we can drive the store without
// real disk or timeouts.
function fakeStore(overrides = {}) {
  const files = new Map();
  const dirs = new Set();
  const pending = [];
  const adapter = {
    exists: async (p) => files.has(p) || dirs.has(p),
    mkdir: async (p) => { dirs.add(p); },
    read: async (p) => { if (!files.has(p)) throw new Error('missing'); return files.get(p); },
    write: async (p, d) => { files.set(p, d); }
  };
  const store = new t.TranscriptStore(adapter, 'plugin/transcripts', {
    now: () => 1000,
    schedule: (fn) => { pending.push(fn); return pending.length; },
    cancel: () => {},
    ...overrides
  });
  return { store, files, pending, runPending: () => { const fns = pending.splice(0); return Promise.all(fns.map((fn) => fn())); } };
}

test('records live and flushes a re-loadable transcript to the vault', async () => {
  const { store, files } = fakeStore();
  await store.open('sess-1', 'Cards/OVK-2.md');
  for (const event of sampleTurn()) store.record(event);
  await store.flush();

  const path = store.pathFor('sess-1');
  assert.ok(files.has(path), 'transcript written under the plugin folder');

  const reloaded = await store.load('sess-1');
  assert.equal(reloaded.session, 'sess-1');
  assert.equal(reloaded.issuePath, 'Cards/OVK-2.md');
  assert.equal(reloaded.items[1].entry.content, 'On it.');
  assert.equal(reloaded.phase, 'done');
});

test('reopening the same session keeps unflushed in-memory history (no reload clobber)', async () => {
  const { store } = fakeStore();
  await store.open('s', 'p.md');
  store.record({ type: 'user', text: 'one' });
  // Re-open the SAME session before any flush — must not wipe the pending item.
  const model = await store.open('s', 'p.md');
  assert.equal(model.items.length, 1);
  assert.equal(model.items[0].text, 'one');
});

test('refresh adopts an atomic background-worker snapshot without clobbering local pending work', async () => {
  const { store, files } = fakeStore();
  await store.open('background-session', 'Cards/OVK-23.md');

  const workerSnapshot = t.reduceTranscript('background-session', 'Cards/OVK-23.md', [
    { type: 'user', text: 'Keep going while I restart Obsidian' },
    { type: 'entry', mode: 'merge', entry: { id: 'a1', kind: 'assistant', title: 'Claude', content: 'Still running.', status: 'streaming' } },
    { type: 'phase', phase: 'running' }
  ]);
  workerSnapshot.updated = 2000;
  files.set(store.pathFor('background-session'), JSON.stringify(workerSnapshot));

  const refreshed = await store.refresh('background-session', 'Cards/OVK-23.md');
  assert.equal(refreshed.items[1].entry.content, 'Still running.');
  assert.equal(store.current().items[0].text, 'Keep going while I restart Obsidian');

  // Foreground/supervised updates stay authoritative until they are flushed.
  store.record({ type: 'user', text: 'local draft' });
  const untouched = await store.refresh('background-session', 'Cards/OVK-23.md');
  assert.equal(untouched.items.at(-1).text, 'local draft');
});

test('close() flushes pending changes even without the debounce firing', async () => {
  const { store, files } = fakeStore();
  await store.open('s2', 'p.md');
  store.record({ type: 'user', text: 'hi' });
  await store.close();
  assert.ok(files.has(store.pathFor('s2')), 'pending write is flushed on teardown');
  assert.equal(store.current(), null);
});

test('load returns null for an unknown session', async () => {
  const { store } = fakeStore();
  assert.equal(await store.load('nope'), null);
  assert.equal(await store.load(''), null);
});

// A real-filesystem adapter, so the integration test writes an actual JSON file
// and reads it back through a fresh store — proving the whole seam end to end.
function fsAdapter() {
  return {
    exists: (p) => fsp.stat(p).then(() => true, () => false),
    mkdir: (p) => fsp.mkdir(p, { recursive: true }),
    read: (p) => fsp.readFile(p, 'utf8'),
    write: (p, d) => fsp.writeFile(p, d)
  };
}

test('integration: real ClaudeBridge output persists to disk and reloads intact', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ovk-transcript-'));
  try {
    const store = new t.TranscriptStore(fsAdapter(), path.join(dir, 'transcripts'), { now: () => 1, debounceMs: 5 });
    await store.open(SID, 'Cards/OVK-3.md');
    store.record({ type: 'user', text: 'read the file' });

    // Wire the real bridge exactly like the panel does (onBridgeEvent).
    const bridge = new ClaudeBridge({
      spawn: fakeSpawn([
        JSON.stringify({ type: 'system', session_id: SID, model: 'claude-opus' }),
        JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } }),
        JSON.stringify({ type: 'stream_event', index: 0, event: { type: 'content_block_start', content_block: { type: 'text' } } }),
        JSON.stringify({ type: 'stream_event', index: 0, event: { type: 'content_block_delta', delta: { text: 'Read' } } }),
        JSON.stringify({ type: 'stream_event', index: 0, event: { type: 'content_block_delta', delta: { text: 'ing.' } } }),
        JSON.stringify({ type: 'stream_event', index: 0, event: { type: 'content_block_stop' } }),
        JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [
          { type: 'text', text: 'Reading.' },
          { type: 'tool_use', id: 'tool-9', name: 'Read', input: { file_path: 'x.md' } }
        ] } }),
        JSON.stringify({ type: 'user', message: { content: [ { type: 'tool_result', tool_use_id: 'tool-9', content: 'the body' } ] } }),
        JSON.stringify({ type: 'result', session_id: SID, is_error: false, usage: { output_tokens: 4 } })
      ]).spawn,
      cwd: '/repo', sessionId: SID, hasHistory: true,
      emit: (event) => {
        if (event.type === 'entry') store.record({ type: 'entry', mode: event.mode, entry: event.entry });
        else if (event.type === 'phase') store.record({ type: 'phase', phase: event.phase });
        else if (event.type === 'error') store.record({ type: 'system', text: event.message, level: 'error' });
      }
    });
    bridge.sendPrompt('read the file', 'high');
    await new Promise((r) => setTimeout(r, 30));
    await store.close();

    // A brand-new store (cold reload — the "came back to the card later" case).
    const cold = new t.TranscriptStore(fsAdapter(), path.join(dir, 'transcripts'), {});
    const model = await cold.load(SID);
    assert.ok(model, 'transcript reloads from disk');
    assert.equal(model.phase, 'done');
    assert.equal(model.items[0].kind, 'user');
    assert.equal(model.items[0].text, 'read the file');
    const assistant = model.items.find((i) => i.kind === 'entry' && i.entry.kind === 'assistant');
    assert.equal(assistant.entry.content, 'Reading.', 'streamed then finalized assistant text is intact');
    const tool = model.items.find((i) => i.kind === 'entry' && i.entry.kind === 'tool' && i.entry.id === 'tool-9');
    assert.ok(tool, 'the tool call persisted');
    assert.equal(tool.entry.data.output, 'the body', 'the tool result output persisted');
    assert.ok(model.items.some((i) => i.kind === 'entry' && i.entry.kind === 'usage'), 'usage persisted');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
