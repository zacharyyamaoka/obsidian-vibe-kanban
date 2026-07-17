const test = require('node:test');
const assert = require('node:assert/strict');
const boardTemplate = require('../.test-dist/board-template.cjs');

test('renders a portable Base whose embedded view is dynamically scoped to its host note', () => {
  const base = boardTemplate.renderVibeKanbanBase({
    issueFolder: 'Projects/Launch/Kanban cards',
    contextFile: 'Projects/Launch/PROJECT - Launch.md'
  });

  assert.match(base, /note\["vibe-kanban"\] == "issue"/);
  assert.ok(base.includes('file.inFolder(\\"Projects/Launch/Kanban cards\\")'));
  assert.match(base, /name: Linked to this note[\s\S]*file\.hasLink\(this\.file\)/);
  assert.match(base, /newCardContext: this\.file\.path/);
  assert.match(base, /contextFile: "Projects\/Launch\/PROJECT - Launch\.md"/);
  assert.equal((base.match(/contextFile:/g) ?? []).length, 1);
});

test('creates clean companion paths and embed syntax without leaking markdown extensions', () => {
  assert.equal(boardTemplate.safeBoardName('  Launch: board.base  '), 'Launch board');
  assert.equal(boardTemplate.parentFolder('Projects/Launch/PROJECT.md'), 'Projects/Launch');
  assert.equal(boardTemplate.joinVaultPath('Projects/Launch/', '/Kanban cards'), 'Projects/Launch/Kanban cards');
  assert.equal(boardTemplate.inlineBoardEmbed('Kanban cards.base'), '![[Kanban cards.base#Linked to this note]]');
});
