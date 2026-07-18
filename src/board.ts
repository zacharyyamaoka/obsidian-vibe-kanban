import { MarkdownRenderChild, Notice, TFile, setIcon } from 'obsidian';
import { columnsFor, filterIssues, issueOrderComparator, normalizeListInput, stripWikiSyntax } from './core';
import { CardDragManager } from './drag';
import { NewIssueModal, NotePickerModal } from './modals';
import type ObsidianVibeKanbanPlugin from './main';
import { hasRunningAgentSession } from './session-registry';
import type { BoardFilter, IssueData, IssuePriority, IssueStatus, NewIssueInput, StatusDefinition } from './types';
import { STATUS_DEFINITIONS } from './types';

type BoardMode = 'active' | 'all' | 'backlog' | 'cancelled';

function makeButton(parent: HTMLElement, text: string, cls: string, onClick: () => void): HTMLButtonElement {
  const button = parent.createEl('button', { text, cls });
  button.type = 'button';
  button.onclick = onClick;
  return button;
}

function makeIconButton(parent: HTMLElement, icon: Parameters<typeof setIcon>[1], label: string, cls: string, onClick: () => void): HTMLButtonElement {
  const button = parent.createEl('button', { cls, attr: { 'aria-label': label, title: label } });
  button.type = 'button';
  setIcon(button, icon);
  button.onclick = onClick;
  return button;
}

function statusDefinition(status: IssueStatus): StatusDefinition {
  return STATUS_DEFINITIONS.find((definition) => definition.id === status) ?? STATUS_DEFINITIONS[1];
}

function issueLink(file: TFile): string {
  return `[[${file.basename}]]`;
}

function nonEmptyValue(value: string): string {
  return value.trim();
}

function issuePrompt(issue: IssueData): string {
  return [
    `# ${issue.id}: ${issue.basename}`,
    '',
    issue.excerpt || 'Open the issue note for the full brief.',
    '',
    issue.contexts.length ? `Context: ${issue.contexts.join(', ')}` : 'Context: none recorded',
    issue.workspace ? `Working directory: ${issue.workspace}` : 'Working directory: not set',
    `Requested agent: ${issue.agent}`,
    `Model label: ${issue.model}`,
    `Effort: ${issue.effort}`,
    '',
    `Open the Markdown issue note: [[${issue.basename}]]. Keep the note updated with progress and evidence of done.`
  ].join('\n');
}

/** Renders the shared board shell in both Markdown embeds and full workspace tabs. */
export class BoardController extends MarkdownRenderChild {
  private mode: BoardMode = 'active';
  private search = '';
  private priorityFilter: IssuePriority | 'all' = 'all';
  private selectedPath = '';
  private dragged: IssueData | null = null;
  private readonly drag = new CardDragManager();
  private refreshTimer: number | null = null;
  private renderVersion = 0;

  constructor(
    private readonly plugin: ObsidianVibeKanbanPlugin,
    private readonly root: HTMLElement,
    private filter: BoardFilter,
    private sourcePath: string,
    private readonly embedded: boolean
  ) {
    super(root);
  }

  onload(): void {
    this.root.addClass('ovk-root');
    this.root.toggleClass('ovk-embedded', this.embedded);
    this.registerEvent(this.plugin.app.vault.on('create', () => this.scheduleRender()));
    this.registerEvent(this.plugin.app.vault.on('modify', () => this.scheduleRender()));
    this.registerEvent(this.plugin.app.vault.on('delete', () => this.scheduleRender()));
    this.registerEvent(this.plugin.app.metadataCache.on('resolved', () => this.scheduleRender()));
    void this.render();
  }

  onunload(): void {
    if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
    this.root.empty();
  }

  setScope(filter: BoardFilter, sourcePath: string): void {
    this.filter = filter;
    this.sourcePath = sourcePath;
    this.scheduleRender(0);
  }

