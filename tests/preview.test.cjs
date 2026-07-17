const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../.test-dist/core.cjs');

test('classifies image extensions regardless of case or leading dot', () => {
  for (const ext of ['png', 'JPG', '.gif', 'webp', 'svg']) assert.equal(core.isImageExtension(ext), true, ext);
  for (const ext of ['md', 'log', 'json', 'pdf', '']) assert.equal(core.isImageExtension(ext), false, ext);
});

test('shows nothing representative when a card only links notes or Bases', () => {
  assert.equal(core.selectPreviewCandidate([]), null);
  assert.equal(core.selectPreviewCandidate([
    { path: 'Notes/Other.md', extension: 'md', embedded: true },
    { path: 'Board.base', extension: 'base', embedded: false }
  ]), null);
});

test('an explicit vibe-preview override wins over auto-detected content', () => {
  const chosen = core.selectPreviewCandidate([
    { path: 'pinned.png', extension: 'png', embedded: true, explicit: true },
    { path: 'first.png', extension: 'png', embedded: true }
  ]);
  assert.equal(chosen.path, 'pinned.png');
});

test('prefers an embedded image, then a linked image, over any file attachment', () => {
  assert.equal(core.selectPreviewCandidate([
    { path: 'linked.png', extension: 'png', embedded: false },
    { path: 'embedded.png', extension: 'png', embedded: true }
  ]).path, 'embedded.png');

  assert.equal(core.selectPreviewCandidate([
    { path: 'build.log', extension: 'log', embedded: true },
    { path: 'shot.png', extension: 'png', embedded: false }
  ]).path, 'shot.png');
});

test('falls back to an attached file (embedded first) when there is no image', () => {
  assert.equal(core.selectPreviewCandidate([
    { path: 'report.json', extension: 'json', embedded: false },
    { path: 'build.log', extension: 'log', embedded: true }
  ]).path, 'build.log');

  assert.equal(core.selectPreviewCandidate([
    { path: 'report.json', extension: 'json', embedded: false },
    { path: 'notes.txt', extension: 'txt', embedded: false }
  ]).path, 'report.json');
});
