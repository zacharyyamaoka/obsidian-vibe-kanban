const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const background = require('../.test-dist/agent-background.cjs');

const SID = '4b3f1a2c-9d8e-4f7a-8b6c-1a2b3c4d5e6f';

test('background run paths stay under the private transcript folder', () => {
  const dir = 'plugin/transcripts/';
  assert.equal(background.backgroundRunsDir(dir), 'plugin/transcripts/runs');
  assert.equal(background.backgroundRunPath(dir, 'abc'), 'plugin/transcripts/runs/abc.run.json');
  assert.equal(background.backgroundJobPath(dir, 'abc'), 'plugin/transcripts/runs/abc.job.json');
  assert.equal(background.backgroundQueuePath(dir, 'abc'), 'plugin/transcripts/runs/abc.queue.json');
  assert.equal(background.isBackgroundRunActive({ phase: 'starting' }), true);
  assert.equal(background.isBackgroundRunActive({ phase: 'running' }), true);
  assert.equal(background.isBackgroundRunActive({ phase: 'done' }), false);
});

test('durable follow-up queue supports list, edit, cancel, and reorder without weakening FIFO', () => {
  const queue = {
    version: 1,
    session: SID,
    issuePath: 'Issues/OVK-36.md',
    updated: 1,
    messages: [
      background.createBackgroundQueuedMessage({ userText: 'one', prompt: 'prompt one', effort: 'high', model: 'claude-opus-4-6', queuedAt: 1 }, 'q1'),
      background.createBackgroundQueuedMessage({ userText: 'two', prompt: 'prompt two', effort: 'medium', model: 'default', queuedAt: 2 }, 'q2'),
      background.createBackgroundQueuedMessage({ userText: 'three', prompt: 'prompt three', effort: 'low', queuedAt: 3 }, 'q3')
    ]
  };

  assert.deepEqual(background.listBackgroundQueuedMessages(queue).map((message) => message.id), ['q1', 'q2', 'q3']);
  const edited = background.editBackgroundQueuedMessage(queue, 'q2', {
    userText: 'two edited',
    prompt: 'prompt two edited',
    model: 'claude-sonnet-4-6'
  }, 10);
  assert.deepEqual(edited.messages.map((message) => message.userText), ['one', 'two edited', 'three']);
  assert.equal(edited.messages[1].model, 'claude-sonnet-4-6');
  assert.equal(edited.revision, 1);

  const reordered = background.reorderBackgroundQueuedMessage(edited, 'q3', 0, 11);
  assert.deepEqual(reordered.messages.map((message) => message.id), ['q3', 'q1', 'q2']);
  const cancelled = background.cancelBackgroundQueuedMessage(reordered, 'q1', 12);
  assert.deepEqual(cancelled.messages.map((message) => message.id), ['q3', 'q2']);
  assert.deepEqual(cancelled.messages.map((message) => message.userText), ['three', 'two edited'], 'array order remains the worker FIFO');
  assert.equal(cancelled.revision, 3);

  assert.equal(background.editBackgroundQueuedMessage(cancelled, 'missing', { userText: 'no' }), cancelled);
  assert.equal(background.cancelBackgroundQueuedMessage(cancelled, 'missing'), cancelled);
  assert.equal(background.reorderBackgroundQueuedMessage(cancelled, 'missing', 0), cancelled);
  assert.equal(background.editBackgroundQueuedMessage(cancelled, 'q2', { prompt: '' }), cancelled, 'invalid blank prompts are rejected');
});

test('legacy queue rows receive deterministic ids without changing their order', () => {
  const legacy = {
    version: 1,
    session: SID,
    issuePath: 'Issues/OVK-36.md',
    updated: 5,
    messages: [
      { userText: 'legacy one', prompt: 'full one', effort: 'high', queuedAt: 4 },
      { userText: 'legacy two', prompt: 'full two', effort: 'high', queuedAt: 5 }
    ]
  };
  const first = background.listBackgroundQueuedMessages(legacy);
  const second = background.listBackgroundQueuedMessages(legacy);
  assert.deepEqual(first.map((message) => message.id), second.map((message) => message.id));
  assert.deepEqual(first.map((message) => message.userText), ['legacy one', 'legacy two']);
  assert.equal(background.isBackgroundFollowUpQueue(legacy), true);
});

