const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const git = require('../.test-dist/git-workspace.cjs');

const REPOSITORY = {
  root: '/repo',
  gitDir: '/repo/.git',
  commonDir: '/repo/.git',
  headBranch: 'main',
  headCommit: 'a'.repeat(40),
  bare: false
};

const branchRows = [
  `refs/heads/main\0main\0${'a'.repeat(40)}\0origin/main\0*`,
  `refs/heads/topic\0topic\0${'b'.repeat(40)}\0\0 `,
  `refs/remotes/origin/main\0origin/main\0${'a'.repeat(40)}\0\0 `,
  `refs/remotes/origin/HEAD\0origin/HEAD\0${'a'.repeat(40)}\0\0 `
].join('\n');

function ok(stdout = '', stderr = '') {
  return { exitCode: 0, stdout, stderr };
}

function fail(exitCode = 1, stderr = '') {
  return { exitCode, stdout: '', stderr };
}

function gitArgs(request) {
  return request.args[0] === '-C' ? request.args.slice(2) : request.args;
}

function planningExecutor(options = {}) {
  const calls = [];
  const executor = async (request) => {
    calls.push(request);
    const args = gitArgs(request);
    if (args[0] === 'check-ref-format') return ok(`${args.at(-1)}\n`);
    if (args[0] === 'for-each-ref') return ok(options.branchRows ?? branchRows);
    if (args[0] === 'show-ref') {
      const branch = String(args.at(-1)).replace('refs/heads/', '');
      return (options.localBranches ?? ['main', 'topic']).includes(branch) ? ok() : fail(1);
    }
    if (args[0] === 'worktree' && args[1] === 'list') {
      return ok(options.worktrees ?? `worktree /repo\0HEAD ${'a'.repeat(40)}\0branch refs/heads/main\0\0`);
    }
    if (args[0] === 'remote' && args[1] === 'get-url') return options.remoteMissing ? fail(2) : ok('git@github.com:owner/repo.git\n');
    return ok();
  };
  return { executor, calls };
}

test('command previews quote without a shell and mutation authorization rejects stale previews', async () => {
  assert.equal(
    git.formatCommandPreview({ command: 'git', args: ['status', '--', 'a file.md', "it's.md"] }),
    "git status -- 'a file.md' 'it'\\''s.md'"
  );
  const { executor } = planningExecutor({ localBranches: ['main'] });
  const plan = await git.planBranchOperation(executor, REPOSITORY, {
    type: 'create', branch: 'feature/safe', startPoint: 'main'
  });
  await assert.rejects(
    git.executeMutationPlan(executor, plan, { confirmed: true, preview: `${plan.preview} --stale` }),
    (error) => error.code === 'authorization-required'
  );
  const result = await git.executeMutationPlan(executor, plan, { confirmed: true, preview: plan.preview });
  assert.equal(result.results.length, 1);
  assert.match(plan.preview, /git -C \/repo branch feature\/safe refs\/heads\/main/);
});

test('repository discovery distinguishes valid, missing, unavailable, and bare repositories', async () => {
  const valid = async (request) => {
    const args = gitArgs(request);
    if (args.includes('--show-toplevel')) return ok('/repo\n');
    if (args.includes('--is-inside-work-tree')) return ok('true\nfalse\n/repo/.git\n/repo/.git\n');
    if (args[0] === 'symbolic-ref') return ok('main\n');
    if (args[0] === 'rev-parse' && args.includes('--verify')) return ok(`${'a'.repeat(40)}\n`);
    return fail(2);
  };
  const discovered = await git.discoverRepository(valid, '/repo/src');
  assert.equal(discovered.ok, true);
  assert.deepEqual(discovered.repository, REPOSITORY);

  const missing = await git.discoverRepository(async () => fail(128, 'fatal: not a git repository'), '/notes');
  assert.deepEqual(missing.reason, 'not-repository');
  const unavailable = await git.discoverRepository(async () => fail(127, 'git: not found'), '/notes');
  assert.deepEqual(unavailable.reason, 'git-unavailable');
  const bare = await git.discoverRepository(async (request) => {
    const args = gitArgs(request);
    if (args.includes('--show-toplevel')) return ok('/repo\n');
    return ok('false\ntrue\n/repo.git\n/repo.git\n');
  }, '/repo');
  assert.deepEqual(bare.reason, 'unsupported-bare-repository');
});

