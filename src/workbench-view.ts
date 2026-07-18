import { ItemView, Notice, TFile, WorkspaceLeaf, setIcon } from 'obsidian';
import { parseUnifiedDiff, type StructuredDiffFile, type StructuredDiffLine } from './diff-model';
import {
  createPullRequest,
  discoverRepository,
  executeMutationPlan,
  getChangedFileStats,
  getGitStatus,
  getPullRequestWithPreview,
  getUnifiedDiff,
  inspectWorktrees,
  listPullRequestReviewCommentsWithPreview,
  listTargetBranches,
  planArchiveWorktree,
  planBranchOperation,
  planCreatePullRequest,
  planCreateWorktree,
  planPullRequestReviewReply,
  planRestoreWorktree,
  replyToPullRequestReviewComment,
  type GitRepository,
  type GitStatus,
  type MutationPlan,
  type PullRequestSummary
} from './git-workspace';
import {
  buildIssueRelationGraph,
  getChildProgress,
  planLinkExistingChild,
  planRelationshipLink,
  projectBaseBlockedState,
  type IssueRelationshipKind,
  type MarkdownIssueRecord,
  type MetadataPatch
} from './issue-relations';
import { ConfirmActionModal, NotePickerModal, TextInputModal } from './modals';
import { buildReviewPrompt, type ReviewComment } from './review-comments';
import { taskTelemetryFromTranscript, taskTelemetryProgress } from './task-telemetry';
import type ObsidianVibeKanbanPlugin from './main';
import type { IssueData } from './types';

export const VIBE_KANBAN_WORKBENCH_VIEW_TYPE = 'obsidian-vibe-kanban-workbench';
type WorkbenchTab = 'overview' | 'changes' | 'processes' | 'relations' | 'pull-request';

