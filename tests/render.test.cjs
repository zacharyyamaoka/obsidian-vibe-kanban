const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../.test-dist/core.cjs');

test('priorityLabel maps known priorities and defaults to "No priority"', () => {
  assert.equal(core.priorityLabel('urgent'), 'Urgent');
  assert.equal(core.priorityLabel('high'), 'High');
  assert.equal(core.priorityLabel('medium'), 'Medium');
  assert.equal(core.priorityLabel('low'), 'Low');
  assert.equal(core.priorityLabel('none'), 'No priority');
  assert.equal(core.priorityLabel(''), 'No priority');
  assert.equal(core.priorityLabel('bogus'), 'No priority');
});

test('isAiChatLink recognises (CHAT) transcripts by name', () => {
  assert.equal(core.isAiChatLink({ basename: '2026-07-17 — 019f70a1 (CHAT)', path: 'Sources/x.md' }), true);
  assert.equal(core.isAiChatLink({ basename: 'Session (chat)', path: 'anywhere.md' }), true);
});

test('isAiChatLink recognises notes under a Chats folder', () => {
  assert.equal(core.isAiChatLink({ basename: '019f70a1', path: 'Sources/Chats/Codex/019f70a1.md' }), true);
  assert.equal(core.isAiChatLink({ basename: 'note', path: 'Chats/note.md' }), true);
});

test('isAiChatLink ignores ordinary context notes and projects', () => {
  assert.equal(core.isAiChatLink({ basename: 'PROJECT - Obsidian Vibe Kanban', path: 'Projects/PROJECT - Obsidian Vibe Kanban.md' }), false);
  assert.equal(core.isAiChatLink({ basename: 'DP - A GUI, IDE for Robotics', path: 'Sources/Notes/DP - A GUI, IDE for Robotics.md' }), false);
  // "Chats" as a substring of a filename, not a folder, must not match.
  assert.equal(core.isAiChatLink({ basename: 'Group Chats brainstorm', path: 'Notes/Group Chats brainstorm.md' }), false);
});
