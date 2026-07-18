const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../.test-dist/core.cjs');

test('parses an embedded current-note board with inherited filters', () => {
  assert.deepEqual(core.parseBoardFilter('scope: current\ntags: robotics, ui\nworkspace: /repo\npriority: high'), {
    scope: 'current', tags: ['robotics', 'ui'], workspace: '/repo', priority: 'high'
  });
});

test('matches wiki-link contexts and ordinary body links to the hosting note', () => {
  const issue = {
    id: 'OVK-1', basename: 'Task', excerpt: '', tags: [], workspace: '', priority: 'none', status: 'todo',
    contexts: ['[[DP - A GUI, IDE for Robotics]]'], links: [], order: 1000, path: 'Issues/Task.md', agent: 'claude-code', model: 'default', effort: 'high', parent: '', related: [], created: '', modified: ''
  };
  assert.equal(core.filterIssues([issue], { scope: 'current' }, 'Sources/Notes/DP - A GUI, IDE for Robotics.md').length, 1);
});

test('filters active view and preserves Vibe Kanban status ordering', () => {
  const make = (status, order) => ({
    id: status, basename: status, excerpt: '', tags: [], workspace: '', priority: 'none', status,
    contexts: [], links: [], order, path: `${status}.md`, agent: 'claude-code', model: 'default', effort: 'high', parent: '', related: [], created: '', modified: ''
  });
  const issues = [make('backlog', 1), make('todo', 2), make('done', 3)];
  assert.deepEqual(core.filterIssues(issues, { scope: 'all' }).map((item) => item.status), ['todo', 'done']);
  assert.deepEqual(core.columnsFor({ scope: 'all' }, 'active'), ['todo', 'in-progress', 'review', 'done']);
});

test('strips YAML and Markdown syntax for compact card previews', () => {
  assert.equal(core.firstNonEmptyLine('---\nstatus: todo\n---\n# Ship it\n\nMore text'), 'Ship it');
});

test('slugify makes git-safe branch fragments', () => {
  assert.equal(core.slugify('New Agent session workflow!'), 'new-agent-session-workflow');
  assert.equal(core.slugify('OVK-7'), 'ovk-7');
  assert.equal(core.slugify('  --Weird__Name--  '), 'weird-name');
});

test('defaultBranchName combines id + title', () => {
  assert.equal(core.defaultBranchName({ id: 'OVK-7', basename: 'New Agent session workflow with new kanban card' }),
    'ovk-7-new-agent-session-workflow-with-new-kanban-card');
  assert.equal(core.defaultBranchName({ id: '', basename: '' }), 'work');
});

test('stripFrontmatter removes the YAML block and keeps the body', () => {
  assert.equal(core.stripFrontmatter('---\nvibe-kanban: issue\nvibe-id: "OVK-7"\n---\n\nOk how do I run this?'),
    'Ok how do I run this?');
  assert.equal(core.stripFrontmatter('No frontmatter here'), 'No frontmatter here');
});

test('buildIssuePrompt injects the new-branch instruction only when a branch is set', () => {
  const base = {
    id: 'OVK-7', basename: 'Task', excerpt: 'Do the thing', description: '', tags: [], workspace: '/repo',
    priority: 'none', status: 'todo', contexts: [], links: [], order: 1000, path: 'Issues/Task.md',
    agent: 'claude-code', model: 'default', effort: 'high', session: '', branch: '', parent: '', related: [],
    preview: null, created: '', modified: ''
  };
  const noBranch = core.buildIssuePrompt(base);
  assert.ok(!noBranch.includes('new git branch'));
  assert.ok(noBranch.includes('Git branch: current branch'));
  const withBranch = core.buildIssuePrompt({ ...base, branch: 'ovk-7-task' });
  assert.ok(withBranch.includes('create and switch to git branch `ovk-7-task`'));
  assert.ok(withBranch.includes('Git branch: ovk-7-task'));
});

// ── Hidden agent-context pointer ─────────────────────────────────────────────

test('hiddenAgentContext is a %% comment naming the marker, path, and wikilink', () => {
  const block = core.hiddenAgentContext('Projects/Obsidian Vibe Kanban/Kanban Agent Context.md');
  assert.ok(block.startsWith('%%'));
  assert.ok(block.trimEnd().endsWith('%%'));
  assert.ok(block.includes(core.AGENT_CONTEXT_MARKER));
  assert.ok(block.includes('Projects/Obsidian Vibe Kanban/Kanban Agent Context.md'));
  assert.ok(block.includes('[[Kanban Agent Context]]'));
  assert.ok(block.includes('vibe-status: in-progress'));
  assert.ok(block.includes('vibe-status: review'));
});

