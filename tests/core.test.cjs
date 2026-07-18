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

// ── Agent-context pointer (hidden frontmatter property) ──────────────────────

// How a pre-migration card carried the pointer: a %%…%% comment at the TOP OF THE BODY.
const legacyBody = (path) =>
  `%%\n🤖 AI agent working protocol (${core.AGENT_CONTEXT_MARKER}).\nRead ${path} [[${core.agentContextLink(path)}]]\n%%`;

test('agentContextProperty is a single-line %% comment naming the marker, path, and wikilink', () => {
  const value = core.agentContextProperty('Projects/Obsidian Vibe Kanban/Kanban Agent Context.md');
  assert.ok(value.startsWith('%%'));
  assert.ok(value.trimEnd().endsWith('%%'));
  assert.ok(!value.includes('\n'), 'the property value must be a single YAML-scalar line');
  assert.ok(value.includes(core.AGENT_CONTEXT_MARKER));
  assert.ok(value.includes('Projects/Obsidian Vibe Kanban/Kanban Agent Context.md'));
  assert.ok(value.includes('[[Kanban Agent Context]]'));
  assert.ok(value.includes('vibe-status: in-progress'));
  assert.ok(value.includes('vibe-status: review'));
});

test('agentContextPropertyLine is a valid `vibe-agent-context: "…"` frontmatter line', () => {
  assert.equal(core.AGENT_CONTEXT_PROPERTY, 'vibe-agent-context');
  const prefix = core.AGENT_CONTEXT_PROPERTY + ': ';
  const line = core.agentContextPropertyLine('X.md');
  assert.ok(line.startsWith(prefix));
  // The value is JSON-quoted, which is valid double-quoted YAML — round-trips via JSON.parse.
  assert.equal(JSON.parse(line.slice(prefix.length)), core.agentContextProperty('X.md'));
});

test('agentContextLink drops folders and the .md extension', () => {
  assert.equal(core.agentContextLink('Projects/OVK/Kanban Agent Context.md'), 'Kanban Agent Context');
  assert.equal(core.agentContextLink('Context'), 'Context');
});

test('hasAgentContext detects the marker in a note', () => {
  assert.equal(core.hasAgentContext('nothing here'), false);
  assert.equal(core.hasAgentContext(core.agentContextProperty('X.md')), true);
});

test('splitFrontmatter separates a leading YAML block from the body', () => {
  const note = '---\nvibe-kanban: issue\n---\n\nBody line';
  assert.deepEqual(core.splitFrontmatter(note), { frontmatter: '---\nvibe-kanban: issue\n---\n', body: '\nBody line' });
  assert.deepEqual(core.splitFrontmatter('Just a body'), { frontmatter: '', body: 'Just a body' });
});

test('setAgentContextProperty adds the property inside frontmatter, keeps the body, and is idempotent', () => {
  const ctx = 'Projects/Obsidian Vibe Kanban/Kanban Agent Context.md';
  const note = '---\nvibe-kanban: issue\nvibe-id: "OVK-7"\n---\n\nDescribe the outcome here.\n';
  const once = core.setAgentContextProperty(note, ctx);
  const fm = core.splitFrontmatter(once);
  // pointer lands in the frontmatter (before the closing ---), NOT the body
  assert.ok(fm.frontmatter.includes(core.AGENT_CONTEXT_MARKER), 'pointer must live in the frontmatter');
  assert.ok(fm.frontmatter.includes(core.AGENT_CONTEXT_PROPERTY + ':'));
  assert.ok(!fm.body.includes(core.AGENT_CONTEXT_MARKER), 'pointer must not be in the body');
  // original frontmatter keys and the human body are preserved
  assert.ok(once.startsWith('---\nvibe-kanban: issue\nvibe-id: "OVK-7"\n'));
  assert.ok(once.includes('Describe the outcome here.'));
  // no body comment left for the editor to hide
  assert.equal(core.agentContextCommentRange(once), null);
  // running again changes nothing
  assert.equal(core.setAgentContextProperty(once, ctx), once);
});

test('setAgentContextProperty migrates a legacy body %%…%% comment into the property', () => {
  const ctx = 'X.md';
  const note = '---\nvibe-kanban: issue\n---\n' + legacyBody(ctx) + '\n\nReal body\n';
  assert.ok(core.agentContextCommentRange(note), 'fixture should start with a legacy body comment');
  const migrated = core.setAgentContextProperty(note, ctx);
  const fm = core.splitFrontmatter(migrated);
  // pointer moved into the frontmatter…
  assert.ok(fm.frontmatter.includes(core.AGENT_CONTEXT_MARKER));
  // …and out of the body (no comment left)
  assert.equal(core.agentContextCommentRange(migrated), null);
  assert.ok(!fm.body.includes('%%'));
  assert.ok(fm.body.includes('Real body'));
  // idempotent after migration
  assert.equal(core.setAgentContextProperty(migrated, ctx), migrated);
});

test('setAgentContextProperty handles a note with no frontmatter or an empty body', () => {
  const ctx = 'X.md';
  const noFm = core.setAgentContextProperty('Bare body', ctx);
  assert.ok(noFm.startsWith('---\n'));
  assert.ok(core.splitFrontmatter(noFm).frontmatter.includes(core.AGENT_CONTEXT_MARKER));
  assert.ok(noFm.includes('Bare body'));
  const empty = core.setAgentContextProperty('---\nvibe-kanban: issue\n---\n', ctx);
  assert.ok(empty.startsWith('---\nvibe-kanban: issue\n'));
  assert.ok(core.splitFrontmatter(empty).frontmatter.includes(core.AGENT_CONTEXT_MARKER));
});

