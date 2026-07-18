const test = require('node:test');
const assert = require('node:assert/strict');
const {
  newAgentSession,
  readAgentSessions,
  replaceAgentSession,
  sessionTitle,
  visibleAgentSessions,
  hasRunningAgentSession,
  isTerminalAgentSessionPhase,
  shouldMoveIssueToReview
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