  private scheduleRender(delay = 120): void {
    if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      void this.render();
    }, delay);
  }

  private effectiveFilter(): BoardFilter {
    return {
      ...this.filter,
      priority: this.priorityFilter === 'all' ? this.filter.priority : this.priorityFilter
    };
  }

  private async render(): Promise<void> {
    const version = ++this.renderVersion;
    const allIssues = await this.plugin.store.all();
    if (version !== this.renderVersion || !this.root.isConnected) return;

    const visible = filterIssues(allIssues, this.effectiveFilter(), this.sourcePath, this.search, this.mode)
      .sort(issueOrderComparator);
    const selected = allIssues.find((issue) => issue.path === this.selectedPath) ?? null;
    this.root.empty();

    const board = this.root.createDiv({ cls: 'ovk-board' });
    this.renderHeader(board, visible.length);
    const body = board.createDiv({ cls: 'ovk-body' });
    const canvas = body.createDiv({ cls: 'ovk-canvas' });
    this.renderColumns(canvas, visible, allIssues);
    if (selected) this.renderInspector(body, selected);
  }

  private boardTitle(): string {
    if (this.filter.title) return this.filter.title;
    const source = this.sourcePath ? this.plugin.app.vault.getAbstractFileByPath(this.sourcePath) : null;
    if (this.embedded && source instanceof TFile) return source.basename;
    return 'Vibe Kanban';
  }

  private scopeLabel(): string {
    if (this.filter.scope === 'all') return 'All issues';
    if (this.filter.scope === 'current') {
      const source = this.sourcePath ? this.plugin.app.vault.getAbstractFileByPath(this.sourcePath) : null;
      return source instanceof TFile ? `Linked to ${source.basename}` : 'Linked to this note';
    }
    return `Linked to ${stripWikiSyntax(this.filter.scope)}`;
  }

  private renderHeader(parent: HTMLElement, issueCount: number): void {
    const header = parent.createDiv({ cls: 'ovk-board-header' });
    const identity = header.createDiv({ cls: 'ovk-identity' });
    const logo = identity.createSpan({ cls: 'ovk-logo' });
    setIcon(logo, 'columns-3');
    const heading = identity.createDiv({ cls: 'ovk-heading' });
    heading.createEl('h2', { text: this.boardTitle() });
    heading.createDiv({ cls: 'ovk-scope', text: `${this.scopeLabel()} · ${issueCount} ${issueCount === 1 ? 'issue' : 'issues'}` });

    const navigation = header.createDiv({ cls: 'ovk-mode-tabs' });
    const modes: Array<[BoardMode, string]> = [
      ['active', 'Active'],
      ['all', 'All'],
      ['backlog', 'Backlog'],
      ['cancelled', 'Cancelled']
    ];
    for (const [mode, label] of modes) {
      const button = makeButton(navigation, label, `ovk-mode-tab${this.mode === mode ? ' is-active' : ''}`, () => {
        this.mode = mode;
        void this.render();
      });
      button.setAttr('aria-pressed', this.mode === mode ? 'true' : 'false');
    }

    const controls = header.createDiv({ cls: 'ovk-controls' });
    const search = controls.createEl('input', { type: 'search', cls: 'ovk-search', attr: { placeholder: 'Search issues' } });
    search.value = this.search;
    search.oninput = () => {
      this.search = search.value;
      this.scheduleRender(160);
    };

    const priority = controls.createEl('select', { cls: 'ovk-priority-filter', attr: { 'aria-label': 'Filter by priority' } });
    for (const [value, label] of [['all', 'Any priority'], ['urgent', 'Urgent'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low'], ['none', 'No priority']] as Array<[IssuePriority | 'all', string]>) {
      priority.createEl('option', { value, text: label });
    }
    priority.value = this.priorityFilter;
    priority.onchange = () => {
      this.priorityFilter = priority.value as IssuePriority | 'all';
      void this.render();
    };

    makeButton(controls, 'Link note', 'ovk-button ovk-button-secondary', () => this.linkExistingNote());
    makeButton(controls, 'New issue', 'ovk-button ovk-button-primary', () => this.newIssue());
  }

  private renderColumns(parent: HTMLElement, visible: IssueData[], allIssues: IssueData[]): void {
    const lanes = parent.createDiv({ cls: 'ovk-lanes' });
    const statuses = columnsFor(this.filter, this.mode);
    for (const status of statuses) {
      const definition = statusDefinition(status);
      const issues = visible.filter((issue) => issue.status === status);
      const column = lanes.createDiv({ cls: 'ovk-column', attr: { 'data-status': status } });
      const columnHeader = column.createDiv({ cls: 'ovk-column-header' });
      const heading = columnHeader.createDiv({ cls: 'ovk-column-heading' });
      heading.createSpan({ cls: 'ovk-status-dot', attr: { style: `--ovk-status-color: ${definition.color}` } });
      heading.createSpan({ text: definition.label });
      columnHeader.createSpan({ cls: 'ovk-count', text: String(issues.length) });
      const cards = column.createDiv({ cls: 'ovk-cards' });
      column.ondragover = (event) => {
        if (this.dragged) this.drag.over(column, cards, event);
      };
      column.ondrop = (event) => {
        if (!this.dragged) return;
        event.preventDefault();
        const issue = this.dragged;
        const index = this.drag.indexIn(cards);
        this.dragged = null;
        this.drag.clear(this.root);
        void this.moveIssue(issue, status, allIssues, index);
      };

      if (!issues.length) {
        cards.createDiv({ cls: 'ovk-empty-column', text: 'Drop an issue here' });
      }
      for (const issue of issues) this.renderCard(cards, issue);
      makeButton(column, '+ Add issue', 'ovk-add-issue', () => this.newIssue(status));
    }
  }

  private renderCard(parent: HTMLElement, issue: IssueData): void {
    const card = parent.createDiv({ cls: `ovk-card ovk-priority-${issue.priority}${this.selectedPath === issue.path ? ' is-selected' : ''}` });
    const running = hasRunningAgentSession(issue.sessions);
    if (running) card.addClass('is-running');
    card.draggable = true;
    card.tabIndex = 0;
    card.setAttr('aria-label', `${issue.id}: ${issue.basename}${running ? ' — agent is working' : ''}`);
    card.ondragstart = (event) => {
      this.dragged = issue;
      event.dataTransfer?.setData('text/plain', issue.path);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
      this.drag.begin(this.root, card);
    };
    card.ondragend = () => {
      this.dragged = null;
      this.drag.clear(this.root);
    };
    card.onclick = () => {
      this.selectedPath = issue.path;
      void this.render();
      if (running) {
        const file = this.plugin.app.vault.getAbstractFileByPath(issue.path);
        if (file instanceof TFile) void this.plugin.openAgentChat(file);
      }
    };
    card.ondblclick = () => void this.openIssue(issue);
    card.onkeydown = (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void this.openIssue(issue);
      }
      if (event.key === ' ') {
        event.preventDefault();
        this.selectedPath = issue.path;
        void this.render();
      }
    };

    const top = card.createDiv({ cls: 'ovk-card-top' });
    const marker = top.createSpan({ cls: `ovk-priority-marker is-${issue.priority}` });
    marker.setAttr('aria-label', issue.priority === 'none' ? 'No priority' : `${issue.priority} priority`);
    top.createSpan({ cls: 'ovk-issue-id', text: issue.id });
    if (running) {
      const activity = top.createSpan({ cls: 'ovk-card-activity', attr: { title: 'Agent is working in the background' } });
      setIcon(activity.createSpan({ cls: 'ovk-live-spinner' }), 'loader-circle');
      activity.createSpan({ text: 'Working' });
    }
    top.createSpan({ cls: 'ovk-card-status', text: statusDefinition(issue.status).label });
    card.createDiv({ cls: 'ovk-card-title', text: issue.basename });
    if (issue.excerpt && issue.excerpt !== issue.basename) card.createDiv({ cls: 'ovk-card-excerpt', text: issue.excerpt });

    const tags = [...issue.tags, ...issue.contexts.map(stripWikiSyntax).filter(Boolean)].slice(0, 3);
    if (tags.length) {
      const tagList = card.createDiv({ cls: 'ovk-card-tags' });
      for (const tag of tags) tagList.createSpan({ cls: 'ovk-tag', text: tag });
    }
    const footer = card.createDiv({ cls: 'ovk-card-footer' });
    footer.createSpan({ text: issue.agent === 'claude-code' ? 'Claude Code' : issue.agent === 'codex' ? 'Codex' : 'Manual' });
    footer.createSpan({ text: issue.effort });
  }

  private renderInspector(parent: HTMLElement, issue: IssueData): void {
    const file = this.plugin.app.vault.getAbstractFileByPath(issue.path);
    if (!(file instanceof TFile)) return;
    const inspector = parent.createDiv({ cls: 'ovk-inspector' });
    const top = inspector.createDiv({ cls: 'ovk-inspector-header' });
    const identity = top.createDiv();
    identity.createDiv({ cls: 'ovk-issue-id', text: issue.id });
    identity.createEl('h3', { text: issue.basename });
    makeIconButton(top, 'x', 'Close inspector', 'ovk-icon-button', () => {
      this.selectedPath = '';
      void this.render();
    });

    const actions = inspector.createDiv({ cls: 'ovk-inspector-actions' });
    makeButton(actions, 'Open note', 'ovk-button ovk-button-secondary', () => void this.openIssue(issue));
    makeButton(actions, 'Copy agent prompt', 'ovk-button ovk-button-secondary', () => void this.copyPrompt(issue));

    const status = this.selectField(inspector, 'Status', STATUS_DEFINITIONS.map((item) => [item.id, item.label]), issue.status);
    status.onchange = () => void this.updateIssue(file, { status: status.value as IssueStatus });
    const priority = this.selectField(inspector, 'Priority', [
      ['none', 'No priority'], ['urgent', 'Urgent'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low']
    ], issue.priority);
    priority.onchange = () => void this.updateIssue(file, { priority: priority.value as IssuePriority });

    const tags = this.textField(inspector, 'Tags', issue.tags.join(', '), 'robotics, planning');
    tags.onchange = () => void this.updateTags(file, normalizeListInput(tags.value).map((tag) => tag.replace(/^#/, '')));
    const workspace = this.textField(inspector, 'Working directory', issue.workspace, '/path/to/repository');
    workspace.onchange = () => void this.updateIssue(file, { workspace: nonEmptyValue(workspace.value) });
    const contexts = this.textAreaField(inspector, 'Context notes', issue.contexts.join(', '), '[[Related note]], [[Another note]]');
    contexts.onchange = () => void this.updateIssue(file, { contexts: normalizeListInput(contexts.value) });
    makeButton(inspector, 'Add active note as context', 'ovk-text-action', () => void this.addActiveContext(file, issue));

    const divider = inspector.createDiv({ cls: 'ovk-inspector-divider' });
    divider.setAttr('aria-hidden', 'true');
    const agent = this.selectField(inspector, 'Agent', [['claude-code', 'Claude Code'], ['codex', 'Codex'], ['manual', 'Manual']], issue.agent);
    agent.onchange = () => void this.updateIssue(file, { agent: agent.value as IssueData['agent'] });
    const model = this.textField(inspector, 'Model label', issue.model, 'default');
    model.onchange = () => void this.updateIssue(file, { model: nonEmptyValue(model.value) || 'default' });
    const effort = this.selectField(inspector, 'Effort', [['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['max', 'Max']], issue.effort);
    effort.onchange = () => void this.updateIssue(file, { effort: effort.value as IssueData['effort'] });

    const relationshipDivider = inspector.createDiv({ cls: 'ovk-inspector-divider' });
    relationshipDivider.setAttr('aria-hidden', 'true');
    const parentIssue = this.textField(inspector, 'Parent issue', issue.parent, '[[Parent issue]]');
    parentIssue.onchange = () => void this.updateIssue(file, { parent: nonEmptyValue(parentIssue.value) });
    const related = this.textAreaField(inspector, 'Related notes / issues', issue.related.join(', '), '[[Related note]]');
    related.onchange = () => void this.updateIssue(file, { related: normalizeListInput(related.value) });
    makeButton(inspector, 'Link another note', 'ovk-text-action', () => this.linkRelatedNote(file, issue));

    if (issue.modified) inspector.createDiv({ cls: 'ovk-inspector-meta', text: `Updated ${new Date(issue.modified).toLocaleString()}` });
  }

  private selectField(parent: HTMLElement, label: string, options: Array<[string, string]>, value: string): HTMLSelectElement {
    const field = parent.createDiv({ cls: 'ovk-inspector-field' });
    field.createEl('label', { text: label });
    const select = field.createEl('select');
    for (const [optionValue, optionLabel] of options) select.createEl('option', { value: optionValue, text: optionLabel });
    select.value = value;
    return select;
  }

  private textField(parent: HTMLElement, label: string, value: string, placeholder: string): HTMLInputElement {
    const field = parent.createDiv({ cls: 'ovk-inspector-field' });
    field.createEl('label', { text: label });
    const input = field.createEl('input', { type: 'text' });
    input.value = value;
    input.placeholder = placeholder;
    return input;
  }

  private textAreaField(parent: HTMLElement, label: string, value: string, placeholder: string): HTMLTextAreaElement {
    const field = parent.createDiv({ cls: 'ovk-inspector-field' });
    field.createEl('label', { text: label });
    const input = field.createEl('textarea');
    input.value = value;
    input.placeholder = placeholder;
    input.rows = 3;
    return input;
  }

  private newIssue(status: IssueStatus = 'todo'): void {
    const defaults = this.issueDefaults(status);
    new NewIssueModal(this.plugin, defaults, () => this.scheduleRender(0)).open();
  }

  private issueDefaults(status: IssueStatus): Omit<NewIssueInput, 'title' | 'description' | 'parent'> {
    const source = this.sourcePath ? this.plugin.app.vault.getAbstractFileByPath(this.sourcePath) : null;
    const scopedContext = this.filter.scope === 'current' && source instanceof TFile
      ? [issueLink(source)]
      : this.filter.scope !== 'all' && this.filter.scope !== 'current'
        ? [this.filter.scope]
        : [];
    return {
      status,
      priority: this.priorityFilter === 'all' ? this.filter.priority ?? 'none' : this.priorityFilter,
      tags: this.filter.tags ?? [],
      contexts: scopedContext,
      workspace: this.filter.workspace ?? this.plugin.settings.defaultWorkspace,
      agent: this.plugin.settings.defaultAgent,
      model: this.plugin.settings.defaultModel,
      effort: this.plugin.settings.defaultEffort
    };
  }

  private linkExistingNote(): void {
    const files = this.plugin.app.vault.getMarkdownFiles();
    new NotePickerModal(this.plugin.app, files, (file) => {
      void this.plugin.makeIssue(file, this.issueDefaults('todo')).then(() => {
        new Notice(`Linked ${file.basename} as an issue.`);
        this.scheduleRender(0);
      }).catch((error) => {
        console.error('Obsidian Vibe Kanban could not link note', error);
        new Notice('Could not link that note as an issue.');
      });
    }, 'Link an existing Markdown note as an issue').open();
  }

  private linkRelatedNote(file: TFile, issue: IssueData): void {
    const files = this.plugin.app.vault.getMarkdownFiles().filter((candidate) => candidate.path !== file.path);
    new NotePickerModal(this.plugin.app, files, (relatedFile) => {
      const relation = issueLink(relatedFile);
      const related = issue.related.includes(relation) ? issue.related : [...issue.related, relation];
      void this.updateIssue(file, { related });
    }, 'Link a related note or issue').open();
  }

  private async addActiveContext(file: TFile, issue: IssueData): Promise<void> {
    const active = this.plugin.app.workspace.getActiveFile();
    if (!active || active.path === file.path) {
      new Notice('Open a different Markdown note first.');
      return;
    }
    const context = issueLink(active);
    if (issue.contexts.includes(context)) {
      new Notice('That note is already linked as context.');
      return;
    }
    await this.updateIssue(file, { contexts: [...issue.contexts, context] });
  }

  private async copyPrompt(issue: IssueData): Promise<void> {
    if (!navigator.clipboard) {
      new Notice('Clipboard access is unavailable in this Obsidian window.');
      return;
    }
    try {
      await navigator.clipboard.writeText(issuePrompt(issue));
      new Notice(`Copied an agent-ready prompt for ${issue.id}.`);
    } catch (error) {
      console.error('Obsidian Vibe Kanban could not copy prompt', error);
      new Notice('Could not copy the prompt.');
    }
  }

  private async updateIssue(file: TFile, patch: Parameters<ObsidianVibeKanbanPlugin['store']['update']>[1]): Promise<void> {
    try {
      await this.plugin.store.update(file, patch);
      this.scheduleRender(0);
    } catch (error) {
      console.error('Obsidian Vibe Kanban could not update issue', error);
      new Notice('Could not update the issue.');
    }
  }

  private async updateTags(file: TFile, tags: string[]): Promise<void> {
    try {
      await this.plugin.store.updateTags(file, tags);
      this.scheduleRender(0);
    } catch (error) {
      console.error('Obsidian Vibe Kanban could not update tags', error);
      new Notice('Could not update tags.');
    }
  }

  private async moveIssue(issue: IssueData, status: IssueStatus, allIssues: IssueData[], index = Number.MAX_SAFE_INTEGER): Promise<void> {
    const file = this.plugin.app.vault.getAbstractFileByPath(issue.path);
    if (!(file instanceof TFile)) return;
    try {
      const orderedPaths = allIssues
        .filter((candidate) => candidate.status === status && candidate.path !== issue.path)
        .sort(issueOrderComparator)
        .map((candidate) => candidate.path);
      const insertAt = Math.min(Math.max(index, 0), orderedPaths.length);
      orderedPaths.splice(insertAt, 0, issue.path);
      await this.plugin.store.move(file, status, orderedPaths);
      this.scheduleRender(0);
    } catch (error) {
      console.error('Obsidian Vibe Kanban could not move issue', error);
      new Notice('Could not move the issue.');
    }
  }

  private async openIssue(issue: IssueData): Promise<void> {
    const file = this.plugin.app.vault.getAbstractFileByPath(issue.path);
    if (file instanceof TFile) await this.plugin.openIssue(file);
  }
}
