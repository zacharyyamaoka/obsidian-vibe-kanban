import { Keymap, MarkdownView, Menu, Notice, Platform, Plugin, TFile, TFolder, WorkspaceLeaf, normalizePath, setIcon } from 'obsidian';
import { VIBE_KANBAN_AGENT_VIEW_TYPE, VibeKanbanAgentView } from './agent-chat-view';
import { ClaudeBridge, buildSelfHealPrompt, subscriptionEnv, type SpawnLike } from './agent-bridge';
import { appendBackgroundQueuedMessage, backgroundDecisionPath, backgroundJobPath, backgroundQueuePath, backgroundRunPath, backgroundRunsDir, cancelBackgroundQueuedMessage, editBackgroundQueuedMessage, isBackgroundFollowUpQueue, isBackgroundRunActive, isBackgroundRunState, listBackgroundQueuedMessages, reorderBackgroundQueuedMessage, type BackgroundFollowUpQueue, type BackgroundQueuedMessageEdit, type BackgroundRunJob, type BackgroundRunState, type IdentifiedBackgroundQueuedMessage } from './agent-background';
import { VIBE_KANBAN_AI_VIEW_TYPE, VibeKanbanAiView } from './ai-view';
import { isSessionId, newSessionId, resumePlan, sessionShellCommand, startPlan, terminalArgv } from './agent-session';
import { VIBE_KANBAN_BASE_VIEW_TYPE, VibeKanbanBasesView } from './bases-board';
import { inlineBoardEmbed, inlineBoardInsertion, joinVaultPath, parentFolder, renderVibeKanbanBase, safeBoardName } from './board-template';
import { discoverProjects, type ProjectRef } from './projects';
import { agentSessionRestartDisposition, hasRunningAgentSession, readAgentSessions, reconcileAgentSessionAfterRestart, replaceAgentSession, shouldMoveIssueToReview, type AgentSessionPhase, type AgentSessionRecord } from './session-registry';
import type { EditorView } from '@codemirror/view';
import { agentLabel, asString, asStringList, buildIssuePrompt, defaultAgentContextBody, setAgentContextProperty, isAiChatLink, nextSessionDefaults, priorityLabel, stripFrontmatter, stripWikiSyntax, type SessionDefaultChoice } from './core';
import { issueCardEditorExtension, refreshCardEffect } from './edit-card';
import { IssueStore } from './issue-store';
import { TranscriptStore, transcriptEndsWithQuestion } from './transcript-store';
import { ConfirmActionModal, NewBoardModal, NewIssueModal } from './modals';
import { DEFAULT_SETTINGS, ObsidianVibeKanbanSettingTab } from './settings';
import { ISSUE_MARKER, ISSUE_PROPERTIES, STATUS_DEFINITIONS, type AgentKind, type AttentionReason, type BoardFilter, type Effort, type IssuePriority, type IssueStatus, type NewBoardInput, type NewIssueInput, type ObsidianVibeKanbanSettings, type OpenTarget, type StatusDefinition } from './types';
import { KanbanNotificationService, type NotificationEvent } from './notifications';
import { ReviewCommentStore } from './review-comments';
import { VIBE_KANBAN_TRIAGE_VIEW_TYPE, VibeKanbanTriageView } from './triage-view';
import { VIBE_KANBAN_WORKBENCH_VIEW_TYPE, VibeKanbanWorkbenchView } from './workbench-view';
import { LocalProcessRegistry, type CommandExecutor, type ProcessRegistrySnapshot } from './git-workspace';
import { createNodeCommandExecutor, createNodeProcessSpawner, isRuntimePidAlive } from './runtime-adapters';
import { buildIssueRelationGraph, planTrashIssue, type MarkdownIssueRecord, type MetadataPatch } from './issue-relations';

/**
 * Per-provider effort scales (Faster → Smarter), each matching that CLI's exact
 * vocabulary so the slider word is the *same word the CLI takes*:
 *  - Claude `--effort`: low / medium / high / xhigh / max  (from `claude --help`).
 *  - Codex `model_reasoning_effort`: adds `ultra` on the gpt-5.6 models
 *    (from `~/.codex/models_cache.json`).
 * The card stores one `vibe-effort`; when the provider changes we re-clamp it into
 * the new provider's scale (see `clampEffort`) so a card never holds a level its CLI
 * would reject (e.g. Codex `ultra` handed to `claude --effort`).
 */
const EFFORT_SCALES: Record<AgentKind, Effort[]> = {
  'claude-code': ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  manual: ['low', 'medium', 'high', 'xhigh', 'max']
};

/** Global low→high ordering used to map an effort between provider scales. */
const EFFORT_ORDER: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/** Clamp an effort into a provider's scale: keep it if valid, else pick the highest
 *  scale level whose global rank does not exceed the requested one (so Codex `ultra`
 *  → Claude `max`, and an unknown value → the scale's default). */
function clampEffort(effort: string, scale: Effort[]): Effort {
  if ((scale as string[]).includes(effort)) return effort as Effort;
  const rank = EFFORT_ORDER.indexOf(effort as Effort);
  let best = scale[Math.min(2, scale.length - 1)]; // default ≈ "high"
  if (rank >= 0) for (const level of scale) { if (EFFORT_ORDER.indexOf(level) <= rank) best = level; }
  return best;
}

/** Short, readable provider word for the minimal launcher (Zach: "Claude Opus 4.8
 *  Max" / "Codex …" / "Manual"). The picker menu uses the fuller labels. */
const PROVIDER_LABELS: Record<AgentKind, string> = { 'claude-code': 'Claude', codex: 'Codex', manual: 'Manual' };
const PROVIDER_OPTIONS: [AgentKind, string][] = [['claude-code', 'Claude Code'], ['codex', 'Codex'], ['manual', 'Manual']];

/** Model presets offered in the model word's picker — the real, current models each
 *  CLI exposes (Claude family, most-capable first; Codex slugs from
 *  `~/.codex/models_cache.json`). These are the concrete models only: the picker
 *  renders a separate "Default" annotation row above them (Claude-Code style), so
 *  `default` is no longer a list item. */
const MODEL_PRESETS: Record<AgentKind, string[]> = {
  'claude-code': ['Opus 4.8', 'Sonnet 5', 'Haiku 4.5', 'Fable 5'],
  codex: ['gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex-spark'],
  manual: []
};

/** Capitalise the stored (lowercase) effort for display: `high` → `High`. */
function effortDisplay(effort: string): string {
  return effort ? effort.charAt(0).toUpperCase() + effort.slice(1) : 'High';
}

/** The concrete model the "Default" choice resolves to, so the card can say which
 * model it will actually use instead of the bare word `default`. For Claude Code this
 * follows the `defaultModel` setting (point it at whatever your `claude` default is);
 * any non-concrete setting falls back to the most-capable listed preset. Other agents
 * resolve to their first listed preset. */
function resolvedDefaultModel(agent: AgentKind, settings: ObsidianVibeKanbanSettings): string {
  if (agent === 'claude-code') {
    const configured = (settings.defaultModel ?? '').trim();
    if (configured && configured.toLowerCase() !== 'default') return configured;
    return MODEL_PRESETS['claude-code'][0] ?? 'Opus 4.8';
  }
  return (MODEL_PRESETS[agent] ?? []).find((preset) => preset && preset.toLowerCase() !== 'default') ?? 'default';
}

/** Split a stored card model into a readable label plus whether it is the agent
 * default. A `default` card resolves to the concrete model it will actually use;
 * the flag is needed only to mark the corresponding picker row as selected. */
function modelLabelParts(model: string, agent: AgentKind, settings: ObsidianVibeKanbanSettings): { text: string; isDefault: boolean } {
  if (!model || model.trim().toLowerCase() === 'default') return { text: resolvedDefaultModel(agent, settings), isDefault: true };
  return { text: model, isDefault: false };
}

/** An empty branch means "use the workspace's normal branch". In the compact
 * launcher this is deliberately presented as Main, not as an invitation to create
 * an unrelated worktree branch. */
function branchDisplay(branch: string): string {
  return branch || 'Main';
}

/** Compact token count for the context-window popover: 1234 → `1.2k`, 41000 → `41k`. */
function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 10_000) return `${(tokens / 1000).toFixed(1)}k`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

/** One plan-usage limit row surfaced by `claude -p "/usage"`. */
export interface UsageLimit {
  label: string;
  pct: number;
  reset: string;
}

/**
 * Parse the `result` text of `claude -p "/usage" --output-format json` into limit
 * rows. Each limit reads e.g. `Current session: 15% used · resets Jul 17, 7:10pm
 * (America/Vancouver)`. The trailing `(timezone)` is dropped and the `Current `
 * prefix trimmed. Kept pure + exported so it is unit-testable from node.
 */
export function parseUsageLimits(text: string): UsageLimit[] {
  const out: UsageLimit[] = [];
  for (const line of (text ?? '').split('\n')) {
    const match = line.match(/^\s*(.+?):\s*(\d+)%\s+used\b.*?resets\s+([^\n(]+?)\s*(?:\([^)]*\))?\s*$/i);
    if (match) out.push({ label: match[1].replace(/^current\s+/i, '').trim(), pct: Number(match[2]), reset: match[3].trim() });
  }
  return out;
}

type InlineBoard = {
  file: TFile;
  created: boolean;
};

