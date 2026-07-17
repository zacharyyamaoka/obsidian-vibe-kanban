import { Keymap, MarkdownView, Notice, Platform, Plugin, TFile, TFolder, WorkspaceLeaf, normalizePath, setIcon } from 'obsidian';
import { VIBE_KANBAN_AGENT_VIEW_TYPE, VibeKanbanAgentView } from './agent-chat-view';
import { ClaudeBridge, buildSelfHealPrompt, subscriptionEnv, type SpawnLike } from './agent-bridge';
import { VIBE_KANBAN_AI_VIEW_TYPE, VibeKanbanAiView } from './ai-view';
import { isSessionId, newSessionId, resumePlan, sessionShellCommand, startPlan, terminalArgv } from './agent-session';
import { VIBE_KANBAN_BASE_VIEW_TYPE, VibeKanbanBasesView } from './bases-board';
import { inlineBoardEmbed, inlineBoardInsertion, joinVaultPath, parentFolder, renderVibeKanbanBase, safeBoardName } from './board-template';
import { discoverProjects, type ProjectRef } from './projects';
import type { EditorView } from '@codemirror/view';
import { agentLabel, asString, asStringList, buildIssuePrompt, defaultBranchName, isAiChatLink, priorityLabel, stripWikiSyntax } from './core';
import { issueCardEditorExtension, refreshCardEffect } from './edit-card';
import { IssueStore } from './issue-store';
import { NewBoardModal, NewIssueModal } from './modals';
import { DEFAULT_SETTINGS, ObsidianVibeKanbanSettingTab } from './settings';
import { ISSUE_MARKER, ISSUE_PROPERTIES, STATUS_DEFINITIONS, type AgentKind, type BoardFilter, type Effort, type NewBoardInput, type NewIssueInput, type ObsidianVibeKanbanSettings, type OpenTarget } from './types';

/** The card-effort scale, low→max, indexed by the launcher's effort slider. */
const EFFORT_SCALE: Effort[] = ['low', 'medium', 'high', 'max'];

type InlineBoard = {
  file: TFile;
  created: boolean;
};

/** Trim an ISO timestamp to a compact `YYYY-MM-DD HH:MM` for the card footer. */
function formatCardDate(value: string): string {
  return value.replace('T', ' ').slice(0, 16).trim();
}