test('stripLegacyAgentContextComment removes only a marked body comment', () => {
  const note = '---\nvibe-kanban: issue\n---\n' + legacyBody('X.md') + '\n\nReal body';
  const stripped = core.stripLegacyAgentContextComment(note);
  assert.ok(!stripped.includes('%%'));
  assert.ok(stripped.startsWith('---\nvibe-kanban: issue\n---\n'));
  assert.ok(stripped.includes('Real body'));
  // a plain user comment without the marker is left untouched
  const userComment = '---\nvibe-kanban: issue\n---\n%% my own note %%\n\nBody';
  assert.equal(core.stripLegacyAgentContextComment(userComment), userComment);
});

test('agentContextCommentRange finds a legacy body comment but ignores the frontmatter property', () => {
  // null when absent / for an unrelated comment
  assert.equal(core.agentContextCommentRange('no comments here'), null);
  assert.equal(core.agentContextCommentRange('%% just a note to self %%\n\nBody'), null);
  // the new frontmatter property is NOT a body comment, so it is ignored (its value has %%)
  const withProperty = core.setAgentContextProperty('---\nvibe-kanban: issue\n---\n\nBody\n', 'X.md');
  assert.equal(core.agentContextCommentRange(withProperty), null);
  // a legacy body comment IS found, spanning exactly the %%…%% block
  const legacy = '---\nvibe-kanban: issue\n---\n' + legacyBody('X.md') + '\n\nReal body';
  const range = core.agentContextCommentRange(legacy);
  assert.ok(range);
  assert.equal(legacy.slice(range.from, range.from + 2), '%%');
  assert.equal(legacy.slice(range.to - 2, range.to), '%%');
  assert.ok(legacy.slice(range.from, range.to).includes(core.AGENT_CONTEXT_MARKER));
  assert.ok(legacy.indexOf('Real body') >= range.to);
});

test('firstNonEmptyLine ignores the hidden pointer (property or legacy comment)', () => {
  // property form: the pointer sits in frontmatter, which firstNonEmptyLine strips
  const withProperty = core.setAgentContextProperty('---\nvibe-kanban: issue\n---\n\nReal first line', 'X.md');
  assert.equal(core.firstNonEmptyLine(withProperty), 'Real first line');
  // legacy comment form: stripComments removes the whole %%…%% block
  const legacy = '---\nvibe-kanban: issue\n---\n' + legacyBody('X.md') + '\n\nReal first line';
  assert.equal(core.firstNonEmptyLine(legacy), 'Real first line');
});

test('defaultAgentContextBody spells out the status protocol and AI Response format', () => {
  const body = core.defaultAgentContextBody();
  assert.ok(body.includes('vibe-status: in-progress'));
  assert.ok(body.includes('vibe-status: review'));
  assert.ok(body.includes('AI Response'));
  assert.ok(body.includes('vibe-description'));
  assert.ok(body.includes('vibe-preview'));
});

test('nextSessionDefaults remembers a newly chosen agent/model/effort ("last model set")', () => {
  const current = { defaultAgent: 'claude-code', defaultModel: 'default', defaultEffort: 'high' };
  const result = core.nextSessionDefaults(current, { agent: 'codex', model: 'gpt-5.6-sol', effort: 'ultra' });
  assert.equal(result.changed, true);
  assert.deepEqual(result.defaults, { defaultAgent: 'codex', defaultModel: 'gpt-5.6-sol', defaultEffort: 'ultra' });
  // Pure: the caller's object is not mutated.
  assert.deepEqual(current, { defaultAgent: 'claude-code', defaultModel: 'default', defaultEffort: 'high' });
});

test('nextSessionDefaults reports no change when the choice already matches the defaults', () => {
  const current = { defaultAgent: 'claude-code', defaultModel: 'Opus 4.8', defaultEffort: 'xhigh' };
  const result = core.nextSessionDefaults(current, { agent: 'claude-code', model: 'Opus 4.8', effort: 'xhigh' });
  assert.equal(result.changed, false);
  assert.deepEqual(result.defaults, current);
});

test('nextSessionDefaults never records the "default" model sentinel or a blank model', () => {
  const current = { defaultAgent: 'claude-code', defaultModel: 'Opus 4.8', defaultEffort: 'high' };
  // Explicitly picking "Default" keeps following the remembered concrete model.
  assert.equal(core.nextSessionDefaults(current, { model: 'default' }).changed, false);
  assert.equal(core.nextSessionDefaults(current, { model: 'Default' }).changed, false);
  assert.equal(core.nextSessionDefaults(current, { model: '   ' }).changed, false);
  assert.equal(core.nextSessionDefaults(current, { model: '' }).changed, false);
  assert.equal(core.nextSessionDefaults(current, { model: 'default' }).defaults.defaultModel, 'Opus 4.8');
});

test('nextSessionDefaults folds each field independently', () => {
  const current = { defaultAgent: 'claude-code', defaultModel: 'default', defaultEffort: 'high' };
  const onlyEffort = core.nextSessionDefaults(current, { effort: 'max' });
  assert.equal(onlyEffort.changed, true);
  assert.deepEqual(onlyEffort.defaults, { defaultAgent: 'claude-code', defaultModel: 'default', defaultEffort: 'max' });
  const onlyModel = core.nextSessionDefaults(current, { model: 'Sonnet 5' });
  assert.equal(onlyModel.defaults.defaultModel, 'Sonnet 5');
  assert.equal(onlyModel.defaults.defaultAgent, 'claude-code');
});
