import { App, FuzzySuggestModal, Modal, Notice, TFile, type FuzzyMatch } from 'obsidian';
import { normalizeListInput } from './core';
import type ObsidianVibeKanbanPlugin from './main';
import type { AgentKind, Effort, IssuePriority, IssueStatus, NewIssueInput } from './types';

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

/** A native picker for turning any Markdown note into a card or relationship. */
export class NotePickerModal extends FuzzySuggestModal<TFile> {
  constructor(
    app: App,
    private readonly files: TFile[],
    private readonly onChoose: (file: TFile) => void,
    placeholder = 'Choose a Markdown note'
  ) {
    super(app);
    this.setPlaceholder(placeholder);
  }

  getItems(): TFile[] {
    return this.files;
  }

  getItemText(file: TFile): string {
    return file.path;
  }

  renderSuggestion(item: FuzzyMatch<TFile>, el: HTMLElement): void {
    const file = item.item;
    el.createDiv({ text: file.basename, cls: 'ovk-picker-title' });
    el.createEl('small', { text: file.path, cls: 'ovk-picker-path' });
  }

  onChooseItem(file: TFile): void {
    this.onChoose(file);
  }
}

export class NewIssueModal extends Modal {
  constructor(
    private readonly plugin: ObsidianVibeKanbanPlugin,
    private readonly defaults: IssueDefaults,
    private readonly onCreated: (file: TFile) => void
  ) {
    super(plugin.app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ovk-modal');
    this.setTitle('New issue');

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
    const parent = labelledInput(contentEl, 'Parent issue (optional)', '', '[[Parent issue]]');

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
