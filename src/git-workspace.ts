/**
 * Git/worktree/process substrate for Obsidian Vibe Kanban.
 *
 * This module deliberately imports neither Obsidian nor Node. Host integration
 * injects command and process adapters, while tests can use fakes or a temporary
 * repository. Every command is represented as an argv array and must be launched
 * without a shell. Read operations execute directly; mutations are immutable,
 * previewable plans which require a matching confirmation token.
 */

export interface CommandRequest {
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  stdin?: string;
  timeoutMs?: number;
  /** A cooperative cap for adapters. Results are capped again in this module. */
  maxOutputBytes?: number;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  signal?: string;
  /** True when the adapter itself stopped collecting output at its cap. */
  truncated?: boolean;
}

export type CommandExecutor = (request: CommandRequest) => Promise<CommandResult>;

export interface GitCommandOptions {
  gitCommand?: string;
  ghCommand?: string;
}

export class GitWorkspaceError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'invalid-input'
      | 'not-repository'
      | 'command-failed'
      | 'parse-error'
      | 'unsafe-operation'
      | 'authorization-required'
      | 'conflict',
    readonly details?: unknown
  ) {
    super(message);
    this.name = 'GitWorkspaceError';
  }
}

function requiredText(value: string, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new GitWorkspaceError(`${label} is required.`, 'invalid-input');
  }
  if (value.includes('\0')) {
    throw new GitWorkspaceError(`${label} may not contain a NUL byte.`, 'invalid-input');
  }
  return value.trim();
}

function gitCommand(options?: GitCommandOptions): string {
  return requiredText(options?.gitCommand ?? 'git', 'Git command');
}

function ghCommand(options?: GitCommandOptions): string {
  return requiredText(options?.ghCommand ?? 'gh', 'GitHub CLI command');
}

function gitRequest(
  repositoryOrPath: string,
  args: readonly string[],
  options?: GitCommandOptions,
  requestOptions: Omit<CommandRequest, 'command' | 'args'> = {}
): CommandRequest {
  return {
    command: gitCommand(options),
    args: ['-C', requiredText(repositoryOrPath, 'Repository path'), ...args],
    ...requestOptions
  };
}

