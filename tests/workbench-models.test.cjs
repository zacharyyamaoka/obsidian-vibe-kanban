const test = require('node:test');
const assert = require('node:assert/strict');

const { parseUnifiedDiff } = require('../.test-dist/diff-model.cjs');
const { buildReviewPrompt, ReviewCommentStore } = require('../.test-dist/review-comments.cjs');
const { notificationAllowed } = require('../.test-dist/notifications.cjs');

test('structured diff model preserves file, hunk, and old/new line identity', () => {
  const files = parseUnifiedDiff([
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -10,2 +10,3 @@ function run() {',
    ' keep();',
    '-old();',
    '+newOne();',
    '+newTwo();',
    ''
  ].join('\n'));
  assert.equal(files.length, 1);
  assert.equal(files[0].newPath, 'src/a.ts');
  assert.deepEqual(files[0].hunks[0].lines.map((line) => [line.kind, line.oldLine, line.newLine]), [
    ['context', 10, 10],
    ['deletion', 11, null],
    ['addition', null, 11],
    ['addition', null, 12]
  ]);
});

test('review comments persist per issue and produce a deterministic unresolved-only handoff', async () => {
  const files = new Map();
  const adapter = {
    exists: async (path) => files.has(path) || path === 'comments',
    mkdir: async () => {},
    read: async (path) => files.get(path),
    write: async (path, data) => files.set(path, data)
  };
  let tick = 0;
  const store = new ReviewCommentStore(adapter, 'comments', () => `2026-07-18T00:00:0${tick++}Z`);
  const first = await store.add({ issuePath: 'Issues/A.md', filePath: 'b.ts', line: 8, side: 'new', body: 'Second file.' });
  await store.add({ issuePath: 'Issues/A.md', filePath: 'a.ts', line: 2, side: 'old', body: 'Fix this.' });
  await store.update('Issues/A.md', first.id, { resolved: true });
  const prompt = buildReviewPrompt(await store.list('Issues/A.md'));
  assert.match(prompt, /a\.ts:2 \(old\)/);
  assert.doesNotMatch(prompt, /b\.ts:8/);
});

test('quiet mode and per-event toggles suppress only notification side effects', () => {
  const base = { notificationsEnabled: true, notifyOnCompletion: true, notifyOnAttention: false, quietMode: false };
  assert.equal(notificationAllowed(base, 'completion'), true);
  assert.equal(notificationAllowed(base, 'attention'), false);
  assert.equal(notificationAllowed({ ...base, quietMode: true }, 'completion'), false);
});
