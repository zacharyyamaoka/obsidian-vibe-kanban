const test = require('node:test');
const assert = require('node:assert/strict');
const {
  newAgentSession,
  readAgentSessions,
  replaceAgentSession,
  renameAgentSession,
  setAgentSessionArchived,
  deleteAgentSession,
  selectedAgentSessionId,
  agentSessionRestartDisposition,
  reconcileAgentSessionAfterRestart,
  sessionTitle,
  visibleAgentSessions,
  hasRunningAgentSession,
  isTerminalAgentSessionPhase,
  shouldMoveIssueToReview,
  runningSince,
  formatElapsed
} = require('../.test-dist/session-registry.cjs');

const id = '11111111-2222-4333-8444-555555555555';
const defaults = { session: id, agent: 'claude-code', model: 'default', effort: 'high' };

test('legacy single vibe-session becomes one resumable Main tab', () => {
  const sessions = readAgentSessions(undefined, defaults);
  assert.deepEqual(sessions, [{
    id,
    title: 'Main',
    agent: 'claude-code',
    model: 'default',
    effort: 'high',
    started: true,
    phase: 'idle',
    created: '',
    updated: ''
  }]);
});

test('new sessions start unstarted and preserve title/configuration', () => {
  const session = newAgentSession({ id, agent: 'codex', model: 'gpt-5.6-sol', effort: 'ultra', now: '2026-07-17T23:00:00.000Z', title: '  Explore the UI split  ' });
  assert.equal(session.title, 'Explore the UI split');
  assert.equal(session.started, false);
  assert.equal(session.phase, 'idle');
  assert.equal(session.agent, 'codex');
});