test('target branch listing is exact, sorted, and filters a remote HEAD alias', async () => {
  const { executor } = planningExecutor();
  const branches = await git.listTargetBranches(executor, REPOSITORY);
  assert.deepEqual(branches.map((branch) => branch.name), ['main', 'topic', 'origin/main']);
  assert.equal(branches[0].current, true);
  assert.equal(branches[2].kind, 'remote');
  assert.equal((await git.validateTargetBranch(executor, REPOSITORY, 'origin/main')).valid, true);
  const absent = await git.validateTargetBranch(executor, REPOSITORY, 'origin/missing');
  assert.equal(absent.valid, false);
  assert.match(absent.reason, /does not exist/);
  assert.equal((await git.validateTargetBranch(executor, REPOSITORY, '-unsafe')).valid, false);
});

test('worktree porcelain preserves detached, locked, and prune metadata', () => {
  const parsed = git.parseWorktreePorcelain([
    `worktree /repo\0HEAD ${'a'.repeat(40)}\0branch refs/heads/main\0\0`,
    `worktree /work/topic\0HEAD ${'b'.repeat(40)}\0detached\0locked reviewing\0prunable missing administrative file\0\0`
  ].join(''));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].branch, 'main');
  assert.equal(parsed[1].detached, true);
  assert.equal(parsed[1].locked, true);
  assert.equal(parsed[1].lockReason, 'reviewing');
  assert.equal(parsed[1].pruneReason, 'missing administrative file');
});

test('worktree create is preflighted and archive means move plus lock, never remove', async () => {
  const createFake = planningExecutor({ localBranches: ['main', 'topic'] });
  const create = await git.planCreateWorktree(createFake.executor, {
    repository: REPOSITORY,
    worktreePath: '/worktrees/feature-safe',
    branch: 'feature/safe',
    startPoint: 'main'
  });
  assert.equal(create.kind, 'worktree-create');
  assert.match(create.preview, /worktree add -b feature\/safe \/worktrees\/feature-safe refs\/heads\/main/);
  assert.doesNotMatch(create.preview, /force|remove|reset|clean/);
  await assert.rejects(
    git.planCreateWorktree(createFake.executor, {
      repository: REPOSITORY,
      worktreePath: '/repo/nested',
      branch: 'feature/unsafe-location',
      startPoint: 'main'
    }),
    /outside the primary repository root/
  );

  const archiveFake = planningExecutor({
    worktrees: [
      `worktree /repo\0HEAD ${'a'.repeat(40)}\0branch refs/heads/main\0\0`,
      `worktree /worktrees/feature-safe\0HEAD ${'b'.repeat(40)}\0branch refs/heads/feature/safe\0\0`
    ].join('')
  });
  const archive = await git.planArchiveWorktree(archiveFake.executor, {
    repository: REPOSITORY,
    worktreePath: '/worktrees/feature-safe',
    archivePath: '/worktrees/archive/feature-safe'
  });
  assert.equal(archive.commands.length, 2);
  assert.match(archive.preview, /worktree move/);
  assert.match(archive.preview, /worktree lock --reason/);
  assert.doesNotMatch(archive.preview, /worktree remove|--force/);
});

test('porcelain v2 status reports ahead/behind, renames, conflicts, and untracked files', () => {
  const hash = 'a'.repeat(40);
  const status = git.parseGitStatusPorcelain([
    `# branch.oid ${hash}`,
    '# branch.head topic',
    '# branch.upstream origin/topic',
    '# branch.ab +3 -2',
    `1 .M N... 100644 100644 100644 ${hash} ${hash} src/a file.ts`,
    `2 R. N... 100644 100644 100644 ${hash} ${hash} R100 src/new.ts`,
    'src/old.ts',
    `u UU N... 100644 100644 100644 100644 ${hash} ${hash} ${hash} src/conflict.ts`,
    '? notes/new.md',
    ''
  ].join('\0'));
  assert.equal(status.branch, 'topic');
  assert.equal(status.ahead, 3);
  assert.equal(status.behind, 2);
  assert.equal(status.clean, false);
  assert.equal(status.files.length, 4);
  assert.equal(status.files[1].originalPath, 'src/old.ts');
  assert.deepEqual(status.conflicts.map((file) => file.path), ['src/conflict.ts']);
});

