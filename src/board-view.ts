import { ItemView, WorkspaceLeaf } from 'obsidian';
import { BoardController } from './board';
import type ObsidianVibeKanbanPlugin from './main';
import type { BoardFilter } from './types';

export const VIBE_KANBAN_VIEW_TYPE = 'obsidian-vibe-kanban-board';

export class VibeKanbanView extends ItemView {
  private filter: BoardFilter = { scope: 'all' };
  private sourcePath = '';
  private controller: BoardController | null = null;

  constructor(leaf: WorkspaceLeaf, private readonly plugin: ObsidianVibeKanbanPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return VIBE_KANBAN_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.filter.title || 'Vibe Kanban';
  }

  getIcon(): string {
    return 'columns-3';
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass('ovk-view');
    this.controller = new BoardController(this.plugin, this.contentEl, this.filter, this.sourcePath, false);
    this.addChild(this.controller);
  }

  async onClose(): Promise<void> {
    this.contentEl.empty();
  }

  async setState(state: unknown): Promise<void> {
    const candidate = state as { filter?: BoardFilter; sourcePath?: string } | null;
    this.filter = candidate?.filter ?? { scope: 'all' };
    this.sourcePath = candidate?.sourcePath ?? '';
    this.controller?.setScope(this.filter, this.sourcePath);
  }

  getState(): Record<string, unknown> {
    return { filter: this.filter, sourcePath: this.sourcePath };
  }
}