test('registry rejects malformed rows, retains archived history, and patches immutably', () => {
  const sessions = readAgentSessions([
    { id, title: 'First', agent: 'claude-code', model: 'default', effort: 'high', started: true, phase: 'done' },
    { id: 'not-a-session', title: 'Ignore me' },
    { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', title: 'Old', archived: true, agent: 'manual', effort: 'max' }
  ], defaults);
  assert.equal(sessions.length, 2);
  assert.equal(visibleAgentSessions(sessions).length, 1);
  const patched = replaceAgentSession(sessions, id, { phase: 'running', title: sessionTitle('A fresh task title') });
  assert.equal(patched[0].phase, 'running');
  assert.equal(patched[0].title, 'A fresh task title');
  assert.equal(sessions[0].phase, 'done');
});

test('registry preserves provider-native runner metadata separately from transcript identity', () => {
  const threadId = '019f72de-0b94-7842-849d-c61547cb9b52';
  const sessions = readAgentSessions([{
    id,
    title: 'Codex work',
    agent: 'codex',
    model: 'default',
    effort: 'high',
    started: true,
    phase: 'done',
    runner: {
      owner: 'foreground',
      providerSessionId: threadId,
      resolvedModel: 'gpt-5.6-terra',
      updated: '2026-07-18T08:00:00.000Z',
      resumed: true
    }
  }], defaults);
  assert.equal(sessions[0].id, id, 'card/transcript UUID remains stable');
  assert.equal(sessions[0].runner.providerSessionId, threadId);
  assert.equal(sessions[0].runner.resolvedModel, 'gpt-5.6-terra');
  assert.equal(sessions[0].runner.owner, 'foreground');
  assert.equal(sessions[0].runner.resumed, true);
});

test('rename/archive/delete primitives are safe metadata operations with selection fallback', () => {
  const secondId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const first = { ...newAgentSession({ id, agent: 'claude-code', model: 'default', effort: 'high', now: 'old' }), phase: 'done' };
  const running = { ...newAgentSession({ id: secondId, agent: 'codex', model: 'default', effort: 'high', now: 'old' }), phase: 'running' };

  const renamed = renameAgentSession([first, running], id, '  Review the diff  ', 'new');
  assert.equal(renamed[0].title, 'Review the diff');
  assert.equal(renamed[0].updated, 'new');
  assert.equal(renameAgentSession(renamed, id, '   ', 'later'), renamed, 'blank rename keeps the current title');

  const archived = setAgentSessionArchived(renamed, id, true, 'archive-time');
  assert.equal(archived[0].archived, true);
  assert.equal(setAgentSessionArchived(archived, secondId, true, 'nope'), archived, 'a live runner cannot be hidden');
  assert.equal(selectedAgentSessionId(archived, id), secondId, 'selection falls back to a visible tab');

  assert.equal(deleteAgentSession(archived, secondId), archived, 'a live session cannot be deleted');
  const deleted = deleteAgentSession(archived, id);
  assert.deepEqual(deleted.map((session) => session.id), [secondId]);
  assert.equal(selectedAgentSessionId(deleted, id), secondId);
});

test('restart reconciliation reattaches detached work but stops foreground ownership honestly', () => {
  const now = '2026-07-18T08:30:00.000Z';
  const base = { ...newAgentSession({ id, agent: 'codex', model: 'default', effort: 'high', now: 'old' }), started: true, phase: 'running' };
  const foreground = { ...base, runner: { owner: 'foreground', providerSessionId: 'thread-7', updated: 'old' } };
  assert.equal(agentSessionRestartDisposition(foreground), 'stop-foreground');
  const stopped = reconcileAgentSessionAfterRestart(foreground, null, now);
  assert.equal(stopped.phase, 'stopped');
  assert.equal(stopped.runner.providerSessionId, 'thread-7', 'future Codex turns may still resume the saved thread');

  const detached = { ...base, agent: 'claude-code', runner: { owner: 'detached', providerSessionId: id, updated: 'old' } };
  assert.equal(agentSessionRestartDisposition(detached, { phase: 'running', pid: 42 }), 'reattach');
  const reattached = reconcileAgentSessionAfterRestart(detached, { phase: 'running', pid: 42, resolvedModel: 'claude-opus-4-6', updated: now }, now);
  assert.equal(reattached.phase, 'running');
  assert.equal(reattached.runner.pid, 42);
  assert.equal(reattached.runner.resolvedModel, 'claude-opus-4-6');

  assert.equal(agentSessionRestartDisposition(detached, { phase: 'done' }), 'settle');
  assert.equal(reconcileAgentSessionAfterRestart(detached, { phase: 'done', updated: now }, now).phase, 'done');
  assert.equal(agentSessionRestartDisposition(detached, null), 'missing-detached');
  assert.equal(reconcileAgentSessionAfterRestart(detached, null, now), detached, 'missing runtime evidence is not guessed');
  assert.equal(agentSessionRestartDisposition({ ...base, runner: undefined }), 'inspect-legacy');
});

test('only a durable running session makes a card visibly active', () => {
  const completed = newAgentSession({ id, agent: 'claude-code', model: 'default', effort: 'high', now: 'now' });
  completed.phase = 'done';
  const live = newAgentSession({
    id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    agent: 'claude-code',
    model: 'default',
    effort: 'high',
    now: 'now'
  });
  live.phase = 'running';
  assert.equal(hasRunningAgentSession([completed]), false);
  assert.equal(hasRunningAgentSession([completed, live]), true);
  assert.equal(hasRunningAgentSession([{ ...live, archived: true }]), false);
});

test('a terminal final turn moves active work to review but never hides another live turn', () => {
  const finished = newAgentSession({ id, agent: 'claude-code', model: 'default', effort: 'high', now: 'now' });
  finished.phase = 'done';
  const live = newAgentSession({
    id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    agent: 'claude-code',
    model: 'default',
    effort: 'high',
    now: 'now'
  });
  live.phase = 'running';
  assert.equal(isTerminalAgentSessionPhase('done'), true);
  assert.equal(isTerminalAgentSessionPhase('error'), true);
  assert.equal(isTerminalAgentSessionPhase('stopped'), true);
  assert.equal(isTerminalAgentSessionPhase('running'), false);
  assert.equal(shouldMoveIssueToReview('in-progress', 'done', [finished]), true);
  assert.equal(shouldMoveIssueToReview('todo', 'error', [finished]), true);
  assert.equal(shouldMoveIssueToReview('in-progress', 'done', [finished, live]), false);
  assert.equal(shouldMoveIssueToReview('review', 'done', [finished]), false);
  assert.equal(shouldMoveIssueToReview('done', 'done', [finished]), false);
});

test('runningSince anchors on the live session, ignoring finished/archived turns', () => {
  const startedAt = '2026-07-18T01:51:36.617Z';
  const live = { ...newAgentSession({ id, agent: 'claude-code', model: 'default', effort: 'high', now: startedAt }), phase: 'running', updated: startedAt };
  const finished = { ...newAgentSession({ id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', agent: 'claude-code', model: 'default', effort: 'high', now: '2026-07-18T00:00:00.000Z' }), phase: 'done', updated: '2026-07-18T00:10:00.000Z' };
  // Only the running record counts, and its `updated` (turn start) is the anchor.
  assert.equal(runningSince([finished, live]), Date.parse(startedAt));
  assert.equal(runningSince([finished]), null);
  assert.equal(runningSince([{ ...live, archived: true }]), null);
  // Falls back to `created`, then to null when neither timestamp parses.
  assert.equal(runningSince([{ ...live, updated: '' }]), Date.parse(startedAt));
  assert.equal(runningSince([{ ...live, updated: '', created: '' }]), null);
});

test('formatElapsed reads like Claude Code, padding only the larger unit', () => {
  assert.equal(formatElapsed(0), '0s');
  assert.equal(formatElapsed(9_000), '9s');
  assert.equal(formatElapsed(59_000), '59s');
  assert.equal(formatElapsed(60_000), '1m 00s');
  assert.equal(formatElapsed(11 * 60_000 + 27_000), '11m 27s');
  assert.equal(formatElapsed(30 * 60_000), '30m 00s');
  assert.equal(formatElapsed(3_600_000), '1h 00m');
  assert.equal(formatElapsed(64 * 60_000), '1h 04m');
  // Clock skew / bad input never throws or shows a negative time.
  assert.equal(formatElapsed(-5_000), '0s');
  assert.equal(formatElapsed(Number.NaN), '0s');
});
