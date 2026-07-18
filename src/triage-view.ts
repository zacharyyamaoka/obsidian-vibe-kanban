import { ItemView, TFile, WorkspaceLeaf, setIcon } from 'obsidian';
import { hasRunningAgentSession } from './session-registry';
import type ObsidianVibeKanbanPlugin from './main';
import type { IssueData } from './types';

export const VIBE_KANBAN_TRIAGE_VIEW_TYPE = 'obsidian-vibe-kanban-triage';

type TriageGroup = { id: string; label: string; icon: string; issues: IssueData[] };

function matches(issue: IssueData, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [issue.id, issue.basename, issue.description, issue.workspace, issue.branch, issue.attentionDetail]
    .some((value) => value.toLowerCase().includes(needle));
}

function triageGroups(issues: IssueData[]): TriageGroup[] {
  const claimed = new Set<string>();
  const take = (predicate: (issue: IssueData) => boolean): IssueData[] => {
    const selected = issues.filter((issue) => !claimed.has(issue.path) && predicate(issue));
    selected.forEach((issue) => claimed.add(issue.path));
    return selected;
  };
  return [
    { id: 'attention', label: 'Needs attention', icon: 'bell-ring', issues: take((issue) => issue.needsAttention) },
    { id: 'blocked', label: 'Blocked', icon: 'circle-slash-2', issues: take((issue) => issue.blocked || issue.blockedBy.length > 0) },
    { id: 'working', label: 'Working', icon: 'loader-circle', issues: take((issue) => hasRunningAgentSession(issue.sessions)) },
    { id: 'review', label: 'In review', icon: 'scan-eye', issues: take((issue) => issue.status === 'review') },
    { id: 'active', label: 'Active', icon: 'list-checks', issues: take((issue) => !['done', 'cancelled'].includes(issue.status)) }
  ].filter((group) => group.issues.length);
}

/** Cross-project, process-centric sidebar backed entirely by issue note state. */
export class VibeKanbanTriageView extends ItemView {
  private query = '';
  private rendering = false;
  private rerender = false;

  constructor(leaf: WorkspaceLeaf, private readonly plugin: ObsidianVibeKanbanPlugin) {
    super(leaf);
  }

  getViewType(): string { return VIBE_KANBAN_TRIAGE_VIEW_TYPE; }
  getDisplayText(): string { return 'Vibe Kanban triage'; }
  getIcon(): string { return 'panel-left'; }

  async onOpen(): Promise<void> {
    this.contentEl.addClass('ovk-triage');
    this.registerEvent(this.app.metadataCache.on('changed', () => void this.render()));
    this.registerEvent(this.app.vault.on('create', () => void this.render()));
    this.registerEvent(this.app.vault.on('delete', () => void this.render()));
    this.registerEvent(this.app.vault.on('rename', () => void this.render()));
    await this.render();
  }

  private async render(): Promise<void> {
    if (this.rendering) { this.rerender = true; return; }
    this.rendering = true;
    try {
      const issues = (await this.plugin.store.all()).filter((issue) =>
        !issue.archived && !['done', 'cancelled'].includes(issue.status) && matches(issue, this.query)
      );
      const root = this.contentEl;
      root.empty();
      const head = root.createDiv({ cls: 'ovk-triage-head' });
      const title = head.createDiv({ cls: 'ovk-triage-title' });
      setIcon(title.createSpan(), 'panel-left');
      title.createSpan({ text: 'Workspace triage' });
      const refresh = head.createEl('button', { cls: 'clickable-icon', attr: { type: 'button', title: 'Refresh' } });
      setIcon(refresh, 'refresh-cw');
      refresh.onclick = () => void this.render();

      const search = root.createEl('input', {
        cls: 'ovk-triage-search',
        attr: { type: 'search', placeholder: 'Search issues, repos, branches…', value: this.query }
      });
      search.oninput = () => { this.query = search.value; void this.render(); };

      const groups = triageGroups(issues);
      const summary = root.createDiv({ cls: 'ovk-triage-summary' });
      summary.createSpan({ text: `${issues.length} visible` });
      summary.createSpan({ text: `${issues.filter((issue) => issue.needsAttention).length} need attention` });

      const body = root.createDiv({ cls: 'ovk-triage-groups' });
      if (!groups.length) body.createDiv({ cls: 'ovk-triage-empty', text: this.query ? 'No matching active issues.' : 'No active issues.' });
      for (const group of groups) this.renderGroup(body, group);
    } finally {
      this.rendering = false;
      if (this.rerender) { this.rerender = false; void this.render(); }
    }
  }

  private renderGroup(parent: HTMLElement, group: TriageGroup): void {
    const section = parent.createEl('details', { cls: `ovk-triage-group is-${group.id}` });
    section.open = true;
    const summary = section.createEl('summary');
    setIcon(summary.createSpan({ cls: group.id === 'working' ? 'ovk-live-spinner' : '' }), group.icon);
    summary.createSpan({ text: group.label });
    summary.createSpan({ cls: 'ovk-triage-count', text: String(group.issues.length) });
    const list = section.createDiv({ cls: 'ovk-triage-list' });
    for (const issue of group.issues) {
      const row = list.createEl('button', { cls: 'ovk-triage-item', attr: { type: 'button' } });
      const top = row.createDiv({ cls: 'ovk-triage-item-top' });
      top.createSpan({ cls: 'ovk-triage-id', text: issue.id });
      top.createSpan({ cls: 'ovk-triage-state', text: issue.needsAttention ? issue.attentionReason || 'attention' : issue.status });
      row.createDiv({ cls: 'ovk-triage-name', text: issue.basename });
      const meta = row.createDiv({ cls: 'ovk-triage-meta' });
      if (issue.workspace) meta.createSpan({ text: issue.workspace.split('/').filter(Boolean).pop() ?? issue.workspace });
      if (issue.branch) meta.createSpan({ text: issue.branch });
      if (issue.blockedBy.length) meta.createSpan({ text: `${issue.blockedBy.length} blocker${issue.blockedBy.length === 1 ? '' : 's'}` });
      row.onclick = () => {
        const file = this.app.vault.getAbstractFileByPath(issue.path);
        if (file instanceof TFile) void this.plugin.openWorkbench(file);
      };
      row.oncontextmenu = (event) => {
        event.preventDefault();
        const file = this.app.vault.getAbstractFileByPath(issue.path);
        if (file instanceof TFile) void this.plugin.openAgentChat(file);
      };
    }
  }
}

export const __test = { matches, triageGroups };
