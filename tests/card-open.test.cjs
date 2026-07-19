const test = require('node:test');
const assert = require('node:assert/strict');
const { cardOpenState, openFreshCard } = require('../.test-dist/card-open.cjs');

// Regression guards for OVK-53: "when creating a new issue, the cursor should start
// with the H1 (inline title) highlighted so I can just type the name immediately."
// This has regressed before, hence the automated guards.

test('cardOpenState(true) selects the inline title exactly like Obsidian Ctrl+N', () => {
  // `eState: { rename: 'all' }` is the ephemeral state Obsidian sets when it creates
  // a note itself — it focuses the inline title with all text selected. `mode: 'source'`
  // opens the editing view so there is a title to rename. Losing either breaks the feature.
  assert.deepEqual(cardOpenState(true), {
    active: true,
    state: { mode: 'source' },
    eState: { rename: 'all' }
  });
});

test('cardOpenState(false) falls back to Obsidian default open behaviour', () => {
  assert.equal(cardOpenState(false), undefined);
});

test('openFreshCard reveals the agent dock BEFORE focusing the title (focus is not stolen)', async () => {
  // The bug: the right dock activates and takes focus. If it opens *after* the title
  // focus, it steals the inline-title rename selection and the card opens with nothing
  // highlighted. So focusing the title must always be the LAST focus-affecting step.
  const order = [];
  await openFreshCard({
    revealAgentDock: () => { order.push('dock'); },
    focusCardTitle: () => { order.push('title'); }
  });
  assert.deepEqual(order, ['dock', 'title']);
});

test('openFreshCard awaits each async step and preserves order', async () => {
  const order = [];
  const defer = (label) => () => new Promise((resolve) => setTimeout(() => { order.push(label); resolve(); }, 0));
  await openFreshCard({
    revealAgentDock: defer('dock'),
    focusCardTitle: defer('title')
  });
  // If the title focus were not awaited-after the dock, the timers could interleave
  // and land 'title' first; asserting the exact order proves the sequencing holds.
  assert.deepEqual(order, ['dock', 'title']);
});
