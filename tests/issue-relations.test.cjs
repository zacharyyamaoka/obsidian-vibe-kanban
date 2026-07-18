const test = require('node:test');
const assert = require('node:assert/strict');
const relations = require('../.test-dist/issue-relations.cjs');

const P = relations.ISSUE_RELATION_PROPERTIES;

function issue(path, id, status = 'todo', extra = {}, body = '') {
  return {
    path,
    frontmatter: {
      [P.marker]: 'issue',
      [P.id]: id,
      [P.status]: status,
      [P.order]: 1000,
      ...extra
    },
    body
  };
}

function patchRecords(records, patches) {
  return records.map((source) => {
    const patch = patches.find((candidate) => candidate.path === source.path);
    return patch
      ? { ...source, frontmatter: { ...source.frontmatter, ...patch.set } }
      : source;
  });
}

test('normalizes wikilinks, ids, parent/child order, and honest child progress', () => {
  const records = [
    issue('Issues/Epic.md', 'OVK-1'),
    issue('Issues/Open child.md', 'OVK-2', 'in-progress', { [P.parent]: 'OVK-1', [P.order]: 3000 }),
    issue('Issues/Done child.md', 'OVK-3', 'done', { [P.parent]: '[[Issues/Epic.md|Epic]]', [P.order]: 1000 }),
    issue('Issues/Cancelled child.md', 'OVK-4', 'cancelled', { [P.parent]: '[[Epic]]', [P.order]: 2000 })
  ];
  const graph = relations.buildIssueRelationGraph(records);

  assert.equal(relations.issueLinkTarget('![[Issues/Epic.md#Plan|Alias]]'), 'Issues/Epic');
  assert.equal(relations.wikilinkForPath('Issues/Epic.md'), '[[Issues/Epic]]');
  assert.equal(relations.resolveIssue(graph, 'OVK-1').path, 'Issues/Epic.md');
  assert.deepEqual(relations.listChildren(graph, '[[Epic]]').map((node) => node.id), ['OVK-3', 'OVK-4', 'OVK-2']);

  const progress = relations.getChildProgress(graph, 'Issues/Epic.md');
  assert.equal(progress.total, 3);
  assert.equal(progress.completed, 1);
  assert.equal(progress.cancelled, 1);
  assert.equal(progress.terminal, 2);
  assert.equal(progress.remaining, 1);
  assert.equal(progress.completionPercent, 33);
  assert.equal(progress.resolutionPercent, 67);
  assert.deepEqual(graph.problems, []);
});

test('reports ambiguous, unresolved, duplicate, self, parent-cycle, and blocking-cycle metadata', () => {
  const records = [
    issue('One/A.md', 'DUP', 'todo', {
      [P.parent]: '[[B]]',
      [P.related]: ['[[One/A]]'],
      [P.blocks]: ['[[One/B]]']
    }),
    issue('One/B.md', 'OVK-B', 'todo', { [P.parent]: '[[One/A]]', [P.blocks]: ['[[One/A]]'] }),
    issue('Two/A.md', 'DUP'),
    issue('Three/C.md', 'OVK-C', 'todo', { [P.parent]: '[[A]]', [P.related]: ['[[Missing]]'] })
  ];
  const graph = relations.buildIssueRelationGraph(records);
  const codes = new Set(graph.problems.map((problem) => problem.code));

  assert.ok(codes.has('duplicate-id'));
  assert.ok(codes.has('self-link'));
  assert.ok(codes.has('ambiguous-reference'));
  assert.ok(codes.has('unresolved-reference'));
  assert.ok(codes.has('parent-cycle'));
  assert.ok(codes.has('blocking-cycle'));
});

test('plans linking an existing child and rejects self-links and hierarchy cycles', () => {
  const graph = relations.buildIssueRelationGraph([
    issue('Issues/A.md', 'A'),
    issue('Issues/B.md', 'B', 'todo', { [P.parent]: '[[Issues/A]]' }),
    issue('Issues/C.md', 'C', 'todo', { [P.parent]: '[[Issues/B]]' }),
    issue('Issues/D.md', 'D')
  ]);

  const linked = relations.planLinkExistingChild(graph, 'B', 'D');
  assert.equal(linked.ok, true);
  assert.equal(linked.plan.changed, true);
  assert.deepEqual(linked.plan.patches, [{ path: 'Issues/D.md', set: { [P.parent]: '[[Issues/B]]' } }]);

  const noOp = relations.planLinkExistingChild(graph, 'A', 'B');
  assert.equal(noOp.ok, true);
  assert.equal(noOp.plan.changed, false);
  assert.deepEqual(noOp.plan.patches, []);

  const self = relations.planLinkExistingChild(graph, 'A', 'A');
  assert.equal(self.ok, false);
  assert.equal(self.errors[0].code, 'self-link');

  const cycle = relations.planLinkExistingChild(graph, 'C', 'A');
  assert.equal(cycle.ok, false);
  assert.equal(cycle.errors[0].code, 'cycle');
});

