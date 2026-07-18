const test = require('node:test');
const assert = require('node:assert/strict');
const {
  newAgentSession,
  readAgentSessions,
  replaceAgentSession,
  sessionTitle,
  visibleAgentSessions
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
