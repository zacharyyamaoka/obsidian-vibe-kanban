import { ItemView, Notice, TFile, WorkspaceLeaf, setIcon } from 'obsidian';
import { isSessionId } from './agent-session';
import { agentLabel, buildIssuePrompt } from './core';
import type ObsidianVibeKanbanPlugin from './main';
import { ISSUE_MARKER, ISSUE_PROPERTIES, STATUS_DEFINITIONS, type IssueData } from './types';

export const VIBE_KANBAN_AI_VIEW_TYPE = 'obsidian-vibe-kanban-ai';

/**
 * The right-sidebar "AI session" dock. Vibe Kanban is deliberately AI-agnostic:
 * this panel bundles no model. It links a card to a bring-your-own agent by
 * surfacing the card-as-contract — the exact context an agent (a CLI like Claude
 * Code / Codex, or a future in-app copilot) needs to act on the card and write
 * back — plus fire-and-forget status controls and a copy-prompt handoff. The card
 * note stays the single source of truth; the agent is whatever plugs in here.
 */
export class VibeKanbanAiView extends ItemView {
  private issuePath = '';

  constructor(leaf: WorkspaceLeaf, private readonly plugin: ObsidianVibeKanbanPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return VIBE_KANBAN_AI_VIEW_TYPE;
  }

  getDisplayText(): string {
    return 'AI session';
  }

  getIcon(): string {
    return 'bot';
  }

  async onOpen(): Promise<void> {
    this.contentEl.addClass('ovk-ai');
    // Reflect edits an agent (or the human) makes to the shown card live.
    this.registerEvent(this.plugin.app.metadataCache.on('changed', (file) => {
      if (file.path === this.issuePath) void this.render();
    }));
    await this.render();
  }

  async onClose(): Promise<void> {
    this.contentEl.empty();
  }

  async setState(state: unknown): Promise<void> {
    const candidate = state as { path?: string } | null;
    this.issuePath = candidate?.path ?? this.issuePath;
    await this.render();
  }

  getState(): Record<string, unknown> {
    return { path: this.issuePath };
  }

  async showIssue(file: TFile): Promise<void> {
    this.issuePath = file.path;
    await this.render();
  }

  private issueFile(): TFile | null {
    if (!this.issuePath) return null;
    const file = this.plugin.app.vault.getAbstractFileByPath(this.issuePath);
    if (!(file instanceof TFile)) return null;
    const frontmatter = this.plugin.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
    const marker = typeof frontmatter?.[ISSUE_PROPERTIES.marker] === 'string'
      ? (frontmatter[ISSUE_PROPERTIES.marker] as string).trim().toLowerCase()
      : '';
    return marker === ISSUE_MARKER ? file : null;
  }

  private async render(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    const file = this.issueFile();
    if (!file) {
      this.renderEmpty(root);
      return;
    }
    const issue = await this.plugin.store.toIssue(file);
    const panel = root.createDiv({ cls: 'ovk-ai-panel' });
    this.renderHeader(panel, issue);
    this.renderContext(panel, issue);
    this.renderActions(panel, file, issue);
    this.renderStatus(panel, file, issue);
    this.renderContract(panel, issue);
    this.renderBringYourOwn(panel);
  }

  private renderEmpty(root: HTMLElement): void {
    const empty = root.createDiv({ cls: 'ovk-ai-empty' });
    setIcon(empty.createDiv({ cls: 'ovk-ai-empty-icon' }), 'bot');
    empty.createDiv({ cls: 'ovk-ai-empty-title', text: 'No session yet' });
    empty.createDiv({
      cls: 'ovk-ai-empty-body',
      text: 'Every AI session belongs to a project and gets a Kanban card. Start one from the composer, or open a card and press its AI button.'
    });
    const start = empty.createEl('button', { cls: 'ovk-ai-button ovk-ai-button-primary', attr: { type: 'button' } });
    setIcon(start.createSpan({ cls: 'ovk-ai-button-icon' }), 'plus');
    start.createSpan({ text: 'Start a new session' });
    start.onclick = () => void this.plugin.openAgentConsole();
  }

  private renderHeader(parent: HTMLElement, issue: IssueData): void {
    const header = parent.createDiv({ cls: 'ovk-ai-header' });
    header.createDiv({ cls: 'ovk-ai-eyebrow', text: issue.id });
    header.createEl('h3', { cls: 'ovk-ai-title', text: issue.basename });
  }

