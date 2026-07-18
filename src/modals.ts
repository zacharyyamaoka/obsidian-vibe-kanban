import { App, Modal, Notice, TFile } from 'obsidian';
import { normalizeListInput } from './core';
import type ObsidianVibeKanbanPlugin from './main';
import type { AgentKind, Effort, IssuePriority, IssueStatus, NewBoardInput, NewIssueInput } from './types';

type IssueDefaults = Omit<NewIssueInput, 'title' | 'description' | 'parent'>;

function labelledInput(parent: HTMLElement, label: string, value = '', placeholder = ''): HTMLInputElement {
  const field = parent.createDiv({ cls: 'ovk-form-field' });
  field.createEl('label', { text: label });
  const input = field.createEl('input', { type: 'text' });
  input.value = value;
  input.placeholder = placeholder;
  return input;
}

function labelledTextArea(parent: HTMLElement, label: string, value = '', placeholder = ''): HTMLTextAreaElement {
  const field = parent.createDiv({ cls: 'ovk-form-field' });
  field.createEl('label', { text: label });
  const input = field.createEl('textarea');
  input.value = value;
  input.placeholder = placeholder;
  input.rows = 5;
  return input;
}

function labelledSelect(parent: HTMLElement, label: string, options: Array<[string, string]>, value: string): HTMLSelectElement {
  const field = parent.createDiv({ cls: 'ovk-form-field' });
  field.createEl('label', { text: label });
  const select = field.createEl('select');
  for (const [optionValue, optionLabel] of options) select.createEl('option', { value: optionValue, text: optionLabel });
  select.value = value;
  return select;
}