test('plans wikilink-compatible two-sided blocking, related, and duplicate metadata', () => {
  const records = [issue('Issues/A.md', 'A'), issue('Issues/B.md', 'B')];
  const graph = relations.buildIssueRelationGraph(records);

  const blockedBy = relations.planRelationshipLink(graph, 'A', 'blocked-by', 'B');
  assert.equal(blockedBy.ok, true);
  assert.deepEqual(blockedBy.plan.patches, [
    { path: 'Issues/A.md', set: { [P.blockedBy]: ['[[Issues/B]]'] } },
    { path: 'Issues/B.md', set: { [P.blocks]: ['[[Issues/A]]'] } }
  ]);

  const related = relations.planRelationshipLink(graph, 'A', 'related', 'B');
  assert.equal(related.ok, true);
  assert.deepEqual(related.plan.patches, [
    { path: 'Issues/A.md', set: { [P.related]: ['[[Issues/B]]'] } },
    { path: 'Issues/B.md', set: { [P.related]: ['[[Issues/A]]'] } }
  ]);

  const duplicate = relations.planRelationshipLink(graph, 'A', 'duplicate', 'B');
  assert.equal(duplicate.ok, true);
  assert.deepEqual(duplicate.plan.patches, [
    { path: 'Issues/A.md', set: { [P.duplicateOf]: ['[[Issues/B]]'] } },
    { path: 'Issues/B.md', set: { [P.duplicatedBy]: ['[[Issues/A]]'] } }
  ]);
});

test('repairs a missing inverse relationship and rejects a new blocking cycle', () => {
  const records = [
    issue('Issues/A.md', 'A', 'todo', { [P.blockedBy]: ['[[Issues/B]]'] }),
    issue('Issues/B.md', 'B')
  ];
  const graph = relations.buildIssueRelationGraph(records);
  const repaired = relations.planRelationshipLink(graph, 'A', 'blocked-by', 'B');
  assert.equal(repaired.ok, true);
  assert.deepEqual(repaired.plan.patches, [
    { path: 'Issues/B.md', set: { [P.blocks]: ['[[Issues/A]]'] } }
  ]);

  const applied = relations.buildIssueRelationGraph(patchRecords(records, repaired.plan.patches));
  const cycle = relations.planRelationshipLink(applied, 'A', 'blocks', 'B');
  assert.equal(cycle.ok, false);
  assert.equal(cycle.errors[0].code, 'cycle');

  const self = relations.planRelationshipLink(applied, 'A', 'related', 'A');
  assert.equal(self.ok, false);
  assert.equal(self.errors[0].code, 'self-link');
});

test('computes Base-filterable blocked state from active, resolved, and unknown blockers', () => {
  const graph = relations.buildIssueRelationGraph([
    issue('Issues/Task.md', 'TASK', 'todo', {
      [P.blockedBy]: ['[[Issues/Done]]', '[[Issues/Open]]', '[[Issues/Missing]]']
    }),
    issue('Issues/Done.md', 'DONE', 'done'),
    issue('Issues/Open.md', 'OPEN', 'in-progress')
  ]);
  const state = relations.computeBlockedState(graph, 'TASK');

  assert.equal(state.blocked, true);
  assert.deepEqual(state.activeBlockers.map((node) => node.id), ['OPEN']);
  assert.deepEqual(state.resolvedBlockers.map((node) => node.id), ['DONE']);
  assert.deepEqual(state.unknownBlockers.map((reference) => reference.link), ['[[Issues/Missing]]']);
  assert.equal(state.blockerCount, 2);
  assert.deepEqual(state.basePatch, { [P.blocked]: true, [P.blockedCount]: 2 });

  const projection = relations.projectBaseBlockedState(graph);
  assert.equal(projection.length, 3);
  assert.deepEqual(projection.find((patch) => patch.path === 'Issues/Done.md').set, {
    [P.blocked]: false,
    [P.blockedCount]: 0
  });
});

