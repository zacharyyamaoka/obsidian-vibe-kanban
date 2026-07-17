const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../.test-dist/core.cjs');

// ── detectMentionQuery ───────────────────────────────────────────────────────

test('detects a [[ trigger mid-typing and keeps spaces in the query', () => {
  const text = 'see [[DP - A GUI';
  const found = core.detectMentionQuery(text, text.length);
  assert.deepEqual(found, { trigger: '[[', query: 'DP - A GUI', start: 4 });
});

test('a closed [[wikilink]] before the caret is not an active trigger', () => {
  const text = 'see [[Note]] and more';
  assert.equal(core.detectMentionQuery(text, text.length), null);
});

test('detects an @ trigger on a word boundary but not inside a word', () => {
  const at = 'ping @Task';
  assert.deepEqual(core.detectMentionQuery(at, at.length), { trigger: '@', query: 'Task', start: 5 });
  const email = 'zach@gmail';
  assert.equal(core.detectMentionQuery(email, email.length), null);
});

test('@ query ends at whitespace', () => {
  const text = '@Task now';
  assert.equal(core.detectMentionQuery(text, text.length), null);
});

test('[[ wins over a later @ and respects the caret position', () => {
  const text = '[[Note @x';
  // caret at end: [[ is still open (no ]) so it is the trigger, not @x
  assert.deepEqual(core.detectMentionQuery(text, text.length), { trigger: '[[', query: 'Note @x', start: 0 });
});

test('empty query right after the trigger still returns a match (recent notes)', () => {
  assert.deepEqual(core.detectMentionQuery('go [[', 5), { trigger: '[[', query: '', start: 3 });
  assert.deepEqual(core.detectMentionQuery('go @', 4), { trigger: '@', query: '', start: 3 });
});

// ── fuzzyScore / rankMentions ────────────────────────────────────────────────

test('fuzzyScore ranks exact > prefix > substring > subsequence > none', () => {
  const exact = core.fuzzyScore('task', 'Task');
  const prefix = core.fuzzyScore('tas', 'Task board');
  const substring = core.fuzzyScore('board', 'Task board');
  const subseq = core.fuzzyScore('tb', 'Task board');
  assert.ok(exact > prefix && prefix > substring && substring > subseq);
  assert.equal(core.fuzzyScore('zzz', 'Task'), null);
});

test('rankMentions surfaces the best basename match first and caps the list', () => {
  const items = [
    { basename: 'Grasp planner', path: 'Notes/Grasp planner.md' },
    { basename: 'Task backlog', path: 'Board/Task backlog.md' },
    { basename: 'Task', path: 'Board/Task.md' }
  ];
  const ranked = core.rankMentions('task', items, 2);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].basename, 'Task');
  assert.equal(ranked[1].basename, 'Task backlog');
});

test('an empty query returns the head of the (recency-sorted) list unchanged', () => {
  const items = [{ basename: 'A', path: 'A.md' }, { basename: 'B', path: 'B.md' }, { basename: 'C', path: 'C.md' }];
  assert.deepEqual(core.rankMentions('  ', items, 2), items.slice(0, 2));
});

// ── extractWikiLinks ─────────────────────────────────────────────────────────

test('extractWikiLinks pulls targets, strips alias/heading/embed, dedupes', () => {
  const text = 'ground in [[DP - A GUI|the GUI note]] and ![[Diagram]] plus [[DP - A GUI#Prompts]] again';
  assert.deepEqual(core.extractWikiLinks(text), ['DP - A GUI', 'Diagram']);
});

test('extractWikiLinks returns [] when there are no links', () => {
  assert.deepEqual(core.extractWikiLinks('just plain text'), []);
});

// ── buildContextBlock ────────────────────────────────────────────────────────

test('buildContextBlock lists each note as a wikilink + path, empty when none', () => {
  assert.equal(core.buildContextBlock([]), '');
  const block = core.buildContextBlock([
    { link: 'Note A', path: '/vault/Note A.md' },
    { link: 'Note B', path: '/vault/sub/Note B.md' }
  ]);
  assert.match(block, /^## Attached context/);
  assert.match(block, /- \[\[Note A\]\] — \/vault\/Note A\.md/);
  assert.match(block, /- \[\[Note B\]\] — \/vault\/sub\/Note B\.md/);
});
