const test = require('node:test');
const assert = require('node:assert/strict');
const projects = require('../.test-dist/projects.cjs');

const VAULT = {
  folders: [
    'Projects',
    'Projects/Obsidian Vibe Kanban',
    'Projects/Obsidian Vibe Kanban/Kanban cards',
    'Projects/Obsidian Vibe Kanban/plugin',
    'Projects/like keras',
    'Projects/BAM Robotics',
    'Sources',
    'Sources/Notes'
  ],
  files: [
    'Projects/Obsidian Vibe Kanban/PROJECT - Obsidian Vibe Kanban.md',
    'Projects/Obsidian Vibe Kanban/PROJECT - Obsidian Vibe Kanban (v3).md',
    'Projects/Obsidian Vibe Kanban/Publishing - Obsidian Vibe Kanban.md',
    'Projects/like keras/PROJECT - like keras.md',
    'Projects/BAM Robotics/notes.md'
  ],
  root: 'Projects',
  cardSubfolder: 'Kanban cards'
};

test('discoverProjects returns immediate subfolders of the root, sorted, with card folders', () => {
  const result = projects.discoverProjects(VAULT);
  // Locale sort (case-insensitive) — the human-facing order: "like keras" < "Obsidian".
  assert.deepEqual(result.map((p) => p.name), ['BAM Robotics', 'like keras', 'Obsidian Vibe Kanban']);
  const ovk = result.find((p) => p.name === 'Obsidian Vibe Kanban');
  assert.equal(ovk.folder, 'Projects/Obsidian Vibe Kanban');
  assert.equal(ovk.cardFolder, 'Projects/Obsidian Vibe Kanban/Kanban cards');
});

test('nested folders (plugin, Kanban cards) are not treated as projects', () => {
  const names = projects.discoverProjects(VAULT).map((p) => p.name);
  assert.ok(!names.includes('plugin'));
  assert.ok(!names.includes('Kanban cards'));
});

test('pickHub prefers the exact un-versioned PROJECT hub over a (vN) snapshot', () => {
  const ovk = projects.discoverProjects(VAULT).find((p) => p.name === 'Obsidian Vibe Kanban');
  assert.equal(ovk.hub, 'PROJECT - Obsidian Vibe Kanban');
});

test('a project with no PROJECT hub note resolves to a null hub (folder still owns the cards)', () => {
  const bam = projects.discoverProjects(VAULT).find((p) => p.name === 'BAM Robotics');
  assert.equal(bam.hub, null);
});

test('detectProjectForPath auto-assigns the project whose folder contains the active note', () => {
  const all = projects.discoverProjects(VAULT);
  const inside = projects.detectProjectForPath('Projects/Obsidian Vibe Kanban/plugin/src/main.ts', all);
  assert.equal(inside && inside.name, 'Obsidian Vibe Kanban');
});

test('detectProjectForPath returns null for a note outside every project', () => {
  const all = projects.discoverProjects(VAULT);
  assert.equal(projects.detectProjectForPath('Sources/Notes/loose.md', all), null);
  assert.equal(projects.detectProjectForPath(null, all), null);
});

test('projectContextLink is the hub wikilink, or null when there is no hub', () => {
  const all = projects.discoverProjects(VAULT);
  const ovk = all.find((p) => p.name === 'Obsidian Vibe Kanban');
  const bam = all.find((p) => p.name === 'BAM Robotics');
  assert.equal(projects.projectContextLink(ovk), '[[PROJECT - Obsidian Vibe Kanban]]');
  assert.equal(projects.projectContextLink(bam), null);
});