test('agentContextLink drops folders and the .md extension', () => {
  assert.equal(core.agentContextLink('Projects/OVK/Kanban Agent Context.md'), 'Kanban Agent Context');
  assert.equal(core.agentContextLink('Context'), 'Context');
});

test('hasAgentContext detects the marker in a note', () => {
  assert.equal(core.hasAgentContext('nothing here'), false);
  assert.equal(core.hasAgentContext(core.hiddenAgentContext('X.md')), true);
});

test('agentContextCommentRange spans exactly the injected %%…%% pointer', () => {
  const note = core.insertAgentContextIntoNote('---\nvibe-kanban: issue\n---\n\nReal body\n', 'X.md');
  const range = core.agentContextCommentRange(note);
  assert.ok(range, 'a note with the pointer should yield a range');
  // The range starts at the opening %% and ends just past the closing %%.
  assert.equal(note.slice(range.from, range.from + 2), '%%');
  assert.equal(note.slice(range.to - 2, range.to), '%%');
  assert.ok(note.slice(range.from, range.to).includes(core.AGENT_CONTEXT_MARKER));
  // The human's real body sits outside the hidden range.
  assert.ok(note.indexOf('Real body') >= range.to);
});

test('agentContextCommentRange ignores an unrelated %% comment and returns null when absent', () => {
  assert.equal(core.agentContextCommentRange('no comments here'), null);
  // A plain user comment without the marker is not the pointer.
  assert.equal(core.agentContextCommentRange('%% just a note to self %%\n\nBody'), null);
  // With both, it targets only the marked block.
  const mixed = '%% my own note %%\n\n' + core.hiddenAgentContext('X.md') + '\n\nBody';
  const range = core.agentContextCommentRange(mixed);
  assert.ok(range && mixed.slice(range.from, range.to).includes(core.AGENT_CONTEXT_MARKER));
  assert.ok(!mixed.slice(range.from, range.to).includes('my own note'));
});

test('splitFrontmatter separates a leading YAML block from the body', () => {
  const note = '---\nvibe-kanban: issue\n---\n\nBody line';
  assert.deepEqual(core.splitFrontmatter(note), { frontmatter: '---\nvibe-kanban: issue\n---\n', body: '\nBody line' });
  assert.deepEqual(core.splitFrontmatter('Just a body'), { frontmatter: '', body: 'Just a body' });
});

test('insertAgentContextIntoNote injects below frontmatter, keeps the body, and is idempotent', () => {
  const ctx = 'Projects/Obsidian Vibe Kanban/Kanban Agent Context.md';
  const note = '---\nvibe-kanban: issue\nvibe-id: "OVK-7"\n---\n\nDescribe the outcome here.\n';
  const once = core.insertAgentContextIntoNote(note, ctx);
  // frontmatter preserved and still first
  assert.ok(once.startsWith('---\nvibe-kanban: issue\nvibe-id: "OVK-7"\n---\n'));
  // pointer sits above the original body
  assert.ok(once.includes(core.AGENT_CONTEXT_MARKER));
  assert.ok(once.indexOf('%%') < once.indexOf('Describe the outcome here.'));
  assert.ok(once.includes('Describe the outcome here.'));
  // running again changes nothing
  assert.equal(core.insertAgentContextIntoNote(once, ctx), once);
});

test('insertAgentContextIntoNote handles a note with no frontmatter or empty body', () => {
  const ctx = 'X.md';
  const noFm = core.insertAgentContextIntoNote('Bare body', ctx);
  assert.ok(noFm.startsWith('%%'));
  assert.ok(noFm.includes('Bare body'));
  const empty = core.insertAgentContextIntoNote('---\nvibe-kanban: issue\n---\n', ctx);
  assert.ok(empty.startsWith('---\nvibe-kanban: issue\n---\n'));
  assert.ok(empty.includes(core.AGENT_CONTEXT_MARKER));
});

test('firstNonEmptyLine skips the whole hidden comment block, not just its %% lines', () => {
  const note = '---\nvibe-kanban: issue\n---\n' + core.hiddenAgentContext('X.md') + '\n\nReal first line';
  assert.equal(core.firstNonEmptyLine(note), 'Real first line');
});

test('defaultAgentContextBody spells out the status protocol and AI Response format', () => {
  const body = core.defaultAgentContextBody();
  assert.ok(body.includes('vibe-status: in-progress'));
  assert.ok(body.includes('vibe-status: review'));
  assert.ok(body.includes('AI Response'));
  assert.ok(body.includes('vibe-description'));
  assert.ok(body.includes('vibe-preview'));
});
