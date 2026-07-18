const test = require('node:test');
const assert = require('node:assert/strict');
const telemetry = require('../.test-dist/task-telemetry.cjs');

test('normalizes Codex plan rows and Claude TodoWrite payloads into one task surface', () => {
  const model = {
    items: [
      { kind: 'entry', entry: { id: 'plan', kind: 'tool', title: 'Plan', content: '☑ Inspect repo\n☐ Implement workbench', status: 'running' } },
      { kind: 'entry', entry: { id: 'todos', kind: 'tool', title: 'TodoWrite', data: { input: { todos: [
        { id: 't1', content: 'Add tests', status: 'in_progress' },
        { id: 't2', content: 'Run verification', status: 'completed' }
      ] } } } }
    ]
  };
  const tasks = telemetry.taskTelemetryFromTranscript(model);
  assert.deepEqual(tasks.map((task) => [task.label, task.status, task.source]), [
    ['Inspect repo', 'completed', 'plan'],
    ['Implement workbench', 'pending', 'plan'],
    ['Add tests', 'in-progress', 'todo'],
    ['Run verification', 'completed', 'todo']
  ]);
  assert.deepEqual(telemetry.taskTelemetryProgress(tasks), { completed: 2, total: 4 });
});

test('uses the latest repeated task state and ignores unrelated tools', () => {
  const model = { items: [
    { kind: 'entry', entry: { id: 'old', kind: 'tool', title: 'TaskUpdate', data: { input: { tasks: [{ id: '7', subject: 'Ship it', status: 'pending' }] } } } },
    { kind: 'entry', entry: { id: 'new', kind: 'tool', title: 'TaskUpdate', content: JSON.stringify({ tasks: [{ id: '7', subject: 'Ship it', status: 'done' }] }) } },
    { kind: 'entry', entry: { id: 'shell', kind: 'tool', title: 'Bash', content: 'echo hello' } }
  ] };
  assert.deepEqual(telemetry.taskTelemetryFromTranscript(model), [
    { id: '7', label: 'Ship it', status: 'completed', source: 'task' }
  ]);
});