  private renderContext(parent: HTMLElement, issue: IssueData): void {
    const strip = parent.createDiv({ cls: 'ovk-ai-context' });
    const definition = STATUS_DEFINITIONS.find((status) => status.id === issue.status);
    const statusChip = strip.createSpan({ cls: 'ovk-ai-chip' });
    statusChip.createSpan({ cls: 'ovk-status-dot', attr: { style: `--ovk-status-color: ${definition?.color ?? 'var(--interactive-accent)'}` } });
    statusChip.createSpan({ text: definition?.label ?? issue.status });
    strip.createSpan({ cls: 'ovk-ai-chip', text: `${agentLabel(issue.agent)} · ${issue.model} · ${issue.effort}` });
    if (issue.workspace) {
      const workspace = strip.createSpan({ cls: 'ovk-ai-chip ovk-ai-chip-mono', attr: { title: issue.workspace } });
      setIcon(workspace.createSpan({ cls: 'ovk-ai-chip-icon' }), 'folder');
      workspace.createSpan({ text: issue.workspace });
    }
    if (isSessionId(issue.session)) {
      const session = strip.createSpan({ cls: 'ovk-ai-chip ovk-ai-chip-mono', attr: { title: `Bound to session ${issue.session}` } });
      setIcon(session.createSpan({ cls: 'ovk-ai-chip-icon' }), 'link');
      session.createSpan({ text: issue.session.slice(0, 8) });
    }
  }

  private renderActions(parent: HTMLElement, file: TFile, issue: IssueData): void {
    const actions = parent.createDiv({ cls: 'ovk-ai-actions' });
    // The primary action is the seamless return: resume the card's session, or
    // start one bound to it. Only CLI agents have a resumable session.
    if (issue.agent !== 'manual') {
      const hasSession = isSessionId(issue.session);
      this.actionButton(
        actions,
        hasSession ? 'play' : 'terminal',
        hasSession ? 'Resume session' : 'Start session',
        'ovk-ai-button ovk-ai-button-primary',
        () => void this.runSession(file)
      );
    }
    this.actionButton(actions, 'file-text', 'Open note', 'ovk-ai-button', () => void this.plugin.openIssue(file, 'same'));
    this.actionButton(actions, 'clipboard-copy', 'Copy prompt', 'ovk-ai-button', () => void this.copyPrompt(issue));
    this.actionButton(actions, 'code', 'View source', 'ovk-ai-button', () => void this.plugin.openInSource(file));
  }

  private async runSession(file: TFile): Promise<void> {
    // The primary path is now the in-panel copilot chat (Cursor-style). The
    // terminal launcher remains available via the command palette.
    await this.plugin.openAgentChat(file);
    await this.render();
  }

  private renderStatus(parent: HTMLElement, file: TFile, issue: IssueData): void {
    const section = parent.createDiv({ cls: 'ovk-ai-section' });
    section.createDiv({ cls: 'ovk-ai-section-label', text: 'Set status' });
    const row = section.createDiv({ cls: 'ovk-ai-status-row' });
    for (const status of STATUS_DEFINITIONS) {
      const active = status.id === issue.status;
      const button = row.createEl('button', {
        cls: `ovk-ai-status${active ? ' is-active' : ''}`,
        text: status.label,
        attr: { 'aria-pressed': active ? 'true' : 'false' }
      });
      button.type = 'button';
      button.style.setProperty('--ovk-status-color', status.color);
      button.onclick = () => {
        if (status.id === issue.status) return;
        void this.setStatus(file, status.id, status.label);
      };
    }
  }

  private renderContract(parent: HTMLElement, issue: IssueData): void {
    const section = parent.createDiv({ cls: 'ovk-ai-section' });
    section.createDiv({ cls: 'ovk-ai-section-label', text: 'Context your AI receives' });
    section.createEl('pre', { cls: 'ovk-ai-contract', text: buildIssuePrompt(issue) });
  }

  private renderBringYourOwn(parent: HTMLElement): void {
    const note = parent.createDiv({ cls: 'ovk-ai-byoa' });
    note.createSpan({ cls: 'ovk-ai-byoa-title', text: 'Bring your own AI. ' });
    note.createSpan({
      text: 'No model is bundled. Copy the prompt into Claude Code, Codex, or any agent, or wire a copilot into this dock later — the card note above is the contract either way.'
    });
  }

  private actionButton(parent: HTMLElement, icon: string, label: string, cls: string, onClick: () => void): void {
    const button = parent.createEl('button', { cls });
    button.type = 'button';
    setIcon(button.createSpan({ cls: 'ovk-ai-button-icon' }), icon);
    button.createSpan({ text: label });
    button.onclick = onClick;
  }

  private async copyPrompt(issue: IssueData): Promise<void> {
    if (!navigator.clipboard) {
      new Notice('Clipboard access is unavailable in this Obsidian window.');
      return;
    }
    try {
      await navigator.clipboard.writeText(buildIssuePrompt(issue));
      new Notice(`Copied an agent-ready prompt for ${issue.id}.`);
    } catch (error) {
      console.error('Obsidian Vibe Kanban could not copy the prompt', error);
      new Notice('Could not copy the prompt.');
    }
  }

  private async setStatus(file: TFile, status: IssueData['status'], label: string): Promise<void> {
    try {
      await this.plugin.store.update(file, { status });
      new Notice(`Moved ${file.basename} to ${label}.`);
      await this.render();
    } catch (error) {
      console.error('Obsidian Vibe Kanban could not update the status', error);
      new Notice('Could not update the status.');
    }
  }
}