function waitForExit(child) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`worker exited ${code}: ${stderr}`));
    });
  });
}

async function waitForJson(file, predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const value = JSON.parse(await fsp.readFile(file, 'utf8'));
      last = value;
      if (predicate(value)) return value;
    } catch { /* writer has not published its first atomic snapshot yet */ }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${file}; last snapshot: ${JSON.stringify(last)}`);
}

test('detached-worker program owns the turn and atomically leaves a reloadable completed transcript', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ovk-background-'));
  try {
    const bin = path.join(root, 'bin');
    const transcriptPath = path.join(root, 'transcripts', `${SID}.json`);
    const runtimePath = path.join(root, 'transcripts', 'runs', `${SID}.run.json`);
    const jobPath = path.join(root, 'transcripts', 'runs', `${SID}.job.json`);
    const queuePath = path.join(root, 'transcripts', 'runs', `${SID}.queue.json`);
    await fsp.mkdir(bin, { recursive: true });
    // A harmless fake of the CLI's stream-json protocol. It only replies after it
    // receives stdin, proving the worker owns prompt delivery rather than the test.
    await fsp.writeFile(path.join(bin, 'claude'), `#!/usr/bin/env node
let started = false;
process.stdin.on('data', () => {
  if (started) return;
  started = true;
  const sid = '${SID}';
  const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
  emit({ type: 'system', session_id: sid, model: 'fake-claude' });
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
  emit({ type: 'stream_event', index: 0, event: { type: 'content_block_start', content_block: { type: 'text' } } });
  setTimeout(() => {
    emit({ type: 'stream_event', index: 0, event: { type: 'content_block_delta', delta: { text: 'Still working after Obsidian closed.' } } });
    emit({ type: 'stream_event', index: 0, event: { type: 'content_block_stop' } });
    emit({ type: 'result', session_id: sid, is_error: false, usage: { output_tokens: 7 } });
    process.exit(0);
  }, 25);
});

