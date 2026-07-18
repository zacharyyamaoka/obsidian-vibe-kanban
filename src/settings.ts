import { App, PluginSettingTab, Setting } from 'obsidian';
import type ObsidianVibeKanbanPlugin from './main';
import type { AgentKind, Effort, ObsidianVibeKanbanSettings } from './types';

export const DEFAULT_SETTINGS: ObsidianVibeKanbanSettings = {
  issueFolder: 'Projects/Obsidian Vibe Kanban/Issues',
  projectsRoot: 'Projects',
  idPrefix: 'OVK',
  nextIssueNumber: 1,
  defaultWorkspace: '',
  defaultAgent: 'claude-code',
  defaultModel: 'default',
  defaultEffort: 'high',
  openNewCardInNewWindow: false,
  renderedCardView: true,
  injectAgentContext: true,
  agentContextNote: 'Projects/Obsidian Vibe Kanban/Kanban Agent Context.md',
  insertBoardHeading: true,
  boardHeadingText: 'Vibe Kanban',
  terminalCommand: '',
  bypassPermissions: true,
  selfHealEnabled: true,
  bridgeRepoPath: 'Projects/Obsidian Vibe Kanban/plugin',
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
      text: 'Cards are Markdown notes. The agent / model / effort defaults below are applied to every new card and pre-fill the "New session" composer. They are also remembered automatically: changing a card\'s provider, model, or effort — or starting a session — updates them here to that last selection, so the next session loads with your last set.'
    });

    new Setting(containerEl)
      .setName('Issue folder')
      .setDesc('Where new issue notes are created. Existing notes can be linked as issues from the board.')
      .addText((text) => text.setValue(this.plugin.settings.issueFolder).onChange(async (value) => {
        this.plugin.settings.issueFolder = value.trim() || DEFAULT_SETTINGS.issueFolder;
        await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName('Projects root')
      .setDesc('Every AI session must belong to a project — an immediate subfolder of this folder. A new session inside a project note auto-assigns it; otherwise you pick one, and the card is written to that project’s “Kanban cards” folder.')
      .addText((text) => text.setPlaceholder('Projects').setValue(this.plugin.settings.projectsRoot).onChange(async (value) => {
        this.plugin.settings.projectsRoot = value.trim().replace(/^\/+|\/+$/g, '') || DEFAULT_SETTINGS.projectsRoot;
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
      .setDesc('Model recorded on new cards, and the concrete model the card “Default” choice resolves to (e.g. “Opus 4.8”). Leave as “default” to follow the most-capable listed model.')
      .addText((text) => text.setValue(this.plugin.settings.defaultModel).onChange(async (value) => {
        this.plugin.settings.defaultModel = value.trim() || 'default';
        await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName('Default effort')
      .setDesc('The reasoning budget recorded on new cards. The launcher clamps it into whatever levels the card\'s provider CLI accepts (Claude: Low…Max; Codex adds Ultra).')
      .addDropdown((dropdown) => dropdown
        .addOption('low', 'Low')
        .addOption('medium', 'Medium')
        .addOption('high', 'High')
        .addOption('xhigh', 'Xhigh')
        .addOption('max', 'Max')
        .setValue(this.plugin.settings.defaultEffort)
        .onChange(async (value) => {
          this.plugin.settings.defaultEffort = value as Effort;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Terminal command')
      .setDesc('How to open the agent session when you Resume/Start a card. Leave blank for the platform default (Linux: gnome-terminal). Use {cmd} for the command and {cwd} for the workspace, e.g. konsole --workdir {cwd} -e bash -lc "{cmd}". If launching fails, the exact resume command is copied to the clipboard instead.')
      .addText((text) => text.setPlaceholder('gnome-terminal (auto)').setValue(this.plugin.settings.terminalCommand).onChange(async (value) => {
        this.plugin.settings.terminalCommand = value.trim();
        await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName('Bypass permissions (no approval prompts)')
      .setDesc('Run the in-panel Claude Code agent in bypass mode, so it executes tools without ever stopping to ask. On (default) means the session never shows an Approve/Deny card — like a bypass-mode terminal. Turn off for supervised mode, where every tool call must be approved in the AI panel.')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.bypassPermissions).onChange(async (value) => {
        this.plugin.settings.bypassPermissions = value;
        await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName('Self-heal on protocol drift')
      .setDesc('When the agent bridge sees a Claude Code event type it does not understand yet (the CLI updated ahead of the parser), automatically dispatch a Claude session in the plugin repo to teach the bridge the new event and add a test. Runs autonomously in the plugin repo only (git-reversible); review the diff after.')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.selfHealEnabled).onChange(async (value) => {
        this.plugin.settings.selfHealEnabled = value;
        await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName('Bridge repo path')
      .setDesc('Vault-relative (or absolute) path to the plugin source the self-heal session edits. Must contain package.json.')
      .addText((text) => text.setPlaceholder('Projects/Obsidian Vibe Kanban/plugin').setValue(this.plugin.settings.bridgeRepoPath).onChange(async (value) => {
        this.plugin.settings.bridgeRepoPath = value.trim() || DEFAULT_SETTINGS.bridgeRepoPath;
        await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName('Rendered card view')
      .setDesc('In Reading mode, replace an issue note’s raw Properties list with a clean, Vibe Kanban-style card (status, priority, workspace, agent, contexts). The card’s Agent action opens the right-side session dock; chats never render inside the note. A “Properties” toggle and “View source” always reveal the underlying YAML.')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.renderedCardView).onChange(async (value) => {
        this.plugin.settings.renderedCardView = value;
        await this.plugin.saveSettings();
        // Restore/hide native properties immediately to match the new setting.
        this.plugin.syncIssueViewMarkers();
      }));

    new Setting(containerEl)
      .setName('Inject agent context into cards')
      .setDesc('Write a hidden pointer into every new card telling an AI agent it is working a Kanban card and to follow the shared protocol note. It lives in the card’s frontmatter (as the `vibe-agent-context` property, wrapped in `%%…%%`), so editing the note body can’t delete it, yet a CLI agent still reads it off disk — copying a card’s path and saying “implement this” is enough. Use the command “Add agent context to all issue cards” to add it to (and migrate) existing cards.')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.injectAgentContext).onChange(async (value) => {
        this.plugin.settings.injectAgentContext = value;
        await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName('Agent context note')
      .setDesc('The single editable protocol note every card points to: move it to In progress, do the work, append an “AI Response” summary to the bottom, move it to In review. Created automatically if missing — edit it to change how agents handle every card.')
      .addText((text) => text
        .setPlaceholder(DEFAULT_SETTINGS.agentContextNote)
        .setValue(this.plugin.settings.agentContextNote)
        .onChange(async (value) => {
          this.plugin.settings.agentContextNote = value.trim() || DEFAULT_SETTINGS.agentContextNote;
          await this.plugin.saveSettings();
        }))
      .addExtraButton((button) => button
        .setIcon('book-open')
        .setTooltip('Open (or create) the agent context note')
        .onClick(() => void this.plugin.openAgentContextNote()));

    new Setting(containerEl)
      .setName('Add a heading above inserted boards')
      .setDesc('When you run “Insert board in current note”, also insert an H1 heading above the board embed. A board embed on its own is invisible to Obsidian’s outline / header navigation; the heading gives it an anchor there and makes the whole board easy to select, rename, or delete. Turn off to insert only the board.')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.insertBoardHeading).onChange(async (value) => {
        this.plugin.settings.insertBoardHeading = value;
        await this.plugin.saveSettings();
        this.display();
      }));

    if (this.plugin.settings.insertBoardHeading) {
      new Setting(containerEl)
        .setName('Board heading text')
        .setDesc('The H1 text inserted above the board. You can always rename or delete it in the note afterwards.')
        .addText((text) => text
          .setPlaceholder(DEFAULT_SETTINGS.boardHeadingText)
          .setValue(this.plugin.settings.boardHeadingText)
          .onChange(async (value) => {
            this.plugin.settings.boardHeadingText = value.trim() || DEFAULT_SETTINGS.boardHeadingText;
            await this.plugin.saveSettings();
          }));
    }

    new Setting(containerEl)
      .setName('Open new cards in a new window')
      .setDesc('When you add a card, open its note in a separate window. Off (default) opens it in the same window, so the back arrow returns you to the board. Ctrl/Cmd-clicking a card always opens it in a new window.')
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.openNewCardInNewWindow).onChange(async (value) => {
        this.plugin.settings.openNewCardInNewWindow = value;
        await this.plugin.saveSettings();
      }));
  }
}