async function checked(
  executor: CommandExecutor,
  request: CommandRequest,
  label: string
): Promise<CommandResult> {
  const result = await executor(request);
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`;
    throw new GitWorkspaceError(`${label} failed: ${detail}`, 'command-failed', { request, result });
  }
  return result;
}

function quotePreviewArgument(argument: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(argument)) return argument;
  return `'${argument.replaceAll("'", "'\\''")}'`;
}

export function formatCommandPreview(request: Pick<CommandRequest, 'command' | 'args'>): string {
  return [request.command, ...request.args].map(quotePreviewArgument).join(' ');
}

function comparablePath(value: string): string {
  const normalized = value.replaceAll('\\', '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value);
}

function requireAbsolutePath(value: string, label: string): string {
  const path = requiredText(value, label);
  if (!isAbsolutePath(path)) {
    throw new GitWorkspaceError(`${label} must be absolute.`, 'invalid-input');
  }
  return path;
}

function isPathInside(child: string, parent: string): boolean {
  const candidate = comparablePath(child);
  const root = comparablePath(parent);
  return candidate === root || candidate.startsWith(`${root}/`);
}

export interface GitRepository {
  root: string;
  gitDir: string;
  commonDir: string;
  headBranch: string | null;
  headCommit: string | null;
  bare: false;
}

export type RepositoryDiscovery =
  | { ok: true; repository: GitRepository }
  | {
      ok: false;
      reason: 'invalid-path' | 'not-repository' | 'git-unavailable' | 'unsupported-bare-repository';
      message: string;
    };

/** Discover and canonicalize the repository containing a file or directory. */
export async function discoverRepository(
  executor: CommandExecutor,
  startPath: string,
  options?: GitCommandOptions
): Promise<RepositoryDiscovery> {
  let path: string;
  try {
    path = requiredText(startPath, 'Discovery path');
  } catch (error) {
    return {
      ok: false,
      reason: 'invalid-path',
      message: error instanceof Error ? error.message : String(error)
    };
  }

  let rootResult = await executor(gitRequest(path, ['rev-parse', '--show-toplevel'], options));
  // `git -C` accepts directories only. A card can point at a file, so retry its
  // parent only for Git's explicit "not a directory" failure (never guess/ascend
  // on unrelated errors).
  if (rootResult.exitCode !== 0 && /not a directory/i.test(rootResult.stderr)) {
    const normalized = path.replaceAll('\\', '/').replace(/\/+$/, '');
    const separator = normalized.lastIndexOf('/');
    const parent = separator === 0 ? '/' : separator > 0 ? normalized.slice(0, separator) : '';
    if (parent) rootResult = await executor(gitRequest(parent, ['rev-parse', '--show-toplevel'], options));
  }
  if (rootResult.exitCode !== 0) {
    const detail = rootResult.stderr.trim() || rootResult.stdout.trim() || 'Git could not inspect this path.';
    const unavailable = rootResult.exitCode === 127 || /not found|enoent/i.test(detail);
    return {
      ok: false,
      reason: unavailable ? 'git-unavailable' : 'not-repository',
      message: detail
    };
  }

  const root = rootResult.stdout.trim();
  if (!root || !isAbsolutePath(root)) {
    return { ok: false, reason: 'not-repository', message: 'Git did not return an absolute repository root.' };
  }

  const facts = await executor(gitRequest(root, [
    'rev-parse',
    '--is-inside-work-tree',
    '--is-bare-repository',
    '--path-format=absolute',
    '--git-dir',
    '--git-common-dir'
  ], options));
  if (facts.exitCode !== 0) {
    return {
      ok: false,
      reason: 'not-repository',
      message: facts.stderr.trim() || 'Git repository validation failed.'
    };
  }
  const lines = facts.stdout.replace(/\r/g, '').trimEnd().split('\n');
  if (lines.length < 4) {
    return { ok: false, reason: 'not-repository', message: 'Git returned incomplete repository metadata.' };
  }
  const [inside, bare, gitDir, commonDir] = lines;
  if (bare === 'true' || inside !== 'true') {
    return {
      ok: false,
      reason: 'unsupported-bare-repository',
      message: 'Obsidian Vibe Kanban requires a non-bare Git worktree.'
    };
  }

  const [branchResult, commitResult] = await Promise.all([
    executor(gitRequest(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], options)),
    executor(gitRequest(root, ['rev-parse', '--verify', 'HEAD'], options))
  ]);
  return {
    ok: true,
    repository: {
      root,
      gitDir: gitDir.trim(),
      commonDir: commonDir.trim(),
      headBranch: branchResult.exitCode === 0 ? branchResult.stdout.trim() || null : null,
      headCommit: commitResult.exitCode === 0 ? commitResult.stdout.trim() || null : null,
      bare: false
    }
  };
}

export async function requireRepository(
  executor: CommandExecutor,
  startPath: string,
  options?: GitCommandOptions
): Promise<GitRepository> {
  const discovery = await discoverRepository(executor, startPath, options);
  if (!discovery.ok) {
    throw new GitWorkspaceError(discovery.message, 'not-repository', discovery);
  }
  return discovery.repository;
}

export interface GitBranchRef {
  fullName: string;
  name: string;
  commit: string;
  kind: 'local' | 'remote';
  remote: string | null;
  upstream: string | null;
  current: boolean;
}

function parseBranchRefs(output: string): GitBranchRef[] {
  const branches: GitBranchRef[] = [];
  for (const row of output.split('\n')) {
    if (!row) continue;
    const [fullName = '', name = '', commit = '', upstream = '', head = ''] = row.split('\0');
    if (!fullName || !name || !commit || fullName.endsWith('/HEAD')) continue;
    const kind = fullName.startsWith('refs/heads/') ? 'local' : 'remote';
    const remote = kind === 'remote' ? name.split('/')[0] || null : null;
    branches.push({
      fullName,
      name,
      commit,
      kind,
      remote,
      upstream: upstream || null,
      current: head.trim() === '*'
    });
  }
  return branches.sort((left, right) =>
    Number(right.current) - Number(left.current)
    || (left.kind === right.kind ? 0 : left.kind === 'local' ? -1 : 1)
    || left.name.localeCompare(right.name)
  );
}

export async function listTargetBranches(
  executor: CommandExecutor,
  repository: GitRepository,
  options?: GitCommandOptions
): Promise<GitBranchRef[]> {
  const result = await checked(executor, gitRequest(repository.root, [
    'for-each-ref',
    '--format=%(refname)%00%(refname:short)%00%(objectname)%00%(upstream:short)%00%(HEAD)',
    'refs/heads',
    'refs/remotes'
  ], options), 'Branch listing');
  return parseBranchRefs(result.stdout);
}

function branchNameProblem(value: string): string | null {
  if (!value.trim()) return 'Branch name is required.';
  if (value.startsWith('-')) return 'Branch names may not begin with a dash.';
  if (value.includes('\0') || /[\x00-\x20\x7f]/.test(value)) return 'Branch names may not contain spaces or control characters.';
  if (/[~^:?*\\[]/.test(value)) return 'Branch name contains a character Git does not allow.';
  if (value.includes('..') || value.includes('@{') || value.includes('//')) return 'Branch name contains an invalid sequence.';
  if (value.startsWith('/') || value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock')) return 'Branch name has an invalid boundary.';
  return null;
}

export interface BranchValidation {
  valid: boolean;
  input: string;
  branch?: GitBranchRef;
  reason?: string;
}

/** Validate both Git ref syntax and exact local/remote branch existence. */
export async function validateTargetBranch(
  executor: CommandExecutor,
  repository: GitRepository,
  input: string,
  options?: GitCommandOptions
): Promise<BranchValidation> {
  const name = input.trim();
  const problem = branchNameProblem(name);
  if (problem) return { valid: false, input, reason: problem };

  const format = await executor(gitRequest(repository.root, ['check-ref-format', '--branch', name], options));
  if (format.exitCode !== 0) {
    return { valid: false, input, reason: format.stderr.trim() || 'Git rejected this branch name.' };
  }
  const branches = await listTargetBranches(executor, repository, options);
  const exact = branches.find((branch) => branch.name === name || branch.fullName === name);
  return exact
    ? { valid: true, input, branch: exact }
    : { valid: false, input, reason: `Branch “${name}” does not exist.` };
}

export interface GitWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  lockReason: string | null;
  prunable: boolean;
  pruneReason: string | null;
}

export function parseWorktreePorcelain(output: string): GitWorktree[] {
  const result: GitWorktree[] = [];
  let current: GitWorktree | null = null;
  const finish = (): void => {
    if (current) result.push(current);
    current = null;
  };
  for (const field of output.replace(/\r/g, '').split('\0')) {
    if (!field) {
      finish();
      continue;
    }
    const separator = field.indexOf(' ');
    const key = separator === -1 ? field : field.slice(0, separator);
    const value = separator === -1 ? '' : field.slice(separator + 1);
    if (key === 'worktree') {
      finish();
      current = {
        path: value,
        head: null,
        branch: null,
        bare: false,
        detached: false,
        locked: false,
        lockReason: null,
        prunable: false,
        pruneReason: null
      };
      continue;
    }
    if (!current) continue;
    if (key === 'HEAD') current.head = value || null;
    else if (key === 'branch') current.branch = value.replace(/^refs\/heads\//, '') || null;
    else if (key === 'bare') current.bare = true;
    else if (key === 'detached') current.detached = true;
    else if (key === 'locked') {
      current.locked = true;
      current.lockReason = value || null;
    } else if (key === 'prunable') {
      current.prunable = true;
      current.pruneReason = value || null;
    }
  }
  finish();
  return result;
}

export async function inspectWorktrees(
  executor: CommandExecutor,
  repository: GitRepository,
  options?: GitCommandOptions
): Promise<GitWorktree[]> {
  const result = await checked(executor, gitRequest(repository.root, [
    'worktree', 'list', '--porcelain', '-z'
  ], options), 'Worktree inspection');
  return parseWorktreePorcelain(result.stdout);
}

export interface PlannedCommand {
  request: CommandRequest;
  preview: string;
}

export interface MutationPlan {
  kind:
    | 'worktree-create'
    | 'worktree-archive'
    | 'worktree-restore'
    | 'branch-create'
    | 'branch-rename'
    | 'branch-switch'
    | 'branch-merge'
    | 'branch-rebase'
    | 'branch-recovery'
    | 'branch-push'
    | 'pull-request-create'
    | 'pull-request-reply';
  label: string;
  scope: 'local-write' | 'remote-write';
  repositoryRoot: string;
  commands: readonly PlannedCommand[];
  preview: string;
  warnings: readonly string[];
}

function mutationPlan(
  plan: Omit<MutationPlan, 'commands' | 'preview'> & { requests: readonly CommandRequest[] }
): MutationPlan {
  const { requests, ...metadata } = plan;
  const commands = requests.map((request) => ({ request, preview: formatCommandPreview(request) }));
  return {
    ...metadata,
    commands,
    preview: commands.map((command) => command.preview).join('\n'),
  };
}

export interface MutationAuthorization {
  confirmed: true;
  /** Must exactly equal the plan currently shown to the user. */
  preview: string;
}

export interface MutationExecution {
  plan: MutationPlan;
  results: CommandResult[];
}

function assertMutationCommandSafe(request: CommandRequest): void {
  const args = request.args.map((value) => value.toLowerCase());
  // Every Git request created by this module starts `git -C <root> …`; gh uses a
  // different shape and may legitimately carry a field/body whose value is `-f`.
  if (args[0] !== '-c' || args.length < 3) return;
  const gitSubcommand = args[2];
  const gitArguments = args.slice(3);
  const forbidden = gitArguments.some((argument) => argument === '--force' || argument === '-f' || argument.startsWith('--force='))
    || gitSubcommand === 'reset'
    || gitSubcommand === 'clean'
    || (gitSubcommand === 'branch' && gitArguments.includes('-d'))
    || (gitSubcommand === 'worktree' && gitArguments.includes('remove'));
  if (forbidden) {
    throw new GitWorkspaceError('The mutation plan contains a forbidden destructive Git operation.', 'unsafe-operation', request);
  }
}

export async function executeMutationPlan(
  executor: CommandExecutor,
  plan: MutationPlan,
  authorization: MutationAuthorization
): Promise<MutationExecution> {
  if (authorization.confirmed !== true || authorization.preview !== plan.preview) {
    throw new GitWorkspaceError(
      'The mutation must be confirmed against the exact current command preview.',
      'authorization-required'
    );
  }
  const results: CommandResult[] = [];
  for (const command of plan.commands) {
    assertMutationCommandSafe(command.request);
    try {
      results.push(await checked(executor, command.request, plan.label));
    } catch (error) {
      throw new GitWorkspaceError(
        `${plan.label} stopped after ${results.length} of ${plan.commands.length} commands.`,
        'command-failed',
        { plan, results, cause: error }
      );
    }
  }
  return { plan, results };
}

async function localBranchExists(
  executor: CommandExecutor,
  repository: GitRepository,
  branch: string,
  options?: GitCommandOptions
): Promise<boolean> {
  const result = await executor(gitRequest(repository.root, [
    'show-ref', '--verify', '--quiet', `refs/heads/${branch}`
  ], options));
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  throw new GitWorkspaceError(result.stderr.trim() || 'Could not inspect local branches.', 'command-failed', result);
}

export interface CreateWorktreeInput {
  repository: GitRepository;
  worktreePath: string;
  branch: string;
  startPoint: string;
  mode?: 'new-branch' | 'existing-branch';
  lockAfterCreate?: boolean;
}

/** Plan a worktree add. No force/reuse/delete behavior exists in this API. */
export async function planCreateWorktree(
  executor: CommandExecutor,
  input: CreateWorktreeInput,
  options?: GitCommandOptions
): Promise<MutationPlan> {
  const path = requireAbsolutePath(input.worktreePath, 'Worktree path');
  const branch = requiredText(input.branch, 'Worktree branch');
  const branchProblem = branchNameProblem(branch);
  if (branchProblem) throw new GitWorkspaceError(branchProblem, 'invalid-input');
  if (isPathInside(path, input.repository.root)) {
    throw new GitWorkspaceError('A secondary worktree must live outside the primary repository root.', 'invalid-input');
  }

  const target = await validateTargetBranch(executor, input.repository, input.startPoint, options);
  if (!target.valid || !target.branch) {
    throw new GitWorkspaceError(target.reason ?? 'Start branch is invalid.', 'invalid-input', target);
  }
  const mode = input.mode ?? 'new-branch';
  const exists = await localBranchExists(executor, input.repository, branch, options);
  if (mode === 'new-branch' && exists) {
    throw new GitWorkspaceError(`Local branch “${branch}” already exists.`, 'conflict');
  }
  if (mode === 'existing-branch' && !exists) {
    throw new GitWorkspaceError(`Local branch “${branch}” does not exist.`, 'invalid-input');
  }
  const worktrees = await inspectWorktrees(executor, input.repository, options);
  if (worktrees.some((worktree) => comparablePath(worktree.path) === comparablePath(path))) {
    throw new GitWorkspaceError(`A registered worktree already uses “${path}”.`, 'conflict');
  }
  if (worktrees.some((worktree) => worktree.branch === branch)) {
    throw new GitWorkspaceError(`Branch “${branch}” is already checked out in another worktree.`, 'conflict');
  }

  const args = mode === 'new-branch'
    ? ['worktree', 'add', '-b', branch, path, target.branch.fullName]
    : ['worktree', 'add', path, branch];
  const requests: CommandRequest[] = [gitRequest(input.repository.root, args, options)];
  if (input.lockAfterCreate) {
    requests.push(gitRequest(input.repository.root, [
      'worktree', 'lock', '--reason', 'Managed by Obsidian Vibe Kanban', path
    ], options));
  }
  return mutationPlan({
    kind: 'worktree-create',
    label: `Create worktree for ${branch}`,
    scope: 'local-write',
    repositoryRoot: input.repository.root,
    requests,
    warnings: ['This creates a directory and a local branch; it never replaces an existing branch or worktree.']
  });
}

export interface ArchiveWorktreeInput {
  repository: GitRepository;
  worktreePath: string;
  /** Optional new location. Omitting it preserves the directory in place. */
  archivePath?: string;
  reason?: string;
}

/** Archive preserves every file by moving (optionally) and then locking the worktree. */
export async function planArchiveWorktree(
  executor: CommandExecutor,
  input: ArchiveWorktreeInput,
  options?: GitCommandOptions
): Promise<MutationPlan> {
  const source = requireAbsolutePath(input.worktreePath, 'Worktree path');
  const archivePath = input.archivePath ? requireAbsolutePath(input.archivePath, 'Archive path') : null;
  if (comparablePath(source) === comparablePath(input.repository.root)) {
    throw new GitWorkspaceError('The primary repository worktree cannot be archived.', 'unsafe-operation');
  }
  if (archivePath && isPathInside(archivePath, input.repository.root)) {
    throw new GitWorkspaceError('The archive path must live outside the primary repository root.', 'invalid-input');
  }
  if (archivePath && comparablePath(archivePath) === comparablePath(source)) {
    throw new GitWorkspaceError('Archive path must differ from the current worktree path.', 'invalid-input');
  }
  const worktrees = await inspectWorktrees(executor, input.repository, options);
  const worktree = worktrees.find((candidate) => comparablePath(candidate.path) === comparablePath(source));
  if (!worktree) throw new GitWorkspaceError('The worktree is not registered with this repository.', 'invalid-input');
  if (worktree.locked) {
    throw new GitWorkspaceError('The worktree is already locked; restore it before moving or archiving again.', 'conflict');
  }
  if (archivePath && worktrees.some((candidate) => comparablePath(candidate.path) === comparablePath(archivePath))) {
    throw new GitWorkspaceError('The archive path is already registered as a worktree.', 'conflict');
  }
  const finalPath = archivePath ?? source;
  const requests: CommandRequest[] = [];
  if (archivePath) requests.push(gitRequest(input.repository.root, ['worktree', 'move', source, archivePath], options));
  requests.push(gitRequest(input.repository.root, [
    'worktree', 'lock', '--reason', requiredText(input.reason ?? 'Archived by Obsidian Vibe Kanban', 'Archive reason'), finalPath
  ], options));
  return mutationPlan({
    kind: 'worktree-archive',
    label: `Archive worktree ${worktree.branch ?? source}`,
    scope: 'local-write',
    repositoryRoot: input.repository.root,
    requests,
    warnings: ['Archive never runs `git worktree remove`; files and the branch are preserved.']
  });
}

export interface RestoreWorktreeInput {
  repository: GitRepository;
  worktreePath: string;
  restorePath?: string;
}

export async function planRestoreWorktree(
  executor: CommandExecutor,
  input: RestoreWorktreeInput,
  options?: GitCommandOptions
): Promise<MutationPlan> {
  const source = requireAbsolutePath(input.worktreePath, 'Worktree path');
  const destination = input.restorePath ? requireAbsolutePath(input.restorePath, 'Restore path') : null;
  if (destination && isPathInside(destination, input.repository.root)) {
    throw new GitWorkspaceError('A secondary worktree must live outside the primary repository root.', 'invalid-input');
  }
  const worktrees = await inspectWorktrees(executor, input.repository, options);
  const worktree = worktrees.find((candidate) => comparablePath(candidate.path) === comparablePath(source));
  if (!worktree) throw new GitWorkspaceError('The worktree is not registered with this repository.', 'invalid-input');
  if (!worktree.locked) throw new GitWorkspaceError('The worktree is not archived/locked.', 'conflict');
  if (destination && worktrees.some((candidate) => comparablePath(candidate.path) === comparablePath(destination))) {
    throw new GitWorkspaceError('The restore path is already registered as a worktree.', 'conflict');
  }
  const requests: CommandRequest[] = [gitRequest(input.repository.root, ['worktree', 'unlock', source], options)];
  if (destination) requests.push(gitRequest(input.repository.root, ['worktree', 'move', source, destination], options));
  return mutationPlan({
    kind: 'worktree-restore',
    label: `Restore worktree ${worktree.branch ?? source}`,
    scope: 'local-write',
    repositoryRoot: input.repository.root,
    requests,
    warnings: []
  });
}

export type GitChangeKind = 'ordinary' | 'renamed' | 'unmerged' | 'untracked';

export interface GitFileStatus {
  path: string;
  originalPath: string | null;
  kind: GitChangeKind;
  indexStatus: string;
  worktreeStatus: string;
  conflict: boolean;
}

export interface GitStatus {
  branch: string | null;
  commit: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  detached: boolean;
  clean: boolean;
  files: GitFileStatus[];
  conflicts: GitFileStatus[];
}

function fixedFields(record: string, count: number): string[] {
  const fields: string[] = [];
  let remainder = record;
  for (let index = 0; index < count - 1; index += 1) {
    const separator = remainder.indexOf(' ');
    if (separator === -1) return [...fields, remainder];
    fields.push(remainder.slice(0, separator));
    remainder = remainder.slice(separator + 1);
  }
  fields.push(remainder);
  return fields;
}

function statusFromRecord(record: string, originalPath: string | null = null): GitFileStatus | null {
  const prefix = record[0];
  if (prefix === '1') {
    const fields = fixedFields(record, 9);
    if (fields.length < 9) return null;
    const xy = fields[1] ?? '..';
    return {
      path: fields[8], originalPath: null, kind: 'ordinary',
      indexStatus: xy[0] ?? '.', worktreeStatus: xy[1] ?? '.', conflict: false
    };
  }
  if (prefix === '2') {
    const fields = fixedFields(record, 10);
    if (fields.length < 10) return null;
    const xy = fields[1] ?? '..';
    return {
      path: fields[9], originalPath, kind: 'renamed',
      indexStatus: xy[0] ?? '.', worktreeStatus: xy[1] ?? '.', conflict: false
    };
  }
  if (prefix === 'u') {
    const fields = fixedFields(record, 11);
    if (fields.length < 11) return null;
    const xy = fields[1] ?? 'UU';
    return {
      path: fields[10], originalPath: null, kind: 'unmerged',
      indexStatus: xy[0] ?? 'U', worktreeStatus: xy[1] ?? 'U', conflict: true
    };
  }
  if (prefix === '?') {
    return {
      path: record.slice(2), originalPath: null, kind: 'untracked',
      indexStatus: '?', worktreeStatus: '?', conflict: false
    };
  }
  return null;
}

export function parseGitStatusPorcelain(output: string): GitStatus {
  let branch: string | null = null;
  let commit: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: GitFileStatus[] = [];
  const records = output.replace(/\r/g, '').split('\0');
  for (let index = 0; index < records.length; index += 1) {
    const compound = records[index];
    if (!compound) continue;
    const rows = compound.split('\n').filter(Boolean);
    for (const record of rows) {
      if (record.startsWith('# branch.oid ')) commit = record.slice(13) === '(initial)' ? null : record.slice(13);
      else if (record.startsWith('# branch.head ')) branch = record.slice(14) === '(detached)' ? null : record.slice(14);
      else if (record.startsWith('# branch.upstream ')) upstream = record.slice(18) || null;
      else if (record.startsWith('# branch.ab ')) {
        const match = /\+(\d+)\s+-(\d+)/.exec(record);
        if (match) {
          ahead = Number(match[1]);
          behind = Number(match[2]);
        }
      } else {
        const original = record.startsWith('2 ') ? records[++index] ?? null : null;
        const status = statusFromRecord(record, original);
        if (status) files.push(status);
      }
    }
  }
  return {
    branch,
    commit,
    upstream,
    ahead,
    behind,
    detached: branch === null,
    clean: files.length === 0,
    files,
    conflicts: files.filter((file) => file.conflict)
  };
}

export async function getGitStatus(
  executor: CommandExecutor,
  repository: GitRepository,
  options?: GitCommandOptions
): Promise<GitStatus> {
  const result = await checked(executor, gitRequest(repository.root, [
    'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'
  ], options), 'Git status');
  return parseGitStatusPorcelain(result.stdout);
}

export type ChangeStatScope = 'target' | 'staged' | 'working' | 'untracked';

export interface ChangedFileStat {
  path: string;
  previousPath: string | null;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  scopes: ChangeStatScope[];
}

interface ParsedNumstat {
  path: string;
  previousPath: string | null;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
}

export function parseNumstat(output: string): ParsedNumstat[] {
  const records = output.split('\0');
  const stats: ParsedNumstat[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record) continue;
    const firstTab = record.indexOf('\t');
    const secondTab = firstTab === -1 ? -1 : record.indexOf('\t', firstTab + 1);
    if (firstTab === -1 || secondTab === -1) continue;
    const additionsText = record.slice(0, firstTab);
    const deletionsText = record.slice(firstTab + 1, secondTab);
    let path = record.slice(secondTab + 1);
    let previousPath: string | null = null;
    if (!path) {
      previousPath = records[++index] || null;
      path = records[++index] || previousPath || '';
    }
    if (!path) continue;
    const binary = additionsText === '-' || deletionsText === '-';
    stats.push({
      path,
      previousPath,
      additions: binary ? null : Number(additionsText),
      deletions: binary ? null : Number(deletionsText),
      binary
    });
  }
  return stats;
}

export interface ChangedFileStatsOptions extends GitCommandOptions {
  baseBranch?: string;
  includeStaged?: boolean;
  includeWorkingTree?: boolean;
  includeUntracked?: boolean;
}

export async function getChangedFileStats(
  executor: CommandExecutor,
  repository: GitRepository,
  options: ChangedFileStatsOptions = {}
): Promise<ChangedFileStat[]> {
  const queries: Array<{ scope: ChangeStatScope; request: CommandRequest }> = [];
  if (options.baseBranch) {
    const base = await validateTargetBranch(executor, repository, options.baseBranch, options);
    if (!base.valid || !base.branch) {
      throw new GitWorkspaceError(base.reason ?? 'Base branch is invalid.', 'invalid-input');
    }
    queries.push({
      scope: 'target',
      request: gitRequest(repository.root, [
        'diff', '--numstat', '-z', '--find-renames', `${base.branch.fullName}...HEAD`, '--'
      ], options)
    });
  }
  if (options.includeStaged !== false) {
    queries.push({
      scope: 'staged',
      request: gitRequest(repository.root, ['diff', '--cached', '--numstat', '-z', '--find-renames', '--'], options)
    });
  }
  if (options.includeWorkingTree !== false) {
    queries.push({
      scope: 'working',
      request: gitRequest(repository.root, ['diff', '--numstat', '-z', '--find-renames', '--'], options)
    });
  }
  const merged = new Map<string, ChangedFileStat>();
  for (const query of queries) {
    const result = await checked(executor, query.request, 'Changed-file statistics');
    for (const stat of parseNumstat(result.stdout)) {
      const key = `${stat.previousPath ?? ''}\0${stat.path}`;
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, { ...stat, scopes: [query.scope] });
      } else {
        existing.binary = existing.binary || stat.binary;
        existing.additions = existing.additions === null || stat.additions === null
          ? null : existing.additions + stat.additions;
        existing.deletions = existing.deletions === null || stat.deletions === null
          ? null : existing.deletions + stat.deletions;
        if (!existing.scopes.includes(query.scope)) existing.scopes.push(query.scope);
      }
    }
  }
  if (options.includeUntracked !== false) {
    const status = await getGitStatus(executor, repository, options);
    for (const file of status.files.filter((candidate) => candidate.kind === 'untracked')) {
      const key = `\0${file.path}`;
      if (!merged.has(key)) {
        merged.set(key, {
          path: file.path,
          previousPath: null,
          additions: null,
          deletions: null,
          binary: false,
          scopes: ['untracked']
        });
      }
    }
  }
  return [...merged.values()].sort((left, right) => left.path.localeCompare(right.path));
}

export type DiffScope = 'working' | 'staged' | 'target';

export interface UnifiedDiffOptions extends GitCommandOptions {
  scope?: DiffScope;
  baseBranch?: string;
  paths?: string[];
  contextLines?: number;
  maxBytes?: number;
  maxFiles?: number;
}

export interface UnifiedDiff {
  text: string;
  truncated: boolean;
  truncationReasons: Array<'bytes' | 'files' | 'executor'>;
  totalBytes: number;
  totalFiles: number;
  includedFiles: number;
  commandPreview: string;
}

function utf8Size(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function utf8Prefix(value: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength <= maxBytes) return value;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let end = maxBytes;
  while (end > 0) {
    try {
      return decoder.decode(bytes.slice(0, end));
    } catch {
      end -= 1;
    }
  }
  return '';
}

function requireRepositoryPath(value: string): string {
  const path = requiredText(value, 'Diff path').replaceAll('\\', '/');
  if (path.startsWith('/') || /^[A-Za-z]:\//.test(path) || path === '..' || path.startsWith('../') || path.includes('/../')) {
    throw new GitWorkspaceError('Diff paths must stay relative to the repository root.', 'invalid-input');
  }
  return path;
}

function capDiff(text: string, maxBytes: number, maxFiles: number): Omit<UnifiedDiff, 'commandPreview'> {
  const starts: number[] = [];
  const matcher = /^diff --git /gm;
  for (let match = matcher.exec(text); match; match = matcher.exec(text)) starts.push(match.index);
  const totalFiles = starts.length || (text ? 1 : 0);
  let byFiles = text;
  let filesTruncated = false;
  if (starts.length > maxFiles) {
    byFiles = text.slice(0, starts[maxFiles]);
    filesTruncated = true;
  }
  const totalBytes = utf8Size(text);
  const bytesTruncated = utf8Size(byFiles) > maxBytes;
  const capped = bytesTruncated ? utf8Prefix(byFiles, maxBytes) : byFiles;
  const includedStarts = [...capped.matchAll(/^diff --git /gm)].length;
  return {
    text: capped,
    truncated: filesTruncated || bytesTruncated,
    truncationReasons: [
      ...(bytesTruncated ? ['bytes' as const] : []),
      ...(filesTruncated ? ['files' as const] : [])
    ],
    totalBytes,
    totalFiles,
    includedFiles: includedStarts || (capped ? 1 : 0)
  };
}

export async function getUnifiedDiff(
  executor: CommandExecutor,
  repository: GitRepository,
  options: UnifiedDiffOptions = {}
): Promise<UnifiedDiff> {
  const maxBytes = Math.min(Math.max(Math.trunc(options.maxBytes ?? 512_000), 1_024), 5_000_000);
  const maxFiles = Math.min(Math.max(Math.trunc(options.maxFiles ?? 100), 1), 500);
  const context = Math.min(Math.max(Math.trunc(options.contextLines ?? 3), 0), 100);
  const paths = (options.paths ?? []).map(requireRepositoryPath);
  if (paths.length > 500) throw new GitWorkspaceError('A diff request may include at most 500 paths.', 'invalid-input');
  const scope = options.scope ?? 'working';
  const args = ['diff', '--no-ext-diff', '--no-color', `--unified=${context}`];
  if (scope === 'staged') args.push('--cached');
  if (scope === 'target') {
    if (!options.baseBranch) throw new GitWorkspaceError('Target diffs require a base branch.', 'invalid-input');
    const base = await validateTargetBranch(executor, repository, options.baseBranch, options);
    if (!base.valid || !base.branch) throw new GitWorkspaceError(base.reason ?? 'Base branch is invalid.', 'invalid-input');
    args.push(`${base.branch.fullName}...HEAD`);
  }
  args.push('--', ...paths);
  const request = gitRequest(repository.root, args, options, {
    maxOutputBytes: Math.min(maxBytes * 4, 8_000_000)
  });
  const result = await checked(executor, request, 'Unified diff');
  const capped = capDiff(result.stdout, maxBytes, maxFiles);
  if (result.truncated) {
    capped.truncated = true;
    capped.truncationReasons.push('executor');
  }
  return { ...capped, commandPreview: formatCommandPreview(request) };
}

export type BranchOperation =
  | { type: 'create'; branch: string; startPoint: string }
  | { type: 'rename'; branch: string; newBranch: string }
  | { type: 'switch'; branch: string }
  | { type: 'merge'; branch: string }
  | { type: 'rebase'; branch: string }
  | { type: 'merge-abort' }
  | { type: 'merge-continue' }
  | { type: 'rebase-abort' }
  | { type: 'rebase-continue' }
  | { type: 'push'; remote: string; branch: string };

function requireBranchName(value: string, label = 'Branch'): string {
  const branch = requiredText(value, label);
  const problem = branchNameProblem(branch);
  if (problem) throw new GitWorkspaceError(problem, 'invalid-input');
  return branch;
}

async function requireExistingTarget(
  executor: CommandExecutor,
  repository: GitRepository,
  value: string,
  options?: GitCommandOptions
): Promise<GitBranchRef> {
  const validation = await validateTargetBranch(executor, repository, value, options);
  if (!validation.valid || !validation.branch) {
    throw new GitWorkspaceError(validation.reason ?? 'Branch is invalid.', 'invalid-input');
  }
  return validation.branch;
}

function requireRemoteName(value: string): string {
  const remote = requiredText(value, 'Git remote');
  if (remote.startsWith('-') || !/^[A-Za-z0-9._-]+$/.test(remote)) {
    throw new GitWorkspaceError('Git remote contains unsupported characters.', 'invalid-input');
  }
  return remote;
}

/**
 * Plan the intentionally small branch lifecycle. There is no delete, reset,
 * clean, checkout-force, or force-push operation in the union.
 */
export async function planBranchOperation(
  executor: CommandExecutor,
  repository: GitRepository,
  operation: BranchOperation,
  options?: GitCommandOptions
): Promise<MutationPlan> {
  let request: CommandRequest;
  let kind: MutationPlan['kind'];
  let label: string;
  let scope: MutationPlan['scope'] = 'local-write';
  let warnings: string[] = [];

  switch (operation.type) {
    case 'create': {
      const branch = requireBranchName(operation.branch, 'New branch');
      if (await localBranchExists(executor, repository, branch, options)) {
        throw new GitWorkspaceError(`Local branch “${branch}” already exists.`, 'conflict');
      }
      const start = await requireExistingTarget(executor, repository, operation.startPoint, options);
      request = gitRequest(repository.root, ['branch', branch, start.fullName], options);
      kind = 'branch-create';
      label = `Create branch ${branch}`;
      break;
    }
    case 'rename': {
      const branch = requireBranchName(operation.branch);
      const next = requireBranchName(operation.newBranch, 'New branch');
      if (!await localBranchExists(executor, repository, branch, options)) {
        throw new GitWorkspaceError(`Local branch “${branch}” does not exist.`, 'invalid-input');
      }
      if (await localBranchExists(executor, repository, next, options)) {
        throw new GitWorkspaceError(`Local branch “${next}” already exists.`, 'conflict');
      }
      request = gitRequest(repository.root, ['branch', '-m', branch, next], options);
      kind = 'branch-rename';
      label = `Rename ${branch} to ${next}`;
      warnings = ['Renaming a published branch does not rename its remote counterpart.'];
      break;
    }
    case 'switch': {
      const branch = await requireExistingTarget(executor, repository, operation.branch, options);
      if (branch.kind !== 'local') {
        throw new GitWorkspaceError('Switch requires an existing local branch.', 'invalid-input');
      }
      request = gitRequest(repository.root, ['switch', branch.name], options);
      kind = 'branch-switch';
      label = `Switch to ${branch.name}`;
      warnings = ['Git will refuse the switch when local changes would be overwritten.'];
      break;
    }
    case 'merge': {
      const branch = await requireExistingTarget(executor, repository, operation.branch, options);
      request = gitRequest(repository.root, ['merge', '--no-edit', branch.fullName], options);
      kind = 'branch-merge';
      label = `Merge ${branch.name}`;
      warnings = ['A merge can stop with conflicts; inspect status and resolve them explicitly.'];
      break;
    }
    case 'rebase': {
      const branch = await requireExistingTarget(executor, repository, operation.branch, options);
      request = gitRequest(repository.root, ['rebase', branch.fullName], options);
      kind = 'branch-rebase';
      label = `Rebase onto ${branch.name}`;
      warnings = ['Rebase rewrites local commit identities. The API never force-pushes rewritten commits.'];
      break;
    }
    case 'merge-abort':
      request = gitRequest(repository.root, ['merge', '--abort'], options);
      kind = 'branch-recovery';
      label = 'Abort merge';
      warnings = ['Abort restores Git’s pre-merge state; separately created uncommitted edits need external review.'];
      break;
    case 'merge-continue':
      request = gitRequest(repository.root, ['merge', '--continue'], options);
      kind = 'branch-recovery';
      label = 'Continue merge';
      break;
    case 'rebase-abort':
      request = gitRequest(repository.root, ['rebase', '--abort'], options);
      kind = 'branch-recovery';
      label = 'Abort rebase';
      warnings = ['Abort restores Git’s pre-rebase state; separately created uncommitted edits need external review.'];
      break;
    case 'rebase-continue':
      request = gitRequest(repository.root, ['rebase', '--continue'], options);
      kind = 'branch-recovery';
      label = 'Continue rebase';
      break;
    case 'push': {
      const remote = requireRemoteName(operation.remote);
      const branch = requireBranchName(operation.branch);
      if (!await localBranchExists(executor, repository, branch, options)) {
        throw new GitWorkspaceError(`Local branch “${branch}” does not exist.`, 'invalid-input');
      }
      const remoteResult = await executor(gitRequest(repository.root, ['remote', 'get-url', remote], options));
      if (remoteResult.exitCode !== 0) {
        throw new GitWorkspaceError(`Git remote “${remote}” does not exist.`, 'invalid-input');
      }
      request = gitRequest(repository.root, ['push', '--set-upstream', remote, branch], options);
      kind = 'branch-push';
      label = `Push ${branch} to ${remote}`;
      scope = 'remote-write';
      warnings = ['This publishes commits. Force and force-with-lease are intentionally unavailable.'];
      break;
    }
  }

  return mutationPlan({
    kind,
    label,
    scope,
    repositoryRoot: repository.root,
    requests: [request],
    warnings
  });
}

export interface PullRequestSummary {
  number: number;
  url: string;
  title: string;
  state: string;
  draft: boolean;
  headBranch: string;
  baseBranch: string;
  author: string | null;
  mergeState: string | null;
  reviewDecision: string | null;
}

export interface PullRequestReviewComment {
  id: number;
  nodeId: string | null;
  url: string | null;
  author: string | null;
  body: string;
  path: string | null;
  line: number | null;
  originalLine: number | null;
  side: string | null;
  startLine: number | null;
  startSide: string | null;
  inReplyToId: number | null;
  reviewId: number | null;
  createdAt: string | null;
  updatedAt: string | null;
}

function repositorySlug(value: string): string {
  const slug = requiredText(value, 'GitHub repository');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug) || slug.includes('..')) {
    throw new GitWorkspaceError('GitHub repository must be an owner/name slug.', 'invalid-input');
  }
  return slug;
}

function pullRequestSelector(value: number | string): string {
  const selector = String(value).trim();
  if (!selector || selector.startsWith('-') || /[\0\r\n]/.test(selector)) {
    throw new GitWorkspaceError('Pull request selector is invalid.', 'invalid-input');
  }
  return selector;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parsePullRequest(value: unknown): PullRequestSummary {
  const source = record(value);
  const number = Number(source.number);
  const url = String(source.url ?? '');
  if (!Number.isInteger(number) || number <= 0 || !url) {
    throw new GitWorkspaceError('GitHub CLI returned an invalid pull request object.', 'parse-error', value);
  }
  return {
    number,
    url,
    title: String(source.title ?? ''),
    state: String(source.state ?? ''),
    draft: Boolean(source.isDraft),
    headBranch: String(source.headRefName ?? ''),
    baseBranch: String(source.baseRefName ?? ''),
    author: nullableString(record(source.author).login),
    mergeState: nullableString(source.mergeStateStatus),
    reviewDecision: nullableString(source.reviewDecision)
  };
}

const PR_JSON_FIELDS = [
  'number', 'url', 'title', 'state', 'isDraft', 'headRefName', 'baseRefName',
  'author', 'mergeStateStatus', 'reviewDecision'
].join(',');

/** Read a PR through `gh`; no remote state is changed. */
export async function getPullRequest(
  executor: CommandExecutor,
  repository: GitRepository,
  repo: string,
  selector: number | string,
  options?: GitCommandOptions
): Promise<PullRequestSummary> {
  return (await getPullRequestWithPreview(executor, repository, repo, selector, options)).pullRequest;
}

export interface PullRequestLookupResult {
  commandPreview: string;
  pullRequest: PullRequestSummary;
}

/** Same lookup with the exact read-only command for an audit/details surface. */
export async function getPullRequestWithPreview(
  executor: CommandExecutor,
  repository: GitRepository,
  repo: string,
  selector: number | string,
  options?: GitCommandOptions
): Promise<PullRequestLookupResult> {
  const request: CommandRequest = {
    command: ghCommand(options),
    args: ['pr', 'view', pullRequestSelector(selector), '--repo', repositorySlug(repo), '--json', PR_JSON_FIELDS],
    cwd: repository.root
  };
  const result = await checked(executor, request, 'Pull request lookup');
  try {
    return {
      commandPreview: formatCommandPreview(request),
      pullRequest: parsePullRequest(JSON.parse(result.stdout))
    };
  } catch (error) {
    if (error instanceof GitWorkspaceError) throw error;
    throw new GitWorkspaceError('GitHub CLI returned malformed pull request JSON.', 'parse-error', result.stdout);
  }
}

function parseReviewComment(value: unknown): PullRequestReviewComment {
  const source = record(value);
  const user = record(source.user);
  return {
    id: Number(source.id),
    nodeId: nullableString(source.node_id),
    url: nullableString(source.html_url),
    author: nullableString(user.login),
    body: String(source.body ?? ''),
    path: nullableString(source.path),
    line: nullableNumber(source.line),
    originalLine: nullableNumber(source.original_line),
    side: nullableString(source.side),
    startLine: nullableNumber(source.start_line),
    startSide: nullableString(source.start_side),
    inReplyToId: nullableNumber(source.in_reply_to_id),
    reviewId: nullableNumber(source.pull_request_review_id),
    createdAt: nullableString(source.created_at),
    updatedAt: nullableString(source.updated_at)
  };
}

/** Read all inline review comments, preserving source URLs and authors. */
export async function listPullRequestReviewComments(
  executor: CommandExecutor,
  repository: GitRepository,
  repo: string,
  pullRequest: number,
  options?: GitCommandOptions
): Promise<PullRequestReviewComment[]> {
  return (await listPullRequestReviewCommentsWithPreview(
    executor, repository, repo, pullRequest, options
  )).comments;
}

export interface PullRequestCommentsResult {
  commandPreview: string;
  comments: PullRequestReviewComment[];
}

/** Same paginated lookup with its exact read-only command preview. */
export async function listPullRequestReviewCommentsWithPreview(
  executor: CommandExecutor,
  repository: GitRepository,
  repo: string,
  pullRequest: number,
  options?: GitCommandOptions
): Promise<PullRequestCommentsResult> {
  if (!Number.isInteger(pullRequest) || pullRequest <= 0) {
    throw new GitWorkspaceError('Pull request number must be a positive integer.', 'invalid-input');
  }
  const slug = repositorySlug(repo);
  const request: CommandRequest = {
    command: ghCommand(options),
    args: ['api', `repos/${slug}/pulls/${pullRequest}/comments`, '--paginate', '--slurp'],
    cwd: repository.root,
    maxOutputBytes: 5_000_000
  };
  const result = await checked(executor, request, 'Pull request review comments');
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new GitWorkspaceError('GitHub CLI returned malformed review-comment JSON.', 'parse-error', result.stdout);
  }
  const pages = Array.isArray(parsed) ? parsed : [];
  const values = pages.flatMap((page) => Array.isArray(page) ? page : [page]);
  return {
    commandPreview: formatCommandPreview(request),
    comments: values.map(parseReviewComment).filter((comment) => Number.isInteger(comment.id) && comment.id > 0)
  };
}

export interface CreatePullRequestInput {
  repository: GitRepository;
  repo: string;
  baseBranch: string;
  headBranch: string;
  title?: string;
  body?: string;
  draft?: boolean;
  fill?: boolean;
}

export async function planCreatePullRequest(
  executor: CommandExecutor,
  input: CreatePullRequestInput,
  options?: GitCommandOptions
): Promise<MutationPlan> {
  const base = await requireExistingTarget(executor, input.repository, input.baseBranch, options);
  const head = requireBranchName(input.headBranch, 'Pull request head branch');
  if (!await localBranchExists(executor, input.repository, head, options)) {
    throw new GitWorkspaceError(`Local branch “${head}” does not exist.`, 'invalid-input');
  }
  if (!input.fill && !input.title?.trim()) {
    throw new GitWorkspaceError('Pull request title is required unless fill mode is enabled.', 'invalid-input');
  }
  const args = ['pr', 'create', '--repo', repositorySlug(input.repo), '--base', base.name, '--head', head];
  if (input.draft) args.push('--draft');
  if (input.fill) args.push('--fill');
  else {
    args.push('--title', requiredText(input.title ?? '', 'Pull request title'));
    args.push('--body', input.body ?? '');
  }
  const request: CommandRequest = { command: ghCommand(options), args, cwd: input.repository.root };
  return mutationPlan({
    kind: 'pull-request-create',
    label: `Create pull request from ${head}`,
    scope: 'remote-write',
    repositoryRoot: input.repository.root,
    requests: [request],
    warnings: ['The head branch must already be pushed; this command creates remote GitHub state.']
  });
}

export async function createPullRequest(
  executor: CommandExecutor,
  plan: MutationPlan,
  authorization: MutationAuthorization,
  repository: GitRepository,
  repo: string,
  options?: GitCommandOptions
): Promise<PullRequestSummary> {
  if (plan.kind !== 'pull-request-create') {
    throw new GitWorkspaceError('Expected a pull-request-create plan.', 'invalid-input');
  }
  const execution = await executeMutationPlan(executor, plan, authorization);
  const output = execution.results.at(-1)?.stdout ?? '';
  const url = output.match(/https:\/\/github\.com\/[^\s]+\/pull\/\d+/)?.[0];
  if (!url) {
    throw new GitWorkspaceError('GitHub CLI created no recognizable pull request URL.', 'parse-error', output);
  }
  return getPullRequest(executor, repository, repo, url, options);
}

export interface PullRequestReplyInput {
  repository: GitRepository;
  repo: string;
  pullRequest: number;
  commentId: number;
  body: string;
}

export function planPullRequestReviewReply(
  input: PullRequestReplyInput,
  options?: GitCommandOptions
): MutationPlan {
  if (!Number.isInteger(input.pullRequest) || input.pullRequest <= 0) {
    throw new GitWorkspaceError('Pull request number must be a positive integer.', 'invalid-input');
  }
  if (!Number.isInteger(input.commentId) || input.commentId <= 0) {
    throw new GitWorkspaceError('Review comment ID must be a positive integer.', 'invalid-input');
  }
  const slug = repositorySlug(input.repo);
  const request: CommandRequest = {
    command: ghCommand(options),
    args: [
      'api', '--method', 'POST',
      `repos/${slug}/pulls/${input.pullRequest}/comments/${input.commentId}/replies`,
      '--raw-field', `body=${requiredText(input.body, 'Reply body')}`
    ],
    cwd: input.repository.root
  };
  return mutationPlan({
    kind: 'pull-request-reply',
    label: `Reply to review comment ${input.commentId}`,
    scope: 'remote-write',
    repositoryRoot: input.repository.root,
    requests: [request],
    warnings: ['This posts a visible GitHub review reply.']
  });
}

export async function replyToPullRequestReviewComment(
  executor: CommandExecutor,
  plan: MutationPlan,
  authorization: MutationAuthorization
): Promise<PullRequestReviewComment> {
  if (plan.kind !== 'pull-request-reply') {
    throw new GitWorkspaceError('Expected a pull-request-reply plan.', 'invalid-input');
  }
  const execution = await executeMutationPlan(executor, plan, authorization);
  const output = execution.results.at(-1)?.stdout ?? '';
  try {
    const comment = parseReviewComment(JSON.parse(output));
    if (!Number.isInteger(comment.id) || comment.id <= 0) throw new Error('missing id');
    return comment;
  } catch {
    throw new GitWorkspaceError('GitHub CLI returned malformed review-comment JSON.', 'parse-error', output);
  }
}

export interface LocalDiffReviewComment {
  id: string;
  path: string;
  side: 'old' | 'new';
  startLine: number;
  endLine?: number;
  body: string;
  createdAt: string;
  resolved?: boolean;
}

/** Deterministic prompt block for hunk-level local review feedback. */
export function formatDiffReviewPrompt(comments: readonly LocalDiffReviewComment[]): string {
  const active = comments
    .filter((comment) => !comment.resolved)
    .map((comment) => ({
      ...comment,
      path: requireRepositoryPath(comment.path),
      body: requiredText(comment.body, 'Review comment'),
      startLine: Math.max(1, Math.trunc(comment.startLine)),
      endLine: Math.max(Math.max(1, Math.trunc(comment.startLine)), Math.trunc(comment.endLine ?? comment.startLine))
    }))
    .sort((left, right) =>
      left.path.localeCompare(right.path)
      || left.startLine - right.startLine
      || left.id.localeCompare(right.id)
    );
  if (!active.length) return '';
  const rows = active.map((comment, index) => {
    const range = comment.endLine === comment.startLine
      ? `line ${comment.startLine}`
      : `lines ${comment.startLine}-${comment.endLine}`;
    return `${index + 1}. ${comment.path} (${comment.side} side, ${range})\n${comment.body}`;
  });
  return [
    '<diff-review-comments>',
    'Address each unresolved review comment. Preserve unrelated user changes and explain any comment you cannot satisfy.',
    ...rows,
    '</diff-review-comments>'
  ].join('\n\n');
}

export type ManagedProcessKind = 'setup' | 'dev' | 'agent' | 'cleanup' | 'other';
export type ManagedProcessPhase =
  | 'starting'
  | 'running'
  | 'stopping'
  | 'exited'
  | 'failed'
  | 'stopped'
  | 'detached'
  | 'orphaned';
export type ProcessLogStream = 'stdout' | 'stderr' | 'system';

export interface ProcessStartSpec {
  id: string;
  kind: ManagedProcessKind;
  label: string;
  command: string;
  args?: readonly string[];
  cwd: string;
  env?: Readonly<Record<string, string | undefined>>;
  issuePath?: string;
  workspaceId?: string;
  tags?: readonly string[];
  detached?: boolean;
}

export interface ProcessMetadata {
  id: string;
  kind: ManagedProcessKind;
  label: string;
  cwd: string;
  commandPreview: string;
  /** Environment values are deliberately never persisted. */
  environmentKeys: string[];
  issuePath: string | null;
  workspaceId: string | null;
  tags: string[];
  phase: ManagedProcessPhase;
  pid: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  updatedAt: number;
  exitCode: number | null;
  signal: string | null;
  error: string | null;
  logCount: number;
  lastSequence: number;
}

export interface ProcessLogEntry {
  processId: string;
  sequence: number;
  timestamp: number;
  stream: ProcessLogStream;
  message: string;
}

export interface PersistedProcessRecord {
  metadata: ProcessMetadata;
  logs: ProcessLogEntry[];
}

export interface ProcessRegistrySnapshot {
  version: 1;
  updatedAt: number;
  processes: PersistedProcessRecord[];
}

export interface ProcessRegistryStore {
  load(): Promise<ProcessRegistrySnapshot | null>;
  save(snapshot: ProcessRegistrySnapshot): Promise<void>;
}

export interface ManagedProcessStream {
  on(event: 'data', listener: (chunk: { toString(): string } | string) => void): void;
}

export interface ManagedProcessHandle {
  pid?: number;
  stdout?: ManagedProcessStream | null;
  stderr?: ManagedProcessStream | null;
  on(event: 'spawn', listener: () => void): void;
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): void;
  on(event: 'error', listener: (error: unknown) => void): void;
  kill(signal?: 'SIGTERM' | 'SIGINT'): boolean;
}

export type ProcessSpawner = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env?: Readonly<Record<string, string | undefined>>;
    detached?: boolean;
    stdio: ['ignore', 'pipe', 'pipe'];
    shell: false;
  }
) => ManagedProcessHandle;

export interface ProcessRegistryOptions {
  store?: ProcessRegistryStore;
  now?: () => number;
  maxLogEntriesPerProcess?: number;
  maxLogLineCharacters?: number;
  /** Drop log rows older than this duration while keeping process metadata. */
  maxLogAgeMs?: number;
  /** Used only while restoring metadata; no signal or handle is attached. */
  isPidAlive?: (pid: number) => boolean | Promise<boolean>;
}

interface TrackedProcess {
  metadata: ProcessMetadata;
  logs: ProcessLogEntry[];
  handle: ManagedProcessHandle | null;
  partial: Record<'stdout' | 'stderr', string>;
}

export interface ProcessLogSearch {
  query?: string;
  processIds?: readonly string[];
  kinds?: readonly ManagedProcessKind[];
  streams?: readonly ProcessLogStream[];
  since?: number;
  until?: number;
  limit?: number;
}

function processId(value: string): string {
  const id = requiredText(value, 'Process ID');
  if (id.length > 160 || !/^[A-Za-z0-9_.:@-]+$/.test(id)) {
    throw new GitWorkspaceError('Process ID contains unsupported characters.', 'invalid-input');
  }
  return id;
}

function processKind(value: unknown): value is ManagedProcessKind {
  return ['setup', 'dev', 'agent', 'cleanup', 'other'].includes(String(value));
}

function processPhase(value: unknown): value is ManagedProcessPhase {
  return [
    'starting', 'running', 'stopping', 'exited', 'failed', 'stopped', 'detached', 'orphaned'
  ].includes(String(value));
}

function logStream(value: unknown): value is ProcessLogStream {
  return ['stdout', 'stderr', 'system'].includes(String(value));
}

function cloneMetadata(metadata: ProcessMetadata): ProcessMetadata {
  return {
    ...metadata,
    environmentKeys: [...metadata.environmentKeys],
    tags: [...metadata.tags]
  };
}

function cloneLog(entry: ProcessLogEntry): ProcessLogEntry {
  return { ...entry };
}

function validMetadata(value: unknown): value is ProcessMetadata {
  const source = record(value);
  return typeof source.id === 'string'
    && processKind(source.kind)
    && typeof source.label === 'string'
    && typeof source.cwd === 'string'
    && typeof source.commandPreview === 'string'
    && processPhase(source.phase)
    && typeof source.createdAt === 'number'
    && typeof source.updatedAt === 'number';
}

function validLog(value: unknown): value is ProcessLogEntry {
  const source = record(value);
  return typeof source.processId === 'string'
    && typeof source.sequence === 'number'
    && typeof source.timestamp === 'number'
    && logStream(source.stream)
    && typeof source.message === 'string';
}

/**
 * In-memory process ownership plus a bounded durable projection. The store is an
 * interface so the Obsidian host can persist atomically without coupling this
 * module to a particular filesystem API.
 */
export class LocalProcessRegistry {
  private readonly tracked = new Map<string, TrackedProcess>();
  private readonly now: () => number;
  private readonly maxLogs: number;
  private readonly maxLine: number;
  private readonly maxLogAge: number | null;
  private readonly store?: ProcessRegistryStore;
  private readonly isPidAlive?: ProcessRegistryOptions['isPidAlive'];
  private persistence: Promise<void> = Promise.resolve();
  private persistenceError: unknown = null;

  constructor(private readonly spawn: ProcessSpawner, options: ProcessRegistryOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.maxLogs = Math.min(Math.max(Math.trunc(options.maxLogEntriesPerProcess ?? 2_000), 10), 20_000);
    this.maxLine = Math.min(Math.max(Math.trunc(options.maxLogLineCharacters ?? 16_000), 256), 100_000);
    this.maxLogAge = Number.isFinite(options.maxLogAgeMs) && Number(options.maxLogAgeMs) > 0
      ? Math.max(1_000, Number(options.maxLogAgeMs))
      : null;
    this.store = options.store;
    this.isPidAlive = options.isPidAlive;
  }

  async restore(): Promise<ProcessMetadata[]> {
    if (!this.store) return [];
    const snapshot = await this.store.load();
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.processes)) return [];
    const restored: ProcessMetadata[] = [];
    for (const persisted of snapshot.processes) {
      if (!persisted || !validMetadata(persisted.metadata)) continue;
      const metadata = cloneMetadata(persisted.metadata);
      let wasAlive = false;
      if (['starting', 'running', 'stopping', 'detached'].includes(metadata.phase) && metadata.pid && this.isPidAlive) {
        try {
          wasAlive = await this.isPidAlive(metadata.pid);
        } catch {
          wasAlive = false;
        }
      }
      if (['starting', 'running', 'stopping', 'detached'].includes(metadata.phase)) {
        metadata.phase = wasAlive ? 'detached' : 'orphaned';
        metadata.updatedAt = this.now();
        if (!wasAlive) metadata.error = metadata.error ?? 'Process was active before restart but is no longer observable.';
      }
      const cutoff = this.maxLogAge === null ? Number.NEGATIVE_INFINITY : this.now() - this.maxLogAge;
      const logs = (Array.isArray(persisted.logs) ? persisted.logs : [])
        .filter(validLog)
        .filter((entry) => entry.timestamp >= cutoff)
        .slice(-this.maxLogs)
        .map(cloneLog);
      metadata.logCount = logs.length;
      metadata.lastSequence = Math.max(metadata.lastSequence || 0, ...logs.map((entry) => entry.sequence), 0);
      this.tracked.set(metadata.id, {
        metadata,
        logs,
        handle: null,
        partial: { stdout: '', stderr: '' }
      });
      restored.push(cloneMetadata(metadata));
    }
    await this.queuePersist();
    return restored;
  }

  async start(spec: ProcessStartSpec): Promise<ProcessMetadata> {
    const id = processId(spec.id);
    if (this.tracked.has(id)) {
      throw new GitWorkspaceError(`Process ID “${id}” already exists.`, 'conflict');
    }
    if (!processKind(spec.kind)) throw new GitWorkspaceError('Unknown process kind.', 'invalid-input');
    const command = requiredText(spec.command, 'Process command');
    const cwd = requireAbsolutePath(spec.cwd, 'Process working directory');
    const args = [...(spec.args ?? [])];
    for (const argument of args) {
      if (typeof argument !== 'string' || argument.includes('\0')) {
        throw new GitWorkspaceError('Process arguments must be strings without NUL bytes.', 'invalid-input');
      }
    }
    const timestamp = this.now();
    const metadata: ProcessMetadata = {
      id,
      kind: spec.kind,
      label: requiredText(spec.label, 'Process label'),
      cwd,
      commandPreview: formatCommandPreview({ command, args }),
      environmentKeys: Object.keys(spec.env ?? {}).sort(),
      issuePath: spec.issuePath?.trim() || null,
      workspaceId: spec.workspaceId?.trim() || null,
      tags: [...new Set((spec.tags ?? []).map((tag) => tag.trim()).filter(Boolean))],
      phase: 'starting',
      pid: null,
      createdAt: timestamp,
      startedAt: null,
      finishedAt: null,
      updatedAt: timestamp,
      exitCode: null,
      signal: null,
      error: null,
      logCount: 0,
      lastSequence: 0
    };
    const tracked: TrackedProcess = {
      metadata,
      logs: [],
      handle: null,
      partial: { stdout: '', stderr: '' }
    };
    this.tracked.set(id, tracked);
    await this.queuePersist();
    try {
      const handle = this.spawn(command, args, {
        cwd,
        env: spec.env,
        detached: spec.detached,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false
      });
      tracked.handle = handle;
      metadata.pid = typeof handle.pid === 'number' ? handle.pid : null;
      metadata.phase = 'running';
      metadata.startedAt = this.now();
      metadata.updatedAt = metadata.startedAt;
      this.appendLine(tracked, 'system', `Started ${metadata.commandPreview}`, metadata.startedAt);

      handle.stdout?.on('data', (chunk) => this.appendChunk(tracked, 'stdout', chunk.toString()));
      handle.stderr?.on('data', (chunk) => this.appendChunk(tracked, 'stderr', chunk.toString()));
      handle.on('spawn', () => {
        metadata.pid = typeof handle.pid === 'number' ? handle.pid : metadata.pid;
        metadata.phase = 'running';
        metadata.startedAt ??= this.now();
        metadata.updatedAt = this.now();
        void this.queuePersist();
      });
      handle.on('error', (error) => {
        this.flushPartial(tracked);
        metadata.phase = 'failed';
        metadata.error = error instanceof Error ? error.message : String(error);
        metadata.finishedAt = this.now();
        metadata.updatedAt = metadata.finishedAt;
        this.appendLine(tracked, 'system', `Process error: ${metadata.error}`, metadata.updatedAt);
        void this.queuePersist();
      });
      handle.on('exit', (code, signal) => {
        this.flushPartial(tracked);
        metadata.exitCode = code;
        metadata.signal = signal;
        metadata.finishedAt = this.now();
        metadata.updatedAt = metadata.finishedAt;
        if (metadata.phase === 'stopping') metadata.phase = 'stopped';
        else metadata.phase = code === 0 ? 'exited' : 'failed';
        if (metadata.phase === 'failed' && !metadata.error) {
          metadata.error = `Process exited with ${code === null ? signal ?? 'an unknown result' : `code ${code}`}.`;
        }
        this.appendLine(
          tracked,
          'system',
          `Process ${metadata.phase}${code === null ? '' : ` (exit ${code})`}.`,
          metadata.updatedAt
        );
        tracked.handle = null;
        void this.queuePersist();
      });
      await this.queuePersist();
      return cloneMetadata(metadata);
    } catch (error) {
      metadata.phase = 'failed';
      metadata.error = error instanceof Error ? error.message : String(error);
      metadata.finishedAt = this.now();
      metadata.updatedAt = metadata.finishedAt;
      this.appendLine(tracked, 'system', `Could not start process: ${metadata.error}`, metadata.updatedAt);
      await this.queuePersist();
      throw new GitWorkspaceError(`Could not start ${metadata.label}: ${metadata.error}`, 'command-failed', error);
    }
  }

  /** Track a process owned by another durable worker without pretending to own its handle. */
  async trackDetached(spec: ProcessStartSpec, pid: number | null): Promise<ProcessMetadata> {
    const id = processId(spec.id);
    if (this.tracked.has(id)) throw new GitWorkspaceError(`Process ID “${id}” already exists.`, 'conflict');
    if (!processKind(spec.kind)) throw new GitWorkspaceError('Unknown process kind.', 'invalid-input');
    const timestamp = this.now();
    const command = requiredText(spec.command, 'Process command');
    const args = [...(spec.args ?? [])];
    const metadata: ProcessMetadata = {
      id,
      kind: spec.kind,
      label: requiredText(spec.label, 'Process label'),
      cwd: requireAbsolutePath(spec.cwd, 'Process working directory'),
      commandPreview: formatCommandPreview({ command, args }),
      environmentKeys: Object.keys(spec.env ?? {}).sort(),
      issuePath: spec.issuePath?.trim() || null,
      workspaceId: spec.workspaceId?.trim() || null,
      tags: [...new Set((spec.tags ?? []).map((tag) => tag.trim()).filter(Boolean))],
      phase: 'detached',
      pid,
      createdAt: timestamp,
      startedAt: timestamp,
      finishedAt: null,
      updatedAt: timestamp,
      exitCode: null,
      signal: null,
      error: null,
      logCount: 0,
      lastSequence: 0
    };
    this.tracked.set(id, {
      metadata,
      logs: [],
      handle: null,
      partial: { stdout: '', stderr: '' }
    });
    await this.queuePersist();
    return cloneMetadata(metadata);
  }

  async stop(id: string, signal: 'SIGTERM' | 'SIGINT' = 'SIGTERM'): Promise<ProcessMetadata> {
    const tracked = this.tracked.get(processId(id));
    if (!tracked) throw new GitWorkspaceError(`Unknown process “${id}”.`, 'invalid-input');
    if (!tracked.handle || !['starting', 'running'].includes(tracked.metadata.phase)) {
      throw new GitWorkspaceError('This registry does not own a live handle for the process.', 'conflict');
    }
    tracked.metadata.phase = 'stopping';
    tracked.metadata.updatedAt = this.now();
    this.appendLine(tracked, 'system', `Requested ${signal}.`, tracked.metadata.updatedAt);
    const accepted = tracked.handle.kill(signal);
    if (!accepted) {
      tracked.metadata.phase = 'running';
      tracked.metadata.error = `The process rejected ${signal}.`;
      tracked.metadata.updatedAt = this.now();
      await this.queuePersist();
      throw new GitWorkspaceError(tracked.metadata.error, 'command-failed');
    }
    await this.queuePersist();
    return cloneMetadata(tracked.metadata);
  }

  /** Update state for a detached process from its owning worker/poller. */
  async markDetachedFinished(
    id: string,
    result: { exitCode: number | null; signal?: string | null; error?: string }
  ): Promise<ProcessMetadata> {
    const tracked = this.tracked.get(processId(id));
    if (!tracked) throw new GitWorkspaceError(`Unknown process “${id}”.`, 'invalid-input');
    if (tracked.handle) throw new GitWorkspaceError('Owned processes finish through their process handle.', 'conflict');
    tracked.metadata.exitCode = result.exitCode;
    tracked.metadata.signal = result.signal ?? null;
    tracked.metadata.error = result.error ?? null;
    tracked.metadata.phase = result.error || (result.exitCode !== null && result.exitCode !== 0) ? 'failed' : 'exited';
    tracked.metadata.finishedAt = this.now();
    tracked.metadata.updatedAt = tracked.metadata.finishedAt;
    this.appendLine(tracked, 'system', `Detached process ${tracked.metadata.phase}.`, tracked.metadata.updatedAt);
    await this.queuePersist();
    return cloneMetadata(tracked.metadata);
  }

  async ingestLog(
    id: string,
    stream: ProcessLogStream,
    text: string,
    timestamp = this.now()
  ): Promise<void> {
    const tracked = this.tracked.get(processId(id));
    if (!tracked) throw new GitWorkspaceError(`Unknown process “${id}”.`, 'invalid-input');
    if (!logStream(stream)) throw new GitWorkspaceError('Unknown log stream.', 'invalid-input');
    const normalized = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = normalized.split('\n');
    for (const line of lines) {
      if (line) this.appendLine(tracked, stream, line, timestamp);
    }
    await this.queuePersist();
  }

  list(filter: { kinds?: readonly ManagedProcessKind[]; phases?: readonly ManagedProcessPhase[] } = {}): ProcessMetadata[] {
    return [...this.tracked.values()]
      .map((entry) => entry.metadata)
      .filter((metadata) => !filter.kinds || filter.kinds.includes(metadata.kind))
      .filter((metadata) => !filter.phases || filter.phases.includes(metadata.phase))
      .sort((left, right) => right.updatedAt - left.updatedAt || left.label.localeCompare(right.label))
      .map(cloneMetadata);
  }

  get(id: string): ProcessMetadata | null {
    const tracked = this.tracked.get(id);
    return tracked ? cloneMetadata(tracked.metadata) : null;
  }

  logs(id: string): ProcessLogEntry[] {
    this.pruneExpiredLogs();
    return (this.tracked.get(id)?.logs ?? []).map(cloneLog);
  }

  searchLogs(search: ProcessLogSearch = {}): ProcessLogEntry[] {
    this.pruneExpiredLogs();
    const query = search.query?.trim().toLocaleLowerCase() ?? '';
    const matches: ProcessLogEntry[] = [];
    for (const tracked of this.tracked.values()) {
      if (search.processIds && !search.processIds.includes(tracked.metadata.id)) continue;
      if (search.kinds && !search.kinds.includes(tracked.metadata.kind)) continue;
      for (const entry of tracked.logs) {
        if (search.streams && !search.streams.includes(entry.stream)) continue;
        if (search.since !== undefined && entry.timestamp < search.since) continue;
        if (search.until !== undefined && entry.timestamp > search.until) continue;
        if (query && !entry.message.toLocaleLowerCase().includes(query)) continue;
        matches.push(cloneLog(entry));
      }
    }
    matches.sort((left, right) => left.timestamp - right.timestamp || left.sequence - right.sequence);
    const limit = Math.min(Math.max(Math.trunc(search.limit ?? 500), 1), 5_000);
    return matches.slice(-limit);
  }

  snapshot(): ProcessRegistrySnapshot {
    this.pruneExpiredLogs();
    return {
      version: 1,
      updatedAt: this.now(),
      processes: [...this.tracked.values()].map((tracked) => ({
        metadata: cloneMetadata(tracked.metadata),
        logs: tracked.logs.map(cloneLog)
      }))
    };
  }

  async flush(): Promise<void> {
    await this.persistence;
    if (this.persistenceError) {
      const error = this.persistenceError;
      this.persistenceError = null;
      throw new GitWorkspaceError(`Process registry persistence failed: ${String(error)}`, 'command-failed', error);
    }
  }

  private appendChunk(tracked: TrackedProcess, stream: 'stdout' | 'stderr', chunk: string): void {
    const combined = tracked.partial[stream] + String(chunk).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = combined.split('\n');
    tracked.partial[stream] = lines.pop() ?? '';
    const timestamp = this.now();
    for (const line of lines) this.appendLine(tracked, stream, line, timestamp);
    if (tracked.partial[stream].length > this.maxLine) {
      this.appendLine(tracked, stream, tracked.partial[stream], timestamp);
      tracked.partial[stream] = '';
    }
    void this.queuePersist();
  }

  private flushPartial(tracked: TrackedProcess): void {
    const timestamp = this.now();
    for (const stream of ['stdout', 'stderr'] as const) {
      if (tracked.partial[stream]) this.appendLine(tracked, stream, tracked.partial[stream], timestamp);
      tracked.partial[stream] = '';
    }
  }

  private appendLine(
    tracked: TrackedProcess,
    stream: ProcessLogStream,
    message: string,
    timestamp: number
  ): void {
    const clean = message.length > this.maxLine ? `${message.slice(0, this.maxLine)}…` : message;
    tracked.metadata.lastSequence += 1;
    tracked.logs.push({
      processId: tracked.metadata.id,
      sequence: tracked.metadata.lastSequence,
      timestamp,
      stream,
      message: clean
    });
    if (tracked.logs.length > this.maxLogs) tracked.logs.splice(0, tracked.logs.length - this.maxLogs);
    tracked.metadata.logCount = tracked.logs.length;
    tracked.metadata.updatedAt = timestamp;
  }

  private pruneExpiredLogs(): void {
    if (this.maxLogAge === null) return;
    const cutoff = this.now() - this.maxLogAge;
    for (const tracked of this.tracked.values()) {
      const firstRetained = tracked.logs.findIndex((entry) => entry.timestamp >= cutoff);
      if (firstRetained === 0) continue;
      if (firstRetained < 0) tracked.logs.length = 0;
      else tracked.logs.splice(0, firstRetained);
      tracked.metadata.logCount = tracked.logs.length;
    }
  }

  private queuePersist(): Promise<void> {
    if (!this.store) return Promise.resolve();
    const snapshot = this.snapshot();
    this.persistence = this.persistence
      .catch(() => undefined)
      .then(() => this.store?.save(snapshot))
      .then(() => { this.persistenceError = null; })
      .catch((error) => { this.persistenceError = error; });
    return this.persistence;
  }
}
