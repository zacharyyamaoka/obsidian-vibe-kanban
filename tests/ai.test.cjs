const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../.test-dist/core.cjs');

function issue(overrides = {}) {
  return {
    id: 'OVK-7', basename: 'Ship the AI dock', status: 'in-progress', priority: 'high',
    order: 1000, contexts: ['[[PROJECT - Obsidian Vibe Kanban]]'], tags: [], workspace: '/repo/like_keras',
    agent: 'claude-code', model: 'Opus 4.8', effort: 'high', parent: '', related: [],
    description: '', excerpt: 'Wire the card to a bring-your-own AI session.', preview: null,
    links: [], created: '', modified: '', path: 'Issues/Ship the AI dock.md',
    ...overrides
  };
}

test('agentLabel maps known agents and falls back to Manual', () => {
  assert.equal(core.agentLabel('claude-code'), 'Claude Code');
  assert.equal(core.agentLabel('codex'), 'Codex');
  assert.equal(core.agentLabel('manual'), 'Manual');
  assert.equal(core.agentLabel(''), 'Manual');
  assert.equal(core.agentLabel('gemini-cli'), 'gemini-cli');
});

test('the agent contract tells any AI it is a Kanban card and what to write back', () => {
  const contract = core.issueAgentContract();
  assert.match(contract, /Vibe Kanban card/);
  assert.match(contract, /vibe-status/);
  assert.match(contract, /vibe-description/);
  assert.match(contract, /vibe-preview/);
});

test('the prompt carries identity, card facts, the protocol, and the note link', () => {
  const prompt = core.buildIssuePrompt(issue());
  assert.match(prompt, /^# OVK-7: Ship the AI dock/);
  assert.match(prompt, /Status: in-progress/);
  assert.match(prompt, /Working directory: \/repo\/like_keras/);
  assert.match(prompt, /Claude Code · Opus 4\.8 · high/);
  assert.match(prompt, /Context notes: \[\[PROJECT - Obsidian Vibe Kanban\]\]/);
  assert.ok(prompt.includes(core.issueAgentContract()), 'embeds the shared contract verbatim');
  // The agent must get the card's real path, not just a wikilink — otherwise it
  // guesses the folder (dropping Issues/) and the Read fails. See OVK requirement.
  assert.match(prompt, /Issue note: \[\[Ship the AI dock\]\] — Issues\/Ship the AI dock\.md/);
});

test('the prompt prefers a curated description, then the body excerpt, then a fallback', () => {
  assert.match(core.buildIssuePrompt(issue({ description: 'One-line outcome.' })), /\nOne-line outcome\.\n/);
  assert.match(core.buildIssuePrompt(issue({ description: '' })), /\nWire the card to a bring-your-own AI session\.\n/);
  assert.match(core.buildIssuePrompt(issue({ description: '', excerpt: '' })), /Open the issue note for the full brief\./);
});

test('an unset working directory and empty context degrade honestly', () => {
  const prompt = core.buildIssuePrompt(issue({ workspace: '', contexts: [] }));
  assert.match(prompt, /Working directory: not set/);
  assert.match(prompt, /Context notes: none recorded/);
});
