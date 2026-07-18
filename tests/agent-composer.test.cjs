const test = require('node:test');
const assert = require('node:assert/strict');
const { composerAction } = require('../.test-dist/agent-composer.cjs');

test('a blank composer interrupts a running agent, while typed text restores Send', () => {
  assert.equal(composerAction(true, false, true), 'stop');
  assert.equal(composerAction(true, true, true), 'send');
  assert.equal(composerAction(true, true, false), 'send', 'a just-started background turn still accepts a follow-up');
});

test('idle composer starts a fresh tab and sends into an established tab', () => {
  assert.equal(composerAction(false, true, false), 'start');
  assert.equal(composerAction(false, true, true), 'send');
});
