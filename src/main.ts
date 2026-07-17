import { MarkdownView, Notice, Platform, Plugin, TFile, TFolder, WorkspaceLeaf, normalizePath, setIcon } from 'obsidian';
import { VIBE_KANBAN_AI_VIEW_TYPE, VibeKanbanAiView } from './ai-view';
import { VIBE_KANBAN_BASE_VIEW_TYPE, VibeKanbanBasesView } from './bases-board';
import { inlineBoardEmbed, joinVaultPath, parentFolder, renderVibeKanbanBase, safeBoardName } from './board-template';
import { asString } from './core';
import { IssueStore } from './issue-store';
import { NewBoardModal, NewIssueModal } from './modals';
import { DEFAULT_SETTINGS, ObsidianVibeKanbanSettingTab } from './settings';
import { ISSUE_MARKER, ISSUE_PROPERTIES, STATUS_DEFINITIONS, type BoardFilter, type NewBoardInput, type NewIssueInput, type ObsidianVibeKanbanSettings } from './types';

type InlineBoard = {
  file: TFile;
  created: boolean;
};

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
    this.registerView(VIBE_KANBAN_AI_VIEW_TYPE, (leaf) => new VibeKanbanAiView(leaf, this));
    this.registerMarkdownPostProcessor((el, context) => this.renderIssueNoteChrome(el, context.sourcePath));
    this.addCommand({
      id: 'new-issue',
      name: 'Create standalone Vibe Kanban issue',
      callback: () => this.openNewIssueModal({ scope: 'all' })
    });
    this.addCommand({
      id: 'open-ai-session',
      name: 'Open AI session for the active issue',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.isIssueFile(file)) return false;
        if (!checking) void this.openAiSession(file);
        return true;
      }
    });
    this.addCommand({
      id: 'create-new-board',
      name: 'Create new board…',
      callback: () => this.openNewBoardModal()
    });
    this.addCommand({
      id: 'insert-board-in-current-note',
      name: 'Insert board in current note',
      editorCheckCallback: (checking, editor, context) => {
        const file = context.file;
        if (!file || file.extension !== 'md') return false;
        if (!checking) {
          void this.insertBoardInCurrentNote(editor, file).catch((error: unknown) => {
            console.error('Obsidian Vibe Kanban could not insert a board', error);
            new Notice(error instanceof Error ? error.message : 'Could not insert the board. Check the developer console for details.');
          });
        }
        return true;
      }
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

  /**
   * The seam that links a card to its AI session. Reuses one right-sidebar dock
   * so a single button anywhere (card, note chrome, command) reveals the agent
   * context for that card — the "seamless switch" USP — without launching or
   * bundling any AI. The panel itself is bring-your-own.
   */
  async openAiSession(file: TFile): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIBE_KANBAN_AI_VIEW_TYPE);
    const leaf: WorkspaceLeaf | null = existing[0] ?? this.app.workspace.getRightLeaf(false);
    if (!leaf) {
      new Notice('Could not open the Vibe Kanban AI side panel.');
      return;
    }
    await leaf.setViewState({ type: VIBE_KANBAN_AI_VIEW_TYPE, active: true, state: { path: file.path } });
    if (leaf.view instanceof VibeKanbanAiView) await leaf.view.showIssue(file);
    await this.app.workspace.revealLeaf(leaf);
  }

  isIssueFile(file: TFile): boolean {
    if (file.extension !== 'md') return false;
    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
    return asString(frontmatter?.[ISSUE_PROPERTIES.marker]).toLowerCase() === ISSUE_MARKER;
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

  private openNewBoardModal(): void {
    const activeFile = this.app.workspace.getActiveFile();
    const boardFolder = activeFile ? parentFolder(activeFile.path) : '';
    const defaultName = activeFile?.extension === 'md'
      ? `${activeFile.basename} board`
      : 'Vibe Kanban board';
    new NewBoardModal(this.app, {
      name: defaultName,
      boardFolder,
      cardFolder: joinVaultPath(boardFolder, 'Kanban cards')
    }, (input) => this.createNewBoard(input, activeFile?.extension === 'md' ? activeFile.path : undefined)).open();
  }

  private async createNewBoard(input: NewBoardInput, contextFile?: string): Promise<void> {
    const boardName = safeBoardName(input.name);
    const boardFolder = this.normalizeVaultFolder(input.boardFolder, 'Board folder');
    const cardFolder = this.normalizeVaultFolder(input.cardFolder, 'Cards folder');
    if (!cardFolder) throw new Error('Choose a folder for the Markdown cards.');

    const basePath = joinVaultPath(boardFolder, `${boardName}.base`);
    const existing = this.app.vault.getAbstractFileByPath(basePath);
    if (existing) throw new Error(`A file already exists at ${basePath}. Choose a different board name or folder.`);

    await this.ensureVaultFolder(boardFolder);
    await this.ensureVaultFolder(cardFolder);
    const baseFile = await this.app.vault.create(basePath, renderVibeKanbanBase({
      issueFolder: cardFolder,
      contextFile
    }));
    const destination = this.newBoardLeaf();
    await destination.leaf.openFile(baseFile);
    if (!destination.isPopout) {
      await this.app.workspace.revealLeaf(destination.leaf);
      new Notice(`Created ${baseFile.basename}. Opened in a new tab because this device cannot create a separate window.`);
      return;
    }
    new Notice(`Created ${baseFile.basename} in a new window.`);
  }

  private async insertBoardInCurrentNote(editor: import('obsidian').Editor, hostFile: TFile): Promise<void> {
    const board = await this.getOrCreateInlineBoard(hostFile);
    const linktext = this.app.metadataCache.fileToLinktext(board.file, hostFile.path, true);
    const embed = inlineBoardEmbed(linktext);
    if (editor.getValue().includes(embed)) {
      new Notice('This note already embeds its Vibe Kanban board.');
      return;
    }

    const cursor = editor.getCursor();
    const line = editor.getLine(cursor.line);
    const prefix = line.trim() ? '\n\n' : '';
    editor.replaceRange(`${prefix}${embed}\n`, cursor);
    new Notice(board.created
      ? 'Created a project-local board. New cards will link to this note automatically.'
      : 'Inserted the project-local board. New cards will link to this note automatically.');
  }

  private async getOrCreateInlineBoard(hostFile: TFile): Promise<InlineBoard> {
    const hostFolder = parentFolder(hostFile.path);
    const candidates = ['Kanban cards', 'Vibe Kanban cards', 'Vibe Kanban cards 2', 'Vibe Kanban cards 3'];
    for (const name of candidates) {
      const basePath = joinVaultPath(hostFolder, `${name}.base`);
      const existing = this.app.vault.getAbstractFileByPath(basePath);
      if (existing instanceof TFile && existing.extension === 'base' && await this.isVibeKanbanBase(existing)) {
        return { file: existing, created: false };
      }
      if (existing) continue;

      const cardFolder = joinVaultPath(hostFolder, name);
      await this.ensureVaultFolder(cardFolder);
      const file = await this.app.vault.create(basePath, renderVibeKanbanBase({ issueFolder: cardFolder }));
      return { file, created: true };
    }
    throw new Error('Could not find a safe name for this folder’s Vibe Kanban Base. Rename one of the existing Kanban cards.base files and try again.');
  }

  private async isVibeKanbanBase(file: TFile): Promise<boolean> {
    return (await this.app.vault.cachedRead(file)).includes('type: obsidian-vibe-kanban');
  }

  private normalizeVaultFolder(value: string, label: string): string {
    const trimmed = value.trim().replace(/^\/+|\/+$/g, '');
    if (!trimmed || trimmed === '.') return '';
    const normalized = normalizePath(trimmed);
    if (!normalized || normalized === '.' || normalized.split('/').some((segment) => segment === '..')) {
      throw new Error(`${label} must be a vault-relative path.`);
    }
    return normalized;
  }

  private async ensureVaultFolder(folder: string): Promise<void> {
    if (!folder) return;
    const parts = folder.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (!existing) {
        await this.app.vault.createFolder(current);
        continue;
      }
      if (!(existing instanceof TFolder)) throw new Error(`${current} is a file, not a folder.`);
    }
  }

  private newBoardLeaf(): { leaf: import('obsidian').WorkspaceLeaf; isPopout: boolean } {
    if (!Platform.isDesktopApp) return { leaf: this.app.workspace.getLeaf('tab'), isPopout: false };
    try {
      return { leaf: this.app.workspace.openPopoutLeaf(), isPopout: true };
    } catch (error) {
      console.warn('Obsidian could not open a Vibe Kanban pop-out window; falling back to a tab.', error);
      return { leaf: this.app.workspace.getLeaf('tab'), isPopout: false };
    }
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

    const controls = chrome.createDiv({ cls: 'ovk-note-actions' });
    const aiButton = controls.createEl('button', { cls: 'ovk-note-ai' });
    aiButton.type = 'button';
    setIcon(aiButton.createSpan({ cls: 'ovk-note-ai-icon' }), 'bot');
    aiButton.createSpan({ text: 'AI session' });
    aiButton.onclick = () => void this.openAiSession(file);
    const sourceButton = controls.createEl('button', { cls: 'ovk-note-source', text: 'View source' });
    sourceButton.type = 'button';
    sourceButton.onclick = () => void this.openInSource(file);
    el.prepend(chrome);
  }

  async openInSource(file: TFile): Promise<void> {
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
