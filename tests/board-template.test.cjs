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

test('inlineBoardInsertion prepends an H1 heading when one is given, so the board is visible in the outline', () => {
  const embed = '![[Kanban cards.base#Linked to this note]]';
  // Heading on: an H1 sits above the embed, separated by a blank line.
  assert.equal(
    boardTemplate.inlineBoardInsertion('Kanban cards.base', 'Vibe Kanban'),
    `# Vibe Kanban\n\n${embed}`
  );
  // Heading text is trimmed.
  assert.equal(
    boardTemplate.inlineBoardInsertion('Kanban cards.base', '  Sprint board  '),
    `# Sprint board\n\n${embed}`
  );
  // Heading off (null) or blank/whitespace → the embed alone, unchanged.
  assert.equal(boardTemplate.inlineBoardInsertion('Kanban cards.base', null), embed);
  assert.equal(boardTemplate.inlineBoardInsertion('Kanban cards.base', ''), embed);
  assert.equal(boardTemplate.inlineBoardInsertion('Kanban cards.base', '   '), embed);
});

test('reads a new card folder out of a Base file in both quote styles, and nulls out link-only scopes', () => {
  // Obsidian writes the folder filter YAML-escaped; the plain form also occurs.
  const escaped = '  and:\n    - "file.inFolder(\\"Projects/Obsidian Vibe Kanban/Kanban cards\\")"\n';
  const plain = "  and:\n    - file.inFolder(\"Projects/Obsidian Vibe Kanban/Issues\")\n";
  const single = "    - file.inFolder('Projects/Launch/Kanban cards')\n";
  assert.equal(boardTemplate.folderFromInFolderFilter(escaped), 'Projects/Obsidian Vibe Kanban/Kanban cards');
  assert.equal(boardTemplate.folderFromInFolderFilter(plain), 'Projects/Obsidian Vibe Kanban/Issues');
  assert.equal(boardTemplate.folderFromInFolderFilter(single), 'Projects/Launch/Kanban cards');
  // A Base scoped only by links (e.g. the embedded "Linked to this note" view) has no folder.
  assert.equal(boardTemplate.folderFromInFolderFilter('  and:\n    - file.hasLink(this.file)\n'), null);
  // The round-trip: whatever renderVibeKanbanBase writes must be readable back.
  const rendered = boardTemplate.renderVibeKanbanBase({ issueFolder: 'Projects/Launch/Kanban cards' });
  assert.equal(boardTemplate.folderFromInFolderFilter(rendered), 'Projects/Launch/Kanban cards');
});
