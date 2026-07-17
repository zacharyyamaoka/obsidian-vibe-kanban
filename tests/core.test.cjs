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