/** Trim an ISO timestamp to a compact `YYYY-MM-DD HH:MM` for the card footer. */
function formatCardDate(value: string): string {
  return value.replace('T', ' ').slice(0, 16).trim();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The worker's short `starting` lease is visibly active from the card's point of view. */
function agentPhaseForBackgroundRun(phase: BackgroundRunState['phase']): AgentSessionPhase {
  return phase === 'starting' ? 'running' : phase;
}

export default class ObsidianVibeKanbanPlugin extends Plugin {
  settings: ObsidianVibeKanbanSettings = { ...DEFAULT_SETTINGS };
  store!: IssueStore;
  /** Live, re-renderable chat transcripts, keyed by a card's resumable session id.
   *  Persisted under the plugin's own folder so switching cards never loses the
   *  history (see transcript-store.ts). */
  transcripts!: TranscriptStore;
  /** Vault-relative directory shared by the UI transcript reader and detached worker. */
  transcriptDir = '';
  gitExecutor: CommandExecutor | null = null;
  processes: LocalProcessRegistry | null = null;
  reviewComments!: ReviewCommentStore;
  notifications!: KanbanNotificationService;
  private healedEventTypes = new Set<string>();
  private healBridge: ClaudeBridge | null = null;
  /** Short-TTL cache of the account plan-usage limits (`claude -p "/usage"`), shared
   *  by every card's context popover so opening it is instant after the first fetch. */
  private usageCache: { at: number; limits: UsageLimit[] } | null = null;
  /** Prevent overlapping file-system reconciliation passes when a slow vault is busy. */
  private reconcilingBackgroundActivity = false;
  private restartAuditPending = true;
  /**
   * Follow-up sends are asynchronous. Serialize each session's read/append/write
   * cycle so two quick presses of Send cannot both read the same old FIFO and
   * overwrite one another.
   */
  private readonly backgroundQueueWrites = new Map<string, Promise<number>>();
  /** The one canonical, right-sidebar home for all card-bound agent chats. */
  private agentDock: WorkspaceLeaf | null = null;
  private workbenchLeaf: WorkspaceLeaf | null = null;
  /** Per-reading-view viewport aligners for empty issue notes. Weak ownership means
   * a discarded Obsidian leaf never keeps plugin state alive. */
  private readonly readingLauncherLayouts = new WeakMap<HTMLElement, { observer: ResizeObserver; scheduled: boolean }>();

  async onload(): Promise<void> {
    await this.loadSettings();
    this.store = new IssueStore(this.app, this.settings, () => this.saveSettings(), () => this.ensureAgentContextNote());
    const adapter = this.app.vault.adapter;
    this.transcriptDir = normalizePath(`${this.app.vault.configDir}/plugins/${this.manifest.id}/transcripts`);
    this.transcripts = new TranscriptStore(
      {
        exists: (path) => adapter.exists(path),
        mkdir: (path) => adapter.mkdir(path),
        read: (path) => adapter.read(path),
        write: (path, data) => adapter.write(path, data)
      },
      this.transcriptDir
    );
    const pluginDataDir = normalizePath(`${this.app.vault.configDir}/plugins/${this.manifest.id}`);
    this.gitExecutor = createNodeCommandExecutor();
    this.reviewComments = new ReviewCommentStore(
      {
        exists: (path) => adapter.exists(path),
        mkdir: (path) => adapter.mkdir(path),
        read: (path) => adapter.read(path),
        write: (path, data) => adapter.write(path, data)
      },
      normalizePath(`${pluginDataDir}/review-comments`)
    );
    this.notifications = new KanbanNotificationService(() => this.settings);
    const processSpawner = createNodeProcessSpawner();
    if (processSpawner) {
      const processPath = normalizePath(`${pluginDataDir}/processes.json`);
      this.processes = new LocalProcessRegistry(processSpawner, {
        maxLogAgeMs: this.settings.processLogRetentionDays * 24 * 60 * 60 * 1_000,
        store: {
          load: async (): Promise<ProcessRegistrySnapshot | null> => {
            try {
              if (!(await adapter.exists(processPath))) return null;
              return JSON.parse(await adapter.read(processPath)) as ProcessRegistrySnapshot;
            } catch { return null; }
          },
          save: (snapshot) => adapter.write(processPath, JSON.stringify(snapshot))
        },
        isPidAlive: isRuntimePidAlive
      });
      await this.processes.restore();
    }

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
    this.registerView(VIBE_KANBAN_TRIAGE_VIEW_TYPE, (leaf) => new VibeKanbanTriageView(leaf, this));
    this.registerView(VIBE_KANBAN_WORKBENCH_VIEW_TYPE, (leaf) => new VibeKanbanWorkbenchView(leaf, this));
    // A workspace saved before this refactor can still contain the lightweight
    // legacy AI summary dock. Migrate that leaf on layout restore so there is one
    // card-aware right-panel surface rather than two competing AI experiences.
    this.app.workspace.onLayoutReady(() => {
      for (const leaf of this.app.workspace.getLeavesOfType(VIBE_KANBAN_AI_VIEW_TYPE)) {
        const state = leaf.view instanceof VibeKanbanAiView ? leaf.view.getState() : {};
        void leaf.setViewState({
          type: VIBE_KANBAN_AGENT_VIEW_TYPE,
          active: false,
          state: { path: typeof state.path === 'string' ? state.path : '' }
        });
      }
      // Old workspace layouts can contain a left-side or duplicate agent view.
      // Normalize them once at layout restoration; all later openings reuse it.
      void this.normalizeAgentDock();
      void this.reconcileBackgroundActivity();
    });
    // The worker deliberately outlives Obsidian. This small monitor makes its
    // terminal state visible on the card/board even when no chat panel is open.
    this.registerInterval(window.setInterval(() => void this.reconcileBackgroundActivity(), 1000));
    this.addRibbonIcon('bot', 'Vibe Kanban agent console', () => void this.openAgentConsole());
    // A dedicated, always-works entry to the project-gated New Session composer,
    // so starting a new session is one obvious click regardless of the active note.
    this.addRibbonIcon('square-plus', 'Vibe Kanban: new AI session', () => void this.openNewSessionComposer());
    this.addRibbonIcon('panel-left', 'Vibe Kanban workspace triage', () => void this.openTriage());
    this.registerMarkdownPostProcessor((el, context) => this.renderIssueCard(el, context.sourcePath));
    // Live Preview (edit mode) renders the same card via a CodeMirror widget.
    this.registerEditorExtension(issueCardEditorExtension(this));
    this.registerEvent(this.app.metadataCache.on('changed', (file) => {
      this.refreshIssueEditors(file);
      // Reading view can virtualize the frontmatter section during a scroll. If its
      // initial post-processor pass raced the metadata cache, this idempotently
      // restores the pretty card once the file cache is authoritative.
      this.refreshReadingIssueCards(file);
      // A note may only just have become (or stopped being) an issue — resync the
      // early "hide native properties" marker so the flash-guard tracks it.
      this.syncIssueViewMarkers();
    }));
    // Flag each markdown leaf as an issue view as EARLY as the workspace lets us —
    // on leaf/file/layout changes, not the (late) card injection — so the native
    // Properties widget is hidden before it can paint a frame ahead of the card
    // (the "properties flash then card renders on top" glitch). See syncIssueViewMarkers.
    const syncMarkers = (): void => this.syncIssueViewMarkers();
    this.registerEvent(this.app.workspace.on('active-leaf-change', syncMarkers));
    this.registerEvent(this.app.workspace.on('file-open', syncMarkers));
    this.registerEvent(this.app.workspace.on('layout-change', syncMarkers));
    this.app.workspace.onLayoutReady(syncMarkers);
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
      callback: () => void this.openNewSessionComposer()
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
    this.addCommand({
      id: 'open-agent-context-note',
      name: 'Open the agent context note',
      callback: () => void this.openAgentContextNote()
    });
    this.addCommand({
      id: 'add-agent-context-to-cards',
      name: 'Add agent context to all issue cards',
      callback: () => void this.backfillAgentContext()
    });
    this.addCommand({
      id: 'open-workbench',
      name: 'Open workbench for the active issue',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.isIssueFile(file)) return false;
        if (!checking) void this.openWorkbench(file);
        return true;
      }
    });
    this.addCommand({ id: 'open-workspace-triage', name: 'Open global workspace triage', callback: () => void this.openTriage() });
    this.addCommand({
      id: 'duplicate-active-issue',
      name: 'Duplicate the active issue',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.isIssueFile(file)) return false;
        if (!checking) void this.duplicateIssue(file);
        return true;
      }
    });
    this.addCommand({
      id: 'enable-desktop-notifications',
      name: 'Enable desktop notifications',
      callback: () => void this.notifications.requestPermission().then((permission) => new Notice(`Desktop notification permission: ${permission}.`))
    });
  }

  onunload(): void {
    void this.processes?.flush();
  }

  async loadSettings(): Promise<void> {
    const saved = await this.loadData() as Partial<ObsidianVibeKanbanSettings> | null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...saved,
      knownWorkspaces: saved?.knownWorkspaces ?? [],
      agentProfiles: Array.isArray(saved?.agentProfiles) ? saved.agentProfiles : DEFAULT_SETTINGS.agentProfiles,
      promptTags: Array.isArray(saved?.promptTags) ? saved.promptTags : DEFAULT_SETTINGS.promptTags,
      nextIssueNumber: Math.max(1, saved?.nextIssueNumber ?? DEFAULT_SETTINGS.nextIssueNumber)
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  /**
   * Remember the agent / model / effort the user just chose as the board-wide
   * defaults, so the next new card, "New session" composer, and card launcher all
   * load pre-set to the last selection ("use the last model set by default"). This
   * mirrors how the working directory is already remembered on session create — it
   * is deliberately NOT reactive: nothing already on screen is rewritten, only the
   * next thing that loads picks it up. Writes (and saves) only when something
   * actually changed, and never pins the `default` model sentinel — explicitly
   * choosing "Default" keeps a card following the configured default instead of
   * clobbering a previously remembered concrete model.
   */
  async rememberSessionDefaults(next: SessionDefaultChoice): Promise<void> {
    const { defaults, changed } = nextSessionDefaults(
      {
        defaultAgent: this.settings.defaultAgent,
        defaultModel: this.settings.defaultModel,
        defaultEffort: this.settings.defaultEffort
      },
      next
    );
    if (!changed) return;
    this.settings.defaultAgent = defaults.defaultAgent;
    this.settings.defaultModel = defaults.defaultModel;
    this.settings.defaultEffort = defaults.defaultEffort;
    await this.saveSettings();
  }

  /** Read the durable state of a detached Claude turn, if this card has one. */
  async getBackgroundRun(session: string): Promise<BackgroundRunState | null> {
    if (!isSessionId(session)) return null;
    const path = backgroundRunPath(this.transcriptDir, session);
    try {
      const parsed = JSON.parse(await this.app.vault.adapter.read(path)) as unknown;
      if (!isBackgroundRunState(parsed) || parsed.session !== session) return null;
      // A launcher failure happens before the worker can replace the initial
      // `starting` state with its own PID. Do not strand a reopened card forever
      // behind that stale state.
      if (parsed.phase === 'starting' && Date.now() - parsed.updated > 15_000) {
        const failed: BackgroundRunState = {
          ...parsed,
          phase: 'error',
          updated: Date.now(),
          error: 'The background worker did not start. Check that `node` is available on PATH, then retry the turn.'
        };
        await this.app.vault.adapter.write(path, JSON.stringify(failed));
        return failed;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  /**
   * Read the durable follow-up FIFO for a running detached session. The worker
   * atomically claims the file between turns, so a missing file simply means no
   * messages are waiting at this instant.
   */
  async getBackgroundQueue(session: string): Promise<BackgroundFollowUpQueue | null> {
    if (!isSessionId(session)) return null;
    const path = backgroundQueuePath(this.transcriptDir, session);
    try {
      const parsed = JSON.parse(await this.app.vault.adapter.read(path)) as unknown;
      return isBackgroundFollowUpQueue(parsed) && parsed.session === session ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * Queue a follow-up without touching the worker-owned runtime snapshot. This
   * is the durable half of Cursor's "type while it works, then Send" interaction:
   * Obsidian can restart and the worker still receives the message in order.
   */
  async enqueueBackgroundFollowUp(input: {
    session: string;
    issuePath: string;
    userText: string;
    prompt: string;
    effort: string;
    model?: string;
  }): Promise<number> {
    if (!isSessionId(input.session) || !input.userText.trim() || !input.prompt.trim()) return 0;
    const previous = this.backgroundQueueWrites.get(input.session) ?? Promise.resolve(0);
    const append = previous.catch(() => 0).then(async () => {
      const adapter = this.app.vault.adapter;
      const runsDir = backgroundRunsDir(this.transcriptDir);
      try { await adapter.mkdir(runsDir); } catch { /* already exists */ }
      const current = await this.getBackgroundQueue(input.session);
      const base: BackgroundFollowUpQueue = current && current.issuePath === input.issuePath
        ? current
        : { version: 1, session: input.session, issuePath: input.issuePath, messages: [], updated: Date.now() };
      const queue = appendBackgroundQueuedMessage(base, {
        userText: input.userText,
        prompt: input.prompt,
        effort: input.effort,
        model: input.model,
        queuedAt: Date.now()
      });
      await adapter.write(backgroundQueuePath(this.transcriptDir, input.session), JSON.stringify(queue));
      return queue.messages.length;
    });
    this.backgroundQueueWrites.set(input.session, append);
    try {
      return await append;
    } finally {
      if (this.backgroundQueueWrites.get(input.session) === append) this.backgroundQueueWrites.delete(input.session);
    }
  }

  async listBackgroundFollowUps(session: string): Promise<IdentifiedBackgroundQueuedMessage[]> {
    return listBackgroundQueuedMessages(await this.getBackgroundQueue(session));
  }

  /** Serialize queue edits against quick Send/edit/reorder clicks. */
  private async mutateBackgroundQueue(
    session: string,
    mutate: (queue: BackgroundFollowUpQueue) => BackgroundFollowUpQueue
  ): Promise<IdentifiedBackgroundQueuedMessage[]> {
    if (!isSessionId(session)) return [];
    const previous = this.backgroundQueueWrites.get(session) ?? Promise.resolve(0);
    let result: IdentifiedBackgroundQueuedMessage[] = [];
    const write = previous.catch(() => 0).then(async () => {
      const current = await this.getBackgroundQueue(session);
      if (!current) return 0;
      const next = mutate(current);
      await this.app.vault.adapter.write(backgroundQueuePath(this.transcriptDir, session), JSON.stringify(next));
      result = listBackgroundQueuedMessages(next);
      return result.length;
    });
    this.backgroundQueueWrites.set(session, write);
    try { await write; } finally {
      if (this.backgroundQueueWrites.get(session) === write) this.backgroundQueueWrites.delete(session);
    }
    return result;
  }

  async editBackgroundFollowUp(session: string, id: string, patch: BackgroundQueuedMessageEdit): Promise<IdentifiedBackgroundQueuedMessage[]> {
    return this.mutateBackgroundQueue(session, (queue) => editBackgroundQueuedMessage(queue, id, patch));
  }

  async cancelBackgroundFollowUp(session: string, id: string): Promise<IdentifiedBackgroundQueuedMessage[]> {
    return this.mutateBackgroundQueue(session, (queue) => cancelBackgroundQueuedMessage(queue, id));
  }

  async reorderBackgroundFollowUp(session: string, id: string, toIndex: number): Promise<IdentifiedBackgroundQueuedMessage[]> {
    return this.mutateBackgroundQueue(session, (queue) => reorderBackgroundQueuedMessage(queue, id, toIndex));
  }

  /** Old cards used `claude`; render them as the canonical Claude Code provider. */
  private cardAgent(frontmatter: Record<string, unknown> | undefined): AgentKind {
    const rawAgent = asString(frontmatter?.[ISSUE_PROPERTIES.agent], 'claude-code') || 'claude-code';
    return rawAgent === 'codex' || rawAgent === 'manual' ? rawAgent : 'claude-code';
  }

  /** Parse card-local session metadata consistently in board, note, and runner code. */
  private cardSessions(frontmatter: Record<string, unknown> | undefined): AgentSessionRecord[] {
    const agent = this.cardAgent(frontmatter);
    const model = asString(frontmatter?.[ISSUE_PROPERTIES.model], 'default') || 'default';
    const effort = (asString(frontmatter?.[ISSUE_PROPERTIES.effort], 'high') || 'high') as Effort;
    return readAgentSessions(frontmatter?.[ISSUE_PROPERTIES.sessions], {
      session: asString(frontmatter?.[ISSUE_PROPERTIES.session]),
      agent,
      model,
      effort
    });
  }

  /**
   * Persist a run's phase through Obsidian's frontmatter API, then make the last
   * terminal turn visible as review. The worker never edits card Markdown itself:
   * this avoids clobbering a live human buffer while still repairing state on restart.
   */
  async reconcileAgentSession(file: TFile, sessionId: string, phase: AgentSessionPhase): Promise<void> {
    if (!isSessionId(sessionId)) return;
    await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
      if (!this.isIssueFrontmatter(frontmatter)) return;
      const sessions = this.cardSessions(frontmatter);
      const current = sessions.find((session) => session.id === sessionId);
      if (!current) return;
      const nextSessions = replaceAgentSession(sessions, sessionId, {
        phase,
        updated: new Date().toISOString()
      });
      const status = asString(frontmatter[ISSUE_PROPERTIES.status], 'todo') || 'todo';
      const moveToReview = shouldMoveIssueToReview(status, phase, nextSessions);
      if (current.phase === phase && !moveToReview) return;
      frontmatter[ISSUE_PROPERTIES.sessions] = nextSessions;
      if (moveToReview) frontmatter[ISSUE_PROPERTIES.status] = 'review';
      frontmatter[ISSUE_PROPERTIES.modified] = new Date().toISOString();
    });
  }

  /**
   * Reattach the UI to detached jobs after launch/restart and settle cards after
   * completion. Only `running` records are polled, so completed history is inert.
   */
  private async reconcileBackgroundActivity(): Promise<void> {
    if (this.reconcilingBackgroundActivity) return;
    this.reconcilingBackgroundActivity = true;
    const auditRestart = this.restartAuditPending;
    try {
      const issues = await this.store.all();
      for (const issue of issues) {
        const file = this.app.vault.getAbstractFileByPath(issue.path);
        if (!(file instanceof TFile)) continue;
        for (const session of issue.sessions) {
          if (session.phase !== 'running' || !isSessionId(session.id)) continue;
          const run = await this.getBackgroundRun(session.id);
          if (run?.pendingApproval && run.issuePath === issue.path) {
            await this.setIssueAttention(
              file,
              'approval',
              run.pendingApproval.title || 'Agent approval requested',
              'attention'
            );
          }
          const observation = run && run.issuePath === issue.path ? {
            phase: run.phase,
            pid: run.pid,
            providerSessionId: run.providerSessionId,
            resolvedModel: run.resolvedModel,
            updated: new Date(run.updated).toISOString()
          } : null;
          const disposition = agentSessionRestartDisposition(session, observation);
          if (auditRestart && disposition === 'stop-foreground') {
            const next = reconcileAgentSessionAfterRestart(session, observation, new Date().toISOString());
            await this.store.update(file, { sessions: replaceAgentSession(issue.sessions, session.id, next) });
            continue;
          }
          if (session.runner?.owner === 'detached' && observation) {
            const next = reconcileAgentSessionAfterRestart(session, observation, new Date().toISOString());
            if (next.phase !== session.phase || JSON.stringify(next.runner) !== JSON.stringify(session.runner)) {
              await this.store.update(file, { sessions: replaceAgentSession(issue.sessions, session.id, next) });
            }
            if (next.phase !== 'running' && run) {
              await this.reconcileAgentSession(file, session.id, next.phase);
              await this.settleBackgroundAttention(file, session.id, run);
            }
          } else if (!session.runner && run && run.issuePath === issue.path) {
            const phase = agentPhaseForBackgroundRun(run.phase);
            if (phase !== 'running') {
              await this.reconcileAgentSession(file, session.id, phase);
              await this.settleBackgroundAttention(file, session.id, run);
            }
          }
        }
      }
    } catch (error) {
      console.error('Obsidian Vibe Kanban could not reconcile background agent activity', error);
    } finally {
      this.restartAuditPending = false;
      this.reconcilingBackgroundActivity = false;
    }
  }

  private async settleBackgroundAttention(file: TFile, sessionId: string, run: BackgroundRunState): Promise<void> {
    if (run.phase === 'error') {
      await this.setIssueAttention(file, 'failure', run.error || 'The agent turn failed. Open the session for details.');
      return;
    }
    if (run.phase !== 'done') return;
    const asksQuestion = transcriptEndsWithQuestion(await this.transcripts.load(sessionId));
    await this.setIssueAttention(
      file,
      asksQuestion ? 'question' : 'review',
      asksQuestion ? 'The agent completed its turn with a question.' : 'Agent turn completed and is ready for review.',
      asksQuestion ? 'attention' : 'completion'
    );
  }

  /**
   * Start a Claude turn in a separate process group. The worker, not Obsidian,
   * owns the CLI and is the only writer of its transcript while it is active, so a
   * quit/restart cannot terminate or truncate the turn.
   */
  async startBackgroundRun(input: Omit<BackgroundRunJob, 'version' | 'transcriptPath' | 'runtimePath' | 'queuePath' | 'decisionPath'>): Promise<BackgroundRunState | null> {
    if (!isSessionId(input.session)) return null;
    const active = await this.getBackgroundRun(input.session);
    if (isBackgroundRunActive(active)) return active;

    const adapter = this.app.vault.adapter;
    const base = (adapter as { getBasePath?: () => string }).getBasePath?.();
    const pluginDir = normalizePath(`${this.app.vault.configDir}/plugins/${this.manifest.id}`);
    const workerRelativePath = normalizePath(`${pluginDir}/agent-worker.js`);
    if (!base || !(await adapter.exists(workerRelativePath))) {
      new Notice('Vibe Kanban could not find its background agent worker. Rebuild/reload the plugin and try again.');
      return null;
    }

    const runsDir = backgroundRunsDir(this.transcriptDir);
    try { await adapter.mkdir(runsDir); } catch { /* already exists */ }
    const runtimeRelativePath = backgroundRunPath(this.transcriptDir, input.session);
    const jobRelativePath = backgroundJobPath(this.transcriptDir, input.session);
    const absolute = (relative: string): string => `${base}/${relative}`;
    const initial: BackgroundRunState = {
      version: 1,
      session: input.session,
      issuePath: input.issuePath,
      phase: 'starting',
      owner: 'detached',
      provider: input.provider ?? 'claude-code',
      providerSessionId: input.providerSessionId,
      requestedModel: input.model,
      updated: Date.now()
    };
    const job: BackgroundRunJob = {
      ...input,
      version: 1,
      transcriptPath: absolute(normalizePath(`${this.transcriptDir}/${input.session}.json`)),
      runtimePath: absolute(runtimeRelativePath),
      queuePath: absolute(backgroundQueuePath(this.transcriptDir, input.session)),
      decisionPath: absolute(backgroundDecisionPath(this.transcriptDir, input.session))
    };

    // Persist intent before spawning. If Obsidian exits milliseconds later, the
    // detached child still has a complete, filesystem-backed job to execute.
    await adapter.write(runtimeRelativePath, JSON.stringify(initial));
    await adapter.write(jobRelativePath, JSON.stringify(job));

    type BackgroundChild = {
      pid?: number;
      on(event: 'error' | 'close', callback: (error: unknown) => void): void;
      unref(): void;
    };
    type BackgroundSpawner = {
      spawn(command: string, args: string[], options: {
        cwd?: string;
        env?: Record<string, string | undefined>;
        detached: boolean;
        stdio: 'ignore';
      }): BackgroundChild;
    };
    const nodeRequire = (window as unknown as { require?: (module: string) => unknown }).require;
    const runtime = globalThis as unknown as { process?: { env?: Record<string, string | undefined> } };
    if (!nodeRequire) {
      await adapter.write(runtimeRelativePath, JSON.stringify({ ...initial, phase: 'error', updated: Date.now(), error: 'Node process launching is unavailable in this Obsidian environment.' }));
      return null;
    }

    try {
      const childProcess = nodeRequire('child_process') as BackgroundSpawner;
      // Obsidian's Electron binary has RunAsNode fused off in current desktop
      // builds, so use the normal `node` runtime already required by the local
      // plugin/Claude-Code development setup instead of trying to repurpose the
      // host app executable. It resolves `node` from Obsidian's own PATH.
      const env = subscriptionEnv(runtime.process?.env ?? {});
      const child = childProcess.spawn('node', [absolute(workerRelativePath), absolute(jobRelativePath)], {
        cwd: input.cwd || base,
        env,
        detached: true,
        stdio: 'ignore'
      });
      child.on('error', (error) => {
        const failed: BackgroundRunState = {
          ...initial,
          phase: 'error',
          updated: Date.now(),
          error: `Could not launch the background agent: ${String(error)}`
        };
        void adapter.write(runtimeRelativePath, JSON.stringify(failed));
      });
      child.on('close', () => {
        void (async () => {
          const state = await this.getBackgroundRun(input.session);
          if (state?.phase !== 'starting') return;
          const failed: BackgroundRunState = {
            ...state,
            phase: 'error',
            updated: Date.now(),
            error: `The background worker exited before it started ${input.provider === 'codex' ? 'Codex' : 'Claude'}.`
          };
          await adapter.write(runtimeRelativePath, JSON.stringify(failed));
        })();
      });
      child.unref();
      return { ...initial, pid: child.pid };
    } catch (error) {
      await adapter.write(runtimeRelativePath, JSON.stringify({ ...initial, phase: 'error', updated: Date.now(), error: `Could not launch the background agent: ${String(error)}` }));
      return null;
    }
  }

  /** Ask the detached worker to stop. Its SIGTERM handler records a stopped transcript phase. */
  async stopBackgroundRun(session: string): Promise<boolean> {
    const run = await this.getBackgroundRun(session);
    if (!isBackgroundRunActive(run) || !run?.pid) return false;
    const runtime = globalThis as unknown as { process?: { kill?: (pid: number, signal: string | number) => void } };
    if (!runtime.process?.kill) return false;
    try {
      runtime.process.kill(run.pid, 'SIGTERM');
      return true;
    } catch {
      return false;
    }
  }

  /** Deliver an approval decision to a detached provider without owning its stdin. */
  async approveBackgroundRun(session: string, requestId: string, decision: 'accept' | 'acceptForSession' | 'decline'): Promise<boolean> {
    const run = await this.getBackgroundRun(session);
    if (!run || !isBackgroundRunActive(run) || !run.pendingApproval || run.pendingApproval.requestId !== requestId) return false;
    try {
      await this.app.vault.adapter.write(
        backgroundDecisionPath(this.transcriptDir, session),
        JSON.stringify({ version: 1, session, requestId, decision, updated: Date.now() })
      );
      return true;
    } catch { return false; }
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
    // The original summary dock is retained only so old workspace layouts load.
    // All interaction now converges in the tabbed right-side agent panel.
    await this.openAgentChat(file);
  }

  /**
   * Open the in-panel copilot chat for a card — the Cursor-style session. Drives
   * the installed `claude` CLI (no API key) bound to the card's resumable session.
   */
  /** The open agent console view, if any — used by context/insert commands. */
  agentView(): VibeKanbanAgentView | null {
    const leaves = this.app.workspace.getLeavesOfType(VIBE_KANBAN_AGENT_VIEW_TYPE);
    const preferred = leaves.find((leaf) => this.isRightAgentLeaf(leaf)) ?? leaves[0];
    if (preferred?.view instanceof VibeKanbanAgentView) return preferred.view;
    return null;
  }

  /** Obsidian marks the right dock with this stable workspace-split class. */
  private isRightAgentLeaf(leaf: WorkspaceLeaf): boolean {
    // `containerEl` exists at runtime but is not exposed by Obsidian's public
    // WorkspaceLeaf declaration, so keep the implementation detail local.
    const host = leaf as unknown as { containerEl?: HTMLElement };
    return !!host.containerEl?.closest('.workspace-split.mod-right-split');
  }

  /** Close only duplicate Vibe Kanban chat views; their durable session state remains on the card. */
  private keepOnlyAgentDock(keep: WorkspaceLeaf): void {
    this.agentDock = keep;
    for (const leaf of this.app.workspace.getLeavesOfType(VIBE_KANBAN_AGENT_VIEW_TYPE)) {
      if (leaf !== keep) leaf.detach();
    }
  }

  /**
   * A pre-OVK-36 workspace may remember an agent leaf on the left (or several of
   * them). Copy its lightweight binding into the right dock, then remove only the
   * redundant agent leaves. The transcript and session registry are card-backed.
   */
  private async normalizeAgentDock(): Promise<void> {
    const leaves = this.app.workspace.getLeavesOfType(VIBE_KANBAN_AGENT_VIEW_TYPE);
    if (!leaves.length) return;
    const right = leaves.find((leaf) => this.isRightAgentLeaf(leaf));
    if (right) {
      this.keepOnlyAgentDock(right);
      return;
    }
    const source = leaves[0];
    const state = source.view instanceof VibeKanbanAgentView ? source.view.getState() : {};
    const target = this.app.workspace.getRightLeaf(false);
    if (!target) return;
    await target.setViewState({ type: VIBE_KANBAN_AGENT_VIEW_TYPE, active: false, state });
    this.keepOnlyAgentDock(target);
  }

  /**
   * The ongoing conversation belongs in Obsidian's right-side context dock (Zach:
   * "chat windows should only open on the right side bar"). Reuse the single
   * existing agent leaf so switching cards rebinds one dock instead of spawning a
   * new panel on each open.
   */
  private agentLeaf(): WorkspaceLeaf | null {
    const existing = this.app.workspace.getLeavesOfType(VIBE_KANBAN_AGENT_VIEW_TYPE);
    const remembered = this.agentDock;
    if (remembered && existing.includes(remembered) && this.isRightAgentLeaf(remembered)) return remembered;
    const right = existing.find((leaf) => this.isRightAgentLeaf(leaf));
    if (right) {
      this.agentDock = right;
      return right;
    }
    const leaf = this.app.workspace.getRightLeaf(false);
    if (leaf) this.agentDock = leaf;
    return leaf;
  }

  async openAgentChat(file: TFile, autoStart = false): Promise<void> {
    const leaf = this.agentLeaf();
    if (!leaf) {
      new Notice('Could not open the Vibe Kanban agent panel.');
      return;
    }
    await leaf.setViewState({ type: VIBE_KANBAN_AGENT_VIEW_TYPE, active: true, state: { path: file.path } });
    this.keepOnlyAgentDock(leaf);
    if (leaf.view instanceof VibeKanbanAgentView) {
      await leaf.view.showIssue(file);
      // Start session: the note is the context, so fire the first turn with no
      // typing. kickoff() no-ops on a card that already has a resumable session.
      if (autoStart) await leaf.view.kickoff();
    }
    await this.app.workspace.revealLeaf(leaf);
  }

  async prefillAgent(file: TFile, text: string): Promise<void> {
    await this.openAgentChat(file);
    const view = this.agentView();
    if (view) view.prefill(text);
  }

  async openWorkbench(file: TFile): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIBE_KANBAN_WORKBENCH_VIEW_TYPE)[0];
    const leaf = existing ?? this.workbenchLeaf ?? this.app.workspace.getLeaf(true);
    this.workbenchLeaf = leaf;
    await leaf.setViewState({ type: VIBE_KANBAN_WORKBENCH_VIEW_TYPE, active: true, state: { path: file.path } });
    if (leaf.view instanceof VibeKanbanWorkbenchView) await leaf.view.showIssue(file);
    await this.app.workspace.revealLeaf(leaf);
  }

  async openTriage(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIBE_KANBAN_TRIAGE_VIEW_TYPE)[0];
    const leaf = existing ?? this.app.workspace.getLeftLeaf(false);
    if (!leaf) { new Notice('Could not open the Vibe Kanban triage sidebar.'); return; }
    if (!existing) await leaf.setViewState({ type: VIBE_KANBAN_TRIAGE_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  openIssueActions(file: TFile, event: MouseEvent): void {
    const menu = new Menu();
    menu.addItem((item) => item.setTitle('Open workbench').setIcon('panels-top-left').onClick(() => void this.openWorkbench(file)));
    menu.addItem((item) => item.setTitle('Open agent').setIcon('bot').onClick(() => void this.openAgentChat(file)));
    menu.addItem((item) => item.setTitle('Create sub-issue').setIcon('list-plus').onClick(() => this.openSubtask(file)));
    menu.addSeparator();
    menu.addItem((item) => item.setTitle('Duplicate issue').setIcon('copy-plus').onClick(() => void this.duplicateIssue(file)));
    menu.addItem((item) => item.setTitle('Archive issue').setIcon('archive').onClick(() => void this.store.update(file, { archived: true }).then(() => new Notice(`Archived ${file.basename}.`))));
    menu.addItem((item) => item.setTitle('Move to Obsidian trash…').setIcon('trash-2').onClick(() => this.confirmTrashIssue(file)));
    menu.showAtMouseEvent(event);
  }

  openSubtask(file: TFile): void {
    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
    this.openSubtaskModal(file, frontmatter);
  }

  async duplicateIssue(file: TFile): Promise<TFile | null> {
    try {
      const issue = await this.store.toIssue(file);
      const body = stripFrontmatter(await this.app.vault.cachedRead(file));
      const folder = file.parent?.path === '/' ? '' : file.parent?.path;
      const duplicate = await this.store.create({
        title: `${file.basename} copy`,
        description: body,
        status: issue.status,
        priority: issue.priority,
        tags: issue.tags,
        contexts: issue.contexts,
        workspace: issue.workspace,
        agent: issue.agent,
        model: issue.model,
        effort: issue.effort,
        parent: issue.parent || undefined,
        profile: issue.profile
      }, folder);
      await this.openIssue(duplicate, 'same', { focusTitle: true });
      new Notice(`Duplicated ${file.basename}. Sessions, Git state, and typed relationships were reset.`);
      return duplicate;
    } catch (error) {
      new Notice(`Could not duplicate the issue: ${errorMessage(error)}`);
      return null;
    }
  }

  confirmTrashIssue(file: TFile): void {
    void this.issueRelationRecords().then(({ graph }) => {
      const result = planTrashIssue(graph, file.path, { now: new Date().toISOString() });
      if (!result.ok) { new Notice(result.errors.map((error) => error.message).join('\n')); return; }
      const warning = result.plan.warnings.length ? ` ${result.plan.warnings.join(' ')}` : '';
      new ConfirmActionModal(
        this.app,
        `Move “${file.basename}” to trash?`,
        `This uses your Obsidian trash setting and cleans typed links only after the move succeeds.${warning}`,
        'Move to trash',
        async () => {
          await this.app.fileManager.trashFile(file);
          await this.applyMetadataPatches(result.plan.cleanupPatches);
          new Notice(`Moved ${file.basename} to Obsidian trash.`);
        }
      ).open();
    }).catch((error) => new Notice(errorMessage(error)));
  }

  async applyMetadataPatches(patches: MetadataPatch[]): Promise<void> {
    for (const patch of patches) {
      const file = this.app.vault.getAbstractFileByPath(patch.path);
      if (!(file instanceof TFile)) continue;
      await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
        for (const [key, value] of Object.entries(patch.set)) frontmatter[key] = value;
        for (const key of patch.remove ?? []) delete frontmatter[key];
        frontmatter[ISSUE_PROPERTIES.modified] = new Date().toISOString();
      });
    }
  }

  private async issueRelationRecords(): Promise<{ records: MarkdownIssueRecord[]; graph: ReturnType<typeof buildIssueRelationGraph> }> {
    const issues = await this.store.all();
    const records: MarkdownIssueRecord[] = await Promise.all(issues.map(async (issue) => {
      const file = this.app.vault.getAbstractFileByPath(issue.path);
      return {
        path: issue.path,
        basename: issue.basename,
        frontmatter: file instanceof TFile
          ? { ...((this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined) ?? {}) }
          : {},
        body: file instanceof TFile ? await this.app.vault.cachedRead(file) : ''
      };
    }));
    return { records, graph: buildIssueRelationGraph(records) };
  }

  async setIssueAttention(
    file: TFile,
    reason: Exclude<AttentionReason, ''>,
    detail: string,
    event: NotificationEvent = 'attention'
  ): Promise<void> {
    const issue = await this.store.toIssue(file);
    if (issue.needsAttention && issue.attentionReason === reason && issue.attentionDetail === detail) return;
    await this.store.update(file, { needsAttention: true, attentionReason: reason, attentionDetail: detail });
    if (!this.settings.quietMode) new Notice(`${file.basename}: ${detail}`);
    this.notifications.emit(event, `${file.basename} · ${reason}`, detail);
  }

  async clearIssueAttention(file: TFile): Promise<void> {
    const issue = await this.store.toIssue(file);
    if (!issue.needsAttention && !issue.attentionReason && !issue.attentionDetail) return;
    await this.store.update(file, { needsAttention: false, attentionReason: '', attentionDetail: '' });
  }

  /**
   * The card's "Start session" action: open the agent console bound to this card
   * and immediately begin the run using the note itself as the prompt — no chat
   * box, exactly as Zach asked ("the entire note is the initial text input").
   */
  async startCardSession(file: TFile): Promise<void> {
    // Starting an agent is itself a "this is the set I want" signal — remember the
    // card's provider/model/effort as the board defaults for the next new session.
    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const agent = this.cardAgent(frontmatter);
    await this.rememberSessionDefaults({
      agent,
      model: asString(frontmatter?.[ISSUE_PROPERTIES.model]),
      effort: clampEffort(asString(frontmatter?.[ISSUE_PROPERTIES.effort], 'high') || 'high', EFFORT_SCALES[agent])
    });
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
    const leaf = this.agentLeaf();
    if (!leaf) {
      new Notice('Could not open the Vibe Kanban agent console.');
      return;
    }
    if (!(leaf.view instanceof VibeKanbanAgentView)) {
      await leaf.setViewState({ type: VIBE_KANBAN_AGENT_VIEW_TYPE, active: true, state: { path: '', contextPath } });
    }
    this.keepOnlyAgentDock(leaf);
    if (leaf.view instanceof VibeKanbanAgentView) await leaf.view.showComposer(contextPath);
    await this.app.workspace.revealLeaf(leaf);
  }

  /**
   * Always open the project-gated "What would you like to work on?" composer,
   * regardless of the active note. Unlike `openAgentConsole` (which resumes an
   * active card's chat), this is the explicit "start a NEW session" entry point,
   * so a card being open never hides the composer.
   */
  async openNewSessionComposer(): Promise<void> {
    const contextPath = this.app.workspace.getActiveFile()?.path ?? '';
    const leaf = this.agentLeaf();
    if (!leaf) {
      new Notice('Could not open the Vibe Kanban agent console.');
      return;
    }
    if (!(leaf.view instanceof VibeKanbanAgentView)) {
      await leaf.setViewState({ type: VIBE_KANBAN_AGENT_VIEW_TYPE, active: true, state: { path: '', contextPath } });
    }
    this.keepOnlyAgentDock(leaf);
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
   * Run a Claude Code slash command non-interactively and return its rendered text.
   * `claude -p "/usage" --output-format json` executes the command with **no model
   * turn and no token cost** (num_turns: 0, total_cost_usd: 0) and returns the panel
   * text in the JSON `result` — the CLI-in-the-background path for pulling usage /
   * context data. Runs on the subscription (metered/cloud keys stripped), so it's the
   * same "no API key" guarantee as the chat bridge. Resolves null if unavailable.
   */
  private runClaudeSlash(slash: string, sessionId?: string): Promise<string | null> {
    const spawn = this.nodeSpawn();
    if (!spawn) return Promise.resolve(null);
    const args = sessionId && isSessionId(sessionId) ? ['--resume', sessionId] : [];
    args.push('-p', slash, '--output-format', 'json');
    const ambient = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    const cwd = (this.app.vault.adapter as { getBasePath?: () => string }).getBasePath?.();
    return new Promise((resolve) => {
      let out = '';
      let settled = false;
      const done = (value: string | null) => { if (!settled) { settled = true; resolve(value); } };
      try {
        const child = spawn('claude', args, { cwd, env: subscriptionEnv(ambient) });
        child.stdin?.end();
        child.stdout?.on('data', (chunk) => { out += chunk.toString(); });
        child.on('error', () => done(null));
        child.on('close', () => {
          try {
            const parsed = JSON.parse(out) as { result?: unknown };
            done(typeof parsed.result === 'string' ? parsed.result : null);
          } catch {
            done(null);
          }
        });
        window.setTimeout(() => { try { child.kill(); } catch { /* already gone */ } done(null); }, 20_000);
      } catch {
        done(null);
      }
    });
  }

  /** Account plan-usage limits from `claude -p "/usage"`, cached ~2 min (account-level,
   *  identical for every card). Returns the last good value on a transient failure. */
  private async fetchUsageLimits(): Promise<UsageLimit[] | null> {
    const now = Date.now();
    if (this.usageCache && now - this.usageCache.at < 120_000) return this.usageCache.limits;
    const text = await this.runClaudeSlash('/usage');
    if (!text) return this.usageCache?.limits ?? null;
    const limits = parseUsageLimits(text);
    if (limits.length) this.usageCache = { at: now, limits };
    return limits.length ? limits : (this.usageCache?.limits ?? null);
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
    // A freshly made card has no embedded launcher anymore. Its session surface is
    // the right dock, where the user can start one agent or add several tabbed ones.
    await this.openAgentChat(file);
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

  /**
   * The single editable protocol note every card's hidden pointer references —
   * the "kanban context prompt" Zach asked for. Created from a template if
   * missing so a pointer never dangles; idempotent, and safe under a race (a
   * concurrent create is caught and the existing note returned).
   */
  async ensureAgentContextNote(): Promise<TFile> {
    const path = normalizePath(this.settings.agentContextNote || DEFAULT_SETTINGS.agentContextNote);
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) return existing;
    const folder = path.split('/').slice(0, -1).join('/');
    if (folder && !this.app.vault.getAbstractFileByPath(folder)) {
      await this.app.vault.createFolder(folder).catch(() => undefined);
    }
    const created = new Date().toISOString();
    const note = [
      '---',
      'vibe-kanban: agent-context',
      `date created: ${created}`,
      `date modified: ${created}`,
      '---',
      '',
      defaultAgentContextBody(),
      ''
    ].join('\n');
    try {
      return await this.app.vault.create(path, note);
    } catch (error) {
      const raced = this.app.vault.getAbstractFileByPath(path);
      if (raced instanceof TFile) return raced;
      throw error;
    }
  }

  /** Open (creating if needed) the shared agent-context protocol note. */
  async openAgentContextNote(): Promise<void> {
    const file = await this.ensureAgentContextNote();
    await this.app.workspace.getLeaf(false).openFile(file);
  }

  /**
   * Backfill the hidden agent-context pointer into every existing issue card — adding
   * the frontmatter property to cards that lack it, and **migrating** any legacy body
   * `%%…%%` comment into the property. Uses `vault.process` (atomic read-modify-write);
   * `setAgentContextProperty` is idempotent, so untouched cards are left byte-identical.
   */
  async backfillAgentContext(): Promise<void> {
    await this.ensureAgentContextNote();
    const issues = await this.store.all();
    let updated = 0;
    for (const issue of issues) {
      const file = this.app.vault.getAbstractFileByPath(issue.path);
      if (!(file instanceof TFile)) continue;
      let changed = false;
      await this.app.vault.process(file, (data) => {
        const next = setAgentContextProperty(data, this.settings.agentContextNote);
        changed = next !== data;
        return next;
      });
      if (changed) updated += 1;
    }
    new Notice(`Vibe Kanban: updated agent context on ${updated} card${updated === 1 ? '' : 's'}.`);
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
    // The session launcher lives at the *bottom* of the note (just above the
    // "Linked mentions" backlinks footer), not inside the top card — Zach's
    // 3-click flow: new issue → type the context → fire it off from the bottom.
    this.appendReadingLauncher(el, file);
  }

  /**
   * Place the session launcher at the bottom of the reading pane — directly above
   * the "Linked mentions" backlinks footer (`.mod-footer`) — rather than inside the
   * top card. The frontmatter post-processor runs while its section subtree is still
   * DETACHED, so poll with `requestAnimationFrame` until the reading pane's
   * `.markdown-preview-sizer` is connected, then insert the launcher immediately
   * before `.mod-footer` if Obsidian has rendered the backlinks panel yet, else
   * append it (Obsidian appends `.mod-footer` afterwards, which keeps the launcher
   * above it either way). Re-runs are deduped by removing any prior block first.
   */
  private appendReadingLauncher(frontmatterEl: HTMLElement, file: TFile): void {
    let tries = 0;
    const start = (): void => {
      // The section is detached while the post-processor runs, so wait (via
      // setTimeout — NOT requestAnimationFrame, which Chromium pauses on a hidden
      // page like an offscreen/background tab) until the reading-view container is
      // connected. Then observe it: Obsidian rebuilds the preview sizer after the
      // first paint (backlinks loading, scroll virtualization) and does NOT re-run
      // this post-processor for the cached section, so a one-shot insertion gets
      // orphaned. The observer re-inserts the launcher whenever it goes missing.
      const view = frontmatterEl.closest('.markdown-reading-view') as HTMLElement | null;
      if (!view || !view.isConnected) {
        if (tries++ < 40) window.setTimeout(start, 50);
        return;
      }
      this.ensureReadingLauncher(view);
      if (view.dataset.ovkLauncherHooked === '1') return; // one observer per view
      view.dataset.ovkLauncherHooked = '1';
      const observer = new MutationObserver(() => this.ensureReadingLauncher(view));
      observer.observe(view, { childList: true, subtree: true });
      this.register(() => observer.disconnect());
    };
    window.setTimeout(start, 0);
  }

  /**
   * Keep exactly one launcher in a reading view's live sizer, placed just before
   * the `.mod-footer` "Linked mentions" panel. The note is resolved from the leaf
   * that owns this view — never captured — because Obsidian reuses one
   * reading-view element across different notes opened in the same leaf; a
   * non-issue note simply has any stray launcher removed. Inserting the launcher
   * is itself a mutation, but the early-return-when-present guard stops the
   * observer from looping.
   */
  private ensureReadingLauncher(view: HTMLElement): void {
    const sizer = view.querySelector('.markdown-preview-sizer') as HTMLElement | null;
    if (!sizer || !sizer.isConnected) return;
    const existing = sizer.querySelector(':scope > .ovk-launch-block');
    const file = this.fileForReadingView(view);
    const frontmatter = file
      ? this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined
      : undefined;
    const isIssue = !!file && asString(frontmatter?.[ISSUE_PROPERTIES.marker]).toLowerCase() === ISSUE_MARKER;
    if (!isIssue) { existing?.remove(); return; }
    if (existing) {
      this.alignShortReadingLauncher(view);
      return;
    }
    const block = this.buildLauncherBlock(file, frontmatter);
    const footer = sizer.querySelector(':scope > .mod-footer');
    if (footer) sizer.insertBefore(block, footer);
    else sizer.appendChild(block);
    this.alignShortReadingLauncher(view);
  }

  /** Empty Reading-view cards need the same bottom-of-viewport treatment as Live
   * Preview. Use a measured spacer rather than a sticky/fixed element: it vanishes
   * as soon as the underlying note genuinely needs to scroll. */
  private alignShortReadingLauncher(view: HTMLElement): void {
    let layout = this.readingLauncherLayouts.get(view);
    if (!layout) {
      const observer = new ResizeObserver(() => this.alignShortReadingLauncher(view));
      layout = { observer, scheduled: false };
      observer.observe(view);
      this.readingLauncherLayouts.set(view, layout);
      this.register(() => observer.disconnect());
    }
    if (layout.scheduled) return;
    layout.scheduled = true;
    window.setTimeout(() => {
      layout!.scheduled = false;
      const sizer = view.querySelector('.markdown-preview-sizer') as HTMLElement | null;
      const block = sizer?.querySelector<HTMLElement>(':scope > .ovk-launch-block');
      const scroller = view.querySelector('.markdown-preview-view') as HTMLElement | null;
      if (!block || !scroller || !block.isConnected) return;

      const previous = Number(block.dataset.ovkBottomSpacer ?? '0') || 0;
      const rect = block.getBoundingClientRect();
      const naturalBottom = rect.bottom - previous;
      const naturalScrollHeight = scroller.scrollHeight - previous;
      const shortNote = naturalScrollHeight <= scroller.clientHeight + 1;
      const next = shortNote
        ? Math.max(0, Math.round(scroller.getBoundingClientRect().bottom - naturalBottom - 28))
        : 0;
      if (Math.abs(next - previous) < 1) return;
      block.dataset.ovkBottomSpacer = String(next);
      if (next > 0) block.style.setProperty('margin-top', `${next}px`, 'important');
      else block.style.removeProperty('margin-top');
    }, 0);
  }

  /** The note rendered in a given reading-view element, via the markdown leaf that
   *  owns it. Resolved live so a reused view container never shows a stale file. */
  private fileForReadingView(view: HTMLElement): TFile | null {
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const leafView = leaf.view;
      if (leafView instanceof MarkdownView && leafView.containerEl.contains(view)) return leafView.file ?? null;
    }
    return null;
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
    // "View source" was removed — Obsidian already exposes source mode (the ⋮ menu /
    // command palette), and Zach asked to drop the redundant button.
    const subtaskButton = actions.createEl('button', { cls: 'ovk-render-chip-button', attr: { type: 'button', title: 'Create a subtask linked to this card' } });
    setIcon(subtaskButton.createSpan({ cls: 'ovk-render-chip-icon' }), 'list-plus');
    subtaskButton.createSpan({ text: 'Subtask' });
    subtaskButton.onclick = () => this.openSubtaskModal(file, frontmatter);
    const agentButton = actions.createEl('button', { cls: 'ovk-render-chip-button', attr: { type: 'button', title: 'Open the card-aware agent panel' } });
    setIcon(agentButton.createSpan({ cls: 'ovk-render-chip-icon' }), 'bot');
    agentButton.createSpan({ text: 'Agent' });
    agentButton.onclick = () => void this.openAgentChat(file);
    const workbenchButton = actions.createEl('button', { cls: 'ovk-render-chip-button', attr: { type: 'button', title: 'Open Git, review, process, and relationship workbench' } });
    setIcon(workbenchButton.createSpan({ cls: 'ovk-render-chip-icon' }), 'panels-top-left');
    workbenchButton.createSpan({ text: 'Workbench' });
    workbenchButton.onclick = () => void this.openWorkbench(file);
    const moreButton = actions.createEl('button', { cls: 'ovk-render-chip-button', attr: { type: 'button', title: 'Issue actions', 'aria-label': 'Issue actions' } });
    setIcon(moreButton, 'ellipsis');
    moreButton.onclick = (event) => this.openIssueActions(file, event);

    // — pills: the properties that actually matter, re-rendered clearly —
    const pills = card.createDiv({ cls: 'ovk-render-pills' });
    const status = asString(frontmatter?.[ISSUE_PROPERTIES.status], 'todo') as IssueStatus;
    const statusDef = STATUS_DEFINITIONS.find((definition) => definition.id === status);
    // The status pill is a button: click it to pick a new status, which writes
    // `vibe-status` back to the note's frontmatter (the board reads the same field).
    const statusPill = pills.createEl('button', {
      cls: 'ovk-render-pill ovk-render-pill-status',
      attr: { type: 'button', title: 'Change status', 'aria-label': 'Change status' }
    });
    statusPill.createSpan({ cls: 'ovk-status-dot', attr: { style: `--ovk-status-color: ${statusDef?.color ?? 'var(--interactive-accent)'}` } });
    statusPill.createSpan({ text: statusDef?.label ?? status });
    setIcon(statusPill.createSpan({ cls: 'ovk-render-pill-caret' }), 'chevron-down');
    statusPill.onclick = (event) => {
      event.preventDefault();
      this.openStatusMenu(event, file, status);
    };

    const sessions = this.cardSessions(frontmatter);
    if (hasRunningAgentSession(sessions)) {
      const activity = pills.createEl('button', {
        cls: 'ovk-render-pill ovk-render-activity',
        attr: { type: 'button', title: 'An agent is actively working. Open the live chat.', 'aria-label': 'Open active agent chat' }
      });
      setIcon(activity.createSpan({ cls: 'ovk-live-spinner' }), 'loader-circle');
      activity.createSpan({ text: 'Working' });
      activity.onclick = () => void this.openAgentChat(file);
    }
    if (frontmatter?.[ISSUE_PROPERTIES.needsAttention] === true || asString(frontmatter?.[ISSUE_PROPERTIES.needsAttention]).toLowerCase() === 'true') {
      const reason = asString(frontmatter?.[ISSUE_PROPERTIES.attentionReason], 'attention');
      const attention = pills.createEl('button', {
        cls: 'ovk-render-pill ovk-render-attention',
        attr: { type: 'button', title: asString(frontmatter?.[ISSUE_PROPERTIES.attentionDetail], `Needs ${reason}`) }
      });
      setIcon(attention.createSpan({ cls: 'ovk-render-pill-icon' }), 'bell-ring');
      attention.createSpan({ text: `Needs ${reason}` });
      attention.onclick = () => void this.openAgentChat(file);
    }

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

    // Resolve `default` to the concrete model here too, so the summary chip reads the
    // model that will run (e.g. "Claude Code · Opus 4.8 · high"), never a bare "default".
    const chipAgent = this.cardAgent(frontmatter);
    const agentBits = [
      agentLabel(chipAgent),
      modelLabelParts(asString(frontmatter?.[ISSUE_PROPERTIES.model], 'default'), chipAgent, this.settings).text,
      asString(frontmatter?.[ISSUE_PROPERTIES.effort])
    ].filter(Boolean).join(' · ');
    const agentPill = pills.createDiv({ cls: 'ovk-render-pill' });
    setIcon(agentPill.createSpan({ cls: 'ovk-render-pill-icon' }), 'bot');
    agentPill.createSpan({ text: agentBits });
    const blockers = asStringList(frontmatter?.[ISSUE_PROPERTIES.blockedBy]);
    if (blockers.length || frontmatter?.[ISSUE_PROPERTIES.blocked] === true) {
      const blockedPill = pills.createDiv({ cls: 'ovk-render-pill ovk-render-blocked' });
      setIcon(blockedPill.createSpan({ cls: 'ovk-render-pill-icon' }), 'circle-slash-2');
      blockedPill.createSpan({ text: blockers.length ? `Blocked by ${blockers.length}` : 'Blocked' });
    }
    const pr = asString(frontmatter?.[ISSUE_PROPERTIES.pullRequest]);
    if (pr) {
      const prPill = pills.createDiv({ cls: 'ovk-render-pill', attr: { title: pr } });
      setIcon(prPill.createSpan({ cls: 'ovk-render-pill-icon' }), 'git-pull-request');
      prPill.createSpan({ text: asString(frontmatter?.[ISSUE_PROPERTIES.pullRequestState], 'PR') });
    }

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

  /**
   * Popup the status picker for a card and write the chosen `vibe-status` back to its
   * frontmatter. Same field the board drag/drop and inspector use, so all surfaces
   * stay in sync; the card re-renders itself off the frontmatter change.
   */
  private openStatusMenu(event: MouseEvent, file: TFile, current: IssueStatus): void {
    const menu = new Menu();
    for (const definition of STATUS_DEFINITIONS) {
      menu.addItem((item) => {
        item.setTitle(definition.label)
          .setChecked(definition.id === current)
          .onClick(() => {
            if (definition.id === current) return;
            void this.changeStatus(file, definition);
          });
      });
    }
    menu.showAtMouseEvent(event);
  }

  private async changeStatus(file: TFile, definition: StatusDefinition): Promise<void> {
    try {
      await this.store.update(file, { status: definition.id });
      new Notice(`Moved ${file.basename} to ${definition.label}.`);
    } catch (error) {
      console.error('Obsidian Vibe Kanban could not update the status', error);
      new Notice('Could not update the status.');
    }
  }

  /**
   * Open the New issue composer pre-wired as a **subtask** of this card: the parent
   * link is filled in (`vibe-parent: [[this card]]`) and the child inherits the
   * parent's contexts/workspace/agent so it lands in the same project. Creating it
   * writes a real child note and opens it — the parent relationship is plain YAML.
   */
  private openSubtaskModal(file: TFile, frontmatter: Record<string, unknown> | undefined): void {
    const defaults: Omit<NewIssueInput, 'title' | 'description' | 'parent'> = {
      status: 'todo',
      priority: 'none',
      tags: [],
      contexts: asStringList(frontmatter?.[ISSUE_PROPERTIES.contexts]),
      workspace: asString(frontmatter?.[ISSUE_PROPERTIES.workspace], this.settings.defaultWorkspace),
      agent: (asString(frontmatter?.[ISSUE_PROPERTIES.agent], this.settings.defaultAgent) || this.settings.defaultAgent) as AgentKind,
      model: asString(frontmatter?.[ISSUE_PROPERTIES.model], this.settings.defaultModel) || this.settings.defaultModel,
      effort: (asString(frontmatter?.[ISSUE_PROPERTIES.effort], this.settings.defaultEffort) || this.settings.defaultEffort) as Effort
    };
    new NewIssueModal(this, defaults, () => undefined, `[[${file.basename}]]`).open();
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
   * Flag each markdown leaf's stable `.view-content` with `ovk-issue-view` the moment
   * we can see its file is an issue note — driven by workspace/metadata events, NOT the
   * (late) card injection. The native Properties widget is hidden off this class (with a
   * `:not(:has(.ovk-card-render))` handoff to the toggle-aware rules once the card lands),
   * so it never paints for a frame before the pretty card replaces it — the "properties
   * flash, then the card re-renders on top" glitch. The class is cleared for non-issue
   * notes and whenever the rendered-card setting is off, leaving ordinary notes untouched.
   * `.view-content` persists across Reading/Live-Preview/Source switches within a leaf, so
   * the guard survives mode changes without re-racing the render.
   */
  syncIssueViewMarkers(): void {
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) continue;
      const file = view.file;
      const frontmatter = file
        ? (this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined)
        : undefined;
      const isIssue = this.settings.renderedCardView && !!file && this.isIssueFrontmatter(frontmatter);
      view.contentEl.toggleClass('ovk-issue-view', isIssue);
    }
  }

  /** Re-run the idempotent Reading-view attachment for visible frontmatter blocks.
   * Existing cards return immediately, so ordinary note edits never flash or rebuild
   * the page; a raw card left behind by virtualization gets its renderer restored. */
  private refreshReadingIssueCards(file: TFile): void {
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || view.file?.path !== file.path) continue;
      for (const frontmatterEl of Array.from(view.contentEl.querySelectorAll<HTMLElement>('.mod-frontmatter'))) {
        this.renderIssueCard(frontmatterEl, file.path);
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
    const agent = this.cardAgent(frontmatter);
    const selectedSession = asString(frontmatter?.[ISSUE_PROPERTIES.session]);
    const sessions = this.cardSessions(frontmatter);
    const sessionRecord = sessions.find((candidate) => candidate.id === selectedSession)
      ?? sessions.find((candidate) => candidate.phase === 'running')
      ?? sessions.find((candidate) => !candidate.archived)
      ?? null;
    const session = sessionRecord?.id ?? selectedSession;
    const hasSession = !!sessionRecord;
    const running = hasRunningAgentSession(sessions);
    const manual = agent === 'manual';

    const panel = card.createDiv({ cls: 'ovk-launch' });
    const head = panel.createDiv({ cls: 'ovk-launch-head' });
    const heading = head.createDiv({ cls: 'ovk-launch-title' });
    setIcon(heading.createSpan({ cls: 'ovk-launch-icon' }), 'bot');
    heading.createSpan({ text: 'AI session' });

    // Discoverability for the hidden agent-context pointer: a small link beside the
    // title that opens the shared protocol note, so the human can see and edit how
    // agents handle every card. The pointer itself stays invisible in the note.
    if (this.settings.injectAgentContext) {
      const protocol = head.createEl('button', {
        cls: 'ovk-launch-protocol',
        attr: { type: 'button', title: 'Agent working protocol — how the AI should handle this card. Click to open/edit.' }
      });
      setIcon(protocol.createSpan({ cls: 'ovk-launch-protocol-icon' }), 'book-open');
      protocol.createSpan({ text: 'Protocol' });
      protocol.onclick = (event) => {
        event.preventDefault();
        void this.openAgentContextNote();
      };
    }

    if (hasSession) {
      const chip = head.createSpan({ cls: 'ovk-launch-session', attr: { title: `Bound to session ${session}` } });
      setIcon(chip.createSpan({ cls: 'ovk-launch-session-icon' }), 'link');
      chip.createSpan({ text: session.slice(0, 8) });
    } else if (!manual) {
      head.createSpan({ cls: 'ovk-launch-tag', text: 'the note above is the context' });
    }
    if (running) {
      const activity = head.createEl('button', {
        cls: 'ovk-launch-running',
        attr: { type: 'button', title: 'An agent is actively working in the background. Open the live chat.' }
      });
      setIcon(activity.createSpan({ cls: 'ovk-live-spinner' }), 'loader-circle');
      activity.createSpan({ text: 'Working in background' });
      activity.onclick = () => void this.openAgentChat(file);
    }

    // The one-line launch bar (Zach's layout: "[PROVIDER] [MODEL] [EFFORT] … [Start
    // session]"). The config reads as a minimal, clickable sentence on the left;
    // context ring + primary action sit on the right.
    const bar = panel.createDiv({ cls: 'ovk-launch-bar' });
    const words = bar.createDiv({ cls: 'ovk-launch-words' });
    this.renderProviderWord(words, file, frontmatter, agent);
    if (!manual) {
      this.renderModelWord(words, file, frontmatter, agent);
      this.renderEffortWord(words, file, frontmatter);
      this.renderBranchWord(words, file, frontmatter);
    }

    const right = bar.createDiv({ cls: 'ovk-launch-right' });
    if (manual) {
      // Manual = "just copy it" — no CLI session, so the one action is the copy.
      const copyButton = right.createEl('button', { cls: 'ovk-launch-button', attr: { type: 'button' } });
      setIcon(copyButton.createSpan({ cls: 'ovk-launch-button-icon' }), 'clipboard-copy');
      copyButton.createSpan({ text: 'Copy agent prompt' });
      copyButton.onclick = () => void this.copyIssuePrompt(file);
    } else {
      this.renderContextDot(right, file, frontmatter, session);
      const copyIcon = right.createEl('button', {
        cls: 'ovk-launch-icon-button',
        attr: { type: 'button', 'aria-label': 'Copy agent prompt', title: 'Copy agent prompt' }
      });
      setIcon(copyIcon, 'clipboard-copy');
      copyIcon.onclick = () => void this.copyIssuePrompt(file);
      const primary = right.createEl('button', { cls: 'ovk-launch-button ovk-launch-primary', attr: { type: 'button' } });
      setIcon(primary.createSpan({ cls: `ovk-launch-button-icon${running ? ' ovk-live-spinner' : ''}` }), running ? 'loader-circle' : hasSession ? 'play' : 'rocket');
      primary.createSpan({ text: running ? 'Open live session' : hasSession ? 'Resume session' : 'Start session' });
      primary.onclick = () => void (running || hasSession ? this.openAgentChat(file) : this.startCardSession(file));
    }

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
   * A minimal clickable "word" in the launch bar — bare text with a hover pill, no
   * box (Zach: "you can basically just read it, it's so minimal … I can easily just
   * click any of those words to switch it"). Returns the button so callers can wire
   * a picker/popover and update its text live.
   */
  private launchWord(parent: HTMLElement, text: string, title: string, extraCls = ''): HTMLButtonElement {
    const cls = extraCls ? `ovk-launch-word ${extraCls}` : 'ovk-launch-word';
    const button = parent.createEl('button', { cls, attr: { type: 'button', title } });
    button.createSpan({ cls: 'ovk-launch-word-text', text });
    return button;
  }

  private setWordText(word: HTMLElement, text: string): void {
    const span = word.querySelector<HTMLElement>('.ovk-launch-word-text');
    if (span) span.setText(text);
  }

  /** Provider word → a compact picker, styled as part of the launcher rather
   * than as Obsidian's generic context menu. */
  private renderProviderWord(
    parent: HTMLElement,
    file: TFile,
    frontmatter: Record<string, unknown> | undefined,
    agent: AgentKind
  ): void {
    const label = PROVIDER_LABELS[agent] ?? 'Manual';
    const word = this.launchWord(parent, label, 'Agent — click to switch');
    word.onclick = () => {
      const panel = this.floatingPanel(word, 'ovk-launch-pop ovk-launch-picker');
      panel.el.createDiv({ cls: 'ovk-launch-picker-title', text: 'Agent' });
      for (const [value, optionLabel] of PROVIDER_OPTIONS) {
        const option = this.launchPickerOption(panel.el, optionLabel, value === agent);
        option.onclick = () => {
          panel.close();
          // Re-clamp the effort into the new provider's scale so the card never holds
          // a level that provider's CLI would reject (e.g. Codex `ultra` → Claude `max`).
          const effort = clampEffort(asString(frontmatter?.[ISSUE_PROPERTIES.effort], 'high') || 'high', EFFORT_SCALES[value]);
          const currentModel = asString(frontmatter?.[ISSUE_PROPERTIES.model], 'default') || 'default';
          const knownElsewhere = Object.values(MODEL_PRESETS).some((models) => models.includes(currentModel));
          const model = currentModel === 'default' || MODEL_PRESETS[value].includes(currentModel) || !knownElsewhere ? currentModel : 'default';
          this.commitLauncherLabel(file, word, label, PROVIDER_LABELS[value], () => this.store.update(file, { agent: value, effort, model }));
          void this.rememberSessionDefaults({ agent: value, effort });
        };
      }
    };
  }

  /** Model word → an in-context Claude-Code-style model picker. A `default` card
   * reads as the concrete model that will run; only the picker retains its muted
   * Default annotation. The label changes optimistically before the metadata cache
   * redraws the card, so no surface can leave a stale model word. */
  private renderModelWord(parent: HTMLElement, file: TFile, frontmatter: Record<string, unknown> | undefined, agent: AgentKind): void {
    const model = asString(frontmatter?.[ISSUE_PROPERTIES.model], 'default') || 'default';
    const parts = modelLabelParts(model, agent, this.settings);
    const word = this.launchWord(parent, parts.text, 'Model — click to switch');
    word.onclick = () => {
      const panel = this.floatingPanel(word, 'ovk-launch-pop ovk-launch-picker');
      panel.el.createDiv({ cls: 'ovk-launch-picker-title', text: 'Models' });
      const isDefault = !model || model.trim().toLowerCase() === 'default';
      const resolvedDefault = resolvedDefaultModel(agent, this.settings);

      // "Default" annotation row — Claude Code's own layout: the model the default
      // resolves to, tagged "· Default". Picking it stores the `default` sentinel so
      // the card keeps following the configured default rather than pinning a model.
      const defaultRow = this.launchPickerOption(panel.el, resolvedDefault, isDefault, undefined, '· Default');
      defaultRow.onclick = () => {
        panel.close();
        this.commitLauncherLabel(file, word, parts.text, resolvedDefault, () => this.store.update(file, { model: 'default' }));
      };
      panel.el.createDiv({ cls: 'ovk-launch-picker-separator' });

      // Concrete models. A stored value that isn't a listed preset (a legacy custom
      // model) is surfaced at the top so it stays visible and selectable.
      const presets = [...(MODEL_PRESETS[agent] ?? [])];
      if (!isDefault && !presets.includes(parts.text)) presets.unshift(parts.text);
      for (const preset of presets) {
        const option = this.launchPickerOption(panel.el, preset, !isDefault && preset === parts.text);
        option.onclick = () => {
          panel.close();
          this.commitLauncherLabel(file, word, parts.text, preset, () => this.store.update(file, { model: preset }));
          void this.rememberSessionDefaults({ model: preset });
        };
      }
    };
  }

  /** Effort word → a slider popover, hidden until clicked (Zach: "the slider bar is
   *  hidden until you press it … always faster to smarter, and the word changes"). */
  private renderEffortWord(parent: HTMLElement, file: TFile, frontmatter: Record<string, unknown> | undefined): void {
    // The slider offers exactly the effort words the card's provider CLI accepts
    // (Claude: low…max; Codex: low…ultra). The stored value is clamped into that
    // scale, so the word and slider position are always valid for this provider.
    const agent = (asString(frontmatter?.[ISSUE_PROPERTIES.agent], 'claude-code') || 'claude-code') as AgentKind;
    const scale = EFFORT_SCALES[agent] ?? EFFORT_SCALES['claude-code'];
    const effort = clampEffort(asString(frontmatter?.[ISSUE_PROPERTIES.effort], 'high') || 'high', scale);
    const word = this.launchWord(parent, effortDisplay(effort), 'Effort — click for the slider');
    word.onclick = () => {
      const panel = this.floatingPanel(word, 'ovk-launch-pop ovk-launch-effortpop');
      const headRow = panel.el.createDiv({ cls: 'ovk-pop-head' });
      headRow.createSpan({ text: 'Effort ' });
      const strong = headRow.createEl('strong', { text: effortDisplay(effort) });
      const scaleEl = panel.el.createDiv({ cls: 'ovk-effort-scale' });
      const labels = scaleEl.createDiv({ cls: 'ovk-effort-labels' });
      labels.createSpan({ cls: 'ovk-effort-end', text: 'Faster' });
      labels.createSpan({ cls: 'ovk-effort-end', text: 'Smarter' });
      const sliderShell = scaleEl.createDiv({ cls: 'ovk-effort-slider-shell' });
      for (let index = 0; index < scale.length; index += 1) sliderShell.createSpan({ cls: 'ovk-effort-tick' });
      const slider = sliderShell.createEl('input', { cls: 'ovk-effort-slider', attr: { type: 'range', min: '0', max: String(scale.length - 1), step: '1' } });
      const idx = scale.indexOf(effort);
      slider.value = String(idx < 0 ? Math.min(2, scale.length - 1) : idx);
      slider.oninput = () => {
        const next = scale[Number(slider.value)] ?? effort;
        strong.setText(effortDisplay(next));
        this.setWordText(word, effortDisplay(next));
      };
      slider.onchange = () => {
        const next = scale[Number(slider.value)] ?? effort;
        panel.close();
        this.commitLauncherLabel(file, word, effortDisplay(effort), effortDisplay(next), () => this.store.update(file, { effort: next }));
        void this.rememberSessionDefaults({ effort: next });
      };
      window.setTimeout(() => slider.focus(), 0);
    };
  }

  /** Branch word — empty still means "use the workspace's current branch"; it is
   * presented as Main to read as a setting, not as a second primary action. */
  private renderBranchWord(parent: HTMLElement, file: TFile, frontmatter: Record<string, unknown> | undefined): void {
    const branch = asString(frontmatter?.[ISSUE_PROPERTIES.branch]);
    const label = branchDisplay(branch);
    const word = this.launchWord(parent, label, 'Git branch — click to edit (empty = Main)', branch ? 'ovk-launch-branch-word' : 'is-muted ovk-launch-branch-word');
    // A git-branch glyph in front of the word makes it read unmistakably as the branch
    // (Claude Code shows the same icon before the branch name), not a bare label.
    const icon = word.createSpan({ cls: 'ovk-launch-word-icon ovk-launch-branch-icon' });
    setIcon(icon, 'git-branch');
    word.insertBefore(icon, word.firstChild);
    word.onclick = () => this.inlineEdit(word, branch, 'branch name', (value) => {
      const next = value.trim();
      this.commitLauncherLabel(file, word, label, branchDisplay(next), () => this.store.update(file, { branch: next }));
    });
  }

  /** One row in a launcher's compact picker. The checked state is explicit so the
   * selected model/agent is legible in the menu as well as in the launcher word. */
  private launchPickerOption(parent: HTMLElement, text: string, selected: boolean, icon?: string, note?: string): HTMLButtonElement {
    const option = parent.createEl('button', {
      cls: selected ? 'ovk-launch-picker-option is-selected' : 'ovk-launch-picker-option',
      attr: { type: 'button', role: 'menuitemradio', 'aria-checked': String(selected) }
    });
    if (icon) setIcon(option.createSpan({ cls: 'ovk-launch-picker-option-icon' }), icon);
    const label = option.createSpan({ cls: 'ovk-launch-picker-option-text' });
    label.createSpan({ cls: 'ovk-launch-picker-option-name', text });
    if (note) label.createSpan({ cls: 'ovk-launch-picker-option-note', text: note });
    if (selected) setIcon(option.createSpan({ cls: 'ovk-launch-picker-option-check' }), 'check');
    return option;
  }

  /** Persist a changed launcher setting while immediately updating the visible
   * word. Metadata redraws handle the rest of the card; the direct text change
   * removes the old delayed/stale-label failure mode. */
  private commitLauncherLabel(
    file: TFile,
    word: HTMLElement,
    previous: string,
    next: string,
    write: () => Promise<void>
  ): void {
    this.setWordText(word, next);
    void write().then(() => this.refreshIssueEditors(file)).catch((error: unknown) => {
      console.error('Vibe Kanban: could not save session-launcher setting.', error);
      this.setWordText(word, previous);
      new Notice('Could not save the session setting.');
    });
  }

  /**
   * Swap a launch word for an inline text input (used by model "Custom…" and branch
   * rename). Commits on Enter/blur, cancels on Escape. On commit the frontmatter
   * write re-renders the whole bar, so no manual restore is needed.
   */
  private inlineEdit(word: HTMLElement, current: string, placeholder: string, commit: (value: string) => void): void {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'ovk-launch-word-input';
    input.spellcheck = false;
    input.placeholder = placeholder;
    input.value = current;
    word.after(input);
    word.hide();
    let done = false;
    const finish = (save: boolean) => {
      if (done) return;
      done = true;
      if (save) {
        commit(input.value);
      } else {
        input.remove();
        word.show();
      }
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); finish(true); }
      else if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
    // Defer focus so it survives a menu close stealing focus back (model "Custom…").
    window.setTimeout(() => { input.focus(); input.select(); }, 0);
  }

  /** The context-window ring (Zach: "a little circle I can click to see the context
   *  window"). Wired to the card session's real token usage from the transcript. */
  private renderContextDot(parent: HTMLElement, file: TFile, frontmatter: Record<string, unknown> | undefined, session: string): void {
    const dot = parent.createEl('button', { cls: 'ovk-launch-dot', attr: { type: 'button', 'aria-label': 'Context window', title: 'Context window' } });
    if (isSessionId(session)) {
      void this.readSessionUsage(session, asString(frontmatter?.[ISSUE_PROPERTIES.model])).then((usage) => {
        if (usage) dot.style.setProperty('--ovk-ctx-pct', String(Math.round(usage.pct)));
      });
    }
    dot.onclick = () => void this.openContextPopover(dot, session, asString(frontmatter?.[ISSUE_PROPERTIES.model]));
  }

  /**
   * Read the card's session context usage from the live/persisted transcript. The
   * bridge parses a `usage` timeline entry from Claude's stream-json on each turn;
   * we sum the latest one into a "tokens in the context window" figure and a percent
   * of the model's window (1M for a `1m` model, else 200k). Returns null with no
   * session/usage yet — the popover then shows an honest empty state.
   */
  private async readSessionUsage(session: string, model: string): Promise<{ tokens: number; pct: number; limit: number } | null> {
    if (!isSessionId(session)) return null;
    const current = this.transcripts.current();
    const transcript = current && current.session === session ? current : await this.transcripts.load(session);
    if (!transcript) return null;
    let usage: Record<string, unknown> | undefined;
    for (let index = transcript.items.length - 1; index >= 0; index -= 1) {
      const item = transcript.items[index];
      if (item.kind === 'entry' && item.entry.kind === 'usage' && item.entry.data) { usage = item.entry.data; break; }
    }
    if (!usage) return null;
    const num = (key: string): number => (typeof usage![key] === 'number' ? (usage![key] as number) : 0);
    const tokens = num('input_tokens') + num('output_tokens') + num('cache_read_input_tokens') + num('cache_creation_input_tokens');
    const limit = /1m/i.test(model) ? 1_000_000 : 200_000;
    return { tokens, limit, pct: Math.min(100, (tokens / limit) * 100) };
  }

  private async openContextPopover(anchor: HTMLElement, session: string, model: string): Promise<void> {
    const usage = await this.readSessionUsage(session, model);
    const panel = this.floatingPanel(anchor, 'ovk-launch-pop ovk-launch-ctxpop', 'right');
    const row = panel.el.createDiv({ cls: 'ovk-ctx-row' });
    row.createSpan({ cls: 'ovk-ctx-label', text: 'Context window' });
    row.createSpan({ cls: 'ovk-ctx-value', text: usage ? `${formatTokens(usage.tokens)}` : '0' });
    const track = panel.el.createDiv({ cls: 'ovk-ctx-track' });
    const fill = track.createDiv({ cls: 'ovk-ctx-fill' });
    fill.style.width = `${usage ? Math.max(2, usage.pct) : 0}%`;
    if (usage && usage.pct >= 90) fill.addClass('is-hot');
    panel.el.createDiv({
      cls: 'ovk-ctx-meta',
      text: usage
        ? `${usage.pct.toFixed(usage.pct < 10 ? 1 : 0)}% of a ${formatTokens(usage.limit)}-token window`
        : 'No session yet — start one to track context.'
    });

    // Plan usage limits, pulled live from `claude -p "/usage"` in the background
    // (no model turn, no token cost). Renders a spinner, then the real session/weekly
    // bars — the data Zach's reference popover shows. Falls back to a hint if the CLI
    // isn't reachable (e.g. Codex-only card, or claude not on PATH).
    const section = panel.el.createDiv({ cls: 'ovk-ctx-limits' });
    section.createDiv({ cls: 'ovk-ctx-limits-head', text: 'Plan usage limits' });
    const body = section.createDiv({ cls: 'ovk-ctx-limits-body' });
    body.createSpan({ cls: 'ovk-ctx-loading', text: 'Loading…' });
    void this.fetchUsageLimits().then((limits) => {
      body.empty();
      if (!limits || !limits.length) {
        const note = body.createDiv({ cls: 'ovk-ctx-note' });
        note.createSpan({ text: 'Run ' });
        note.createEl('code', { text: '/usage' });
        note.createSpan({ text: ' in Claude Code for plan limits.' });
        return;
      }
      for (const limit of limits) {
        const item = body.createDiv({ cls: 'ovk-ctx-limit' });
        const top = item.createDiv({ cls: 'ovk-ctx-limit-top' });
        top.createSpan({ cls: 'ovk-ctx-limit-label', text: limit.label.charAt(0).toUpperCase() + limit.label.slice(1) });
        top.createSpan({ cls: 'ovk-ctx-limit-pct', text: `${limit.pct}%` });
        const track = item.createDiv({ cls: 'ovk-ctx-track' });
        const fill = track.createDiv({ cls: `ovk-ctx-fill${limit.pct >= 90 ? ' is-hot' : ''}` });
        fill.style.width = `${Math.max(2, limit.pct)}%`;
        item.createDiv({ cls: 'ovk-ctx-limit-reset', text: `resets ${limit.reset}` });
      }
    });
  }

  /**
   * A small floating popover anchored under `anchor`, appended to the document body
   * so it escapes the editor's clipping. Self-dismisses on outside click, Escape,
   * scroll, or resize. `align` right-aligns it to the anchor (for the context ring).
   */
  private floatingPanel(anchor: HTMLElement, cls: string, align: 'left' | 'right' = 'left'): { el: HTMLElement; close: () => void } {
    const el = document.body.createDiv({ cls });
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!el.contains(target) && !anchor.contains(target)) close();
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); close(); } };
    const close = () => {
      el.remove();
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', close, true);
      window.removeEventListener('scroll', close, true);
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', close, true);
    window.addEventListener('scroll', close, true);
    window.requestAnimationFrame(() => {
      const rect = anchor.getBoundingClientRect();
      const width = el.offsetWidth;
      const height = el.offsetHeight;
      let top = rect.bottom + 6;
      if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - 6 - height);
      let left = align === 'right' ? rect.right - width : rect.left;
      left = Math.min(Math.max(8, left), window.innerWidth - width - 8);
      el.style.top = `${top}px`;
      el.style.left = `${left}px`;
      el.addClass('is-open');
    });
    return { el, close };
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