/** A small, native searchable picker for turning any Markdown note into a card or relationship. */
export class NotePickerModal extends Modal {
  constructor(
    app: App,
    private readonly files: TFile[],
    private readonly onChoose: (file: TFile) => void,
    private readonly heading = 'Choose a Markdown note',
    private readonly searchLabel = 'Markdown notes'
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ovk-note-picker');
    this.setTitle(this.heading);
    const search = contentEl.createEl('input', { type: 'search', attr: { placeholder: `Search ${this.searchLabel}` } });
    const results = contentEl.createDiv({ cls: 'ovk-note-picker-results' });
    const render = () => {
      const needle = search.value.trim().toLowerCase();
      const matches = this.files.filter((file) => !needle || file.path.toLowerCase().includes(needle)).slice(0, 80);
      results.empty();
      if (!matches.length) {
        results.createDiv({ cls: 'ovk-note-picker-empty', text: `No matching ${this.searchLabel.toLowerCase()}.` });
        return;
      }
      for (const file of matches) {
        const button = results.createEl('button', { cls: 'ovk-note-picker-item' });
        button.type = 'button';
        button.createDiv({ text: file.basename, cls: 'ovk-picker-title' });
        button.createEl('small', { text: file.path, cls: 'ovk-picker-path' });
        button.onclick = () => {
          this.onChoose(file);
          this.close();
        };
      }
    };
    search.oninput = render;
    render();
    window.setTimeout(() => search.focus(), 0);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Explicit confirmation for reversible-but-destructive issue/session actions. */
export class ConfirmActionModal extends Modal {
  constructor(
    app: App,
    private readonly heading: string,
    private readonly message: string,
    private readonly confirmLabel: string,
    private readonly onConfirm: () => void | Promise<void>,
    private readonly dangerous = true
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ovk-modal', 'ovk-confirm-modal');
    this.setTitle(this.heading);
    contentEl.createEl('p', { text: this.message });
    const actions = contentEl.createDiv({ cls: 'ovk-modal-actions' });
    const cancel = actions.createEl('button', { text: 'Cancel', attr: { type: 'button' } });
    cancel.onclick = () => this.close();
    const confirm = actions.createEl('button', {
      text: this.confirmLabel,
      cls: this.dangerous ? 'mod-warning' : 'mod-cta',
      attr: { type: 'button' }
    });
    confirm.onclick = () => {
      confirm.disabled = true;
      void Promise.resolve(this.onConfirm()).finally(() => this.close());
    };
    window.setTimeout(() => cancel.focus(), 0);
  }

  onClose(): void { this.contentEl.empty(); }
}

export class TextInputModal extends Modal {
  constructor(
    app: App,
    private readonly heading: string,
    private readonly label: string,
    private readonly initial: string,
    private readonly onSubmit: (value: string) => void | Promise<void>
  ) { super(app); }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ovk-modal', 'ovk-text-input-modal');
    this.setTitle(this.heading);
    const input = labelledInput(contentEl, this.label, this.initial);
    const actions = contentEl.createDiv({ cls: 'ovk-modal-actions' });
    const cancel = actions.createEl('button', { text: 'Cancel', attr: { type: 'button' } });
    cancel.onclick = () => this.close();
    const save = actions.createEl('button', { text: 'Save', cls: 'mod-cta', attr: { type: 'button' } });
    const submit = () => {
      const value = input.value.trim();
      if (!value) return;
      save.disabled = true;
      void Promise.resolve(this.onSubmit(value)).finally(() => this.close());
    };
    save.onclick = submit;
    input.onkeydown = (event) => {
      if (event.key === 'Enter') { event.preventDefault(); submit(); }
      else if (event.key === 'Escape') this.close();
    };
    window.setTimeout(() => { input.focus(); input.select(); }, 0);
  }

  onClose(): void { this.contentEl.empty(); }
}

export class NewIssueModal extends Modal {
  constructor(
    private readonly plugin: ObsidianVibeKanbanPlugin,
    private readonly defaults: IssueDefaults,
    private readonly onCreated: (file: TFile) => void,
    /** When set (a `[[wikilink]]`), the composer opens as a subtask of that card:
     *  the Parent field is pre-filled and the title reads "New subtask". */
    private readonly parentDefault = ''
  ) {
    super(plugin.app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ovk-modal');
    this.setTitle(this.parentDefault ? 'New subtask' : 'New issue');

    const intro = contentEl.createEl('p', {
      text: 'This creates a real Markdown note with portable YAML properties.',
      cls: 'ovk-modal-intro'
    });
    intro.setAttr('aria-live', 'polite');

    const title = labelledInput(contentEl, 'Title', '', 'Describe the outcome');
    const description = labelledTextArea(contentEl, 'Brief', '', 'Context, constraints, or evidence of done');
    const twoColumn = contentEl.createDiv({ cls: 'ovk-form-grid' });
    const status = labelledSelect(twoColumn, 'Status', [
      ['backlog', 'Backlog'],
      ['todo', 'To do'],
      ['in-progress', 'In progress'],
      ['review', 'In review'],
      ['done', 'Done'],
      ['cancelled', 'Cancelled']
    ], this.defaults.status);
    const priority = labelledSelect(twoColumn, 'Priority', [
      ['none', 'No priority'],
      ['urgent', 'Urgent'],
      ['high', 'High'],
      ['medium', 'Medium'],
      ['low', 'Low']
    ], this.defaults.priority);
    const tags = labelledInput(contentEl, 'Tags', this.defaults.tags.join(', '), 'robotics, research');
    const contexts = labelledInput(contentEl, 'Context notes', this.defaults.contexts.join(', '), '[[A linked note]]');
    const workspace = labelledInput(contentEl, 'Working directory', this.defaults.workspace, '/path/to/repository');
    const agent = labelledSelect(twoColumn, 'Agent', [
      ['claude-code', 'Claude Code'],
      ['codex', 'Codex'],
      ['manual', 'Manual']
    ], this.defaults.agent);
    const model = labelledInput(twoColumn, 'Model label', this.defaults.model, 'default');
    const effort = labelledSelect(twoColumn, 'Effort', [
      ['low', 'Low'],
      ['medium', 'Medium'],
      ['high', 'High'],
      ['max', 'Max']
    ], this.defaults.effort);
    const parent = labelledInput(contentEl, 'Parent issue (optional)', this.parentDefault, '[[Parent issue]]');

    const actions = contentEl.createDiv({ cls: 'ovk-modal-actions' });
    const cancel = actions.createEl('button', { text: 'Cancel', cls: 'mod-muted' });
    cancel.type = 'button';
    cancel.onclick = () => this.close();
    const create = actions.createEl('button', { text: 'Create issue', cls: 'mod-cta' });
    create.type = 'button';
    create.onclick = () => {
      void this.submit({
        title: title.value.trim(),
        description: description.value,
        status: status.value as IssueStatus,
        priority: priority.value as IssuePriority,
        tags: normalizeListInput(tags.value).map((tag) => tag.replace(/^#/, '')),
        contexts: normalizeListInput(contexts.value),
        workspace: workspace.value.trim(),
        agent: agent.value as AgentKind,
        model: model.value.trim() || 'default',
        effort: effort.value as Effort,
        parent: parent.value.trim()
      }, create);
    };
    window.setTimeout(() => title.focus(), 0);
  }

  private async submit(input: NewIssueInput, button: HTMLButtonElement): Promise<void> {
    if (!input.title) {
      new Notice('An issue needs a title.');
      return;
    }
    button.disabled = true;
    button.setText('Creating…');
    try {
      const file = await this.plugin.createIssue(input);
      this.onCreated(file);
      this.close();
    } catch (error) {
      console.error('Obsidian Vibe Kanban could not create issue', error);
      new Notice('Could not create the issue. Check the developer console for details.');
      button.disabled = false;
      button.setText('Create issue');
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** A deliberately small setup flow: the board is a .base and the cards are Markdown notes. */
export class NewBoardModal extends Modal {
  constructor(
    app: App,
    private readonly defaults: NewBoardInput,
    private readonly onCreate: (input: NewBoardInput) => Promise<void>
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ovk-modal', 'ovk-new-board-modal');
    this.setTitle('Create Vibe Kanban board');

    contentEl.createEl('p', {
      cls: 'ovk-modal-intro',
      text: 'Creates an ordinary Obsidian Base and a folder of Markdown cards, then opens the board in a separate window.'
    });

    const name = labelledInput(contentEl, 'Board name', this.defaults.name, 'Website launch');
    const location = labelledInput(contentEl, 'Board folder', this.defaults.boardFolder, 'Projects/Website launch');
    const cards = labelledInput(contentEl, 'Cards folder', this.defaults.cardFolder, 'Projects/Website launch/Kanban cards');
    contentEl.createEl('p', {
      cls: 'ovk-modal-hint',
      text: 'Folders are vault-relative. Cards stay readable and editable even if this plugin is disabled.'
    });

    const actions = contentEl.createDiv({ cls: 'ovk-modal-actions' });
    const cancel = actions.createEl('button', { text: 'Cancel', cls: 'mod-muted' });
    cancel.type = 'button';
    cancel.onclick = () => this.close();
    const create = actions.createEl('button', { text: 'Create board', cls: 'mod-cta' });
    create.type = 'button';
    create.onclick = () => void this.submit({
      name: name.value.trim(),
      boardFolder: location.value.trim(),
      cardFolder: cards.value.trim()
    }, create);
    window.setTimeout(() => name.focus(), 0);
  }

  private async submit(input: NewBoardInput, button: HTMLButtonElement): Promise<void> {
    if (!input.name) {
      new Notice('A board needs a name.');
      return;
    }
    if (!input.cardFolder) {
      new Notice('Choose a folder for the Markdown cards.');
      return;
    }
    button.disabled = true;
    button.setText('Creating…');
    try {
      await this.onCreate(input);
      this.close();
    } catch (error) {
      console.error('Obsidian Vibe Kanban could not create a board', error);
      new Notice(error instanceof Error ? error.message : 'Could not create the board. Check the developer console for details.');
      button.disabled = false;
      button.setText('Create board');
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