test('numstat handles spaces, renames, and binary files', () => {
  const stats = git.parseNumstat([
    '12\t3\tsrc/a file.ts\0',
    '4\t1\t\0src/old.ts\0src/new.ts\0',
    '-\t-\timage.png\0'
  ].join(''));
  assert.deepEqual(stats[0], {
    path: 'src/a file.ts', previousPath: null, additions: 12, deletions: 3, binary: false
  });
  assert.equal(stats[1].previousPath, 'src/old.ts');
  assert.equal(stats[1].path, 'src/new.ts');
  assert.equal(stats[2].binary, true);
  assert.equal(stats[2].additions, null);
});

test('unified diffs are capped by complete file count and UTF-8 byte size', async () => {
  const file = (name, body) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-${body}\n+${body}!\n`;
  const text = file('a.ts', 'a') + file('b.ts', 'b') + file('c.ts', 'c');
  const byFiles = await git.getUnifiedDiff(async () => ok(text), REPOSITORY, { maxFiles: 2 });
  assert.equal(byFiles.totalFiles, 3);
  assert.equal(byFiles.includedFiles, 2);
  assert.equal(byFiles.truncated, true);
  assert.deepEqual(byFiles.truncationReasons, ['files']);
  assert.doesNotMatch(byFiles.text, /c\.ts/);

  const huge = file('huge.ts', '界'.repeat(2_000));
  const byBytes = await git.getUnifiedDiff(async () => ok(huge), REPOSITORY, { maxBytes: 1_024 });
  assert.ok(Buffer.byteLength(byBytes.text) <= 1_024);
  assert.doesNotMatch(byBytes.text, /�/);
  assert.deepEqual(byBytes.truncationReasons, ['bytes']);
});

test('branch lifecycle exposes safe operations and never synthesizes force/reset/clean/delete', async () => {
  const fake = planningExecutor({ localBranches: ['main', 'topic'] });
  const operations = [
    { type: 'switch', branch: 'topic' },
    { type: 'merge', branch: 'topic' },
    { type: 'rebase', branch: 'main' },
    { type: 'merge-abort' },
    { type: 'merge-continue' },
    { type: 'rebase-abort' },
    { type: 'rebase-continue' },
    { type: 'push', remote: 'origin', branch: 'topic' }
  ];
  for (const operation of operations) {
    const plan = await git.planBranchOperation(fake.executor, REPOSITORY, operation);
    assert.doesNotMatch(plan.preview, /--force|force-with-lease|\breset\b|\bclean\b|branch -D|worktree remove/);
  }
  const push = await git.planBranchOperation(fake.executor, REPOSITORY, operations.at(-1));
  assert.equal(push.scope, 'remote-write');
  assert.match(push.preview, /push --set-upstream origin topic/);
});

test('gh PR readers retain source identity and write wrappers require preview confirmation', async () => {
  const summaryJson = JSON.stringify({
    number: 42,
    url: 'https://github.com/acme/robot/pull/42',
    title: 'Safe worktree support',
    state: 'OPEN',
    isDraft: true,
    headRefName: 'feature/worktree',
    baseRefName: 'main',
    author: { login: 'zach' },
    mergeStateStatus: 'CLEAN',
    reviewDecision: 'REVIEW_REQUIRED'
  });
  const lookup = await git.getPullRequestWithPreview(async () => ok(summaryJson), REPOSITORY, 'acme/robot', 42);
  const pr = lookup.pullRequest;
  assert.match(lookup.commandPreview, /gh pr view 42 --repo acme\/robot --json/);
  assert.equal(pr.author, 'zach');
  assert.equal(pr.draft, true);
  assert.equal(pr.reviewDecision, 'REVIEW_REQUIRED');

  const commentLookup = await git.listPullRequestReviewCommentsWithPreview(async () => ok(JSON.stringify([[
    {
      id: 8,
      node_id: 'PRRC_8',
      html_url: 'https://github.com/acme/robot/pull/42#discussion_r8',
      user: { login: 'reviewer' },
      body: 'Guard this path.',
      path: 'src/git.ts',
      line: 19,
      side: 'RIGHT',
      pull_request_review_id: 7
    }
  ]])), REPOSITORY, 'acme/robot', 42);
  const comments = commentLookup.comments;
  assert.match(commentLookup.commandPreview, /gh api repos\/acme\/robot\/pulls\/42\/comments --paginate --slurp/);
  assert.equal(comments.length, 1);
  assert.equal(comments[0].author, 'reviewer');
  assert.equal(comments[0].url, 'https://github.com/acme/robot/pull/42#discussion_r8');

  const replyPlan = git.planPullRequestReviewReply({
    repository: REPOSITORY,
    repo: 'acme/robot',
    pullRequest: 42,
    commentId: 8,
    body: 'Fixed in the next commit.'
  });
  assert.equal(replyPlan.scope, 'remote-write');
  assert.match(replyPlan.preview, /--raw-field/);
  await assert.rejects(
    git.replyToPullRequestReviewComment(async () => ok('{}'), replyPlan, { confirmed: true, preview: 'wrong' }),
    (error) => error.code === 'authorization-required'
  );
  const reply = await git.replyToPullRequestReviewComment(
    async () => ok(JSON.stringify({ id: 9, body: 'Fixed', user: { login: 'zach' } })),
    replyPlan,
    { confirmed: true, preview: replyPlan.preview }
  );
  assert.equal(reply.id, 9);
});

test('PR create is a previewed remote mutation and returns a structured lookup', async () => {
  const fake = planningExecutor({ localBranches: ['main', 'topic'] });
  const plan = await git.planCreatePullRequest(fake.executor, {
    repository: REPOSITORY,
    repo: 'acme/robot',
    baseBranch: 'main',
    headBranch: 'topic',
    title: 'Topic',
    body: 'Body',
    draft: true
  });
  assert.equal(plan.kind, 'pull-request-create');
  assert.equal(plan.scope, 'remote-write');
  assert.match(plan.preview, /gh pr create/);
  assert.match(plan.preview, /--draft/);

  let call = 0;
  const created = await git.createPullRequest(async (request) => {
    call += 1;
    if (call === 1) return ok('https://github.com/acme/robot/pull/4\n');
    assert.deepEqual(request.args.slice(0, 2), ['pr', 'view']);
    return ok(JSON.stringify({
      number: 4, url: 'https://github.com/acme/robot/pull/4', title: 'Topic', state: 'OPEN',
      isDraft: true, headRefName: 'topic', baseRefName: 'main', author: { login: 'zach' }
    }));
  }, plan, { confirmed: true, preview: plan.preview }, REPOSITORY, 'acme/robot');
  assert.equal(created.number, 4);
  assert.equal(call, 2);
});

test('local diff comments produce a stable unresolved-only agent prompt', () => {
  const prompt = git.formatDiffReviewPrompt([
    { id: 'b', path: 'z.ts', side: 'new', startLine: 9, body: 'Second', createdAt: '2026-01-01' },
    { id: 'a', path: 'a.ts', side: 'old', startLine: 2, endLine: 4, body: 'First', createdAt: '2026-01-01' },
    { id: 'c', path: 'ignored.ts', side: 'new', startLine: 1, body: 'Done', createdAt: '2026-01-01', resolved: true }
  ]);
  assert.ok(prompt.indexOf('a.ts') < prompt.indexOf('z.ts'));
  assert.match(prompt, /old side, lines 2-4/);
  assert.doesNotMatch(prompt, /ignored\.ts|Done/);
});

class FakeStream {
  listeners = [];
  on(event, listener) {
    if (event === 'data') this.listeners.push(listener);
  }
  emit(value) {
    for (const listener of this.listeners) listener(String(value));
  }
}

class FakeProcess {
  pid = 321;
  stdout = new FakeStream();
  stderr = new FakeStream();
  listeners = { spawn: [], exit: [], error: [] };
  signals = [];
  on(event, listener) {
    this.listeners[event].push(listener);
  }
  emit(event, ...args) {
    for (const listener of this.listeners[event]) listener(...args);
  }
  kill(signal = 'SIGTERM') {
    this.signals.push(signal);
    this.emit('exit', null, signal);
    return true;
  }
}

function memoryStore(initial = null) {
  let value = initial;
  return {
    async load() { return value ? structuredClone(value) : null; },
    async save(next) { value = structuredClone(next); },
    value() { return value; }
  };
}

test('process registry spawns without a shell, bounds/searches logs, and persists no environment values', async () => {
  const handle = new FakeProcess();
  const spawnCalls = [];
  const store = memoryStore();
  let clock = 1_000;
  const registry = new git.LocalProcessRegistry((command, args, options) => {
    spawnCalls.push({ command, args, options });
    return handle;
  }, { store, now: () => ++clock, maxLogEntriesPerProcess: 10 });

  const started = await registry.start({
    id: 'dev:robot',
    kind: 'dev',
    label: 'Robot dev server',
    command: 'npm',
    args: ['run', 'dev'],
    cwd: '/workspace/robot',
    env: { SECRET_TOKEN: 'never-persist-me', PORT: '3000' },
    workspaceId: 'OVK-42'
  });
  assert.equal(started.phase, 'running');
  assert.equal(spawnCalls[0].options.shell, false);
  assert.deepEqual(started.environmentKeys, ['PORT', 'SECRET_TOKEN']);
  for (let index = 0; index < 12; index += 1) handle.stdout.emit(`line ${index}\n`);
  handle.stderr.emit('Warning: port fallback\n');
  await registry.flush();
  assert.equal(registry.logs('dev:robot').length, 10);
  assert.deepEqual(registry.searchLogs({ query: 'PORT FALLBACK' }).map((entry) => entry.stream), ['stderr']);
  assert.equal(JSON.stringify(store.value()).includes('never-persist-me'), false);
  assert.equal(JSON.stringify(store.value()).includes('SECRET_TOKEN'), true);

  const stopped = await registry.stop('dev:robot');
  await registry.flush();
  assert.equal(stopped.phase, 'stopped');
  assert.deepEqual(handle.signals, ['SIGTERM']);
  assert.equal(registry.get('dev:robot').phase, 'stopped');
});

test('process metadata restores live PIDs as detached and dead PIDs as orphaned', async () => {
  const snapshot = {
    version: 1,
    updatedAt: 1,
    processes: [42, 43].map((pid) => ({
      metadata: {
        id: `agent:${pid}`, kind: 'agent', label: `Agent ${pid}`, cwd: '/repo', commandPreview: 'codex',
        environmentKeys: [], issuePath: null, workspaceId: 'OVK-1', tags: [], phase: 'running', pid,
        createdAt: 1, startedAt: 1, finishedAt: null, updatedAt: 1, exitCode: null, signal: null,
        error: null, logCount: 0, lastSequence: 0
      },
      logs: []
    }))
  };
  const registry = new git.LocalProcessRegistry(() => { throw new Error('should not spawn'); }, {
    store: memoryStore(snapshot),
    now: () => 10,
    isPidAlive: (pid) => pid === 42
  });
  await registry.restore();
  assert.equal(registry.get('agent:42').phase, 'detached');
  assert.equal(registry.get('agent:43').phase, 'orphaned');
});

test('process registry enforces durable log retention without dropping process metadata', async () => {
  const snapshot = {
    version: 1,
    updatedAt: 10_000,
    processes: [{
      metadata: {
        id: 'dev:aged', kind: 'dev', label: 'Aged server', cwd: '/repo', commandPreview: 'npm run dev',
        environmentKeys: [], issuePath: null, workspaceId: 'OVK-2', tags: [], phase: 'exited', pid: 42,
        createdAt: 1, startedAt: 1, finishedAt: 9_000, updatedAt: 9_000, exitCode: 0, signal: null,
        error: null, logCount: 2, lastSequence: 2
      },
      logs: [
        { processId: 'dev:aged', sequence: 1, timestamp: 7_000, stream: 'stdout', message: 'expired' },
        { processId: 'dev:aged', sequence: 2, timestamp: 9_500, stream: 'stdout', message: 'retained' }
      ]
    }]
  };
  const store = memoryStore(snapshot);
  const registry = new git.LocalProcessRegistry(() => { throw new Error('should not spawn'); }, {
    store,
    now: () => 10_000,
    maxLogAgeMs: 2_000
  });
  await registry.restore();
  await registry.flush();
  assert.equal(registry.get('dev:aged').label, 'Aged server');
  assert.deepEqual(registry.logs('dev:aged').map((entry) => entry.message), ['retained']);
  assert.equal(store.value().processes[0].metadata.logCount, 1);
});

function realExecutor(request) {
  return new Promise((resolve) => {
    execFile(request.command, [...request.args], {
      cwd: request.cwd,
      env: request.env ? { ...process.env, ...request.env } : process.env,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: request.timeoutMs
    }, (error, stdout, stderr) => {
      resolve({
        exitCode: error && typeof error.code === 'number' ? error.code : error ? 1 : 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        signal: error?.signal ?? undefined
      });
    });
  });
}

async function runGit(cwd, args) {
  const result = await realExecutor({ command: 'git', args, cwd });
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result.stdout;
}

test('temporary-repository integration: discover, status, stats, diff, create, archive, and restore', async () => {
  const sandbox = await fsp.mkdtemp(path.join(os.tmpdir(), 'ovk-git-workspace-'));
  const repoPath = path.join(sandbox, 'repo');
  const worktreePath = path.join(sandbox, 'worktree');
  const archivePath = path.join(sandbox, 'archive', 'worktree');
  try {
    await fsp.mkdir(repoPath, { recursive: true });
    await runGit(repoPath, ['init', '-b', 'main']);
    await runGit(repoPath, ['config', 'user.name', 'OVK Test']);
    await runGit(repoPath, ['config', 'user.email', 'ovk@example.invalid']);
    await fsp.writeFile(path.join(repoPath, 'tracked.txt'), 'one\n');
    await runGit(repoPath, ['add', 'tracked.txt']);
    await runGit(repoPath, ['commit', '-m', 'initial']);

    const discovery = await git.discoverRepository(realExecutor, path.join(repoPath, 'tracked.txt'));
    assert.equal(discovery.ok, true);
    const repository = discovery.repository;
    assert.equal(repository.root, repoPath);
    assert.equal(repository.headBranch, 'main');

    await fsp.writeFile(path.join(repoPath, 'tracked.txt'), 'one\ntwo\n');
    await fsp.writeFile(path.join(repoPath, 'new.txt'), 'untracked\n');
    const status = await git.getGitStatus(realExecutor, repository);
    assert.deepEqual(status.files.map((file) => file.path).sort(), ['new.txt', 'tracked.txt']);
    const stats = await git.getChangedFileStats(realExecutor, repository);
    assert.equal(stats.find((stat) => stat.path === 'tracked.txt').additions, 1);
    assert.deepEqual(stats.find((stat) => stat.path === 'new.txt').scopes, ['untracked']);
    const diff = await git.getUnifiedDiff(realExecutor, repository);
    assert.match(diff.text, /\+two/);

    const create = await git.planCreateWorktree(realExecutor, {
      repository,
      worktreePath,
      branch: 'feature/isolated',
      startPoint: 'main'
    });
    await git.executeMutationPlan(realExecutor, create, { confirmed: true, preview: create.preview });
    assert.equal((await git.inspectWorktrees(realExecutor, repository)).some((tree) => tree.path === worktreePath), true);

    await fsp.mkdir(path.dirname(archivePath), { recursive: true });
    const archive = await git.planArchiveWorktree(realExecutor, {
      repository, worktreePath, archivePath, reason: 'Integration test archive'
    });
    await git.executeMutationPlan(realExecutor, archive, { confirmed: true, preview: archive.preview });
    let trees = await git.inspectWorktrees(realExecutor, repository);
    assert.equal(trees.find((tree) => tree.path === archivePath).locked, true);

    const restore = await git.planRestoreWorktree(realExecutor, {
      repository, worktreePath: archivePath, restorePath: worktreePath
    });
    await git.executeMutationPlan(realExecutor, restore, { confirmed: true, preview: restore.preview });
    trees = await git.inspectWorktrees(realExecutor, repository);
    const restored = trees.find((tree) => tree.path === worktreePath);
    assert.equal(restored.locked, false);
    assert.equal(restored.branch, 'feature/isolated');
  } finally {
    await fsp.rm(sandbox, { recursive: true, force: true });
  }
});
