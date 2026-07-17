const test = require('node:test');
const assert = require('node:assert/strict');
const { toolLabel, toolVerb, formatUsage } = require('../.test-dist/agent-format.cjs');

test('toolLabel reduces file tools to a verb + basename', () => {
  assert.deepEqual(toolLabel('Read', { file_path: '/home/bam/zach_brain/Projects/foo.md' }), { verb: 'Read', target: 'foo.md' });
  assert.deepEqual(toolLabel('Edit', { file_path: 'src/main.ts' }), { verb: 'Edited', target: 'main.ts' });
  assert.deepEqual(toolLabel('Write', { file_path: 'a/b/c.txt' }), { verb: 'Wrote', target: 'c.txt' });
});

test('toolLabel summarizes a shell command to its first line, clipped', () => {
  const label = toolLabel('Bash', { command: 'npm run verify\n# then build' });
  assert.equal(label.verb, 'Ran');
  assert.equal(label.target, 'npm run verify');
  const long = toolLabel('Bash', { command: 'x'.repeat(200) });
  assert.ok(long.target.length <= 72 && long.target.endsWith('…'), 'long commands are clipped');
});

test('toolLabel handles search, url, and description tools', () => {
  assert.deepEqual(toolLabel('Grep', { pattern: 'ovk-tool', path: 'src/styles' }), { verb: 'Searched', target: 'ovk-tool in styles' });
  assert.deepEqual(toolLabel('WebFetch', { url: 'https://example.com/x' }), { verb: 'Fetched', target: 'example.com/x' });
  assert.deepEqual(toolLabel('Task', { description: 'find the bug' }), { verb: 'Delegated', target: 'find the bug' });
});

test('toolLabel tolerates a JSON-string input and empty input', () => {
  assert.deepEqual(toolLabel('Read', '{"file_path":"z.md"}'), { verb: 'Read', target: 'z.md' });
  // partial / unparseable streamed JSON -> verb only, no target
  assert.deepEqual(toolLabel('Read', '{"file_pa'), { verb: 'Read', target: '' });
  assert.deepEqual(toolLabel('Bash', {}), { verb: 'Ran', target: '' });
});

test('toolVerb keeps unknown tool names as their own verb', () => {
  assert.equal(toolVerb('SomeCustomMcpTool'), 'SomeCustomMcpTool');
});

test('formatUsage produces a compact one-liner and hides empty usage', () => {
  assert.equal(formatUsage({ input_tokens: 1234, output_tokens: 340 }), '1.2k in · 340 out');
  assert.equal(formatUsage({ input_tokens: 1234, output_tokens: 340, cache_read_input_tokens: 5000 }), '1.2k in · 340 out · 5k cached');
  assert.equal(formatUsage({ input_tokens: 0, output_tokens: 0 }), '');
  assert.equal(formatUsage({}), '');
});
