import { MarkdownView, Notice, Plugin, TFile } from 'obsidian';
import { BoardController } from './board';
import { VIBE_KANBAN_VIEW_TYPE, VibeKanbanView } from './board-view';
import { parseBoardFilter } from './core';
import { IssueStore } from './issue-store';
import { NewIssueModal } from './modals';
import { DEFAULT_SETTINGS, ObsidianVibeKanbanSettingTab } from './settings';
import type { BoardFilter, NewIssueInput, ObsidianVibeKanbanSettings } from './types';

export default class ObsidianVibeKanbanPlugin extends Plugin {
  settings: ObsidianVibeKanbanSettings = { ...DEFAULT_SETTINGS };
  store!: IssueStore;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.store = new IssueStore(this.app, this.settings, () => this.saveSettings());

    this.addSettingTab(new ObsidianVibeKanbanSettingTab(this.app, this));
    this.registerView(VIBE_KANBAN_VIEW_TYPE, (leaf) => new VibeKanbanView(leaf, this));
    this.registerMarkdownCodeBlockProcessor('vibe-kanban', (source, el, context) => {
      const filter = this.parseEmbed(source);
      context.addChild(new BoardController(this, el, filter, context.sourcePath, true));
    });

    this.addRibbonIcon('columns-3', 'Open Obsidian Vibe Kanban', () => {
      void this.openBoard({ scope: 'all' });
    });

    this.addCommand({
      id: 'open-board',
      name: 'Open Vibe Kanban board',
      callback: () => void this.openBoard({ scope: 'all' })
    });
    this.addCommand({
      id: 'open-scoped-board',
      name: 'Open Vibe Kanban board for the active note',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) void this.openBoard({ scope: 'current', title: file.basename }, file.path);
        return true;
      }
    });
    this.addCommand({
      id: 'insert-board',
      name: 'Insert Vibe Kanban board in the active note',
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view) return false;
        if (!checking) {
          const editor = view.editor;
          editor.replaceRange('```vibe-kanban\nscope: current\n```\n', editor.getCursor());
        }
        return true;
      }
    });
    this.addCommand({
      id: 'new-issue',
      name: 'Create Vibe Kanban issue',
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

  async openBoard(filter: BoardFilter = { scope: 'all' }, sourcePath = ''): Promise<void> {
    const leaf = this.app.workspace.getLeavesOfType(VIBE_KANBAN_VIEW_TYPE)[0] ?? this.app.workspace.getLeaf('tab');
    await leaf.setViewState({
      type: VIBE_KANBAN_VIEW_TYPE,
      active: true,
      state: { filter, sourcePath }
    });
    await this.app.workspace.revealLeaf(leaf);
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

  private openNewIssueModal(filter: BoardFilter, sourcePath = ''): void {
    new NewIssueModal(this, this.defaultsFor(filter, sourcePath), () => {
      void this.openBoard(filter, sourcePath);
    }).open();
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

  private parseEmbed(source: string): BoardFilter {
    return parseBoardFilter(source);
  }
}