export default class ObsidianVibeKanbanPlugin extends Plugin {
  settings: ObsidianVibeKanbanSettings = { ...DEFAULT_SETTINGS };
  store!: IssueStore;
  private healedEventTypes = new Set<string>();
  private healBridge: ClaudeBridge | null = null;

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
    this.registerView(VIBE_KANBAN_AGENT_VIEW_TYPE, (leaf) => new VibeKanbanAgentView(leaf, this));
    this.addRibbonIcon('bot', 'Vibe Kanban agent console', () => void this.openAgentConsole());
    this.registerMarkdownPostProcessor((el, context) => this.renderIssueCard(el, context.sourcePath));
    // Live Preview (edit mode) renders the same card via a CodeMirror widget.
    this.registerEditorExtension(issueCardEditorExtension(this));
    this.registerEvent(this.app.metadataCache.on('changed', (file) => this.refreshIssueEditors(file)));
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
      id: 'open-agent-chat',
      name: 'Open agent chat for the active issue',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.isIssueFile(file)) return false;
        if (!checking) void this.openAgentChat(file);
        return true;
      }
    });
    this.addCommand({
      id: 'resume-ai-session',
      name: 'Resume the active issue’s AI session in a terminal',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.isIssueFile(file)) return false;
        if (!checking) void this.runCardSession(file);
        return true;
      }
    });
    this.addCommand({
      id: 'new-ai-session',
      name: 'Start a new AI session…',
      callback: () => void this.openAgentConsole()
    });
    this.addCommand({
      id: 'add-note-to-agent-context',
      name: 'Add current note to agent context',
      checkCallback: (checking) => {
        const view = this.agentView();
        if (!view || !this.app.workspace.getActiveFile()) return false;
        if (!checking) view.addCurrentNoteToContext();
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

  /**
   * Open a card note. Defaults to the user's window preference: same window (the
   * board stays one back-navigation away) unless "open new cards in a new window"
   * is on. Callers can force a target — a card's Ctrl/Cmd-click passes 'window'.
   *
   * `opts.focusTitle` reproduces Obsidian's own Ctrl+N: a freshly created card opens
   * in editing mode with its inline title focused and fully selected, so you can name
   * it immediately with no second click. `{ rename: 'all' }` is the same ephemeral
   * state Obsidian sets when *it* creates a note, so the title text arrives highlighted.
   */
  async openIssue(file: TFile, target?: OpenTarget, opts?: { focusTitle?: boolean }): Promise<void> {
    const resolved = target ?? (this.settings.openNewCardInNewWindow ? 'window' : 'same');
    const leaf = this.leafForTarget(resolved);
    const openState = opts?.focusTitle
      ? { active: true, state: { mode: 'source' }, eState: { rename: 'all' } }
      : undefined;
    await leaf.openFile(file, openState);
    await this.app.workspace.revealLeaf(leaf);
  }

  private leafForTarget(target: OpenTarget): WorkspaceLeaf {
    if (target === 'split') return this.app.workspace.getLeaf('split');
    if (target === 'window') return this.newBoardLeaf().leaf;
    return this.app.workspace.getLeaf(false);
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

  /**
   * Open the in-panel copilot chat for a card — the Cursor-style session. Drives
   * the installed `claude` CLI (no API key) bound to the card's resumable session.
   */
  /** The open agent console view, if any — used by context/insert commands. */
  agentView(): VibeKanbanAgentView | null {
    for (const leaf of this.app.workspace.getLeavesOfType(VIBE_KANBAN_AGENT_VIEW_TYPE)) {
      if (leaf.view instanceof VibeKanbanAgentView) return leaf.view;
    }
    return null;
  }

  async openAgentChat(file: TFile, autoStart = false): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIBE_KANBAN_AGENT_VIEW_TYPE);
    const leaf: WorkspaceLeaf | null = existing[0] ?? this.app.workspace.getRightLeaf(false);
    if (!leaf) {
      new Notice('Could not open the Vibe Kanban agent panel.');
      return;
    }
    await leaf.setViewState({ type: VIBE_KANBAN_AGENT_VIEW_TYPE, active: true, state: { path: file.path } });
    if (leaf.view instanceof VibeKanbanAgentView) {
      await leaf.view.showIssue(file);
      // Start session: the note is the context, so fire the first turn with no
      // typing. kickoff() no-ops on a card that already has a resumable session.
      if (autoStart) await leaf.view.kickoff();
    }
    await this.app.workspace.revealLeaf(leaf);
  }

  /**
   * The card's "Start session" action: open the agent console bound to this card
   * and immediately begin the run using the note itself as the prompt — no chat
   * box, exactly as Zach asked ("the entire note is the initial text input").
   */
  async startCardSession(file: TFile): Promise<void> {
    await this.openAgentChat(file, true);
  }

  /**
   * Ribbon entry point: reveal the agent console. Binds to the active issue if one
   * is open, otherwise reveals the existing console (which keeps its last card).
   */
  async openAgentConsole(): Promise<void> {
    const active = this.app.workspace.getActiveFile();
    if (active && this.isIssueFile(active)) {
      await this.openAgentChat(active);
      return;
    }
    // No card in focus → the project-gated "New session" composer. Pass the active
    // note so a session started inside a project folder auto-assigns that project.
    const contextPath = active?.path ?? '';
    const existing = this.app.workspace.getLeavesOfType(VIBE_KANBAN_AGENT_VIEW_TYPE);
    const leaf: WorkspaceLeaf | null = existing[0] ?? this.app.workspace.getRightLeaf(false);
    if (!leaf) {
      new Notice('Could not open the Vibe Kanban agent console.');
      return;
    }
    if (!existing.length) await leaf.setViewState({ type: VIBE_KANBAN_AGENT_VIEW_TYPE, active: true, state: { path: '', contextPath } });
    if (leaf.view instanceof VibeKanbanAgentView) await leaf.view.showComposer(contextPath);
    await this.app.workspace.revealLeaf(leaf);
  }

  /**
   * The vault's projects — immediate subfolders of the configured projects root,
   * each with its hub note and card folder. Powers the New Session composer's
   * project gate (every session must belong to a project).
   */
  listProjects(): ProjectRef[] {
    const folders = this.app.vault.getAllLoadedFiles().filter((file): file is TFolder => file instanceof TFolder).map((folder) => folder.path);
    const files = this.app.vault.getMarkdownFiles().map((file) => file.path);
    return discoverProjects({ folders, files, root: this.settings.projectsRoot, cardSubfolder: 'Kanban cards' });
  }

  /**
   * Self-healing bridge. When the parser meets a Claude Code event type it does
   * not know (the CLI drifted ahead of the parser), dispatch a `claude` session in
   * the plugin's own git repo that teaches the bridge the new event + adds a test.
   * Auto-approved because it is confined to the reversible plugin repo; deduped per
   * event type; one heal at a time. Returns whether a heal was dispatched.
   */
  async selfHeal(eventType: string, rawEvent: Record<string, unknown>): Promise<boolean> {
    if (!this.settings.selfHealEnabled || this.healedEventTypes.has(eventType)) return false;
    this.healedEventTypes.add(eventType);
    if (this.healBridge) {
      new Notice(`Vibe Kanban: noted new event "${eventType}"; a self-heal is already running.`);
      return false;
    }
    const repo = this.resolveBridgeRepo();
    if (!repo) {
      new Notice('Vibe Kanban self-heal: set a valid “Bridge repo path” in settings.');
      return false;
    }
    const spawn = this.nodeSpawn();
    if (!spawn) return false;

    new Notice(`Vibe Kanban: Claude Code emitted an unknown event “${eventType}”. Dispatching a self-heal session…`);
    const ambient = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    const bridge = new ClaudeBridge({
      spawn,
      cwd: repo,
      sessionId: newSessionId(),
      hasHistory: false,
      env: subscriptionEnv(ambient),
      // Keep the proven prompt-then-auto-resolve flow: request each tool via stdio
      // and accept it programmatically (autoApprove), unchanged by the card default
      // flipping to bypass. Confined to the reversible plugin repo.
      permissionMode: 'supervised',
      autoApprove: true,
      emit: (event) => {
        if (event.type === 'error') console.error('Vibe Kanban self-heal:', event.message);
        if (event.type === 'phase' && (event.phase === 'done' || event.phase === 'error')) {
          this.healBridge = null;
          new Notice(event.phase === 'done'
            ? `Vibe Kanban self-heal finished for “${eventType}”. Review the diff in the plugin repo, then rebuild.`
            : `Vibe Kanban self-heal failed for “${eventType}” — see the developer console.`);
        }
      }
    });
    this.healBridge = bridge;
    bridge.sendPrompt(buildSelfHealPrompt(eventType, rawEvent), 'high');
    return true;
  }

  private resolveBridgeRepo(): string | null {
    const raw = this.settings.bridgeRepoPath.trim();
    if (!raw) return null;
    if (raw.startsWith('/')) return raw;
    const adapter = this.app.vault.adapter as { getBasePath?: () => string };
    const base = adapter.getBasePath?.();
    return base ? `${base}/${raw}` : null;
  }

  private nodeSpawn(): SpawnLike | null {
    const nodeRequire = (window as unknown as { require?: (module: string) => unknown }).require;
    if (!nodeRequire) return null;
    try {
      return (nodeRequire('child_process') as { spawn: SpawnLike }).spawn;
    } catch {
      return null;
    }
  }

  /**
   * The core of the coupling: seamlessly return to the card's AI session — or
   * start one bound to the card. Resume is inherently agent-specific, so this
   * routes through the per-agent adapter (`agent-session.ts`). For Claude Code a
   * session id is pre-generated and stored on the card so `--resume <id>` always
   * reopens the exact conversation. The interactive session runs in a terminal at
   * the card's workspace; if no terminal can be spawned, the exact command is
   * copied so it's never a dead end.
   */
  async runCardSession(file: TFile): Promise<{ mode: 'start' | 'resume' } | null> {
    const issue = await this.store.toIssue(file);
    let sessionId = issue.session;
    let mode: 'start' | 'resume' = isSessionId(sessionId) ? 'resume' : 'start';

    if (issue.agent === 'claude-code' && mode === 'start') {
      // Pre-assign a stable id so this session can be resumed forever after.
      sessionId = newSessionId();
      await this.store.update(file, { session: sessionId });
    }

    const context = {
      agent: issue.agent,
      workspace: issue.workspace,
      sessionId,
      prompt: mode === 'start' ? buildIssuePrompt(issue) : undefined
    };
    const plan = mode === 'resume' ? resumePlan(context) : startPlan(context);
    if (plan.kind === 'unsupported') {
      new Notice(plan.reason);
      return null;
    }

    const shellCommand = sessionShellCommand(plan);
    const launched = this.launchInTerminal(shellCommand, plan.cwd);
    if (!launched) {
      await this.copyToClipboard(shellCommand);
      new Notice(`Couldn't open a terminal here. Copied the ${plan.label} ${mode} command — paste it in your terminal.`);
      return { mode };
    }
    new Notice(`${mode === 'resume' ? 'Resumed' : 'Started'} the ${plan.label} session for ${issue.id}.`);
    if (mode === 'start' && issue.status === 'todo') await this.store.update(file, { status: 'in-progress' });
    return { mode };
  }

  private launchInTerminal(shellCommand: string, cwd: string): boolean {
    if (!Platform.isDesktopApp) return false;
    // Electron exposes Node's require at runtime; obsidian's types don't ship the
    // Node builtins, so spawn is typed locally rather than via @types/node.
    type SpawnChild = { on(event: 'error', callback: (error: unknown) => void): void; unref(): void };
    type ChildProcessModule = {
      spawn(command: string, args: string[], options: { cwd?: string; detached?: boolean; stdio?: string }): SpawnChild;
    };
    const nodeRequire = (window as unknown as { require?: (module: string) => unknown }).require;
    if (!nodeRequire) return false;
    try {
      const childProcess = nodeRequire('child_process') as ChildProcessModule;
      const { program, args } = terminalArgv(shellCommand, cwd, this.settings.terminalCommand);
      if (!program) return false;
      const child = childProcess.spawn(program, args, { cwd: cwd || undefined, detached: true, stdio: 'ignore' });
      child.on('error', (error: unknown) => console.error('Obsidian Vibe Kanban could not launch a terminal', error));
      child.unref();
      return true;
    } catch (error) {
      console.error('Obsidian Vibe Kanban terminal launch failed', error);
      return false;
    }
  }

  private async copyToClipboard(text: string): Promise<void> {
    try {
      await navigator.clipboard?.writeText(text);
    } catch (error) {
      console.error('Obsidian Vibe Kanban clipboard write failed', error);
    }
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

    // Optionally prepend an H1 so the board shows up in the outline / header
    // navigation and is easy to select, rename, or delete as a unit (settings).
    const heading = this.settings.insertBoardHeading ? this.settings.boardHeadingText : null;
    const block = inlineBoardInsertion(linktext, heading);
    const cursor = editor.getCursor();
    const line = editor.getLine(cursor.line);
    const prefix = line.trim() ? '\n\n' : '';
    editor.replaceRange(`${prefix}${block}\n`, cursor);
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

  /**
   * Turn an issue note's Reading view into a "pretty" Vibe Kanban card: hide the
   * raw Properties list and render only the fields that matter (status, priority,
   * workspace, agent, contexts) as clean pills, plus an AI-session panel and a
   * link back to the associated AI chats. The plain YAML stays one click away via
   * the inline "Properties" toggle and "View source". Editing/Source modes are
   * untouched, so the note is still an ordinary Markdown file.
   */
  private renderIssueCard(el: HTMLElement, sourcePath: string): void {
    if (!this.settings.renderedCardView) return;
    // An issue necessarily has frontmatter. Restrict the render to that rendered
    // frontmatter block so body-paragraph postprocessors cannot add it twice.
    if (!el.classList.contains('mod-frontmatter')) return;
    // Skip inline embeds so an embedded card doesn't grow a full header. We must
    // NOT require a `.markdown-reading-view` ancestor: post-processors run while
    // the section subtree is still DETACHED from the document, so `closest()` to
    // a high ancestor returns null and the card would never render.
    if (el.closest('.markdown-embed')) return;
    const file = this.app.vault.getAbstractFileByPath(sourcePath);
    if (!(file instanceof TFile)) return;
    if (el.querySelector(':scope > .ovk-card-render')) return;
    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
    if (asString(frontmatter?.[ISSUE_PROPERTIES.marker]).toLowerCase() !== ISSUE_MARKER) return;

    // Flagging the frontmatter block lets CSS hide the native property list while
    // keeping our card; the "Properties" toggle flips `ovk-show-properties`.
    el.addClass('ovk-issue-frontmatter');
    const card = this.buildIssueCard(file, frontmatter, sourcePath, (button) => {
      const shown = el.classList.toggle('ovk-show-properties');
      button.setAttr('aria-pressed', shown ? 'true' : 'false');
      button.toggleClass('is-active', shown);
    });
    el.prepend(card);
    // The session launcher lives at the BOTTOM of the note (Zach: "at the bottom of
    // this page … a button that allows me to launch or resume my ai agent"). The
    // frontmatter section is detached while the post-processor runs, so defer the
    // append until the body sections are in the sizer, then place it last (once).
    this.appendReadingLauncher(el, file);
  }

  /**
   * Append the session launcher after the note body in Reading view (deduped).
   * Reading-view sections are rendered on a DETACHED subtree and attached later, so
   * `closest()` is null at post-processor time — retry across a few frames until the
   * reading pane's sizer is connected, then place the launcher as its last child.
   */
  private appendReadingLauncher(frontmatterEl: HTMLElement, file: TFile): void {
    let tries = 0;
    const place = (): void => {
      const view = frontmatterEl.closest('.markdown-reading-view');
      const sizer = (view?.querySelector('.markdown-preview-sizer')
        ?? frontmatterEl.closest('.markdown-preview-sizer')) as HTMLElement | null;
      if (!sizer || !sizer.isConnected) {
        if (tries++ < 20) requestAnimationFrame(place);
        return;
      }
      const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
      if (asString(frontmatter?.[ISSUE_PROPERTIES.marker]).toLowerCase() !== ISSUE_MARKER) return;
      sizer.querySelector(':scope > .ovk-launch-block')?.remove();
      sizer.appendChild(this.buildLauncherBlock(file, frontmatter));
    };
    requestAnimationFrame(place);
  }

  /**
   * Build the rendered "pretty" card element for an issue note. Shared by the
   * Reading-view post-processor and the Live Preview editor widget so the two
   * modes can never drift. `onToggleProps` wires the "Properties" button to
   * whichever container reveals the native property list in that mode (the
   * frontmatter block in Reading view, the editor in Live Preview).
   */
  buildIssueCard(
    file: TFile,
    frontmatter: Record<string, unknown> | undefined,
    sourcePath: string,
    onToggleProps: (button: HTMLElement) => void
  ): HTMLElement {
    const card = document.createElement('section');
    card.addClass('ovk-card-render');
    card.setAttr('aria-label', 'Vibe Kanban card');

    // — top bar: copyable issue id + escape hatches to the raw note —
    const top = card.createDiv({ cls: 'ovk-render-top' });
    const idButton = top.createEl('button', { cls: 'ovk-render-id', attr: { type: 'button', title: 'Copy a link to this card' } });
    idButton.createSpan({ cls: 'ovk-render-id-text', text: asString(frontmatter?.[ISSUE_PROPERTIES.id], file.basename) });
    setIcon(idButton.createSpan({ cls: 'ovk-render-id-icon' }), 'link');
    idButton.onclick = () => void this.copyCardLink(file);

    const actions = top.createDiv({ cls: 'ovk-render-top-actions' });
    const propsButton = actions.createEl('button', { cls: 'ovk-render-chip-button', attr: { type: 'button', 'aria-pressed': 'false' } });
    setIcon(propsButton.createSpan({ cls: 'ovk-render-chip-icon' }), 'list');
    propsButton.createSpan({ text: 'Properties' });
    propsButton.onclick = () => onToggleProps(propsButton);
    const sourceButton = actions.createEl('button', { cls: 'ovk-render-chip-button', attr: { type: 'button' } });
    setIcon(sourceButton.createSpan({ cls: 'ovk-render-chip-icon' }), 'code');
    sourceButton.createSpan({ text: 'View source' });
    sourceButton.onclick = () => void this.openInSource(file);

    // — pills: the properties that actually matter, re-rendered clearly —
    const pills = card.createDiv({ cls: 'ovk-render-pills' });
    const status = asString(frontmatter?.[ISSUE_PROPERTIES.status], 'todo');
    const statusDef = STATUS_DEFINITIONS.find((definition) => definition.id === status);
    const statusPill = pills.createDiv({ cls: 'ovk-render-pill' });
    statusPill.createSpan({ cls: 'ovk-status-dot', attr: { style: `--ovk-status-color: ${statusDef?.color ?? 'var(--interactive-accent)'}` } });
    statusPill.createSpan({ text: statusDef?.label ?? status });

    const priority = asString(frontmatter?.[ISSUE_PROPERTIES.priority], 'none');
    if (priority !== 'none') {
      const priorityPill = pills.createDiv({ cls: 'ovk-render-pill' });
      priorityPill.createSpan({ cls: `ovk-priority-marker is-${priority}` });
      priorityPill.createSpan({ text: `${priorityLabel(priority)} priority` });
    }

    const workspace = asString(frontmatter?.[ISSUE_PROPERTIES.workspace]);
    if (workspace) {
      const workspacePill = pills.createDiv({ cls: 'ovk-render-pill ovk-render-pill-mono', attr: { title: workspace } });
      setIcon(workspacePill.createSpan({ cls: 'ovk-render-pill-icon' }), 'folder');
      workspacePill.createSpan({ text: workspace });
    }

    const agentBits = [
      agentLabel(asString(frontmatter?.[ISSUE_PROPERTIES.agent], 'claude-code')),
      asString(frontmatter?.[ISSUE_PROPERTIES.model]),
      asString(frontmatter?.[ISSUE_PROPERTIES.effort])
    ].filter(Boolean).join(' · ');
    const agentPill = pills.createDiv({ cls: 'ovk-render-pill' });
    setIcon(agentPill.createSpan({ cls: 'ovk-render-pill-icon' }), 'bot');
    agentPill.createSpan({ text: agentBits });

    // — contexts + tags —
    const contexts = asStringList(frontmatter?.[ISSUE_PROPERTIES.contexts]);
    const tags = asStringList(frontmatter?.tags).map((tag) => tag.replace(/^#/, ''));
    if (contexts.length || tags.length) {
      const relations = card.createDiv({ cls: 'ovk-render-contexts' });
      for (const context of contexts) this.appendContextLink(relations, context, sourcePath);
      for (const tag of tags) relations.createSpan({ cls: 'ovk-render-tag', text: `#${tag}` });
    }

    // — faint provenance footer —
    const created = asString(frontmatter?.[ISSUE_PROPERTIES.created]);
    const modified = asString(frontmatter?.[ISSUE_PROPERTIES.modified]);
    if (created || modified) {
      const footer = card.createDiv({ cls: 'ovk-render-foot' });
      const parts: string[] = [];
      if (created) parts.push(`Created ${formatCardDate(created)}`);
      if (modified) parts.push(`Updated ${formatCardDate(modified)}`);
      footer.setText(parts.join('  ·  '));
    }

    return card;
  }

  isIssueFrontmatter(frontmatter: Record<string, unknown> | undefined): boolean {
    return asString(frontmatter?.[ISSUE_PROPERTIES.marker]).toLowerCase() === ISSUE_MARKER;
  }

  /**
   * Rebuild the Live Preview card when a note's frontmatter changes from outside
   * the editor's own edit cycle (a board drag, an agent write). CodeMirror won't
   * re-run its ViewPlugin for that, so nudge each open editor of the file.
   */
  private refreshIssueEditors(file: TFile): void {
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file?.path === file.path) {
        const cm = (view.editor as unknown as { cm?: EditorView }).cm;
        cm?.dispatch({ effects: refreshCardEffect.of(null) });
      }
    }
  }

  /**
   * The standalone launcher block rendered at the bottom of an issue note (below
   * the body) in both Reading view and Live Preview. Reuses the flat `.ovk-card-render`
   * surface so it sits directly on the note background, no box.
   */
  buildLauncherBlock(file: TFile, frontmatter: Record<string, unknown> | undefined): HTMLElement {
    const block = document.createElement('section');
    block.addClass('ovk-card-render');
    block.addClass('ovk-launch-block');
    block.setAttr('aria-label', 'Vibe Kanban session launcher');
    this.renderCardLauncher(block, file, frontmatter);
    return block;
  }

  /**
   * The bottom-of-card session launcher — the note's "Run this" control. The whole
   * note above is the agent's context (there is no chat input here). When the card
   * has no session yet it renders the launch options inline — agent, model, effort,
   * and an optional new git branch — then a **Start session** button that opens the
   * agent console and kicks off the run with the note as the prompt. Once a session
   * exists it collapses to **Resume session**, reopening that exact conversation.
   */
  private renderCardLauncher(card: HTMLElement, file: TFile, frontmatter: Record<string, unknown> | undefined): void {
    const agent = (asString(frontmatter?.[ISSUE_PROPERTIES.agent], 'claude-code') || 'claude-code') as AgentKind;
    const session = asString(frontmatter?.[ISSUE_PROPERTIES.session]);
    const hasSession = isSessionId(session);
    const manual = agent === 'manual';

    const panel = card.createDiv({ cls: 'ovk-launch' });
    const head = panel.createDiv({ cls: 'ovk-launch-head' });
    const heading = head.createDiv({ cls: 'ovk-launch-title' });
    setIcon(heading.createSpan({ cls: 'ovk-launch-icon' }), 'bot');
    heading.createSpan({ text: 'AI session' });
    if (hasSession) {
      const chip = head.createSpan({ cls: 'ovk-launch-session', attr: { title: `Bound to session ${session}` } });
      setIcon(chip.createSpan({ cls: 'ovk-launch-session-icon' }), 'link');
      chip.createSpan({ text: session.slice(0, 8) });
    } else if (!manual) {
      head.createSpan({ cls: 'ovk-launch-tag', text: 'the note above is the context' });
    }

    // Launch options — only shown when there is no session to resume yet.
    if (!hasSession && !manual) this.renderLaunchConfig(panel, file, frontmatter);

    const actions = panel.createDiv({ cls: 'ovk-launch-actions' });
    if (!manual) {
      const primary = actions.createEl('button', { cls: 'ovk-launch-button ovk-launch-primary', attr: { type: 'button' } });
      setIcon(primary.createSpan({ cls: 'ovk-launch-button-icon' }), hasSession ? 'play' : 'rocket');
      primary.createSpan({ text: hasSession ? 'Resume session' : 'Start session' });
      primary.onclick = () => void (hasSession ? this.openAgentChat(file) : this.startCardSession(file));
    }
    const copyButton = actions.createEl('button', { cls: 'ovk-launch-button', attr: { type: 'button' } });
    setIcon(copyButton.createSpan({ cls: 'ovk-launch-button-icon' }), 'clipboard-copy');
    copyButton.createSpan({ text: 'Copy agent prompt' });
    copyButton.onclick = () => void this.copyIssuePrompt(file);

    const chats = this.collectChatLinks(file);
    if (chats.length) {
      const list = panel.createDiv({ cls: 'ovk-launch-chats' });
      list.createSpan({ cls: 'ovk-launch-chats-label', text: 'Chats' });
      for (const chat of chats) {
        const link = list.createEl('a', { cls: 'ovk-launch-chat internal-link', attr: { href: chat.file.path } });
        link.dataset.href = chat.file.path;
        setIcon(link.createSpan({ cls: 'ovk-launch-chat-icon' }), 'message-square');
        link.createSpan({ text: chat.text });
        link.onclick = (event) => {
          event.preventDefault();
          void this.app.workspace.openLinkText(chat.file.path, file.path, Keymap.isModEvent(event));
        };
      }
    }
  }

  /**
   * The inline "about to launch" controls (Zach's Vibe Kanban composer, minus the
   * text box — the note is the text). Agent, model, and effort persist to the
   * card's frontmatter on change; the new-branch toggle writes `vibe-branch` so the
   * agent is told to isolate its work on that branch. Each write re-renders the
   * card, which is why text inputs commit on `change` (blur), not per keystroke.
   */
  private renderLaunchConfig(panel: HTMLElement, file: TFile, frontmatter: Record<string, unknown> | undefined): void {
    const agent = (asString(frontmatter?.[ISSUE_PROPERTIES.agent], 'claude-code') || 'claude-code') as AgentKind;
    const model = asString(frontmatter?.[ISSUE_PROPERTIES.model], 'default');
    const effort = (asString(frontmatter?.[ISSUE_PROPERTIES.effort], 'high') || 'high') as Effort;
    const branch = asString(frontmatter?.[ISSUE_PROPERTIES.branch]);

    const config = panel.createDiv({ cls: 'ovk-launch-config' });
    const row = config.createDiv({ cls: 'ovk-launch-row' });

    // agent
    const agentField = row.createDiv({ cls: 'ovk-launch-field' });
    setIcon(agentField.createSpan({ cls: 'ovk-launch-field-icon' }), 'bot');
    const agentSelect = agentField.createEl('select', { cls: 'ovk-launch-select', attr: { title: 'Agent' } });
    for (const [value, label] of [['claude-code', 'Claude Code'], ['codex', 'Codex'], ['manual', 'Manual']] as const) {
      agentSelect.createEl('option', { value, text: label });
    }
    agentSelect.value = agent;
    agentSelect.onchange = () => void this.store.update(file, { agent: agentSelect.value as AgentKind });

    // model
    const modelField = row.createDiv({ cls: 'ovk-launch-field' });
    setIcon(modelField.createSpan({ cls: 'ovk-launch-field-icon' }), 'cpu');
    const modelInput = modelField.createEl('input', { cls: 'ovk-launch-model', attr: { type: 'text', placeholder: 'model', title: 'Model', spellcheck: 'false' } });
    modelInput.value = model;
    modelInput.onchange = () => void this.store.update(file, { model: modelInput.value.trim() || 'default' });

    // effort slider
    const effortField = row.createDiv({ cls: 'ovk-launch-field ovk-launch-effort', attr: { title: 'Effort' } });
    setIcon(effortField.createSpan({ cls: 'ovk-launch-field-icon' }), 'gauge');
    const slider = effortField.createEl('input', { cls: 'ovk-launch-slider', attr: { type: 'range', min: '0', max: '3', step: '1' } });
    const idx = EFFORT_SCALE.indexOf(effort);
    slider.value = String(idx < 0 ? 2 : idx);
    const effortLabel = effortField.createSpan({ cls: 'ovk-launch-effort-label', text: effort });
    slider.oninput = () => effortLabel.setText(EFFORT_SCALE[Number(slider.value)] ?? 'high');
    slider.onchange = () => void this.store.update(file, { effort: EFFORT_SCALE[Number(slider.value)] ?? 'high' });

    // new branch
    const branchRow = config.createDiv({ cls: 'ovk-launch-branch' });
    const toggle = branchRow.createEl('label', { cls: 'ovk-launch-checkbox' });
    const checkbox = toggle.createEl('input', { attr: { type: 'checkbox' } });
    checkbox.checked = !!branch;
    setIcon(toggle.createSpan({ cls: 'ovk-launch-branch-icon' }), 'git-branch');
    toggle.createSpan({ text: 'New branch' });
    const branchInput = branchRow.createEl('input', {
      cls: 'ovk-launch-branch-name',
      attr: { type: 'text', placeholder: 'branch name', title: 'Git branch to work on', spellcheck: 'false' }
    });
    branchInput.value = branch || defaultBranchName({ id: asString(frontmatter?.[ISSUE_PROPERTIES.id], file.basename), basename: file.basename });
    branchInput.disabled = !branch;
    checkbox.onchange = () => {
      if (checkbox.checked) {
        const name = branchInput.value.trim() || defaultBranchName({ id: asString(frontmatter?.[ISSUE_PROPERTIES.id], file.basename), basename: file.basename });
        void this.store.update(file, { branch: name });
      } else {
        void this.store.update(file, { branch: '' });
      }
    };
    branchInput.onchange = () => {
      if (checkbox.checked) void this.store.update(file, { branch: branchInput.value.trim() });
    };
  }

  private appendContextLink(parent: HTMLElement, raw: string, sourcePath: string): void {
    const linktext = stripWikiSyntax(raw);
    if (!linktext) return;
    const link = parent.createEl('a', { cls: 'ovk-render-context internal-link', text: linktext, attr: { href: linktext } });
    link.dataset.href = linktext;
    link.onclick = (event) => {
      event.preventDefault();
      void this.app.workspace.openLinkText(linktext, sourcePath, Keymap.isModEvent(event));
    };
  }

  /** The card's associated AI chats — links that resolve to `(CHAT)` transcripts. */
  private collectChatLinks(file: TFile): { text: string; file: TFile }[] {
    const cache = this.app.metadataCache.getFileCache(file);
    const linktexts: string[] = [];
    const seenLink = new Set<string>();
    for (const link of [...(cache?.frontmatterLinks ?? []), ...(cache?.links ?? [])]) {
      const linktext = asString(link.link);
      if (linktext && !seenLink.has(linktext)) {
        seenLink.add(linktext);
        linktexts.push(linktext);
      }
    }
    const chats: { text: string; file: TFile }[] = [];
    const seenPath = new Set<string>();
    for (const linktext of linktexts) {
      const target = linktext.split('#')[0].split('|')[0].trim();
      const dest = this.app.metadataCache.getFirstLinkpathDest(target, file.path);
      if (!(dest instanceof TFile) || dest.path === file.path || seenPath.has(dest.path)) continue;
      if (!isAiChatLink({ basename: dest.basename, path: dest.path })) continue;
      seenPath.add(dest.path);
      chats.push({ text: dest.basename, file: dest });
    }
    return chats;
  }

  private async copyCardLink(file: TFile): Promise<void> {
    const linktext = `[[${file.basename}]]`;
    if (!navigator.clipboard) {
      new Notice('Clipboard access is unavailable in this Obsidian window.');
      return;
    }
    try {
      await navigator.clipboard.writeText(linktext);
      new Notice(`Copied ${linktext}`);
    } catch (error) {
      console.error('Obsidian Vibe Kanban could not copy the card link', error);
      new Notice('Could not copy the card link.');
    }
  }

  private async copyIssuePrompt(file: TFile): Promise<void> {
    if (!navigator.clipboard) {
      new Notice('Clipboard access is unavailable in this Obsidian window.');
      return;
    }
    const issue = await this.store.toIssue(file);
    try {
      await navigator.clipboard.writeText(buildIssuePrompt(issue));
      new Notice(`Copied an agent-ready prompt for ${issue.id}.`);
    } catch (error) {
      console.error('Obsidian Vibe Kanban could not copy the prompt', error);
      new Notice('Could not copy the prompt.');
    }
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
