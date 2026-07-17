import { MarkdownView, Notice, Plugin, TFile } from 'obsidian';
import { VIBE_KANBAN_BASE_VIEW_TYPE, VibeKanbanBasesView } from './bases-board';
import { asString } from './core';
import { IssueStore } from './issue-store';
import { NewIssueModal } from './modals';
import { DEFAULT_SETTINGS, ObsidianVibeKanbanSettingTab } from './settings';
import { ISSUE_MARKER, ISSUE_PROPERTIES, STATUS_DEFINITIONS, type BoardFilter, type NewIssueInput, type ObsidianVibeKanbanSettings } from './types';

export default class ObsidianVibeKanbanPlugin extends Plugin {
  settings: ObsidianVibeKanbanSettings = { ...DEFAULT_SETTINGS };
  store!: IssueStore;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.store = new IssueStore(this.app, this.settings, () => this.saveSettings());

    this.addSettingTab(new ObsidianVibeKanbanSettingTab(this.app, this));
    this.registerBasesView(VIBE_KANBAN_BASE_VIEW_TYPE, {
      name: 'Vibe Kanban',
      icon: 'columns-3',
      factory: (controller, containerEl) => new VibeKanbanBasesView(controller, containerEl, this),
      options: () => [
        {
          type: 'property',
          key: 'statusProperty',
          displayName: 'Status property',
          default: `note.${ISSUE_PROPERTIES.status}`,
          filter: (property) => property.startsWith('note.')
        },
        {
          type: 'property',
          key: 'orderProperty',
          displayName: 'Manual order property',
          default: `note.${ISSUE_PROPERTIES.order}`,
          filter: (property) => property.startsWith('note.')
        },
        {
          type: 'property',
          key: 'contextProperty',
          displayName: 'New-card context property',
          default: `note.${ISSUE_PROPERTIES.contexts}`,
          filter: (property) => property.startsWith('note.')
        },
        {
          type: 'file',
          key: 'contextFile',
          displayName: 'New-card context note',
          placeholder: 'Optional fixed context note for this Base'
        },
        {
          type: 'formula',
          key: 'newCardContext',
          displayName: 'New-card context formula',
          default: 'this.file.path',
          placeholder: 'this.file.path'
        }
      ]
    });
    this.registerMarkdownPostProcessor((el, context) => this.renderIssueNoteChrome(el, context.sourcePath));
    this.addCommand({
      id: 'new-issue',
      name: 'Create standalone Vibe Kanban issue',
      callback: () => this.openNewIssueModal({ scope: 'all' })
    });
    this.addCommand({
      id: 'make-active-note-an-issue',
      name: 'Make the active note a Vibe Kanban issue',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) {
          void this.makeIssue(file, this.defaultsFor({ scope: 'all' })).then(() => {
            new Notice(`Linked ${file.basename} as a Vibe Kanban issue.`);
          });
        }
        return true;
      }
    });
  }

  async loadSettings(): Promise<void> {
    const saved = await this.loadData() as Partial<ObsidianVibeKanbanSettings> | null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...saved,
      knownWorkspaces: saved?.knownWorkspaces ?? [],
      nextIssueNumber: Math.max(1, saved?.nextIssueNumber ?? DEFAULT_SETTINGS.nextIssueNumber)
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  async openIssue(file: TFile, toSide = this.settings.openNewNotesToSide): Promise<void> {
    const leaf = this.app.workspace.getLeaf(toSide ? 'split' : false);
    await leaf.openFile(file);
    await this.app.workspace.revealLeaf(leaf);
  }

  async createIssue(input: NewIssueInput): Promise<TFile> {
    const file = await this.store.create(input);
    await this.openIssue(file);
    return file;
  }

  async makeIssue(file: TFile, defaults: Parameters<IssueStore['makeIssue']>[1]): Promise<void> {
    await this.store.makeIssue(file, defaults);
  }

  async reserveIssueId(): Promise<string> {
    const id = `${this.settings.idPrefix}-${this.settings.nextIssueNumber}`;
    this.settings.nextIssueNumber += 1;
    await this.saveSettings();
    return id;
  }

  private openNewIssueModal(filter: BoardFilter, sourcePath = ''): void {
    new NewIssueModal(this, this.defaultsFor(filter, sourcePath), () => undefined).open();
  }

  private defaultsFor(filter: BoardFilter, sourcePath = ''): Omit<NewIssueInput, 'title' | 'description' | 'parent'> {
    const source = sourcePath ? this.app.vault.getAbstractFileByPath(sourcePath) : null;
    const contexts = filter.scope === 'current' && source instanceof TFile
      ? [`[[${source.basename}]]`]
      : filter.scope !== 'all' && filter.scope !== 'current'
        ? [filter.scope]
        : [];
    return {
      status: 'todo',
      priority: filter.priority ?? 'none',
      tags: filter.tags ?? [],
      contexts,
      workspace: filter.workspace ?? this.settings.defaultWorkspace,
      agent: this.settings.defaultAgent,
      model: this.settings.defaultModel,
      effort: this.settings.defaultEffort
    };
  }

  private renderIssueNoteChrome(el: HTMLElement, sourcePath: string): void {
    // An issue necessarily has frontmatter. Restrict the chrome to that rendered
    // frontmatter block so markdown postprocessors for body paragraphs cannot add it twice.
    if (!el.classList.contains('mod-frontmatter')) return;
    const file = this.app.vault.getAbstractFileByPath(sourcePath);
    if (!(file instanceof TFile)) return;
    const preview = el.closest('.markdown-preview-view');
    if (preview?.querySelector('.ovk-note-chrome') || el.querySelector(':scope > .ovk-note-chrome')) return;
    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
    if (asString(frontmatter?.[ISSUE_PROPERTIES.marker]).toLowerCase() !== ISSUE_MARKER) return;

    const chrome = document.createElement('section');
    chrome.addClass('ovk-note-chrome');
    chrome.setAttr('aria-label', 'Vibe Kanban issue controls');
    const identity = chrome.createDiv({ cls: 'ovk-note-identity' });
    identity.createSpan({ cls: 'ovk-issue-id', text: asString(frontmatter?.[ISSUE_PROPERTIES.id], file.basename) });
    identity.createSpan({ cls: 'ovk-note-title', text: file.basename });

    const metadata = chrome.createDiv({ cls: 'ovk-note-metadata' });
    const status = asString(frontmatter?.[ISSUE_PROPERTIES.status], 'todo');
    const statusLabel = STATUS_DEFINITIONS.find((definition) => definition.id === status)?.label ?? status;
    metadata.createSpan({ cls: 'ovk-note-chip', text: statusLabel });
    const priority = asString(frontmatter?.[ISSUE_PROPERTIES.priority], 'none');
    if (priority !== 'none') metadata.createSpan({ cls: 'ovk-note-chip', text: `${priority} priority` });
    const agent = asString(frontmatter?.[ISSUE_PROPERTIES.agent]);
    if (agent) metadata.createSpan({ cls: 'ovk-note-chip', text: agent === 'claude-code' ? 'Claude Code' : agent });
    const effort = asString(frontmatter?.[ISSUE_PROPERTIES.effort]);
    if (effort) metadata.createSpan({ cls: 'ovk-note-chip', text: effort });

    const sourceButton = chrome.createEl('button', { cls: 'ovk-note-source', text: 'View source' });
    sourceButton.type = 'button';
    sourceButton.onclick = () => void this.openIssueInSource(file);
    el.prepend(chrome);
  }

  private async openIssueInSource(file: TFile): Promise<void> {
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active?.file?.path === file.path) {
      if (active.getMode() !== 'source') this.toggleMarkdownMode();
      return;
    }
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(file);
    await this.app.workspace.revealLeaf(leaf);
    if (leaf.view instanceof MarkdownView && leaf.view.getMode() !== 'source') {
      this.toggleMarkdownMode();
    }
  }

  private toggleMarkdownMode(): void {
    const commandHost = this.app as typeof this.app & {
      commands?: { executeCommandById(commandId: string): boolean };
    };
    if (!commandHost.commands?.executeCommandById('markdown:toggle-preview')) {
      new Notice('Use the note menu to switch between Reading view and Source mode.');
    }
  }
}