const TABS: Array<[WorkbenchTab, string, string]> = [
  ['overview', 'Overview', 'layout-dashboard'],
  ['changes', 'Changes', 'file-diff'],
  ['processes', 'Processes', 'activity'],
  ['relations', 'Relations', 'workflow'],
  ['pull-request', 'Pull request', 'git-pull-request']
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeBranch(id: string): string {
  return `vibe/${id.toLowerCase().replace(/[^a-z0-9._/-]+/g, '-').replace(/^-+|-+$/g, '') || 'issue'}`;
}

function defaultWorktreePath(repository: GitRepository, issue: IssueData, configuredRoot: string): string {
  const root = repository.root.replace(/\/+$/, '');
  const parent = root.slice(0, root.lastIndexOf('/')) || '/';
  const repoName = root.split('/').pop() ?? 'repo';
  const suffix = `${repoName}-${issue.id.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`;
  const base = configuredRoot.trim().replace(/\/+$/, '');
  return base ? `${base}/${suffix}` : `${parent}/${suffix}`;
}

function prLocation(value: string): { slug: string; selector: string } | null {
  const match = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(value);
  return match ? { slug: match[1].replace(/\.git$/, ''), selector: match[2] } : null;
}

export class VibeKanbanWorkbenchView extends ItemView {
  private issuePath = '';
  private issue: IssueData | null = null;
  private tab: WorkbenchTab = 'overview';
  private repository: GitRepository | null = null;
  private gitStatus: GitStatus | null = null;
  private renderVersion = 0;

  constructor(leaf: WorkspaceLeaf, readonly plugin: ObsidianVibeKanbanPlugin) { super(leaf); }

  getViewType(): string { return VIBE_KANBAN_WORKBENCH_VIEW_TYPE; }
  getDisplayText(): string { return this.issue ? `Workbench · ${this.issue.id}` : 'Vibe Kanban workbench'; }
  getIcon(): string { return 'panels-top-left'; }
  getState(): Record<string, unknown> { return { path: this.issuePath, tab: this.tab }; }

  async setState(state: unknown): Promise<void> {
    const candidate = state as { path?: string; tab?: WorkbenchTab } | null;
    if (typeof candidate?.path === 'string') this.issuePath = candidate.path;
    if (TABS.some(([id]) => id === candidate?.tab)) this.tab = candidate!.tab!;
    await this.render();
  }

  async onOpen(): Promise<void> {
    this.contentEl.addClass('ovk-workbench');
    this.registerEvent(this.app.metadataCache.on('changed', (file) => {
      if (file.path === this.issuePath) void this.render();
    }));
    this.registerInterval(window.setInterval(() => {
      if (this.tab === 'processes' && !this.contentEl.contains(document.activeElement)) void this.render();
    }, 1500));
    await this.render();
  }

  async showIssue(file: TFile, tab?: WorkbenchTab): Promise<void> {
    this.issuePath = file.path;
    if (tab) this.tab = tab;
    this.repository = null;
    this.gitStatus = null;
    await this.render();
  }

  private async render(): Promise<void> {
    const version = ++this.renderVersion;
    const root = this.contentEl;
    root.empty();
    const file = this.app.vault.getAbstractFileByPath(this.issuePath);
    if (!(file instanceof TFile)) {
      root.createDiv({ cls: 'ovk-workbench-empty', text: 'Open an issue card to use its workbench.' });
      return;
    }
    this.issue = await this.plugin.store.toIssue(file);
    if (version !== this.renderVersion) return;
    this.renderHeader(root, file, this.issue);
    this.renderTabs(root);
    const body = root.createDiv({ cls: 'ovk-workbench-body' });
    try {
      if (this.tab === 'overview') await this.renderOverview(body, file, this.issue);
      else if (this.tab === 'changes') await this.renderChanges(body, file, this.issue);
      else if (this.tab === 'processes') await this.renderProcesses(body, this.issue);
      else if (this.tab === 'relations') await this.renderRelations(body, file, this.issue);
      else await this.renderPullRequest(body, file, this.issue);
    } catch (error) {
      this.renderError(body, error);
    }
  }

  private renderHeader(parent: HTMLElement, file: TFile, issue: IssueData): void {
    const head = parent.createDiv({ cls: 'ovk-workbench-head' });
    const identity = head.createDiv({ cls: 'ovk-workbench-identity' });
    identity.createSpan({ cls: 'ovk-workbench-id', text: issue.id });
    identity.createEl('h2', { text: issue.basename });
    if (issue.needsAttention) {
      const badge = identity.createSpan({ cls: 'ovk-workbench-attention', attr: { title: issue.attentionDetail } });
      setIcon(badge.createSpan(), 'bell-ring');
      badge.createSpan({ text: issue.attentionReason || 'attention' });
    }
    const actions = head.createDiv({ cls: 'ovk-workbench-head-actions' });
    const action = (label: string, icon: string, fn: () => void) => {
      const button = actions.createEl('button', { cls: 'ovk-button', attr: { type: 'button' } });
      setIcon(button.createSpan(), icon);
      button.createSpan({ text: label });
      button.onclick = fn;
    };
    if (issue.needsAttention) action('Clear attention', 'check', () => void this.plugin.clearIssueAttention(file).then(() => this.render()));
    action('Agent', 'bot', () => void this.plugin.openAgentChat(file));
    action('Open card', 'file-text', () => void this.plugin.openIssue(file, 'same'));
  }

  private renderTabs(parent: HTMLElement): void {
    const tabs = parent.createDiv({ cls: 'ovk-workbench-tabs', attr: { role: 'tablist' } });
    for (const [id, label, icon] of TABS) {
      const tab = tabs.createEl('button', { cls: `ovk-workbench-tab${id === this.tab ? ' is-active' : ''}`, attr: { type: 'button', role: 'tab', 'aria-selected': String(id === this.tab) } });
      setIcon(tab.createSpan(), icon);
      tab.createSpan({ text: label });
      tab.onclick = () => { this.tab = id; void this.render(); };
    }
  }

  private section(parent: HTMLElement, title: string, icon: string): HTMLElement {
    const section = parent.createDiv({ cls: 'ovk-workbench-section' });
    const heading = section.createDiv({ cls: 'ovk-workbench-section-title' });
    setIcon(heading.createSpan(), icon);
    heading.createSpan({ text: title });
    return section;
  }

  private renderError(parent: HTMLElement, error: unknown): void {
    const box = parent.createDiv({ cls: 'ovk-workbench-error' });
    setIcon(box.createSpan(), 'alert-triangle');
    box.createSpan({ text: errorMessage(error) });
  }

  private async ensureRepository(issue: IssueData, force = false): Promise<GitRepository | null> {
    if (this.repository && !force) return this.repository;
    const executor = this.plugin.gitExecutor;
    if (!executor) return null;
    const start = issue.worktree || issue.repository || issue.workspace;
    if (!start) return null;
    const discovered = await discoverRepository(executor, start);
    this.repository = discovered.ok ? discovered.repository : null;
    return this.repository;
  }

  private fact(parent: HTMLElement, label: string, value: string, title = ''): void {
    const row = parent.createDiv({ cls: 'ovk-workbench-fact', attr: title ? { title } : undefined });
    row.createSpan({ cls: 'ovk-workbench-fact-label', text: label });
    row.createSpan({ cls: 'ovk-workbench-fact-value', text: value || '—' });
  }

  private async renderOverview(parent: HTMLElement, file: TFile, issue: IssueData): Promise<void> {
    const repoSection = this.section(parent, 'Repository and isolated workspace', 'git-branch');
    const picker = repoSection.createDiv({ cls: 'ovk-workbench-form-row' });
    const path = picker.createEl('input', { attr: { type: 'text', placeholder: '/absolute/path/to/repository', list: 'ovk-workbench-workspaces' } });
    path.value = issue.repository || issue.workspace;
    const list = picker.createEl('datalist', { attr: { id: 'ovk-workbench-workspaces' } });
    for (const workspace of new Set([...this.plugin.settings.knownWorkspaces, issue.workspace].filter(Boolean))) list.createEl('option', { attr: { value: workspace } });
    const discover = picker.createEl('button', { text: 'Discover', cls: 'ovk-button', attr: { type: 'button' } });
    discover.onclick = () => void this.discoverAndSave(file, path.value);

    const repository = await this.ensureRepository(issue);
    if (!repository) {
      repoSection.createDiv({ cls: 'ovk-workbench-hint', text: this.plugin.gitExecutor ? 'Choose a Git repository or worktree to enable status, diff, and isolation.' : 'Git tools require Obsidian desktop with Node process access.' });
      await this.renderSessionTelemetry(parent, issue);
      return;
    }

    const facts = repoSection.createDiv({ cls: 'ovk-workbench-facts' });
    this.fact(facts, 'Repository', repository.root);
    this.fact(facts, 'Current branch', repository.headBranch ?? 'detached');
    this.fact(facts, 'Target branch', issue.targetBranch || repository.headBranch || 'not selected');
    this.fact(facts, 'Card worktree', issue.worktree || 'not created');
    this.fact(facts, 'Pull request', issue.pullRequestState || issue.pullRequest || 'none', issue.pullRequest);

    const branches = await listTargetBranches(this.plugin.gitExecutor!, repository);
    const branchRow = repoSection.createDiv({ cls: 'ovk-workbench-form-row' });
    const target = branchRow.createEl('select');
    target.createEl('option', { value: '', text: 'Select target branch…' });
    for (const branch of branches) target.createEl('option', { value: branch.name, text: `${branch.name}${branch.kind === 'remote' ? ' · remote' : ''}` });
    target.value = issue.targetBranch || repository.headBranch || '';
    target.onchange = () => void this.plugin.store.update(file, { targetBranch: target.value }).then(() => this.render());
    const refresh = branchRow.createEl('button', { text: 'Refresh Git facts', cls: 'ovk-button', attr: { type: 'button' } });
    refresh.onclick = () => { this.repository = null; void this.render(); };

    const worktrees = await inspectWorktrees(this.plugin.gitExecutor!, repository);
    const selectedWorktree = worktrees.find((candidate) => candidate.path === issue.worktree);
    const worktreeActions = repoSection.createDiv({ cls: 'ovk-workbench-actions' });
    if (!issue.worktree) {
      const create = worktreeActions.createEl('button', { text: 'Create isolated worktree…', cls: 'ovk-button mod-cta', attr: { type: 'button' } });
      create.onclick = () => void this.prepareWorktreeCreate(file, issue, repository);
    } else if (selectedWorktree?.locked) {
      const restore = worktreeActions.createEl('button', { text: 'Restore worktree…', cls: 'ovk-button', attr: { type: 'button' } });
      restore.onclick = () => void this.prepareWorktreeRestore(file, issue, repository);
    } else {
      const archive = worktreeActions.createEl('button', { text: 'Archive worktree…', cls: 'ovk-button', attr: { type: 'button' } });
      archive.onclick = () => void this.prepareWorktreeArchive(file, issue, repository);
    }
    this.renderBranchActions(repoSection, file, issue, repository);

    this.gitStatus = await getGitStatus(this.plugin.gitExecutor!, repository);
    this.renderStatus(this.section(parent, 'Read-only Git status', 'circle-gauge'), this.gitStatus, repository, issue);
    await this.renderSessionTelemetry(parent, issue);
  }

  private async discoverAndSave(file: TFile, value: string): Promise<void> {
    if (!this.plugin.gitExecutor) return;
    const result = await discoverRepository(this.plugin.gitExecutor, value.trim());
    if (!result.ok) { new Notice(result.message); return; }
    this.repository = result.repository;
    await this.plugin.store.update(file, {
      repository: result.repository.root,
      targetBranch: result.repository.headBranch ?? '',
      workspace: value.trim()
    });
    if (!this.plugin.settings.knownWorkspaces.includes(value.trim())) {
      this.plugin.settings.knownWorkspaces.push(value.trim());
      await this.plugin.saveSettings();
    }
    await this.render();
  }

  private async prepareWorktreeCreate(file: TFile, issue: IssueData, repository: GitRepository): Promise<void> {
    const target = issue.targetBranch || repository.headBranch;
    if (!target) { new Notice('Choose a target branch first.'); return; }
    const branch = safeBranch(issue.id);
    const path = defaultWorktreePath(repository, issue, this.plugin.settings.worktreeRoot);
    new TextInputModal(this.app, 'Create isolated worktree', 'Absolute worktree path', path, async (worktreePath) => {
      const plan = await planCreateWorktree(this.plugin.gitExecutor!, { repository, worktreePath, branch, startPoint: target, mode: 'new-branch', lockAfterCreate: false });
      this.confirmPlan(plan, async () => {
        await executeMutationPlan(this.plugin.gitExecutor!, plan, { confirmed: true, preview: plan.preview });
        await this.plugin.store.update(file, { repository: repository.root, targetBranch: target, worktree: worktreePath, workspace: worktreePath, branch });
        this.repository = null;
        await this.render();
      });
    }).open();
  }

  private async prepareWorktreeArchive(file: TFile, issue: IssueData, repository: GitRepository): Promise<void> {
    const plan = await planArchiveWorktree(this.plugin.gitExecutor!, { repository, worktreePath: issue.worktree, reason: `Archived from ${issue.id}` });
    this.confirmPlan(plan, async () => {
      await executeMutationPlan(this.plugin.gitExecutor!, plan, { confirmed: true, preview: plan.preview });
      await this.plugin.setIssueAttention(file, 'review', 'The card worktree is archived and locked.');
      await this.render();
    });
  }

  private async prepareWorktreeRestore(_file: TFile, issue: IssueData, repository: GitRepository): Promise<void> {
    const plan = await planRestoreWorktree(this.plugin.gitExecutor!, { repository, worktreePath: issue.worktree });
    this.confirmPlan(plan, async () => {
      await executeMutationPlan(this.plugin.gitExecutor!, plan, { confirmed: true, preview: plan.preview });
      await this.render();
    });
  }

  private renderBranchActions(parent: HTMLElement, file: TFile, issue: IssueData, repository: GitRepository): void {
    const details = parent.createEl('details', { cls: 'ovk-branch-actions' });
    const summary = details.createEl('summary', { text: 'Branch lifecycle and recovery' });
    setIcon(summary.createSpan({ cls: 'ovk-branch-actions-icon' }), 'git-branch');
    const row = details.createDiv({ cls: 'ovk-workbench-form-row' });
    const operation = row.createEl('select');
    for (const [value, label] of [['create', 'Create branch'], ['rename', 'Rename branch'], ['switch', 'Switch branch'], ['merge', 'Merge branch'], ['rebase', 'Rebase onto branch'], ['push', 'Push branch']] as const) operation.createEl('option', { value, text: label });
    const branch = row.createEl('input', { attr: { type: 'text', placeholder: 'Branch' } });
    branch.value = issue.branch || repository.headBranch || '';
    const extra = row.createEl('input', { attr: { type: 'text', placeholder: 'Start point / new name / remote' } });
    extra.value = issue.targetBranch || 'main';
    const preview = row.createEl('button', { text: 'Preview', cls: 'ovk-button', attr: { type: 'button' } });
    const syncPlaceholder = () => {
      extra.placeholder = operation.value === 'create' ? 'Start point'
        : operation.value === 'rename' ? 'New branch name'
          : operation.value === 'push' ? 'Remote (origin)' : 'Not used';
      extra.disabled = ['switch', 'merge', 'rebase'].includes(operation.value);
      if (operation.value === 'push' && (!extra.value || extra.value === issue.targetBranch)) extra.value = 'origin';
    };
    operation.onchange = syncPlaceholder;
    syncPlaceholder();
    preview.onclick = () => void (async () => {
      try {
        const type = operation.value;
        const op = type === 'create' ? { type, branch: branch.value, startPoint: extra.value } as const
          : type === 'rename' ? { type, branch: branch.value, newBranch: extra.value } as const
            : type === 'switch' ? { type, branch: branch.value } as const
              : type === 'merge' ? { type, branch: branch.value } as const
                : type === 'rebase' ? { type, branch: branch.value } as const
                  : { type: 'push', branch: branch.value, remote: extra.value || 'origin' } as const;
        const plan = await planBranchOperation(this.plugin.gitExecutor!, repository, op);
        this.confirmPlan(plan, async () => {
          await executeMutationPlan(this.plugin.gitExecutor!, plan, { confirmed: true, preview: plan.preview });
          if (type === 'switch') await this.plugin.store.update(file, { branch: branch.value });
          if (type === 'rename' && issue.branch === branch.value) await this.plugin.store.update(file, { branch: extra.value });
          this.repository = null;
          await this.render();
        });
      } catch (error) { new Notice(errorMessage(error)); }
    })();
  }

  private confirmPlan(plan: MutationPlan, run: () => Promise<void>): void {
    const warnings = plan.warnings.length ? `\n\n${plan.warnings.join('\n')}` : '';
    new ConfirmActionModal(
      this.app,
      plan.label,
      `Review the exact command before confirming:\n\n${plan.preview}${warnings}`,
      plan.scope === 'remote-write' ? 'Run remote action' : 'Run command',
      async () => {
        try { await run(); new Notice(`${plan.label} completed.`); }
        catch (error) { new Notice(errorMessage(error)); }
      },
      plan.scope === 'remote-write'
    ).open();
  }

  private renderStatus(parent: HTMLElement, status: GitStatus, repository: GitRepository, issue: IssueData): void {
    const summary = parent.createDiv({ cls: `ovk-git-summary${status.clean ? ' is-clean' : ''}` });
    summary.createSpan({ text: status.clean ? 'Clean' : `${status.files.length} changed file${status.files.length === 1 ? '' : 's'}` });
    summary.createSpan({ text: `${status.branch ?? 'detached'}${status.upstream ? ` ↔ ${status.upstream}` : ''}` });
    if (status.ahead || status.behind) summary.createSpan({ text: `↑${status.ahead} ↓${status.behind}` });
    if (status.conflicts.length) {
      const conflicts = parent.createDiv({ cls: 'ovk-git-conflicts' });
      conflicts.createDiv({ text: `${status.conflicts.length} conflict${status.conflicts.length === 1 ? '' : 's'} need recovery` });
      for (const file of status.conflicts) conflicts.createDiv({ text: file.path, cls: 'ovk-git-conflict-file' });
      const actions = conflicts.createDiv({ cls: 'ovk-workbench-actions' });
      for (const [label, type] of [['Continue merge', 'merge-continue'], ['Abort merge', 'merge-abort'], ['Continue rebase', 'rebase-continue'], ['Abort rebase', 'rebase-abort']] as const) {
        const button = actions.createEl('button', { text: label, cls: 'ovk-button', attr: { type: 'button' } });
        button.onclick = () => void planBranchOperation(this.plugin.gitExecutor!, repository, { type }).then((plan) => this.confirmPlan(plan, async () => {
          await executeMutationPlan(this.plugin.gitExecutor!, plan, { confirmed: true, preview: plan.preview });
          await this.render();
        })).catch((error) => new Notice(errorMessage(error)));
      }
      void this.plugin.setIssueAttention(this.app.vault.getAbstractFileByPath(issue.path) as TFile, 'conflict', `${status.conflicts.length} Git conflict(s) require recovery.`);
    }
    const table = parent.createDiv({ cls: 'ovk-git-status-list' });
    for (const changed of status.files) {
      const row = table.createDiv({ cls: `ovk-git-status-row${changed.conflict ? ' is-conflict' : ''}` });
      row.createSpan({ cls: 'ovk-git-code', text: `${changed.indexStatus}${changed.worktreeStatus}` });
      row.createSpan({ text: changed.path });
    }
  }

  private async renderSessionTelemetry(parent: HTMLElement, issue: IssueData): Promise<void> {
    const section = this.section(parent, 'Agent and task telemetry', 'activity');
    if (!issue.sessions.length) { section.createDiv({ cls: 'ovk-workbench-hint', text: 'No agent sessions yet.' }); return; }
    for (const session of issue.sessions) {
      const row = section.createDiv({ cls: 'ovk-telemetry-row' });
      const phase = row.createSpan({ cls: `ovk-telemetry-phase is-${session.phase}` });
      setIcon(phase, session.phase === 'running' ? 'loader-circle' : session.phase === 'error' ? 'triangle-alert' : 'message-square');
      row.createSpan({ cls: 'ovk-telemetry-title', text: session.title });
      row.createSpan({ text: `${session.agent} · ${session.runner?.resolvedModel || session.model} · ${session.phase}` });
      if (session.runner?.providerSessionId) row.createSpan({ cls: 'ovk-telemetry-native', text: `native ${session.runner.providerSessionId.slice(0, 12)}` });
      const tasks = taskTelemetryFromTranscript(await this.plugin.transcripts.load(session.id));
      if (tasks.length) {
        const progress = taskTelemetryProgress(tasks);
        const taskList = section.createDiv({ cls: 'ovk-task-telemetry' });
        taskList.createDiv({ cls: 'ovk-task-telemetry-summary', text: `${progress.completed}/${progress.total} agent tasks complete` });
        for (const task of tasks.slice(0, 20)) {
          const taskRow = taskList.createDiv({ cls: `ovk-task-telemetry-row is-${task.status}` });
          setIcon(taskRow.createSpan(), task.status === 'completed' ? 'check' : task.status === 'in-progress' ? 'loader-circle' : task.status === 'blocked' ? 'circle-slash-2' : 'circle');
          taskRow.createSpan({ text: task.label });
          taskRow.createSpan({ cls: 'ovk-task-telemetry-source', text: task.source });
        }
      }
    }
  }

  private async renderChanges(parent: HTMLElement, file: TFile, issue: IssueData): Promise<void> {
    const repository = await this.ensureRepository(issue);
    if (!repository || !this.plugin.gitExecutor) { this.renderError(parent, 'Choose a valid repository in Overview first.'); return; }
    const controls = this.section(parent, 'Changed-file telemetry', 'files');
    const scopeRow = controls.createDiv({ cls: 'ovk-workbench-form-row' });
    const scope = scopeRow.createEl('select');
    scope.createEl('option', { value: 'working', text: 'Working tree' });
    scope.createEl('option', { value: 'staged', text: 'Staged' });
    if (issue.targetBranch) scope.createEl('option', { value: 'target', text: `Compared with ${issue.targetBranch}` });
    const refresh = scopeRow.createEl('button', { text: 'Refresh diff', cls: 'ovk-button', attr: { type: 'button' } });

    const statsHost = controls.createDiv({ cls: 'ovk-change-stats' });
    const diffHost = this.section(parent, 'Structured diff review', 'file-diff');
    const renderDiff = async () => {
      statsHost.empty();
      diffHost.querySelectorAll('.ovk-diff-files, .ovk-workbench-hint').forEach((node) => node.remove());
      const stats = await getChangedFileStats(this.plugin.gitExecutor!, repository, { baseBranch: issue.targetBranch || undefined });
      for (const stat of stats) {
        const row = statsHost.createDiv({ cls: 'ovk-change-stat' });
        row.createSpan({ text: stat.path });
        row.createSpan({ cls: 'ovk-change-add', text: stat.additions === null ? 'binary/untracked' : `+${stat.additions}` });
        if (stat.deletions !== null) row.createSpan({ cls: 'ovk-change-del', text: `−${stat.deletions}` });
        row.createSpan({ cls: 'ovk-change-scopes', text: stat.scopes.join(', ') });
      }
      const selected = scope.value as 'working' | 'staged' | 'target';
      const diff = await getUnifiedDiff(this.plugin.gitExecutor!, repository, { scope: selected, baseBranch: selected === 'target' ? issue.targetBranch : undefined });
      if (!diff.text) diffHost.createDiv({ cls: 'ovk-workbench-hint', text: 'No textual diff in this scope.' });
      else this.renderStructuredDiff(diffHost, file, parseUnifiedDiff(diff.text));
      if (diff.truncated) diffHost.createDiv({ cls: 'ovk-workbench-warning', text: `Diff capped (${diff.truncationReasons.join(', ')}). Use the shown Git command externally for the full output: ${diff.commandPreview}` });
      await this.renderReviewComments(parent, file);
    };
    refresh.onclick = () => void renderDiff().catch((error) => this.renderError(diffHost, error));
    scope.onchange = () => void renderDiff().catch((error) => this.renderError(diffHost, error));
    await renderDiff();
  }

  private renderStructuredDiff(parent: HTMLElement, file: TFile, files: StructuredDiffFile[]): void {
    const list = parent.createDiv({ cls: 'ovk-diff-files' });
    for (const changed of files) {
      const details = list.createEl('details', { cls: 'ovk-diff-file' });
      details.open = true;
      const summary = details.createEl('summary');
      setIcon(summary.createSpan(), 'file-code');
      summary.createSpan({ text: changed.newPath || changed.oldPath });
      for (const hunk of changed.hunks) {
        const block = details.createDiv({ cls: 'ovk-diff-hunk' });
        block.createDiv({ cls: 'ovk-diff-hunk-head', text: hunk.header });
        for (const line of hunk.lines) this.renderDiffLine(block, file, changed, line);
      }
    }
  }

  private renderDiffLine(parent: HTMLElement, file: TFile, changed: StructuredDiffFile, line: StructuredDiffLine): void {
    const row = parent.createEl('button', { cls: `ovk-diff-line is-${line.kind}`, attr: { type: 'button', title: line.kind === 'meta' ? '' : 'Add inline review comment' } });
    row.createSpan({ cls: 'ovk-diff-old', text: line.oldLine?.toString() ?? '' });
    row.createSpan({ cls: 'ovk-diff-new', text: line.newLine?.toString() ?? '' });
    row.createEl('code', { text: line.text });
    if (line.kind === 'meta') { row.disabled = true; return; }
    row.onclick = () => new TextInputModal(this.app, 'Inline review comment', `${changed.newPath || changed.oldPath}:${line.newLine ?? line.oldLine}`, '', async (body) => {
      await this.plugin.reviewComments.add({
        issuePath: file.path,
        filePath: changed.newPath || changed.oldPath,
        line: line.newLine ?? line.oldLine ?? 1,
        side: line.kind === 'deletion' ? 'old' : 'new',
        body
      });
      await this.render();
    }).open();
  }

  private async renderReviewComments(parent: HTMLElement, file: TFile): Promise<void> {
    if (parent.querySelector('.ovk-review-comments')) return;
    const comments = await this.plugin.reviewComments.list(file.path);
    const section = this.section(parent, `Review comments (${comments.filter((comment) => !comment.resolved).length} open)`, 'messages-square');
    section.addClass('ovk-review-comments');
    if (!comments.length) { section.createDiv({ cls: 'ovk-workbench-hint', text: 'Click any diff line to leave a local review comment.' }); return; }
    for (const comment of comments) this.renderReviewComment(section, file, comment);
    const prompt = buildReviewPrompt(comments);
    if (prompt) {
      const send = section.createEl('button', { text: 'Send open comments to agent', cls: 'ovk-button mod-cta', attr: { type: 'button' } });
      send.onclick = () => void this.plugin.prefillAgent(file, prompt);
    }
  }

  private renderReviewComment(parent: HTMLElement, file: TFile, comment: ReviewComment): void {
    const row = parent.createDiv({ cls: `ovk-review-comment${comment.resolved ? ' is-resolved' : ''}` });
    row.createDiv({ cls: 'ovk-review-comment-loc', text: `${comment.filePath}:${comment.line} · ${comment.side}` });
    row.createDiv({ cls: 'ovk-review-comment-body', text: comment.body });
    const actions = row.createDiv({ cls: 'ovk-review-comment-actions' });
    const resolve = actions.createEl('button', { text: comment.resolved ? 'Reopen' : 'Resolve', cls: 'ovk-button', attr: { type: 'button' } });
    resolve.onclick = () => void this.plugin.reviewComments.update(file.path, comment.id, { resolved: !comment.resolved }).then(() => this.render());
    const edit = actions.createEl('button', { text: 'Edit', cls: 'ovk-button', attr: { type: 'button' } });
    edit.onclick = () => new TextInputModal(this.app, 'Edit review comment', 'Comment', comment.body, async (body) => {
      await this.plugin.reviewComments.update(file.path, comment.id, { body }); await this.render();
    }).open();
    const remove = actions.createEl('button', { text: 'Remove', cls: 'ovk-button', attr: { type: 'button' } });
    remove.onclick = () => void this.plugin.reviewComments.remove(file.path, comment.id).then(() => this.render());
  }

  private async renderProcesses(parent: HTMLElement, issue: IssueData): Promise<void> {
    const registry = this.plugin.processes;
    if (!registry) { this.renderError(parent, 'Process monitoring requires Obsidian desktop with Node process access.'); return; }
    const start = this.section(parent, 'Start a project process', 'play');
    const form = start.createDiv({ cls: 'ovk-process-start' });
    const label = form.createEl('input', { attr: { type: 'text', placeholder: 'Label (for example: dev server)' } });
    const command = form.createEl('input', { attr: { type: 'text', placeholder: 'Executable (for example: npm)' } });
    const args = form.createEl('textarea', { attr: { rows: '3', placeholder: 'One argument per line\nrun\ndev' } });
    const cwd = form.createEl('input', { attr: { type: 'text', placeholder: 'Absolute working directory' } });
    cwd.value = issue.worktree || issue.workspace || issue.repository;
    const launch = form.createEl('button', { text: 'Start monitored process', cls: 'ovk-button mod-cta', attr: { type: 'button' } });
    launch.onclick = async () => {
      try {
        await registry.start({
          id: `issue-${issue.id.toLowerCase()}-${Date.now().toString(36)}`,
          kind: 'dev',
          label: label.value.trim() || command.value.trim(),
          command: command.value.trim(),
          args: args.value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean),
          cwd: cwd.value.trim(),
          issuePath: issue.path,
          workspaceId: issue.worktree || issue.repository,
          tags: [issue.id]
        });
        await this.render();
      } catch (error) { new Notice(errorMessage(error)); }
    };

    const monitor = this.section(parent, 'Process monitor and searchable logs', 'activity');
    const search = monitor.createEl('input', { cls: 'ovk-process-search', attr: { type: 'search', placeholder: 'Search all process logs…' } });
    const processList = monitor.createDiv({ cls: 'ovk-process-list' });
    const logHost = monitor.createEl('pre', { cls: 'ovk-process-logs' });
    const renderLogs = () => {
      const logs = registry.searchLogs({ query: search.value, limit: 500 });
      logHost.setText(logs.map((entry) => `${new Date(entry.timestamp).toLocaleTimeString()} ${entry.stream.padEnd(6)} ${entry.message}`).join('\n') || 'No matching logs.');
    };
    search.oninput = renderLogs;
    for (const process of registry.list()) {
      const row = processList.createDiv({ cls: `ovk-process-row is-${process.phase}` });
      const top = row.createDiv({ cls: 'ovk-process-row-head' });
      top.createSpan({ cls: 'ovk-process-label', text: process.label });
      top.createSpan({ cls: 'ovk-process-phase', text: process.phase });
      row.createDiv({ cls: 'ovk-process-command', text: process.commandPreview });
      row.createDiv({ cls: 'ovk-process-meta', text: `${process.cwd} · pid ${process.pid ?? '—'} · ${process.logCount} logs` });
      if (process.phase === 'running') {
        const stop = row.createEl('button', { text: 'Stop', cls: 'ovk-button', attr: { type: 'button' } });
        stop.onclick = () => void registry.stop(process.id).then(() => this.render()).catch((error) => new Notice(errorMessage(error)));
      }
    }
    renderLogs();
  }

  private async issueRecords(): Promise<{ issues: IssueData[]; records: MarkdownIssueRecord[] }> {
    const issues = await this.plugin.store.all();
    const records = await Promise.all(issues.map(async (issue) => {
      const file = this.app.vault.getAbstractFileByPath(issue.path);
      const frontmatter = file instanceof TFile
        ? this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined
        : undefined;
      return {
        path: issue.path,
        basename: issue.basename,
        frontmatter: { ...(frontmatter ?? {}) },
        body: file instanceof TFile ? await this.app.vault.cachedRead(file) : ''
      } satisfies MarkdownIssueRecord;
    }));
    return { issues, records };
  }

  private async renderRelations(parent: HTMLElement, file: TFile, issue: IssueData): Promise<void> {
    const { issues, records } = await this.issueRecords();
    const graph = buildIssueRelationGraph(records);
    const node = graph.nodes.find((candidate) => candidate.path === issue.path);
    if (!node) { this.renderError(parent, 'This issue is missing from the relationship graph.'); return; }
    const hierarchy = this.section(parent, 'Sub-issues and progress', 'list-tree');
    const progress = getChildProgress(graph, node);
    const meter = hierarchy.createDiv({ cls: 'ovk-relation-progress' });
    meter.createSpan({ text: `${progress.completed}/${progress.total} complete` });
    const bar = meter.createDiv({ cls: 'ovk-relation-progress-bar' });
    bar.createDiv({ cls: 'ovk-relation-progress-fill', attr: { style: `width:${progress.total ? Math.round(progress.completed / progress.total * 100) : 0}%` } });
    for (const child of graph.nodes.filter((candidate) => candidate.parent?.targetKey === node.key)) {
      const row = hierarchy.createEl('button', { cls: 'ovk-relation-row', attr: { type: 'button' } });
      row.createSpan({ text: child.id });
      row.createSpan({ text: child.basename });
      row.createSpan({ text: child.status });
      row.onclick = () => {
        const childFile = this.app.vault.getAbstractFileByPath(child.path);
        if (childFile instanceof TFile) void this.showIssue(childFile, 'relations');
      };
    }
    const hierarchyActions = hierarchy.createDiv({ cls: 'ovk-workbench-actions' });
    const createChild = hierarchyActions.createEl('button', { text: 'Create sub-issue', cls: 'ovk-button', attr: { type: 'button' } });
    createChild.onclick = () => this.plugin.openSubtask(file);
    const linkChild = hierarchyActions.createEl('button', { text: 'Link existing', cls: 'ovk-button', attr: { type: 'button' } });
    linkChild.onclick = () => this.pickIssue(issues, issue.path, 'Link existing sub-issue', async (target) => {
      const result = planLinkExistingChild(graph, node, target.path);
      if (!result.ok) throw new Error(result.errors.map((error) => error.message).join('\n'));
      await this.applyRelationPatches(result.plan.patches, records);
    });

    const relations = this.section(parent, 'Typed relationships', 'workflow');
    const displays: Array<[string, typeof node.relationships.blockedBy]> = [
      ['Blocked by', node.relationships.blockedBy],
      ['Blocks', node.relationships.blocks],
      ['Related', node.relationships.related],
      ['Duplicate of', node.relationships.duplicateOf],
      ['Duplicated by', node.relationships.duplicatedBy]
    ];
    for (const [label, values] of displays) {
      const row = relations.createDiv({ cls: 'ovk-relation-type' });
      row.createSpan({ cls: 'ovk-relation-type-label', text: label });
      const links = row.createDiv({ cls: 'ovk-relation-links' });
      if (!values.length) links.createSpan({ cls: 'ovk-workbench-muted', text: 'None' });
      for (const ref of values) links.createSpan({ cls: `ovk-relation-chip${ref.resolved ? '' : ' is-unresolved'}`, text: ref.link || ref.raw });
    }
    const relationActions = relations.createDiv({ cls: 'ovk-workbench-actions' });
    const actions: Array<[string, IssueRelationshipKind]> = [['Add blocker', 'blocked-by'], ['Add blocked issue', 'blocks'], ['Add related', 'related'], ['Mark duplicate', 'duplicate']];
    for (const [label, kind] of actions) {
      const button = relationActions.createEl('button', { text: label, cls: 'ovk-button', attr: { type: 'button' } });
      button.onclick = () => this.pickIssue(issues, issue.path, label, async (target) => {
        const result = planRelationshipLink(graph, node, kind, target.path);
        if (!result.ok) throw new Error(result.errors.map((error) => error.message).join('\n'));
        await this.applyRelationPatches(result.plan.patches, records);
      });
    }
    if (graph.problems.length) {
      const problems = this.section(parent, `Relationship diagnostics (${graph.problems.length})`, 'triangle-alert');
      for (const problem of graph.problems) problems.createDiv({ cls: 'ovk-relation-problem', text: problem.message });
    }

    const issueActions = this.section(parent, 'Issue actions', 'ellipsis');
    const buttons = issueActions.createDiv({ cls: 'ovk-workbench-actions' });
    const duplicate = buttons.createEl('button', { text: 'Duplicate issue', cls: 'ovk-button', attr: { type: 'button' } });
    duplicate.onclick = () => void this.plugin.duplicateIssue(file);
    const trash = buttons.createEl('button', { text: 'Move issue to Obsidian trash…', cls: 'ovk-button is-danger', attr: { type: 'button' } });
    trash.onclick = () => this.plugin.confirmTrashIssue(file);
  }

  private pickIssue(issues: IssueData[], excludePath: string, heading: string, choose: (issue: IssueData) => Promise<void>): void {
    const files = issues.filter((issue) => issue.path !== excludePath).map((issue) => this.app.vault.getAbstractFileByPath(issue.path)).filter((file): file is TFile => file instanceof TFile);
    new NotePickerModal(this.app, files, (file) => {
      const issue = issues.find((candidate) => candidate.path === file.path);
      if (issue) void choose(issue).then(() => this.render()).catch((error) => new Notice(errorMessage(error)));
    }, heading).open();
  }

  private async applyRelationPatches(patches: MetadataPatch[], records: MarkdownIssueRecord[]): Promise<void> {
    await this.plugin.applyMetadataPatches(patches);
    const graph = buildIssueRelationGraph(records.map((record) => {
      const patch = patches.find((candidate) => candidate.path === record.path);
      return patch ? { ...record, frontmatter: { ...record.frontmatter, ...patch.set } } : record;
    }));
    await this.plugin.applyMetadataPatches(projectBaseBlockedState(graph));
  }

  private async renderPullRequest(parent: HTMLElement, file: TFile, issue: IssueData): Promise<void> {
    const repository = await this.ensureRepository(issue);
    if (!repository || !this.plugin.gitExecutor) { this.renderError(parent, 'Choose a valid repository in Overview first.'); return; }
    const known = prLocation(issue.pullRequest);
    const lookup = this.section(parent, 'GitHub pull request', 'git-pull-request');
    const row = lookup.createDiv({ cls: 'ovk-workbench-form-row' });
    const slug = row.createEl('input', { attr: { type: 'text', placeholder: 'owner/repository' } });
    slug.value = known?.slug ?? '';
    const selector = row.createEl('input', { attr: { type: 'text', placeholder: 'PR number, URL, or branch' } });
    selector.value = known?.selector ?? issue.branch;
    const find = row.createEl('button', { text: 'Load PR', cls: 'ovk-button', attr: { type: 'button' } });
    const content = lookup.createDiv({ cls: 'ovk-pr-content' });
    const show = async (): Promise<PullRequestSummary | null> => {
      content.empty();
      try {
        const result = await getPullRequestWithPreview(this.plugin.gitExecutor!, repository, slug.value, selector.value);
        const pr = result.pullRequest;
        const head = content.createDiv({ cls: 'ovk-pr-summary' });
        const link = head.createEl('a', { text: `#${pr.number} ${pr.title}`, attr: { href: pr.url } });
        link.setAttr('target', '_blank');
        head.createSpan({ text: `${pr.state}${pr.draft ? ' · draft' : ''} · ${pr.headBranch} → ${pr.baseBranch}` });
        if (pr.reviewDecision) head.createSpan({ text: `Review: ${pr.reviewDecision}` });
        content.createEl('code', { cls: 'ovk-command-preview', text: result.commandPreview });
        await this.plugin.store.update(file, { pullRequest: pr.url, pullRequestState: pr.draft ? 'draft' : pr.state.toLowerCase() });
        await this.renderRemoteComments(content, repository, slug.value, pr);
        return pr;
      } catch (error) { this.renderError(content, error); return null; }
    };
    find.onclick = () => void show();
    if (slug.value && selector.value) await show();

    const create = this.section(parent, 'Create, draft, and push', 'git-merge');
    const createForm = create.createDiv({ cls: 'ovk-pr-create' });
    const title = createForm.createEl('input', { attr: { type: 'text', placeholder: 'Pull request title' } });
    title.value = issue.basename;
    const body = createForm.createEl('textarea', { attr: { rows: '5', placeholder: 'Pull request body' } });
    body.value = issue.description || issue.excerpt;
    const draftLabel = createForm.createEl('label');
    const draft = draftLabel.createEl('input', { attr: { type: 'checkbox' } });
    draftLabel.appendText(' Create as draft');
    const actions = createForm.createDiv({ cls: 'ovk-workbench-actions' });
    const push = actions.createEl('button', { text: 'Preview push', cls: 'ovk-button', attr: { type: 'button' } });
    push.onclick = () => void planBranchOperation(this.plugin.gitExecutor!, repository, { type: 'push', remote: 'origin', branch: issue.branch || repository.headBranch || '' })
      .then((plan) => this.confirmPlan(plan, async () => { await executeMutationPlan(this.plugin.gitExecutor!, plan, { confirmed: true, preview: plan.preview }); }))
      .catch((error) => new Notice(errorMessage(error)));
    const createButton = actions.createEl('button', { text: 'Preview PR creation', cls: 'ovk-button mod-cta', attr: { type: 'button' } });
    createButton.onclick = () => void (async () => {
      try {
        const plan = await planCreatePullRequest(this.plugin.gitExecutor!, {
          repository,
          repo: slug.value,
          baseBranch: issue.targetBranch || 'main',
          headBranch: issue.branch || repository.headBranch || '',
          title: title.value,
          body: body.value,
          draft: draft.checked
        });
        this.confirmPlan(plan, async () => {
          const pr = await createPullRequest(this.plugin.gitExecutor!, plan, { confirmed: true, preview: plan.preview }, repository, slug.value);
          await this.plugin.store.update(file, { pullRequest: pr.url, pullRequestState: pr.draft ? 'draft' : pr.state.toLowerCase() });
          await this.render();
        });
      } catch (error) { new Notice(errorMessage(error)); }
    })();
  }

  private async renderRemoteComments(parent: HTMLElement, repository: GitRepository, slug: string, pr: PullRequestSummary): Promise<void> {
    const result = await listPullRequestReviewCommentsWithPreview(this.plugin.gitExecutor!, repository, slug, pr.number);
    const details = parent.createEl('details', { cls: 'ovk-pr-comments' });
    details.open = true;
    details.createEl('summary', { text: `${result.comments.length} inline review comment${result.comments.length === 1 ? '' : 's'}` });
    details.createEl('code', { cls: 'ovk-command-preview', text: result.commandPreview });
    for (const comment of result.comments) {
      const row = details.createDiv({ cls: 'ovk-pr-comment' });
      const meta = row.createDiv({ cls: 'ovk-pr-comment-meta' });
      if (comment.url) {
        const link = meta.createEl('a', { text: `${comment.author ?? 'reviewer'} · ${comment.path ?? 'general'}:${comment.line ?? comment.originalLine ?? '—'}`, attr: { href: comment.url } });
        link.setAttr('target', '_blank');
      } else meta.setText(`${comment.author ?? 'reviewer'} · ${comment.path ?? 'general'}`);
      row.createDiv({ cls: 'ovk-pr-comment-body', text: comment.body });
      const reply = row.createEl('button', { text: 'Reply…', cls: 'ovk-button', attr: { type: 'button' } });
      reply.onclick = () => new TextInputModal(this.app, 'Reply to PR review comment', 'Reply', '', async (body) => {
        const plan = planPullRequestReviewReply({ repository, repo: slug, pullRequest: pr.number, commentId: comment.id, body });
        this.confirmPlan(plan, async () => { await replyToPullRequestReviewComment(this.plugin.gitExecutor!, plan, { confirmed: true, preview: plan.preview }); await this.render(); });
      }).open();
    }
  }
}