test('duplicates a card without carrying runtime identity, sessions, branch, PRs, or graph edges', () => {
  const source = issue('Issues/Source.md', 'OVK-9', 'review', {
    [P.order]: 9000,
    tags: ['ui', 'agent'],
    custom: { keep: true },
    [P.parent]: '[[Issues/Epic]]',
    [P.related]: ['[[Issues/Peer]]'],
    [P.blockedBy]: ['[[Issues/Blocker]]'],
    [P.blocked]: true,
    [P.blockedCount]: 1,
    [P.workspace]: '/repo',
    [P.branch]: 'ovk-9-work',
    [P.session]: 'old-session',
    [P.sessions]: [{ id: 'old-session', phase: 'done' }],
    [P.pullRequests]: [{ url: 'https://github.com/acme/repo/pull/9' }],
    [P.archived]: true,
    [P.created]: 'old',
    [P.modified]: 'old'
  }, '# Source body\n\nKeep this.');

  const result = relations.planDuplicateCard(source, {
    newId: 'OVK-10',
    targetPath: 'Issues/Source copy',
    newOrder: 10000,
    now: '2026-07-18T12:00:00.000Z'
  });
  assert.equal(result.ok, true);
  const plan = result.plan;
  assert.equal(plan.targetPath, 'Issues/Source copy.md');
  assert.equal(plan.body, source.body);
  assert.equal(plan.frontmatter[P.id], 'OVK-10');
  assert.equal(plan.frontmatter[P.order], 10000);
  assert.deepEqual(plan.frontmatter.tags, ['ui', 'agent']);
  assert.deepEqual(plan.frontmatter.custom, { keep: true });
  assert.equal(plan.frontmatter[P.parent], '[[Issues/Epic]]');
  assert.deepEqual(plan.frontmatter[P.related], []);
  assert.deepEqual(plan.frontmatter[P.blockedBy], []);
  assert.equal(plan.frontmatter[P.blocked], false);
  assert.equal(plan.frontmatter[P.blockedCount], 0);
  assert.equal(plan.frontmatter[P.branch], '');
  assert.equal(plan.frontmatter[P.session], '');
  assert.deepEqual(plan.frontmatter[P.sessions], []);
  assert.equal(P.pullRequests in plan.frontmatter, false);
  assert.equal(P.archived in plan.frontmatter, false);
  assert.equal(source.frontmatter[P.id], 'OVK-9', 'the source metadata stays immutable');
});

test('duplicate policy can copy runtime links while independently resetting the parent', () => {
  const source = issue('Issues/Source.md', 'OLD', 'todo', {
    [P.parent]: '[[Issues/Epic]]',
    [P.related]: ['[[Issues/Peer]]'],
    [P.branch]: 'feature',
    [P.session]: 'session',
    [P.sessions]: [{ id: 'session' }],
    [P.pullRequests]: ['https://github.com/acme/repo/pull/2']
  });
  const result = relations.planDuplicateCard(source, {
    newId: 'NEW', targetPath: 'Issues/New.md', newOrder: 2000, now: 'now',
    sessionPolicy: 'copy', relationshipPolicy: 'copy', parentPolicy: 'reset',
    branchPolicy: 'copy', pullRequestPolicy: 'copy'
  });
  assert.equal(result.ok, true);
  assert.equal(result.plan.frontmatter[P.session], 'session');
  assert.deepEqual(result.plan.frontmatter[P.related], ['[[Issues/Peer]]']);
  assert.equal(result.plan.frontmatter[P.parent], '');
  assert.equal(result.plan.frontmatter[P.branch], 'feature');
  assert.deepEqual(result.plan.frontmatter[P.pullRequests], ['https://github.com/acme/repo/pull/2']);

  const overwrite = relations.planDuplicateCard(source, {
    newId: 'NEW', targetPath: source.path, newOrder: 1, now: 'now'
  });
  assert.equal(overwrite.ok, false);
  assert.equal(overwrite.errors[0].code, 'invalid-input');
});