`, { mode: 0o755 });
    await fsp.mkdir(path.dirname(jobPath), { recursive: true });
    await fsp.writeFile(jobPath, JSON.stringify({
      version: 1,
      session: SID,
      issuePath: 'Issues/OVK-23.md',
      userText: 'Keep working after the app restarts',
      prompt: 'Do the task.',
      effort: 'high',
      cwd: root,
      hasHistory: false,
      transcriptPath,
      runtimePath,
      queuePath,
      permissionMode: 'bypass'
    }));

    const worker = path.join(__dirname, '..', '.test-dist', 'agent-worker.cjs');
    const child = spawn(process.execPath, [worker, jobPath], {
      cwd: root,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdio: ['ignore', 'ignore', 'pipe']
    });
    await waitForExit(child);

    const transcript = JSON.parse(await fsp.readFile(transcriptPath, 'utf8'));
    const runtime = JSON.parse(await fsp.readFile(runtimePath, 'utf8'));
    assert.equal(transcript.phase, 'done');
    assert.equal(transcript.items[0].kind, 'user');
    assert.equal(transcript.items[0].text, 'Keep working after the app restarts');
    const reply = transcript.items.find((item) => item.kind === 'entry' && item.entry.kind === 'assistant');
    assert.equal(reply.entry.content, 'Still working after Obsidian closed.');
    assert.equal(runtime.phase, 'done');
    assert.equal(runtime.session, SID);
    assert.equal(runtime.owner, 'detached');
    assert.equal(runtime.provider, 'claude-code');
    assert.equal(runtime.providerSessionId, SID);
    assert.equal(runtime.resolvedModel, 'fake-claude');
    await assert.rejects(fsp.access(jobPath), /ENOENT/, 'job descriptor is removed after the worker reads it');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('detached Codex survives supervision and resolves approval through durable decision IPC', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ovk-background-codex-'));
  try {
    const bin = path.join(root, 'bin');
    const transcriptPath = path.join(root, 'transcripts', `${SID}.json`);
    const runtimePath = path.join(root, 'transcripts', 'runs', `${SID}.run.json`);
    const jobPath = path.join(root, 'transcripts', 'runs', `${SID}.job.json`);
    const queuePath = path.join(root, 'transcripts', 'runs', `${SID}.queue.json`);
    const decisionPath = path.join(root, 'transcripts', 'runs', `${SID}.decision.json`);
    const observedDecisionPath = path.join(root, 'codex-decision.json');
    const threadId = '019f72de-0b94-7842-849d-c61547cb9b52';
    await fsp.mkdir(bin, { recursive: true });
    await fsp.writeFile(path.join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const threadId = '${threadId}';
rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') emit({ id: message.id, result: { userAgent: 'fake-codex/1' } });
  else if (message.method === 'thread/start') emit({ id: message.id, result: { thread: { id: threadId }, model: 'gpt-5.6-terra' } });
  else if (message.method === 'turn/start') {
    emit({ id: message.id, result: { turn: { id: 'turn-detached' } } });
    emit({ method: 'turn/started', params: { turn: { id: 'turn-detached' } } });
    emit({ id: 77, method: 'item/commandExecution/requestApproval', params: { command: 'npm test', cwd: process.cwd() } });
  } else if (message.id === 77 && message.result) {
    fs.writeFileSync(${JSON.stringify(observedDecisionPath)}, JSON.stringify(message.result));
    emit({ method: 'item/started', params: { item: { id: 'i1', type: 'agentMessage', text: '' } } });
    emit({ method: 'item/agentMessage/delta', params: { itemId: 'i1', delta: 'Approved and still running after restart.' } });
    emit({ method: 'item/completed', params: { item: { id: 'i1', type: 'agentMessage', text: 'Approved and still running after restart.' } } });
    emit({ method: 'turn/completed', params: { turn: { id: 'turn-detached', status: 'completed' } } });
  }
});
`, { mode: 0o755 });
    await fsp.mkdir(path.dirname(jobPath), { recursive: true });
    await fsp.writeFile(jobPath, JSON.stringify({
      version: 1,
      session: SID,
      issuePath: 'Issues/OVK-CODEX.md',
      userText: 'Run the supervised Codex task',
      prompt: 'Do the task and ask before commands.',
      effort: 'ultra',
      model: 'gpt-5.6-terra',
      provider: 'codex',
      cwd: root,
      hasHistory: false,
      transcriptPath,
      runtimePath,
      queuePath,
      decisionPath,
      permissionMode: 'supervised'
    }));

    const worker = path.join(__dirname, '..', '.test-dist', 'agent-worker.cjs');
    const child = spawn(process.execPath, [worker, jobPath], {
      cwd: root,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdio: ['ignore', 'ignore', 'pipe']
    });
    const exit = waitForExit(child);
    const pending = await waitForJson(runtimePath, (run) => run.pendingApproval?.requestId === 'codex:77');
    assert.equal(pending.provider, 'codex');
    assert.equal(pending.providerSessionId, threadId);
    assert.equal(pending.pendingApproval.content, 'npm test');
    await fsp.writeFile(decisionPath, JSON.stringify({
      session: SID,
      requestId: 'codex:77',
      decision: 'accept'
    }));
    await exit;

    const runtime = JSON.parse(await fsp.readFile(runtimePath, 'utf8'));
    const transcript = JSON.parse(await fsp.readFile(transcriptPath, 'utf8'));
    const decision = JSON.parse(await fsp.readFile(observedDecisionPath, 'utf8'));
    assert.equal(runtime.phase, 'done');
    assert.equal(runtime.provider, 'codex');
    assert.equal(runtime.providerSessionId, threadId);
    assert.equal(runtime.resolvedModel, 'gpt-5.6-terra');
    assert.equal(runtime.pendingApproval, undefined);
    assert.equal(decision.decision, 'accept');
    assert.equal(transcript.phase, 'done');
    assert.equal(transcript.items.find((item) => item.kind === 'entry' && item.entry.kind === 'assistant').entry.content, 'Approved and still running after restart.');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('a follow-up queued while a detached turn runs is delivered next in the same session', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ovk-follow-up-'));
  try {
    const bin = path.join(root, 'bin');
    const callsPath = path.join(root, 'claude-calls.json');
    const transcriptPath = path.join(root, 'transcripts', `${SID}.json`);
    const runtimePath = path.join(root, 'transcripts', 'runs', `${SID}.run.json`);
    const jobPath = path.join(root, 'transcripts', 'runs', `${SID}.job.json`);
    const queuePath = path.join(root, 'transcripts', 'runs', `${SID}.queue.json`);
    await fsp.mkdir(bin, { recursive: true });
    // Each CLI invocation writes its input and argv, proving the worker resumes the
    // same session for the queued prompt instead of starting a second conversation.
    await fsp.writeFile(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
let started = false;
process.stdin.on('data', (chunk) => {
  if (started) return;
  started = true;
  const message = JSON.parse(String(chunk).trim().split('\\n')[0]).message.content;
  const callsPath = process.env.OVK_CALLS_FILE;
  const calls = fs.existsSync(callsPath) ? JSON.parse(fs.readFileSync(callsPath, 'utf8')) : [];
  calls.push({ args: process.argv.slice(2), message });
  fs.writeFileSync(callsPath, JSON.stringify(calls));
  const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
  emit({ type: 'system', session_id: '${SID}', model: 'fake-claude' });
  emit({ type: 'assistant', message: { id: 'm' + calls.length, content: [{ type: 'text', text: 'reply ' + calls.length }] } });
  emit({ type: 'result', session_id: '${SID}', is_error: false });
  process.exit(0);
});
`, { mode: 0o755 });
    await fsp.mkdir(path.dirname(jobPath), { recursive: true });
    await fsp.writeFile(jobPath, JSON.stringify({
      version: 1,
      session: SID,
      issuePath: 'Issues/OVK-36.md',
      userText: 'Initial task',
      prompt: 'Initial full prompt',
      effort: 'high',
      model: 'claude-opus-4-6',
      cwd: root,
      hasHistory: false,
      transcriptPath,
      runtimePath,
      queuePath,
      permissionMode: 'bypass'
    }));
    await fsp.writeFile(queuePath, JSON.stringify({
      version: 1,
      session: SID,
      issuePath: 'Issues/OVK-36.md',
      updated: Date.now(),
      messages: [{
        userText: 'Please also add the regression test.',
        prompt: 'Queued full prompt',
        effort: 'medium',
        model: 'claude-sonnet-4-6',
        queuedAt: Date.now()
      }]
    }));

    const worker = path.join(__dirname, '..', '.test-dist', 'agent-worker.cjs');
    const child = spawn(process.execPath, [worker, jobPath], {
      cwd: root,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, OVK_CALLS_FILE: callsPath },
      stdio: ['ignore', 'ignore', 'pipe']
    });
    await waitForExit(child);

    const transcript = JSON.parse(await fsp.readFile(transcriptPath, 'utf8'));
    const calls = JSON.parse(await fsp.readFile(callsPath, 'utf8'));
    assert.deepEqual(transcript.items.filter((item) => item.kind === 'user').map((item) => item.text), [
      'Initial task',
      'Please also add the regression test.'
    ]);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].args.includes('--session-id'));
    assert.ok(calls[1].args.includes('--resume'));
    assert.deepEqual(calls[0].args.slice(calls[0].args.indexOf('--model'), calls[0].args.indexOf('--model') + 2), ['--model', 'claude-opus-4-6']);
    assert.deepEqual(calls[1].args.slice(calls[1].args.indexOf('--model'), calls[1].args.indexOf('--model') + 2), ['--model', 'claude-sonnet-4-6']);
    assert.equal(calls[1].message, 'Queued full prompt');
    await assert.rejects(fsp.access(queuePath), /ENOENT/, 'worker claims and clears the consumed queue file');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('detached worker drains a durable follow-up FIFO in order', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ovk-background-queue-'));
  try {
    const bin = path.join(root, 'bin');
    const transcriptPath = path.join(root, 'transcripts', `${SID}.json`);
    const runtimePath = path.join(root, 'transcripts', 'runs', `${SID}.run.json`);
    const jobPath = path.join(root, 'transcripts', 'runs', `${SID}.job.json`);
    const queuePath = path.join(root, 'transcripts', 'runs', `${SID}.queue.json`);
    await fsp.mkdir(bin, { recursive: true });
    // Each turn starts a fresh CLI process; echoing the actual prompt proves the
    // worker resumed the same session and delivered every queued payload FIFO.
    await fsp.writeFile(path.join(bin, 'claude'), `#!/usr/bin/env node
let started = false;
process.stdin.on('data', (chunk) => {
  if (started) return;
  started = true;
  const request = JSON.parse(String(chunk).trim());
  const text = request.message.content;
  const id = 'm' + Buffer.from(text).toString('hex');
  const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
  emit({ type: 'system', session_id: '${SID}', model: 'fake-claude' });
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id } } });
  emit({ type: 'stream_event', index: 0, event: { type: 'content_block_start', content_block: { type: 'text' } } });
  emit({ type: 'stream_event', index: 0, event: { type: 'content_block_delta', delta: { text: 'reply:' + text } } });
  emit({ type: 'stream_event', index: 0, event: { type: 'content_block_stop' } });
  emit({ type: 'result', session_id: '${SID}', is_error: false, usage: { output_tokens: 1 } });
  process.exit(0);
});
`, { mode: 0o755 });
    await fsp.mkdir(path.dirname(jobPath), { recursive: true });
    await fsp.writeFile(queuePath, JSON.stringify({
      version: 1,
      session: SID,
      issuePath: 'Issues/OVK-36.md',
      messages: [
        { userText: 'Follow-up one', prompt: 'queued prompt one', effort: 'high', queuedAt: 1 },
        { userText: 'Follow-up two', prompt: 'queued prompt two', effort: 'high', queuedAt: 2 }
      ],
      updated: 2
    }));
    await fsp.writeFile(jobPath, JSON.stringify({
      version: 1,
      session: SID,
      issuePath: 'Issues/OVK-36.md',
      userText: 'Initial message',
      prompt: 'initial prompt',
      effort: 'high',
      cwd: root,
      hasHistory: false,
      transcriptPath,
      runtimePath,
      queuePath,
      permissionMode: 'bypass'
    }));

    const worker = path.join(__dirname, '..', '.test-dist', 'agent-worker.cjs');
    const child = spawn(process.execPath, [worker, jobPath], {
      cwd: root,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdio: ['ignore', 'ignore', 'pipe']
    });
    await waitForExit(child);

    const transcript = JSON.parse(await fsp.readFile(transcriptPath, 'utf8'));
    const runtime = JSON.parse(await fsp.readFile(runtimePath, 'utf8'));
    assert.deepEqual(transcript.items.filter((item) => item.kind === 'user').map((item) => item.text), [
      'Initial message', 'Follow-up one', 'Follow-up two'
    ]);
    assert.deepEqual(transcript.items
      .filter((item) => item.kind === 'entry' && item.entry.kind === 'assistant')
      .map((item) => item.entry.content), [
        'reply:initial prompt', 'reply:queued prompt one', 'reply:queued prompt two'
      ]);
    assert.equal(runtime.phase, 'done');
    await assert.rejects(fsp.access(queuePath), /ENOENT/, 'the claimed FIFO is removed after delivery');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

// The exact bug OVK-23 reports: a restarted Obsidian is a *fresh reader* attaching to
// a worker that is still mid-turn. It must see the in-progress transcript stream, not
// a frozen/blank chat, and then the completed transcript once the worker finishes.
test('a fresh reader attaching to a still-running worker sees live progress, then completion', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ovk-reconnect-'));
  try {
    const bin = path.join(root, 'bin');
    const transcriptPath = path.join(root, 'transcripts', `${SID}.json`);
    const runtimePath = path.join(root, 'transcripts', 'runs', `${SID}.run.json`);
    const jobPath = path.join(root, 'transcripts', 'runs', `${SID}.job.json`);
    const queuePath = path.join(root, 'transcripts', 'runs', `${SID}.queue.json`);
    await fsp.mkdir(bin, { recursive: true });
    // Streams a first chunk, then pauses so the reader can observe the in-progress
    // window, then finishes — modelling a long turn that outlives the app restart.
    await fsp.writeFile(path.join(bin, 'claude'), `#!/usr/bin/env node
