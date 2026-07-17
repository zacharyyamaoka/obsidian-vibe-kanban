import { App, PluginSettingTab, Setting } from 'obsidian';
import type ObsidianVibeKanbanPlugin from './main';
import type { AgentKind, Effort, ObsidianVibeKanbanSettings } from './types';

export const DEFAULT_SETTINGS: ObsidianVibeKanbanSettings = {
  issueFolder: 'Projects/Obsidian Vibe Kanban/Issues',
  idPrefix: 'OVK',
  nextIssueNumber: 1,
  defaultWorkspace: '',
  defaultAgent: 'claude-code',
  defaultModel: 'default',
  defaultEffort: 'high',
  openNewCardInNewWindow: false,
  knownWorkspaces: []
};

export class ObsidianVibeKanbanSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: ObsidianVibeKanbanPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Obsidian Vibe Kanban' });
    containerEl.createEl('p', {
      text: 'Cards are Markdown notes. These defaults are applied only when a new issue is created.'
    });

    new Setting(containerEl)
      .setName('Issue folder')
      .setDesc('Where new issue notes are created. Existing notes can be linked as issues from the board.')
      .addText((text) => text.setValue(this.plugin.settings.issueFolder).onChange(async (value) => {
        this.plugin.settings.issueFolder = value.trim() || DEFAULT_SETTINGS.issueFolder;
        await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName('Issue ID prefix')
      .setDesc('Short IDs make cards easy to reference in chat, commits, and links.')
      .addText((text) => text.setValue(this.plugin.settings.idPrefix).onChange(async (value) => {
        this.plugin.settings.idPrefix = value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || 'OVK';
        await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName('Default working directory')
      .setDesc('Stored on new cards as workspace metadata; it does not launch or grant access to an agent.')
      .addText((text) => text.setPlaceholder('/path/to/repository').setValue(this.plugin.settings.defaultWorkspace).onChange(async (value) => {
        this.plugin.settings.defaultWorkspace = value.trim();
        await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName('Known workspaces')
      .setDesc('One working directory per line. Used by the issue composer and inspector.')
      .addTextArea((text) => text.setValue(this.plugin.settings.knownWorkspaces.join('\n')).onChange(async (value) => {
        this.plugin.settings.knownWorkspaces = value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
        await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName('Default agent')
      .setDesc('Issue metadata follows the familiar Vibe Kanban/Codex/Claude vocabulary. The runner is intentionally a future extension seam.')
      .addDropdown((dropdown) => dropdown
        .addOption('claude-code', 'Claude Code')
        .addOption('codex', 'Codex')
        .addOption('manual', 'Manual')
        .setValue(this.plugin.settings.defaultAgent)
        .onChange(async (value) => {
          this.plugin.settings.defaultAgent = value as AgentKind;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Default model')
      .setDesc('A label recorded on the issue, for example “Opus 4.8” or “gpt-5.6”.')
      .addText((text) => text.setValue(this.plugin.settings.defaultModel).onChange(async (value) => {
        this.plugin.settings.defaultModel = value.trim() || 'default';
        await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName('Default effort')
      .setDesc('A human-readable planning budget stored alongside the issue.')
      .addDropdown((dropdown) => dropdown
        .addOption('low', 'Low')
        .addOption('medium', 'Medium')
        .addOption('high', 'High')
        .addOption('max', 'Max')
        .setValue(this.plugin.settings.defaultEffort)
        .onChange(async (value) => {
          this.plugin.settings.defaultEffort = value as Effort;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Open new cards in a new window')
      .setDesc('When you add a card, open its note in a separate window. Off (default) opens it in the same window, so the back arrow returns you to the board. Ctrl/Cmd-clicking a card always opens it in a new window.')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.openNewCardInNewWindow).onChange(async (value) => {
        this.plugin.settings.openNewCardInNewWindow = value;
        await this.plugin.saveSettings();
      }));
  }
}