test('archive is reversible metadata; trash is a confirmed Obsidian action descriptor with cleanup', () => {
  const graph = relations.buildIssueRelationGraph([
    issue('Issues/A.md', 'A', 'in-progress', { [P.related]: ['[[Issues/C]]'], [P.blocks]: ['[[Issues/D]]'] }),
    issue('Issues/B.md', 'B', 'todo', { [P.parent]: '[[Issues/A]]' }),
    issue('Issues/C.md', 'C', 'todo', { [P.related]: ['[[Issues/A]]'] }),
    issue('Issues/D.md', 'D', 'todo', { [P.blockedBy]: ['[[Issues/A]]'] })
  ]);
  const archived = relations.planArchiveIssue(graph, 'A', { now: '2026-07-18' });
  assert.equal(archived.ok, true);
  assert.deepEqual(archived.plan.patch, {
    path: 'Issues/A.md',
    set: { [P.archived]: true, [P.modified]: '2026-07-18' }
  });
  assert.equal(P.status in archived.plan.patch.set, false, 'archive preserves the issue status');
  assert.equal(archived.plan.linkedChildCount, 1);

  const trashed = relations.planTrashIssue(graph, 'A', { now: '2026-07-18' });
  assert.equal(trashed.ok, true);
  assert.deepEqual(trashed.plan.confirmation, { required: true, method: 'fileManager.promptForDeletion' });
  assert.deepEqual(trashed.plan.trash, { method: 'fileManager.trashFile', path: 'Issues/A.md' });
  assert.deepEqual(trashed.plan.executionOrder, ['confirm', 'trash', 'cleanup']);
  assert.deepEqual(trashed.plan.cleanupPatches, [
    { path: 'Issues/B.md', set: { [P.parent]: '', [P.modified]: '2026-07-18' } },
    { path: 'Issues/C.md', set: { [P.related]: [], [P.modified]: '2026-07-18' } },
    { path: 'Issues/D.md', set: { [P.blockedBy]: [], [P.modified]: '2026-07-18' } }
  ]);
  assert.ok(trashed.plan.warnings.some((warning) => warning.includes('parentless')));
  assert.equal(JSON.stringify(trashed.plan).includes('Vault.delete'), false);
});

test('projects linked workspace, session, branch, and pull request summaries for UI and Bases', () => {
  const summary = relations.projectLinkedExecution({
    [P.workspace]: '/work/acme/repo',
    [P.branch]: 'ovk-42-relations',
    [P.session]: 'session-2',
    [P.sessions]: [
      { id: 'session-1', title: 'Finished', agent: 'claude-code', model: 'opus', phase: 'done', archived: true },
      { id: 'session-2', title: 'Implement', agent: 'codex', model: 'gpt-5', phase: 'running' }
    ],
    [P.pullRequests]: [
      { url: 'https://github.com/acme/repo/pull/42', title: 'Relations', status: 'open', branch: 'ovk-42-relations' },
      'https://github.com/acme/repo/pull/42'
    ],
    [P.pullRequestUrl]: 'https://github.com/acme/repo/pull/43',
    [P.pullRequestStatus]: 'merged'
  });

  assert.equal(summary.workspace, '/work/acme/repo');
  assert.equal(summary.branch, 'ovk-42-relations');
  assert.equal(summary.selectedSessionId, 'session-2');
  assert.equal(summary.sessions.length, 2);
  assert.equal(summary.sessions[1].selected, true);
  assert.equal(summary.activeSessionCount, 1);
  assert.equal(summary.pullRequests.length, 2);
  assert.deepEqual(summary.pullRequests.map((pr) => pr.number), [42, 43]);
  assert.deepEqual(summary.links.map((link) => link.kind), ['workspace', 'session', 'branch', 'pull-request', 'pull-request']);
  assert.deepEqual(summary.baseProjection, {
    'vibe-has-workspace': true,
    'vibe-session-count': 2,
    'vibe-has-active-session': true,
    'vibe-has-branch': true,
    'vibe-pr-count': 2,
    'vibe-has-open-pr': true
  });
});

test('legacy selected session projects even before vibe-sessions exists', () => {
  const summary = relations.projectLinkedExecution({
    [P.session]: 'legacy-session',
    'vibe-agent': 'claude-code',
    'vibe-model': 'default'
  });
  assert.equal(summary.sessions.length, 1);
  assert.equal(summary.sessions[0].id, 'legacy-session');
  assert.equal(summary.sessions[0].selected, true);
  assert.equal(summary.baseProjection['vibe-session-count'], 1);
});