let started = false;
process.stdin.on('data', () => {
  if (started) return;
  started = true;
  const sid = '${SID}';
  const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
  emit({ type: 'system', session_id: sid, model: 'fake-claude' });
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
  emit({ type: 'stream_event', index: 0, event: { type: 'content_block_start', content_block: { type: 'text' } } });
  emit({ type: 'stream_event', index: 0, event: { type: 'content_block_delta', delta: { text: 'First chunk ' } } });
  setTimeout(() => {
    emit({ type: 'stream_event', index: 0, event: { type: 'content_block_delta', delta: { text: 'second chunk.' } } });
    emit({ type: 'stream_event', index: 0, event: { type: 'content_block_stop' } });
    emit({ type: 'result', session_id: sid, is_error: false, usage: { output_tokens: 9 } });
    process.exit(0);
  }, 200);
});
`, { mode: 0o755 });
    await fsp.mkdir(path.dirname(jobPath), { recursive: true });
    await fsp.writeFile(jobPath, JSON.stringify({
      version: 1, session: SID, issuePath: 'Issues/OVK-23.md',
      userText: 'Keep streaming after I reopen the app', prompt: 'Do the task.',
      effort: 'high', cwd: root, hasHistory: false, transcriptPath, runtimePath, queuePath, permissionMode: 'bypass'
    }));

    const worker = path.join(__dirname, '..', '.test-dist', 'agent-worker.cjs');
    const child = spawn(process.execPath, [worker, jobPath], {
      cwd: root, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdio: ['ignore', 'ignore', 'pipe']
    });
    // Attach the exit-wait *before* polling: the worker exits the instant it finishes,
    // and a 'close' listener added afterwards would miss that event and hang the test.
    const exit = waitForExit(child);

    // Poll the on-disk transcript exactly like the reopened panel does — a reader with
    // no in-memory bridge, discovering the turn purely from the worker's atomic writes.
    const readJson = async (file) => {
      try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return null; }
    };
    const assistantText = (model) => model?.items?.find((i) => i.kind === 'entry' && i.entry.kind === 'assistant')?.entry.content ?? '';
    let sawRunningPartial = false;
    for (let i = 0; i < 400; i += 1) {
      const [run, model] = await Promise.all([readJson(runtimePath), readJson(transcriptPath)]);
      if (run?.phase === 'running' && assistantText(model).startsWith('First chunk') && model.phase !== 'done') {
        sawRunningPartial = true;
      }
      if (run?.phase === 'done') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await exit;

    assert.equal(sawRunningPartial, true, 'a reopened panel could render the in-progress transcript while the worker streamed');
    const finalTranscript = await readJson(transcriptPath);
    const finalRun = await readJson(runtimePath);
    assert.equal(finalRun.phase, 'done');
    assert.equal(finalTranscript.phase, 'done');
    assert.equal(assistantText(finalTranscript), 'First chunk second chunk.');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
