import { ItemView, MarkdownRenderer, Menu, Notice, TFile, WorkspaceLeaf, setIcon } from 'obsidian';
import { ClaudeBridge, subscriptionEnv, type AgentBridge, type BridgeEvent, type PermissionMode, type SpawnLike, type TimelineEntry } from './agent-bridge';
import { CodexBridge } from './codex-bridge';
import { isBackgroundRunActive, type BackgroundRunState } from './agent-background';
import { composerAction } from './agent-composer';
import { isSessionId, newSessionId } from './agent-session';
import { buildContextBlock, buildIssuePrompt, extractWikiLinks, stripFrontmatter, type ContextEntry, type MentionItem } from './core';
import { ContextPickerModal, MentionSuggest } from './mention-suggest';
import { formatUsage, toolIcon, toolLabel } from './agent-format';
import { detectProjectForPath, projectContextLink, type ProjectRef } from './projects';
import { newAgentSession, replaceAgentSession, sessionTitle, visibleAgentSessions, type AgentSessionPhase, type AgentSessionRecord } from './session-registry';
import type { TranscriptModel } from './transcript-store';
import type ObsidianVibeKanbanPlugin from './main';
import { STATUS_DEFINITIONS, type AgentKind, type Effort, type IssueData, type NewIssueInput } from './types';

export const VIBE_KANBAN_AGENT_VIEW_TYPE = 'obsidian-vibe-kanban-agent';

const EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
/** The card's stored effort scale (distinct from the CLI reasoning scale above). */
const EFFORT_SCALE: Effort[] = ['low', 'medium', 'high', 'max'];

// — Run-config vocabulary for the composer's minimal word bar. Kept in sync with the
//   card launcher's canonical copies in main.ts so both surfaces read identically. —
const PROVIDER_LABELS: Record<AgentKind, string> = { 'claude-code': 'Claude', codex: 'Codex', manual: 'Manual' };
const PROVIDER_OPTIONS: [AgentKind, string][] = [['claude-code', 'Claude Code'], ['codex', 'Codex'], ['manual', 'Manual']];
const CHAT_MODEL_PRESETS: Record<AgentKind, string[]> = {
  'claude-code': ['Opus 4.8', 'Sonnet 5', 'Haiku 4.5', 'Fable 5'],
  codex: ['gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex-spark'],
  manual: []
};
const CHAT_EFFORT_SCALES: Record<AgentKind, Effort[]> = {
  'claude-code': ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  manual: ['low', 'medium', 'high', 'xhigh', 'max']
};

/** `high` → `High` for the effort word. */
function effortDisplay(effort: string): string {
  return effort ? effort.charAt(0).toUpperCase() + effort.slice(1) : 'High';
}

/** The concrete model a card's `default` resolves to, so the word reads as the real
 *  model (e.g. "Opus 4.8") rather than the bare sentinel "default". */
function resolvedModelLabel(agent: AgentKind, defaultModel: string): string {
  if (agent === 'claude-code') {
    const configured = (defaultModel ?? '').trim();
    if (configured && configured.toLowerCase() !== 'default') return configured;
    return CHAT_MODEL_PRESETS['claude-code'][0] ?? 'Opus 4.8';
  }
  return (CHAT_MODEL_PRESETS[agent] ?? []).find((preset) => preset && preset.toLowerCase() !== 'default') ?? 'default';
}

/**
 * A rendered timeline entry, keyed by the bridge's stable entry id so streamed
 * deltas and the later tool-result / completion merge into the same DOM. Optional
 * fields carry the per-kind pieces we update in place (tool summary target, tool
 * output pre, streamed assistant text buffer, thinking label).
 */
interface EntryRecord {
  root: HTMLElement;
  body: HTMLElement;
  kind: TimelineEntry['kind'];
  verbEl?: HTMLElement;
  targetEl?: HTMLElement;
  inputEl?: HTMLElement;
  outputEl?: HTMLElement;
  streamed?: string;
}

interface SessionBinding {
  sessionId: string;
  hasHistory: boolean;
  created: boolean;
}

/** Snapshot a follow-up at Send time so later context edits cannot change it. */
interface PreparedTurn {
  text: string;
  prompt: string;
  effort: string;
}

/**
 * The Cursor-style copilot: a chat panel that drives the user's installed,
 * authenticated agent CLI (no API key) — `claude` via its stream-json protocol or
 * `codex` via its App Server JSON-RPC — bound to a card's resumable session. Both
 * providers normalize into one timeline through the shared `AgentBridge` surface.
 * Ported interaction model from the like_keras Agent Console.
 */
export class VibeKanbanAgentView extends ItemView {
  private issuePath = '';
  private issue: IssueData | null = null;
  /** The selected tab. A card may have many durable agent sessions. */
  private activeSessionId = '';
  private bridge: AgentBridge | null = null;
  private running = false;
  private primed = false;
  private effort = 'high';
  private timelineEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private sendButton!: HTMLButtonElement;
  private statusEl!: HTMLElement;
  private entries = new Map<string, EntryRecord>();
  private rawSummaryEl: HTMLElement | null = null;
  private rawBodyEl: HTMLElement | null = null;
  private rawCount = 0;
  private rawUnknown = 0;
  /** A detached turn survives this view (and Obsidian) closing; this is its lease. */
  private backgroundRun: BackgroundRunState | null = null;
  private backgroundPoll: number | null = null;
  private renderedTranscriptUpdated = -1;
  private seenBackgroundNative = new Set<number>();
  /** Foreground (supervised/Codex) turns cannot outlive this view. Detached Claude
   * turns instead write to the worker-owned durable queue. */
  private queuedForegroundFollowUps: PreparedTurn[] = [];
  private drainingQueuedFollowUps = false;

  // — Context ergonomics (Cursor / obsidian-copilot). `contextPaths` are notes the
  //   user pinned as context (shown as removable chips); `announcedContext` tracks
  //   which have already been handed to the agent, so a pinned note is described
  //   once, not re-sent every turn. `suggest` is the in-composer `[[`/`@` picker. —
  private contextPaths: string[] = [];
  private announcedContext = new Set<string>();
  private chipsEl: HTMLElement | null = null;
  private suggest: MentionSuggest | null = null;
  private mentionCache: MentionItem[] | null = null;

  // — "New session" composer state (the project-gated start screen). The console's
  //   no-card state is a "What would you like to work on?" composer; a session may
  //   not start without a project, and creating one mints its Kanban card. —
  private contextPath = '';
  private composeInit = false;
  private composeProject: ProjectRef | null = null;
  private composeAgent: AgentKind = 'claude-code';
  private composeModel = 'default';
  private composeEffort: Effort = 'high';
  private composeTaskEl: HTMLTextAreaElement | null = null;
  private composeWorkspaceEl: HTMLInputElement | null = null;
  private composeCreateBtn: HTMLButtonElement | null = null;
  private composeCrumbEl: HTMLElement | null = null;
  private composeHintEl: HTMLElement | null = null;

  constructor(leaf: WorkspaceLeaf, private readonly plugin: ObsidianVibeKanbanPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return VIBE_KANBAN_AGENT_VIEW_TYPE;
  }
  getDisplayText(): string {
    return this.issue ? `Agent · ${this.issue.id}` : 'Agent';
  }
  getIcon(): string {
    return 'bot';
  }

  async onOpen(): Promise<void> {
    this.contentEl.addClass('ovk-agent');
    await this.render();
  }

  async onClose(): Promise<void> {
    this.stopBackgroundPoll();
    // Only an explicitly supervised foreground bridge is owned by this view. A
    // bypass turn runs in the detached worker, so closing/restarting Obsidian must
    // never mark it stopped or kill it.
    if (this.running && this.bridge && this.plugin.transcripts.current()) this.plugin.transcripts.record({ type: 'phase', phase: 'stopped' });
    await this.plugin.transcripts.close();
    this.suggest?.destroy();
    this.suggest = null;
    this.bridge?.close();
    this.bridge = null;
    this.contentEl.empty();
  }

  async setState(state: unknown): Promise<void> {
    const candidate = state as { path?: string; contextPath?: string; session?: string } | null;
    if (candidate && typeof candidate.contextPath === 'string') this.contextPath = candidate.contextPath;
    const pathChanged = !!candidate && typeof candidate.path === 'string' && candidate.path !== this.issuePath;
    const sessionChanged = !!candidate && typeof candidate.session === 'string' && candidate.session !== this.activeSessionId;
    if (pathChanged || sessionChanged) {
      await this.unbindSession();
    }
    if (candidate && typeof candidate.path === 'string') this.issuePath = candidate.path;
    if (candidate && typeof candidate.session === 'string') this.activeSessionId = candidate.session;
    await this.render();
  }

  /** Tear down only this view's connection before binding another card. */
  private async unbindSession(): Promise<void> {
    this.stopBackgroundPoll();
    if (this.running && this.bridge && this.plugin.transcripts.current()) {
      this.plugin.transcripts.record({ type: 'system', text: 'Session interrupted — switched away. Resume to continue.', level: 'system' });
      this.plugin.transcripts.record({ type: 'phase', phase: 'stopped' });
    }
    await this.plugin.transcripts.close();
    this.bridge?.close();
    this.bridge = null;
    this.backgroundRun = null;
    this.renderedTranscriptUpdated = -1;
    this.primed = false;
    this.running = false;
    this.queuedForegroundFollowUps = [];
    this.drainingQueuedFollowUps = false;
    this.entries.clear();
    this.resetContext();
  }

  /** Different card → a different task: drop the pinned/announced context. */
  private resetContext(): void {
    this.contextPaths = [];
    this.announcedContext.clear();
  }

  getState(): Record<string, unknown> {
    return { path: this.issuePath, contextPath: this.contextPath, session: this.activeSessionId };
  }

  /**
   * Enter the "New session" composer (no bound card). Called by the ribbon/command
   * entry points with the note that was active, so a session opened from inside a
   * project folder auto-assigns that project.
   */
  async showComposer(contextPath?: string): Promise<void> {
    if (typeof contextPath === 'string') this.contextPath = contextPath;
    if (this.issuePath) {
      await this.unbindSession();
      this.issuePath = '';
      this.issue = null;
      this.activeSessionId = '';
    }
    this.composeProject = null; // re-detect from the active note on render
    await this.render();
  }

  async showIssue(file: TFile): Promise<void> {
    if (file.path !== this.issuePath) {
      await this.unbindSession();
      this.activeSessionId = '';
    }
    this.issuePath = file.path;
    await this.render();
  }

  /**
   * Auto-start a brand-new session using the card note as the prompt — the card's
   * "Start session" path, where the whole note is the context and there is no chat
   * box to type into. A card that already has a resumable session is left for the
   * user to continue (no auto-send), so "Resume" never re-fires the brief.
   */
  async kickoff(): Promise<void> {
    if (!this.issue || this.running || this.primed) return;
    if (this.activeSession()?.started) return; // resume path — don't auto-send
    const file = this.plugin.app.vault.getAbstractFileByPath(this.issuePath);
    const body = file instanceof TFile ? stripFrontmatter(await this.plugin.app.vault.cachedRead(file)) : '';
    // buildIssuePrompt (card contract) is prepended by onSend on the first turn.
    this.inputEl.value = body || this.issue.description || this.issue.excerpt || 'Begin working on this card.';
    await this.onSend();
  }

  /**
   * `processFrontMatter` updates the editor immediately but metadata-cache can lag
   * one frame.  A just-created tab is already present in our local card model, so
   * prefer that richer model while it catches up instead of briefly erasing it.
   */
  private async render(preferLocal = false): Promise<void> {
    const root = this.contentEl;
    this.suggest?.destroy();
    this.suggest = null;
    this.mentionCache = null;
    this.chipsEl = null;
    root.empty();
    this.entries.clear();
    this.seenBackgroundNative.clear();
    const file = this.issuePath ? this.plugin.app.vault.getAbstractFileByPath(this.issuePath) : null;
    if (!(file instanceof TFile)) {
      await this.renderNewSession(root);
      return;
    }
    const loadedIssue = await this.plugin.store.toIssue(file);
    const localIssue = this.issue?.path === file.path ? this.issue : null;
    const localSessionStateIsNewer = Boolean(localIssue && (
      localIssue.sessions.length > loadedIssue.sessions.length ||
      localIssue.sessions.some((session) => {
        const cached = loadedIssue.sessions.find((candidate) => candidate.id === session.id);
        return !cached || session.updated > cached.updated;
      })
    ));
    this.issue = preferLocal && localIssue && localSessionStateIsNewer
      ? localIssue
      : loadedIssue;
    if (!this.activeSessionId || !this.issue.sessions.some((session) => session.id === this.activeSessionId)) {
      this.activeSessionId = this.issue.session && this.issue.sessions.some((session) => session.id === this.issue!.session)
        ? this.issue.session
        : visibleAgentSessions(this.issue.sessions)[0]?.id ?? '';
    }
    const active = this.activeSession();
    const activeEffort = active?.effort ?? this.issue.effort;
    this.effort = activeEffort === 'max'
      ? 'xhigh'
      : (EFFORTS.includes(activeEffort as (typeof EFFORTS)[number]) ? activeEffort : 'high');

    // No top header (OVK-36): the card id/title/provider chrome that used to sit
    // above the tabs is gone — the tabs now sit right against the pane top bar, and
    // all run configuration lives in the composer's bottom bar (Cursor layout).
    this.renderSessionTabs(root, this.issue);
    this.timelineEl = root.createDiv({ cls: 'ovk-agent-timeline' });
    if (!active || !active.started) {
      this.timelineEl.addClass('is-fresh');
      this.renderFreshSession(active);
      this.renderComposer(root, true);
    } else {
      this.renderRawDrawer(root);
      this.renderComposer(root);
      await this.replayTranscript();
    }
    const activeAgent = active?.agent ?? this.issue.agent;
    if (activeAgent !== 'claude-code') {
      this.systemLine(`This build's live copilot supports Claude Code; ${activeAgent} session resume is available from the AI panel.`);
    }
  }

  /**
   * Re-render the card's saved transcript so its full history is visible the moment
   * you return to it — the durable fix for "I went back to the card and can't see
   * anything." Reads the live-recorded model (transcript-store.ts) and replays each
   * item through the same render path, so it looks exactly like the live stream.
   */
  private async replayTranscript(): Promise<void> {
    if (!this.issue) return;
    const session = this.activeSessionId;
    if (!isSessionId(session)) return;
    const model = await this.plugin.transcripts.open(session, this.issuePath);
    this.renderSavedTranscript(model);

    // A restarted app has no in-memory bridge. Discover the detached worker from
    // its run file, reconnect to its transcript, and keep repainting snapshots
    // until the worker records its terminal phase.
    this.backgroundRun = await this.plugin.getBackgroundRun(session);
    this.replayBackgroundNative(this.backgroundRun);
    if (isBackgroundRunActive(this.backgroundRun)) {
      this.setRunning(true);
      this.statusEl.setText('running in background…');
      this.startBackgroundPoll(session);
    }
  }

  /** Render a complete persisted snapshot; used both on first open and polling. */
  private renderSavedTranscript(model: TranscriptModel): void {
    this.renderedTranscriptUpdated = model.updated;
    this.timelineEl.empty();
    this.entries.clear();
    if (!model.items.length) return;
    // History exists → the card contract was already sent; don't re-prime it.
    this.primed = true;
    this.timelineEl.createDiv({ cls: 'ovk-agent-divider', text: 'Saved transcript' });
    for (const item of model.items) {
      if (item.kind === 'user') this.appendUserBubble(item.text);
      else if (item.kind === 'system') this.systemLine(item.text, item.level);
      else this.renderEntry('merge', item.entry);
    }
    if (model.phase === 'error') this.statusEl.setText('error');
    else if (model.phase === 'stopped') this.statusEl.setText('stopped');
  }

  private startBackgroundPoll(session: string): void {
    this.stopBackgroundPoll();
    const refresh = (): void => { void this.refreshBackgroundRun(session); };
    this.backgroundPoll = window.setInterval(refresh, 500);
    refresh();
  }

  private stopBackgroundPoll(): void {
    if (this.backgroundPoll !== null) window.clearInterval(this.backgroundPoll);
    this.backgroundPoll = null;
  }

  private async refreshBackgroundRun(session: string): Promise<void> {
    if (!this.issue || this.activeSessionId !== session) return;
    const [run, model] = await Promise.all([
      this.plugin.getBackgroundRun(session),
      this.plugin.transcripts.refresh(session, this.issuePath)
    ]);
    this.backgroundRun = run;
    this.replayBackgroundNative(run);
    if (model && model.updated !== this.renderedTranscriptUpdated) this.renderSavedTranscript(model);
    if (isBackgroundRunActive(run)) {
      this.setRunning(true);
      this.statusEl.setText('running in background…');
      return;
    }
    this.stopBackgroundPoll();
    if (run && !isBackgroundRunActive(run)) {
      const file = this.plugin.app.vault.getAbstractFileByPath(this.issuePath);
      if (file instanceof TFile && run.phase !== 'starting') {
        // Persist the old turn's terminal state before the queued follow-up marks
        // this same session running again. Reversing this order races the YAML
        // record back to `stopped` while the new worker is already live.
        await this.plugin.reconcileAgentSession(file, session, run.phase);
      }
    }
    if (!this.bridge) {
      this.setRunning(false);
      if (model?.phase === 'error' || run?.phase === 'error') this.statusEl.setText('error');
      else if (model?.phase === 'stopped' || run?.phase === 'stopped') this.statusEl.setText('stopped');
      await this.dispatchQueuedFollowUps();
    }
  }

  /** Restore the raw-event/self-heal seam when a worker outlives the panel. */
  private replayBackgroundNative(run: BackgroundRunState | null): void {
    for (const native of run?.nativeEvents ?? []) {
      if (this.seenBackgroundNative.has(native.sequence)) continue;
      this.seenBackgroundNative.add(native.sequence);
      this.onNative(native.sample ?? { type: native.type }, native.known);
    }
  }

  private activeSession(): AgentSessionRecord | null {
    return this.issue?.sessions.find((session) => session.id === this.activeSessionId) ?? null;
  }

  /** The Cursor-shaped tabs belong to the active card, not to a global chat silo. */
  private renderSessionTabs(root: HTMLElement, issue: IssueData): void {
    const bar = root.createDiv({ cls: 'ovk-agent-tabs' });
    const list = bar.createDiv({ cls: 'ovk-agent-tab-list', attr: { role: 'tablist', 'aria-label': 'Agent sessions for this card' } });
    const sessions = visibleAgentSessions(issue.sessions);
    if (!sessions.length) {
      const placeholder = list.createEl('button', { cls: 'ovk-agent-tab is-active', text: 'New agent', attr: { type: 'button', role: 'tab', 'aria-selected': 'true' } });
      setIcon(placeholder.createSpan({ cls: 'ovk-agent-tab-icon' }), 'message-square');
      placeholder.onclick = () => void this.createNewAgent();
    }
    for (const session of sessions) {
      const selected = session.id === this.activeSessionId;
      const tab = list.createEl('button', {
        cls: `ovk-agent-tab${selected ? ' is-active' : ''}`,
        attr: { type: 'button', role: 'tab', 'aria-selected': String(selected), title: `${session.title} · ${session.phase}` }
      });
      setIcon(tab.createSpan({ cls: 'ovk-agent-tab-icon' }), session.phase === 'running' ? 'loader-circle' : 'message-square');
      tab.createSpan({ cls: 'ovk-agent-tab-name', text: session.title });
      if (session.phase === 'running') tab.createSpan({ cls: 'ovk-agent-tab-live', attr: { 'aria-label': 'Running' } });
      tab.onclick = () => void this.switchAgentSession(session.id);
    }

    const controls = bar.createDiv({ cls: 'ovk-agent-tab-controls' });
    const newAgent = controls.createEl('button', { cls: 'ovk-agent-tab-action', attr: { type: 'button', title: 'New agent session' } });
    setIcon(newAgent, 'plus');
    newAgent.onclick = () => void this.createNewAgent();
    const history = controls.createEl('button', { cls: 'ovk-agent-tab-action', attr: { type: 'button', title: 'Session history' } });
    setIcon(history, 'history');
    history.onclick = (event) => this.openSessionHistory(event, issue);
  }

  private openSessionHistory(event: MouseEvent, issue: IssueData): void {
    const menu = new Menu();
    if (!issue.sessions.length) {
      menu.addItem((item) => item.setTitle('No sessions for this card yet').setDisabled(true));
    }
    for (const session of issue.sessions) {
      const suffix = session.archived ? ' · archived' : session.phase === 'running' ? ' · running' : '';
      menu.addItem((item) => item
        .setTitle(`${session.title}${suffix}`)
        .setIcon(session.archived ? 'archive' : 'message-square')
        .setChecked(session.id === this.activeSessionId)
        .onClick(() => void this.switchAgentSession(session.id)));
    }
    menu.showAtMouseEvent(event);
  }

  private async switchAgentSession(sessionId: string): Promise<void> {
    if (!this.issue || sessionId === this.activeSessionId) return;
    if (!this.issue.sessions.some((session) => session.id === sessionId)) return;
    await this.unbindSession();
    this.activeSessionId = sessionId;
    await this.persistSessionSelection(sessionId);
    await this.render(true);
  }

  /** Add a tab without starting a process. The first message is the first turn. */
  private async createNewAgent(): Promise<void> {
    if (!this.issue) return;
    await this.unbindSession();
    const record = await this.createAgentSession();
    if (!record) return;
    this.activeSessionId = record.id;
    await this.render(true);
    this.inputEl?.focus();
  }

  private async createAgentSession(): Promise<AgentSessionRecord | null> {
    const issue = this.issue;
    const file = issue && this.plugin.app.vault.getAbstractFileByPath(this.issuePath);
    if (!issue || !(file instanceof TFile)) return null;
    const record = newAgentSession({
      id: newSessionId(),
      agent: issue.agent,
      model: issue.model,
      effort: issue.effort,
      now: new Date().toISOString(),
      // A blank tab needs an identity before its first message. The first prompt
      // replaces this draft label with a concise task title.
      title: `New agent ${issue.sessions.length + 1}`
    });
    const sessions = [...issue.sessions, record];
    await this.persistSessionRecords(sessions, record.id);
    return record;
  }

  private async persistSessionSelection(sessionId: string): Promise<void> {
    if (!this.issue) return;
    await this.persistSessionRecords(this.issue.sessions, sessionId);
  }

  private async persistSessionRecords(sessions: AgentSessionRecord[], selected: string): Promise<void> {
    const file = this.plugin.app.vault.getAbstractFileByPath(this.issuePath);
    const selectedSession = sessions.find((session) => session.id === selected);
    if (!(file instanceof TFile) || !this.issue) return;
    await this.plugin.store.update(file, {
      sessions,
      session: selected,
      ...(selectedSession ? {
        agent: selectedSession.agent,
        model: selectedSession.model,
        effort: selectedSession.effort
      } : {})
    });
    this.issue = {
      ...this.issue,
      sessions,
      session: selected,
      ...(selectedSession ? {
        agent: selectedSession.agent,
        model: selectedSession.model,
        effort: selectedSession.effort
      } : {})
    };
  }

  private async patchActiveSession(patch: Partial<Omit<AgentSessionRecord, 'id'>>): Promise<void> {
    const active = this.activeSession();
    if (!active) return;
    const sessions = replaceAgentSession(this.issue?.sessions ?? [], active.id, { ...patch, updated: new Date().toISOString() });
    await this.persistSessionRecords(sessions, active.id);
  }

  private async updateSessionConfig(patch: Partial<Pick<AgentSessionRecord, 'agent' | 'model' | 'effort'>>): Promise<void> {
    const active = this.activeSession();
    const file = this.plugin.app.vault.getAbstractFileByPath(this.issuePath);
    if (!(file instanceof TFile) || !this.issue) return;
    if (active) {
      await this.patchActiveSession(patch);
    } else {
      await this.plugin.store.update(file, patch);
      this.issue = { ...this.issue, ...patch };
    }
    await this.render(true);
  }

  private renderFreshSession(active: AgentSessionRecord | null): void {
    const empty = this.timelineEl.createDiv({ cls: 'ovk-agent-fresh' });
    setIcon(empty.createDiv({ cls: 'ovk-agent-fresh-icon' }), 'message-square');
    empty.createDiv({ cls: 'ovk-agent-fresh-title', text: active ? 'New agent session' : 'No agent sessions yet' });
    empty.createDiv({
      cls: 'ovk-agent-fresh-copy',
      text: active
        ? 'Describe the first turn below. This conversation stays attached to the current Kanban card.'
        : 'Create an agent conversation for this card. The card note is included as its context.'
    });
  }

  /**
   * The run-configuration bar (OVK-36): the same minimal clickable-word design
   * language as the card's session launcher — `Claude · Opus 4.8 · High` — so the
   * two surfaces read identically. It lives at the bottom of the composer, not in a
   * top header, and each word opens a native menu that patches the active session.
   */
  private renderConfigWords(parent: HTMLElement): void {
    const words = parent.createDiv({ cls: 'ovk-launch-words ovk-agent-words' });
    const active = this.activeSession();
    const agent = (active?.agent ?? this.issue?.agent ?? 'claude-code') as AgentKind;
    const model = active?.model ?? this.issue?.model ?? 'default';
    const effort = (active?.effort ?? this.issue?.effort ?? 'high') as Effort;
    const defaultModel = this.plugin.settings.defaultModel;

    const provider = this.configWord(words, PROVIDER_LABELS[agent] ?? 'Manual', 'Agent — click to switch');
    provider.onclick = (event) => {
      const menu = new Menu();
      for (const [value, label] of PROVIDER_OPTIONS) {
        menu.addItem((item) => item.setTitle(label).setChecked(value === agent)
          .onClick(() => void this.updateSessionConfig({ agent: value })));
      }
      menu.showAtMouseEvent(event);
    };

    if (agent === 'manual') return;

    const isDefault = !model || model.trim().toLowerCase() === 'default';
    const resolved = resolvedModelLabel(agent, defaultModel);
    const modelWord = this.configWord(words, isDefault ? resolved : model, 'Model — click to switch');
    modelWord.onclick = (event) => {
      const menu = new Menu();
      menu.addItem((item) => item.setTitle(`${resolved} · Default`).setChecked(isDefault)
        .onClick(() => void this.updateSessionConfig({ model: 'default' })));
      const presets = [...(CHAT_MODEL_PRESETS[agent] ?? [])];
      if (!isDefault && !presets.includes(model)) presets.unshift(model);
      for (const preset of presets) {
        menu.addItem((item) => item.setTitle(preset).setChecked(!isDefault && preset === model)
          .onClick(() => void this.updateSessionConfig({ model: preset })));
      }
      menu.showAtMouseEvent(event);
    };

    const scale = CHAT_EFFORT_SCALES[agent] ?? CHAT_EFFORT_SCALES['claude-code'];
    const effortWord = this.configWord(words, effortDisplay(effort), 'Effort — click to switch');
    effortWord.onclick = (event) => {
      const menu = new Menu();
      for (const level of scale) {
        menu.addItem((item) => item.setTitle(effortDisplay(level)).setChecked(level === effort)
          .onClick(() => {
            this.effort = level === 'max' ? 'xhigh' : level;
            void this.updateSessionConfig({ effort: level });
          }));
      }
      menu.showAtMouseEvent(event);
    };
  }

  /** One bare clickable word in the config bar, styled like the launcher's words. */
  private configWord(parent: HTMLElement, text: string, title: string): HTMLButtonElement {
    const word = parent.createEl('button', { cls: 'ovk-launch-word', attr: { type: 'button', title } });
    word.createSpan({ cls: 'ovk-launch-word-text', text });
    return word;
  }

  private renderComposer(root: HTMLElement, fresh = false): void {
    const composer = root.createDiv({ cls: `ovk-agent-composer${fresh ? ' is-fresh' : ''}` });

    // Context toolbar (Cursor / obsidian-copilot): removable note chips + the two
    // low-friction "add context" doors — a fuzzy picker and the current note.
    const bar = composer.createDiv({ cls: 'ovk-ctx-bar' });
    this.chipsEl = bar.createDiv({ cls: 'ovk-ctx-chips' });
    const tools = bar.createDiv({ cls: 'ovk-ctx-tools' });
    const addBtn = tools.createEl('button', { cls: 'ovk-ctx-btn', attr: { type: 'button', title: 'Add a note as context ( or type [[ / @ )' } });
    setIcon(addBtn.createSpan({ cls: 'ovk-ctx-btn-icon' }), 'plus');
    addBtn.createSpan({ text: 'Add context' });
    addBtn.onclick = () => this.openContextPicker();
    const curBtn = tools.createEl('button', { cls: 'ovk-ctx-btn', attr: { type: 'button', title: 'Add the note open in the main pane' } });
    setIcon(curBtn.createSpan({ cls: 'ovk-ctx-btn-icon' }), 'file-text');
    curBtn.createSpan({ text: 'Current note' });
    curBtn.onclick = () => this.addCurrentNoteToContext();

    this.inputEl = composer.createEl('textarea', {
      cls: 'ovk-agent-input',
      attr: { rows: '3', placeholder: fresh ? 'Describe the work for this agent…  ([[ or @ to add a note)' : 'Message the agent…  ([[ or @ to add a note · Enter to send, Shift+Enter for newline)' }
    });
    this.inputEl.onkeydown = (event) => {
      // Let the mention picker consume navigation keys first, so Enter picks a
      // note instead of sending while the popup is open.
      if (this.suggest?.handleKey(event)) return;
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void this.onSend();
      }
    };
    // Cursor's useful little distinction: with an empty composer, the primary
    // affordance is Interrupt; once there is a draft, it becomes Send again.
    this.inputEl.oninput = () => this.updateComposerAction();
    // Bolt the `[[` / `@` note picker onto the composer; a pick also pins the note.
    this.suggest = new MentionSuggest(
      this.inputEl,
      composer,
      () => this.getMentionCandidates(),
      (item) => this.attachContext(item.path)
    );

    // The "configuration information down below" bar (OVK-36): run config as the
    // launcher's minimal words on the left, run status + primary action on the right.
    const row = composer.createDiv({ cls: 'ovk-agent-composer-row' });
    this.renderConfigWords(row);
    const actions = row.createDiv({ cls: 'ovk-agent-composer-actions' });
    this.statusEl = actions.createSpan({ cls: 'ovk-agent-status', text: 'idle' });
    this.sendButton = actions.createEl('button', { cls: 'ovk-agent-send', text: fresh ? 'Start agent' : 'Send' });
    this.sendButton.type = 'button';
    this.sendButton.onclick = () => void this.onSend();

    this.renderChips();
    this.setRunning(this.running);
  }

  /** Vault notes for the mention picker, recency-first. Built once per render. */
  private getMentionCandidates(): MentionItem[] {
    if (!this.mentionCache) {
      this.mentionCache = this.plugin.app.vault.getMarkdownFiles()
        .sort((a, b) => b.stat.mtime - a.stat.mtime)
        .map((file) => ({ basename: file.basename, path: file.path }));
    }
    return this.mentionCache;
  }

  /** Pin a note as context (deduped), refreshing the chip row. */
  private attachContext(path: string): void {
    if (!path || this.contextPaths.includes(path)) return;
    this.contextPaths.push(path);
    this.renderChips();
  }

  /** Command / button entry point: add the note open in the main pane. */
  addCurrentNoteToContext(): void {
    const file = this.plugin.app.workspace.getActiveFile();
    if (!(file instanceof TFile)) {
      new Notice('No active note to add as context.');
      return;
    }
    if (this.contextPaths.includes(file.path)) {
      new Notice(`${file.basename} is already in context.`);
      return;
    }
    this.attachContext(file.path);
    new Notice(`Added ${file.basename} to agent context.`);
  }

  /** The "+ Add context" door: a native fuzzy picker over vault notes. */
  private openContextPicker(): void {
    new ContextPickerModal(this.plugin.app, (file) => this.attachContext(file.path)).open();
  }

  /** Render the pinned-context chip row; a check icon marks already-sent notes. */
  private renderChips(): void {
    const el = this.chipsEl;
    if (!el) return;
    el.empty();
    el.toggleClass('is-empty', this.contextPaths.length === 0);
    for (const path of this.contextPaths) {
      const file = this.plugin.app.vault.getAbstractFileByPath(path);
      const name = file instanceof TFile ? file.basename : path;
      const sent = this.announcedContext.has(path);
      const chip = el.createSpan({ cls: `ovk-ctx-chip${sent ? ' is-sent' : ''}`, attr: { title: sent ? `${path} · sent to the agent` : path } });
      setIcon(chip.createSpan({ cls: 'ovk-ctx-chip-icon' }), sent ? 'check' : 'file-text');
      chip.createSpan({ cls: 'ovk-ctx-chip-name', text: name });
      const remove = chip.createSpan({ cls: 'ovk-ctx-chip-x', attr: { 'aria-label': 'Remove from context' } });
      setIcon(remove, 'x');
      remove.onclick = () => {
        this.contextPaths = this.contextPaths.filter((candidate) => candidate !== path);
        this.renderChips();
      };
    }
  }

  /**
   * The project-gated "What would you like to work on?" composer — the console's
   * no-card state, modelled on Vibe Kanban's Create-Workspace screen. The load-
   * bearing rule: a session may not start without a project. If the active note
   * lives inside a project folder that project is auto-assigned; otherwise you
   * pick one. Create mints the session's Kanban card in that project's folder and
   * hands off to the bound chat.
   */
  private async renderNewSession(root: HTMLElement): Promise<void> {
    if (!this.composeInit) {
      this.composeAgent = this.plugin.settings.defaultAgent;
      this.composeModel = this.plugin.settings.defaultModel;
      this.composeEffort = this.plugin.settings.defaultEffort;
      this.composeInit = true;
    }
    const projects = this.plugin.listProjects();
    if (!this.composeProject) {
      const contextPath = this.contextPath || this.plugin.app.workspace.getActiveFile()?.path || '';
      this.composeProject = detectProjectForPath(contextPath, projects);
    }

    const view = root.createDiv({ cls: 'ovk-new' });
    this.composeCrumbEl = view.createDiv({ cls: 'ovk-new-crumb' });
    this.composeCrumbEl.createSpan({ cls: 'ovk-new-crumb-project', text: this.composeProject?.name ?? 'Select a project' });
    this.composeCrumbEl.createSpan({ cls: 'ovk-new-crumb-sep', text: '/' });
    this.composeCrumbEl.createSpan({ cls: 'ovk-new-crumb-tail', text: 'New session' });

    view.createEl('h2', { cls: 'ovk-new-title', text: 'What would you like to work on?' });

    const box = view.createDiv({ cls: 'ovk-new-box' });

    // agent selector, top-left, like Vibe's composer
    const agentRow = box.createDiv({ cls: 'ovk-new-agentrow' });
    setIcon(agentRow.createSpan({ cls: 'ovk-new-agent-icon' }), 'bot');
    const agentSelect = agentRow.createEl('select', { cls: 'ovk-new-agent' });
    for (const [value, label] of [['claude-code', 'Claude Code'], ['codex', 'Codex'], ['manual', 'Manual']] as const) {
      agentSelect.createEl('option', { value, text: label });
    }
    agentSelect.value = this.composeAgent;
    // Changing the provider re-clamps the effort into that provider's scale and
    // rebuilds the slider, so the composer never holds a level the CLI would reject.
    agentSelect.onchange = () => {
      this.composeAgent = agentSelect.value as AgentKind;
      applyEffortScale();
    };

    // the task itself — first line becomes the card title, the rest its brief
    this.composeTaskEl = box.createEl('textarea', {
      cls: 'ovk-new-task',
      attr: { rows: '3', placeholder: 'Describe the task — a Kanban card is created for it…  ([[ or @ to link a note)' }
    });
    // Let the mention picker eat navigation keys before they reach the textarea.
    this.composeTaskEl.onkeydown = (event) => { this.suggest?.handleKey(event); };

    const actions = box.createDiv({ cls: 'ovk-new-actions' });

    const model = actions.createEl('input', { cls: 'ovk-new-model', attr: { type: 'text', placeholder: 'model', title: 'Model label recorded on the card' } });
    model.value = this.composeModel;
    model.oninput = () => { this.composeModel = model.value; };

    // effort as a slider (Zach: "a natural way to think about effort"). The scale is
    // the current provider's — so a remembered `xhigh`/`ultra` default is a real stop,
    // not snapped down to a fixed 4-step range.
    const effortWrap = actions.createDiv({ cls: 'ovk-new-effort', attr: { title: 'Effort' } });
    setIcon(effortWrap.createSpan({ cls: 'ovk-new-effort-icon' }), 'gauge');
    const slider = effortWrap.createEl('input', { cls: 'ovk-new-effort-slider', attr: { type: 'range', min: '0', step: '1' } });
    const effortLabel = effortWrap.createSpan({ cls: 'ovk-new-effort-label' });
    const applyEffortScale = (): void => {
      const scale = CHAT_EFFORT_SCALES[this.composeAgent] ?? CHAT_EFFORT_SCALES['claude-code'];
      // Keep the current effort if the new scale supports it; otherwise clamp to the
      // nearest valid level (its old index, capped at the scale's top).
      let idx = scale.indexOf(this.composeEffort);
      if (idx < 0) idx = Math.min(EFFORT_SCALE.indexOf(this.composeEffort) < 0 ? 2 : EFFORT_SCALE.indexOf(this.composeEffort), scale.length - 1);
      this.composeEffort = scale[idx];
      slider.max = String(scale.length - 1);
      slider.value = String(idx);
      effortLabel.setText(effortDisplay(this.composeEffort));
    };
    slider.oninput = () => {
      const scale = CHAT_EFFORT_SCALES[this.composeAgent] ?? CHAT_EFFORT_SCALES['claude-code'];
      this.composeEffort = scale[Number(slider.value)] ?? 'high';
      effortLabel.setText(effortDisplay(this.composeEffort));
    };
    applyEffortScale();

    // repo / working directory (the second "thing to set"), remembers the last one
    const repo = actions.createEl('input', { cls: 'ovk-new-repo', attr: { type: 'text', placeholder: 'repo · working dir', list: 'ovk-ws-list', title: 'Working directory (optional)' } });
    repo.value = this.plugin.settings.defaultWorkspace;
    this.composeWorkspaceEl = repo;
    const datalist = actions.createEl('datalist', { attr: { id: 'ovk-ws-list' } });
    for (const ws of new Set([...this.plugin.settings.knownWorkspaces, this.plugin.settings.defaultWorkspace].filter(Boolean))) {
      datalist.createEl('option', { attr: { value: ws } });
    }

    // the project chip — REQUIRED. Auto-selected from the active note when possible.
    const projectSelect = actions.createEl('select', { cls: 'ovk-new-project', attr: { title: 'Every session needs a project' } });
    projectSelect.createEl('option', { value: '', text: projects.length ? 'Select project…' : 'No projects found' });
    for (const project of projects) projectSelect.createEl('option', { value: project.folder, text: project.name });
    projectSelect.value = this.composeProject?.folder ?? '';
    projectSelect.onchange = () => {
      this.composeProject = projects.find((project) => project.folder === projectSelect.value) ?? null;
      this.updateComposeGate();
    };

    this.composeCreateBtn = actions.createEl('button', { cls: 'ovk-new-create', text: 'Create', attr: { type: 'button' } });
    this.composeCreateBtn.onclick = () => void this.onCreateSession();

    this.composeHintEl = view.createDiv({ cls: 'ovk-new-hint', text: 'Pick a project to start — every AI session belongs to one and gets a Kanban card.' });

    // `[[` / `@` note picker on the task box too — the insert alone links the note;
    // onCreateSession then records those wikilinks as the card's contexts.
    this.suggest = new MentionSuggest(this.composeTaskEl, box, () => this.getMentionCandidates(), () => undefined);

    this.updateComposeGate();
    await this.renderRecent(view);
  }

  /** Reflect the project gate: Create is disabled until a project is chosen. */
  private updateComposeGate(): void {
    const ready = !!this.composeProject;
    if (this.composeCreateBtn) this.composeCreateBtn.disabled = !ready;
    if (this.composeCrumbEl) {
      const label = this.composeCrumbEl.querySelector('.ovk-new-crumb-project');
      if (label) label.setText(this.composeProject?.name ?? 'Select a project');
    }
    this.composeHintEl?.toggleClass('is-hidden', ready);
  }

  /** Mint the session's card in its project folder, then bind + start the chat. */
  private async onCreateSession(): Promise<void> {
    const project = this.composeProject;
    if (!project) {
      new Notice('Every AI session needs a project — pick one to start.');
      return;
    }
    const task = (this.composeTaskEl?.value ?? '').trim();
    const title = (task.split('\n')[0] ?? '').trim().slice(0, 120) || `${project.name} session`;
    const workspace = (this.composeWorkspaceEl?.value ?? '').trim();
    const link = projectContextLink(project);
    // Notes the user linked in the task (via the `[[` picker) become card contexts,
    // so the card is actually connected to them and board scoping sees them.
    const contexts = [
      ...(link ? [link] : []),
      ...extractWikiLinks(task).map((target) => `[[${target}]]`)
    ].filter((value, index, all) => all.indexOf(value) === index);
    const input: NewIssueInput = {
      title,
      description: task,
      status: 'todo',
      priority: 'none',
      tags: [],
      contexts,
      workspace,
      agent: this.composeAgent,
      model: this.composeModel.trim() || 'default',
      effort: this.composeEffort
    };

    let file: TFile;
    try {
      file = await this.plugin.store.create(input, project.cardFolder);
    } catch (error) {
      new Notice(`Could not create the card: ${error instanceof Error ? error.message : error}`);
      return;
    }

    // Remember the working dir as the default for next time ("take the last one").
    if (workspace && workspace !== this.plugin.settings.defaultWorkspace) {
      this.plugin.settings.defaultWorkspace = workspace;
      if (!this.plugin.settings.knownWorkspaces.includes(workspace)) this.plugin.settings.knownWorkspaces.push(workspace);
      await this.plugin.saveSettings();
    }

    // Same rule for the agent/model/effort just chosen in the composer, so the next
    // "New session" (and every new card) loads pre-set to this last selection.
    await this.plugin.rememberSessionDefaults({
      agent: this.composeAgent,
      model: this.composeModel,
      effort: this.composeEffort
    });

    // The card note is the durable artifact — open it in the main area — then bind
    // this console to it and fire the task as the first message.
    await this.plugin.openIssue(file, 'same');
    await this.showIssue(file);
    if (task) {
      this.inputEl.value = task;
      await this.onSend();
    }
  }

  /** Recent cards, so the panel can also "view previous sessions / recent activity". */
  private async renderRecent(container: HTMLElement): Promise<void> {
    let recent: IssueData[] = [];
    try {
      recent = (await this.plugin.store.all())
        .sort((a, b) => (b.modified || b.created).localeCompare(a.modified || a.created))
        .slice(0, 6);
    } catch {
      return;
    }
    if (!recent.length) return;
    const section = container.createDiv({ cls: 'ovk-new-recent' });
    section.createDiv({ cls: 'ovk-new-recent-label', text: 'Recent sessions' });
    for (const issue of recent) {
      const row = section.createEl('button', { cls: 'ovk-new-recent-row', attr: { type: 'button' } });
      const definition = STATUS_DEFINITIONS.find((status) => status.id === issue.status);
      row.createSpan({ cls: 'ovk-status-dot', attr: { style: `--ovk-status-color: ${definition?.color ?? 'var(--interactive-accent)'}` } });
      row.createSpan({ cls: 'ovk-new-recent-id', text: issue.id });
      row.createSpan({ cls: 'ovk-new-recent-name', text: issue.basename });
      row.onclick = () => {
        const target = this.plugin.app.vault.getAbstractFileByPath(issue.path);
        if (target instanceof TFile) void this.showIssue(target);
      };
    }
  }

  /**
   * A collapsible log of every raw CLI event. If Claude Code ships a protocol
   * change this parser doesn't understand yet, the event still shows here (and
   * the count flags unknown types) — so drift is visible instead of a silently
   * broken UI. This is the resilience seam for the fast-moving CLIs.
   */
  private renderRawDrawer(root: HTMLElement): void {
    this.rawCount = 0;
    this.rawUnknown = 0;
    const details = root.createEl('details', { cls: 'ovk-agent-raw' });
    this.rawSummaryEl = details.createEl('summary', { text: 'Raw provider events 0' });
    this.rawBodyEl = details.createDiv({ cls: 'ovk-agent-raw-body' });
  }

  private onNative(event: Record<string, unknown>, known: boolean): void {
    this.rawCount += 1;
    if (!known) this.rawUnknown += 1;
    if (this.rawSummaryEl) {
      this.rawSummaryEl.setText(`Raw provider events ${this.rawCount}${this.rawUnknown ? ` · ${this.rawUnknown} unknown` : ''}`);
      this.rawSummaryEl.toggleClass('has-unknown', this.rawUnknown > 0);
    }
    // Codex frames key on `method` (JSON-RPC); Claude on `type` (stream-json).
    const label = String(event.type ?? event.method ?? '?');
    if (this.rawBodyEl) {
      const line = this.rawBodyEl.createEl('pre', { cls: `ovk-agent-raw-line${known ? '' : ' is-unknown'}` });
      line.setText(label + '  ' + safeJson(event).slice(0, 2000));
    }
    // Drift detected: an event type the parser doesn't know. Ask the bridge to
    // teach itself (deduped + gated inside selfHeal). Self-heal patches the Claude
    // stream-json parser, so only dispatch it for a Claude Code session.
    if (!known && this.activeSession()?.agent === 'claude-code') {
      void this.plugin.selfHeal(label, event).then((dispatched) => {
        if (dispatched) this.systemLine(`New Claude Code event “${label}” — dispatched a self-heal session to update the bridge.`);
      });
    }
  }

  /** Persist/bind the card's session id before either runner owns a turn. */
  private async ensureSession(): Promise<SessionBinding | null> {
    if (!this.issue) return null;
    let active = this.activeSession();
    let created = false;
    if (!active) {
      active = await this.createAgentSession();
      if (!active) return null;
      this.activeSessionId = active.id;
      created = true;
    }
    // Bind the live transcript to this session so every turn is recorded to the
    // vault as it streams (or is re-read from the detached worker).
    await this.plugin.transcripts.open(active.id, this.issuePath);
    return { sessionId: active.id, hasHistory: active.started, created };
  }

  /**
   * Build the in-process bridge for the active session's provider. Claude Code is
   * only routed here in supervised mode (bypass is worker-owned); Codex runs its
   * whole App Server lifecycle here, honoring the user's bypass/supervised choice.
   */
  private async ensureBridge(binding: SessionBinding): Promise<AgentBridge | null> {
    if (this.bridge) return this.bridge;
    if (!this.issue) return null;
    const spawn = this.nodeSpawn();
    if (!spawn) {
      new Notice('The live agent needs the desktop app (Node child_process is unavailable here).');
      return null;
    }
    const ambientEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    const env = subscriptionEnv(ambientEnv);
    const agent = this.activeSession()?.agent ?? this.issue.agent;
    if (agent === 'codex') {
      const permissionMode: PermissionMode = this.plugin.settings.bypassPermissions ? 'bypass' : 'supervised';
      this.bridge = new CodexBridge({
        spawn,
        cwd: this.issue.workspace,
        sessionId: binding.sessionId,
        hasHistory: binding.hasHistory,
        env,
        permissionMode,
        emit: (event) => this.onBridgeEvent(event)
      });
      return this.bridge;
    }
    this.bridge = new ClaudeBridge({
      spawn,
      cwd: this.issue.workspace,
      sessionId: binding.sessionId,
      hasHistory: binding.hasHistory,
      env,
      permissionMode: 'supervised',
      emit: (event) => this.onBridgeEvent(event)
    });
    return this.bridge;
  }

  private nodeSpawn(): SpawnLike | null {
    const nodeRequire = (window as unknown as { require?: (module: string) => unknown }).require;
    if (!nodeRequire) return null;
    try {
      const cp = nodeRequire('child_process') as { spawn: SpawnLike };
      return cp.spawn;
    } catch {
      return null;
    }
  }

  private async onSend(): Promise<void> {
    const text = this.inputEl.value.trim();
    if (!text) return;
    if (this.running) {
      const queued = await this.queueFollowUp(text);
      if (queued) {
        this.inputEl.value = '';
        this.suggest?.close();
        this.updateComposerAction();
      }
      return;
    }
    await this.dispatchMessage(text);
  }

  /** Send one normal (not-currently-running) turn into the active conversation. */
  private async dispatchMessage(text: string, prepared?: PreparedTurn): Promise<void> {
    const binding = await this.ensureSession();
    if (!binding) return;
    if (binding.created) await this.render(true);
    const active = this.activeSession();
    if (active?.agent === 'manual') {
      new Notice('Manual sessions are tracked here but have no in-panel runner. Use Copy agent prompt from the card.');
      this.systemLine('Manual cards have no CLI runner. Use Copy agent prompt, or switch this session to Claude Code or Codex.', 'error');
      return;
    }
    this.inputEl.value = '';
    this.suggest?.close();

    const turn = prepared ?? this.prepareTurn(text);

    await this.patchActiveSession({
      started: true,
      phase: 'running',
      title: active?.title.startsWith('New agent') ? sessionTitle(text) : active?.title
    });
    // The first prompt is the transition from the top-of-panel new-agent
    // composer to the normal conversation layout. Re-render immediately so the
    // continuation composer lands at the bottom during this very first turn,
    // not only when the panel is reopened or metadata catches up.
    await this.render(true);
    this.appendUserBubble(text);
    this.setRunning(true);
    // Starting (or resuming) a turn is the explicit workflow transition: a card
    // leaves To do/review and becomes In progress before the runner is detached.
    const issueFile = this.plugin.app.vault.getAbstractFileByPath(this.issuePath);
    if (issueFile instanceof TFile) await this.plugin.store.update(issueFile, { status: 'in-progress' });

    // Bypass mode is deliberately worker-owned: no approval needs an open UI, so
    // this detached process can finish the turn after Obsidian exits. Supervised
    // mode retains the foreground bridge because an approval card is its contract.
    // Only Claude Code has the detached worker today; Codex runs in the foreground
    // bridge below (its App Server lifecycle is not yet ported to agent-worker).
    if (active?.agent === 'claude-code' && this.plugin.settings.bypassPermissions) {
      this.bridge?.close();
      this.bridge = null;
      const run = await this.plugin.startBackgroundRun({
        session: binding.sessionId,
        issuePath: this.issuePath,
        userText: turn.text,
        prompt: turn.prompt,
        effort: turn.effort,
        cwd: this.issue?.workspace ?? '',
        hasHistory: binding.hasHistory,
        permissionMode: 'bypass'
      });
      if (run) {
        this.backgroundRun = run;
        this.statusEl.setText('starting in background…');
        this.startBackgroundPoll(binding.sessionId);
        return;
      }
      // Failed before the worker took ownership: make the attempted message and
      // failure durable through the foreground store rather than leaving a ghost
      // bubble in the current panel.
      this.plugin.transcripts.record({ type: 'user', text });
      this.plugin.transcripts.record({ type: 'system', text: 'Could not start the background Claude runner.', level: 'error' });
      this.plugin.transcripts.record({ type: 'phase', phase: 'error' });
      await this.plugin.transcripts.flush();
      this.setRunning(false);
      this.statusEl.setText('error');
      return;
    }

    const bridge = await this.ensureBridge(binding);
    if (!bridge) {
      this.setRunning(false);
      return;
    }
    this.plugin.transcripts.record({ type: 'user', text });
    try {
      bridge.sendPrompt(turn.prompt, turn.effort);
    } catch (error) {
      this.setRunning(false);
      this.systemLine(String(error instanceof Error ? error.message : error), 'error');
    }
  }

  /**
   * Queue a follow-up instead of starting a second writer for the same session.
   * Detached Claude turns persist the FIFO beside their transcript, so a restart
   * cannot lose what Zach typed. Foreground providers drain their in-memory FIFO
   * once the current process reaches a terminal phase.
   */
  private async queueFollowUp(text: string): Promise<boolean> {
    const active = this.activeSession();
    if (active?.agent === 'manual') {
      new Notice('Manual sessions are tracked here but have no in-panel runner. Use Copy agent prompt from the card.');
      return false;
    }
    const turn = this.prepareTurn(text);
    const background = isBackgroundRunActive(this.backgroundRun)
      ? this.backgroundRun
      : await this.plugin.getBackgroundRun(this.activeSessionId);
    if (active?.agent === 'claude-code' && this.issue && isBackgroundRunActive(background)) {
      this.backgroundRun = background;
      const queued = await this.plugin.enqueueBackgroundFollowUp({
        session: this.activeSessionId,
        issuePath: this.issuePath,
        userText: turn.text,
        prompt: turn.prompt,
        effort: turn.effort
      });
      if (!queued) {
        new Notice('Could not queue the follow-up. Try Send again.');
        return false;
      }
      this.statusEl.setText(`${queued} queued`);
      return true;
    }
    this.queuedForegroundFollowUps.push(turn);
    this.statusEl.setText(`${this.queuedForegroundFollowUps.length} queued`);
    return true;
  }

  /** Start the next queued follow-up only after the preceding turn is terminal. */
  private async dispatchQueuedFollowUps(): Promise<void> {
    if (this.running || this.drainingQueuedFollowUps) return;
    const turn = this.queuedForegroundFollowUps.shift();
    if (!turn) return;
    this.drainingQueuedFollowUps = true;
    try {
      await this.dispatchMessage(turn.text, turn);
    } finally {
      this.drainingQueuedFollowUps = false;
    }
  }

  /** Build the immutable CLI payload at the instant the user presses Send. */
  private prepareTurn(text: string): PreparedTurn {
    let prompt = this.primed || !this.issue ? text : `${buildIssuePrompt(this.issue)}\n\n---\n${text}`;
    this.primed = true;
    const contextBlock = buildContextBlock(this.collectContextForSend(text));
    if (contextBlock) prompt = `${contextBlock}\n\n---\n${prompt}`;
    return { text, prompt, effort: this.effort };
  }

  private onBridgeEvent(event: BridgeEvent): void {
    if (event.type === 'entry') {
      this.renderEntry(event.mode, event.entry);
      this.plugin.transcripts.record({ type: 'entry', mode: event.mode, entry: event.entry });
    } else if (event.type === 'session') {
      this.persistSession(event.sessionId);
    } else if (event.type === 'phase') {
      void this.onPhase(event.phase);
      this.plugin.transcripts.record({ type: 'phase', phase: event.phase });
    } else if (event.type === 'native') {
      this.onNative(event.event, event.known);
    } else if (event.type === 'error') {
      this.systemLine(event.message, 'error');
      this.plugin.transcripts.record({ type: 'system', text: event.message, level: 'error' });
    }
  }

  private async onPhase(phase: 'running' | 'done' | 'error' | 'stopped'): Promise<void> {
    if (phase === 'running') this.setRunning(true);
    else this.setRunning(false);
    if (phase === 'error') this.statusEl.setText('error');
    if (phase === 'stopped') this.statusEl.setText('stopped');
    const file = this.plugin.app.vault.getAbstractFileByPath(this.issuePath);
    if (file instanceof TFile) await this.plugin.reconcileAgentSession(file, this.activeSessionId, phase);
    else await this.patchActiveSession({ phase: phase as AgentSessionPhase });
    if (phase !== 'running') await this.dispatchQueuedFollowUps();
  }

  private setRunning(running: boolean): void {
    this.running = running;
    this.statusEl.toggleClass('is-running', running);
    this.statusEl.setText(running ? 'running…' : 'idle');
    this.updateComposerAction();
  }

  /** Keep the primary composer action faithful to Cursor's active-turn behavior. */
  private updateComposerAction(): void {
    if (!this.inputEl || !this.sendButton) return;
    const hasDraft = !!this.inputEl.value.trim();
    const action = composerAction(this.running, hasDraft, !!this.activeSession()?.started);
    const canSend = action !== 'stop';
    const label = action === 'stop' ? 'Interrupt' : action === 'start' ? 'Start agent' : 'Send';
    // Match Cursor's compact active-turn control: an empty composer offers a
    // square interrupt icon; typing restores the upward Send arrow immediately.
    // Idle states keep their explicit text labels because they establish what a
    // new agent tab will do.
    this.sendButton.empty();
    if (this.running) setIcon(this.sendButton, canSend ? 'arrow-up' : 'square');
    else this.sendButton.setText(label);
    this.sendButton.toggleClass('is-icon', this.running);
    this.sendButton.toggleClass('is-interrupt', !canSend);
    this.sendButton.setAttr('aria-label', label);
    this.sendButton.setAttr('title', canSend && this.running
      ? 'Queue this message after the current turn'
      : canSend
        ? 'Send message'
        : 'Interrupt the current turn');
    this.sendButton.onclick = canSend ? () => void this.onSend() : () => void this.stopActiveTurn();
  }

  private async stopActiveTurn(): Promise<boolean> {
    const background = isBackgroundRunActive(this.backgroundRun)
      ? this.backgroundRun
      : await this.plugin.getBackgroundRun(this.activeSessionId);
    if (this.issue && isBackgroundRunActive(background)) {
      this.backgroundRun = background;
      const stopped = await this.plugin.stopBackgroundRun(this.activeSessionId);
      if (!stopped) new Notice('The background agent is still starting; try Interrupt again in a moment.');
      return stopped;
    }
    // Do not reuse this bridge after an interrupt. Its old child may emit `close`
    // slightly later; a fresh bridge avoids that old callback clearing a new turn.
    const bridge = this.bridge;
    if (!bridge) return false;
    this.bridge = null;
    bridge.interrupt();
    return true;
  }

  private persistSession(sessionId: string): void {
    if (!isSessionId(sessionId)) return;
    const file = this.plugin.app.vault.getAbstractFileByPath(this.issuePath);
    const active = this.activeSession();
    if (!(file instanceof TFile) || !this.issue || !active) return;
    if (active.id === sessionId) {
      void this.patchActiveSession({ started: true });
      return;
    }
    const sessions = this.issue.sessions.map((session) => session.id === active.id
      ? { ...session, id: sessionId, started: true, updated: new Date().toISOString() }
      : session);
    this.activeSessionId = sessionId;
    void this.persistSessionRecords(sessions, sessionId);
  }

  /**
   * Cursor-style dispatch. The whole point of this panel's redesign: the timeline
   * leads with the *important* line for each kind and pushes the firehose (full
   * tool args, full outputs, full reasoning, the raw token record) behind a
   * disclosure. Assistant text is the star; thinking and tools are one-liners.
   */
  private renderEntry(mode: 'merge' | 'append', entry: TimelineEntry): void {
    switch (entry.kind) {
      case 'assistant': return this.renderAssistant(mode, entry);
      case 'reasoning': return this.renderThinking(mode, entry);
      case 'tool': return this.renderTool(mode, entry);
      case 'approval': return this.renderApproval(entry);
      case 'usage': return this.renderUsage(entry);
      case 'log': return this.renderLog(entry);
      default: return this.renderAssistant(mode, entry);
    }
  }

  /** A Vibe Kanban / Claude Code message shell (avatar + name head, body). */
  private ensureShell(entry: TimelineEntry, title: string, icon: string, kind: string): EntryRecord {
    let record = this.entries.get(entry.id);
    if (!record) {
      const root = this.timelineEl.createDiv({ cls: `ovk-msg ovk-msg-${kind}` });
      const head = root.createDiv({ cls: 'ovk-msg-head' });
      setIcon(head.createSpan({ cls: 'ovk-msg-avatar' }), icon);
      head.createSpan({ cls: 'ovk-msg-name', text: title });
      head.createSpan({ cls: 'ovk-msg-dot' });
      const body = root.createDiv({ cls: 'ovk-msg-body' });
      record = { root, body, kind: entry.kind };
      this.entries.set(entry.id, record);
    }
    return record;
  }

  /** Claude's actual reply — the one thing Zach always wants to see. Rendered as
   *  Markdown once complete (streams as plain text first, so it stays snappy). */
  private renderAssistant(mode: 'merge' | 'append', entry: TimelineEntry): void {
    const record = this.ensureShell(entry, entry.title || 'Claude', 'sparkles', 'assistant');
    record.root.setAttr('data-status', entry.status ?? '');
    if (mode === 'append') {
      record.streamed = (record.streamed ?? '') + (entry.content ?? '');
      record.body.removeClass('ovk-md');
      record.body.setText(record.streamed);
    } else if (entry.content !== undefined) {
      record.streamed = entry.content;
      record.body.removeClass('ovk-md');
      record.body.setText(entry.content);
    }
    if (entry.status === 'complete') this.renderMarkdown(record.body, record.streamed ?? entry.content ?? record.body.getText());
    this.scrollToEnd();
  }

  /** Reasoning, collapsed. It's available (Cursor keeps it) but never in the way. */
  private renderThinking(mode: 'merge' | 'append', entry: TimelineEntry): void {
    let record = this.entries.get(entry.id);
    if (!record) {
      const root = this.timelineEl.createEl('details', { cls: 'ovk-think' });
      const summary = root.createEl('summary', { cls: 'ovk-think-summary' });
      setIcon(summary.createSpan({ cls: 'ovk-think-icon' }), 'brain');
      const label = summary.createSpan({ cls: 'ovk-think-label', text: 'Thinking' });
      const body = root.createDiv({ cls: 'ovk-think-body' });
      record = { root, body, kind: 'reasoning', targetEl: label };
      this.entries.set(entry.id, record);
    }
    record.root.setAttr('data-status', entry.status ?? '');
    record.targetEl?.setText(entry.status === 'complete' ? 'Thinking' : 'Thinking…');
    if (entry.content !== undefined) {
      if (mode === 'append') record.body.setText(record.body.getText() + entry.content);
      else record.body.setText(entry.content);
    }
    this.scrollToEnd();
  }

  /** A tool call as a single expandable row: `⌗ Read foo.md`. Full input/output
   *  live inside, collapsed — errors auto-open so a failure is never hidden. */
  private renderTool(mode: 'merge' | 'append', entry: TimelineEntry): void {
    let record = this.entries.get(entry.id);
    if (!record) {
      const root = this.timelineEl.createEl('details', { cls: 'ovk-tool' });
      const summary = root.createEl('summary', { cls: 'ovk-tool-summary' });
      setIcon(summary.createSpan({ cls: 'ovk-tool-icon' }), toolIcon(entry.title));
      const verbEl = summary.createSpan({ cls: 'ovk-tool-verb' });
      const targetEl = summary.createSpan({ cls: 'ovk-tool-target' });
      summary.createSpan({ cls: 'ovk-msg-dot ovk-tool-dot' });
      const detail = root.createDiv({ cls: 'ovk-tool-detail' });
      const inputEl = detail.createEl('pre', { cls: 'ovk-tool-input' });
      record = { root, body: detail, kind: 'tool', verbEl, targetEl, inputEl };
      const initial = toolLabel(entry.title, entry.data?.input ?? entry.content);
      verbEl.setText(initial.verb);
      targetEl.setText(initial.target);
      this.entries.set(entry.id, record);
    }
    record.root.setAttr('data-status', entry.status ?? '');
    // Fill in the target the moment the real (parsed) input is known.
    if (entry.data?.input !== undefined) {
      const label = toolLabel(entry.title, entry.data.input);
      record.verbEl?.setText(label.verb);
      if (label.target) record.targetEl?.setText(label.target);
    }
    if (entry.content !== undefined && record.inputEl) {
      if (mode === 'append') record.inputEl.setText(record.inputEl.getText() + entry.content);
      else record.inputEl.setText(entry.content);
    }
    if (entry.data?.output !== undefined) {
      if (!record.outputEl) record.outputEl = record.body.createEl('pre', { cls: 'ovk-tool-output' });
      record.outputEl.setText(String(entry.data.output));
    }
    if (entry.status === 'error' && record.root instanceof HTMLDetailsElement) record.root.open = true;
    this.scrollToEnd();
  }

  /** Approval stays prominent — it's the one thing that needs a click. */
  private renderApproval(entry: TimelineEntry): void {
    const record = this.ensureShell(entry, entry.title, 'shield-alert', 'approval');
    record.root.setAttr('data-status', entry.status ?? '');
    if (entry.status === 'pending') {
      this.renderApprovalBody(record.body, entry);
    } else {
      record.body.empty();
      const allow = !!entry.status && entry.status !== 'declined';
      const line = record.body.createDiv({ cls: 'ovk-approval-resolved' });
      setIcon(line.createSpan({ cls: 'ovk-approval-resolvedicon' }), allow ? 'check' : 'x');
      line.createSpan({ text: allow ? 'Approved' : 'Denied' });
    }
    this.scrollToEnd();
  }

  private renderApprovalBody(body: HTMLElement, entry: TimelineEntry): void {
    body.empty();
    if (entry.content) body.createEl('pre', { cls: 'ovk-approval-input', text: entry.content });
    const requestId = String(entry.data?.requestId ?? '');
    const actions = body.createDiv({ cls: 'ovk-approval-actions' });
    const decide = (decision: 'accept' | 'acceptForSession' | 'decline') => {
      try {
        this.bridge?.approve(requestId, decision);
      } catch (error) {
        this.systemLine(String(error instanceof Error ? error.message : error), 'error');
      }
    };
    actions.createEl('button', { cls: 'ovk-approve', text: 'Approve' }).onclick = () => decide('accept');
    actions.createEl('button', { cls: 'ovk-approve-session', text: 'Always' }).onclick = () => decide('acceptForSession');
    actions.createEl('button', { cls: 'ovk-deny', text: 'Deny' }).onclick = () => decide('decline');
  }

  /** Token usage as a subtle footer chip, not a full bubble. */
  private renderUsage(entry: TimelineEntry): void {
    const text = entry.data ? formatUsage(entry.data) : '';
    if (!text) return;
    let record = this.entries.get(entry.id);
    if (!record) {
      const root = this.timelineEl.createDiv({ cls: 'ovk-usage-line' });
      setIcon(root.createSpan({ cls: 'ovk-usage-icon' }), 'gauge');
      const body = root.createSpan({ cls: 'ovk-usage-text' });
      record = { root, body, kind: 'usage' };
      this.entries.set(entry.id, record);
    }
    record.body.setText(text);
    this.scrollToEnd();
  }

  /** Runtime log lines (stderr / non-JSON stdout) → subtle one-liners. */
  private renderLog(entry: TimelineEntry): void {
    if (entry.content) this.systemLine(entry.content, entry.status === 'error' ? 'error' : 'system');
  }

  private renderMarkdown(el: HTMLElement, markdown: string): void {
    el.empty();
    el.addClass('ovk-md');
    void MarkdownRenderer.render(this.plugin.app, markdown, el, this.issuePath, this);
  }

  /**
   * Resolve the context to announce this turn: pinned chips plus any `[[wikilinks]]`
   * the user typed inline, minus whatever was already sent. Each note is handed to
   * the agent with an absolute path so a filesystem-capable CLI can read it from
   * any working directory. Marks them announced and refreshes the chip icons.
   */
  private collectContextForSend(text: string): ContextEntry[] {
    const base = this.vaultBasePath();
    const seen = new Set<string>();
    const entries: ContextEntry[] = [];
    const add = (file: TFile): void => {
      if (this.announcedContext.has(file.path) || seen.has(file.path)) return;
      seen.add(file.path);
      this.announcedContext.add(file.path);
      entries.push({ link: file.basename, path: base ? `${base}/${file.path}` : file.path });
    };
    for (const path of this.contextPaths) {
      const file = this.plugin.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) add(file);
    }
    for (const link of extractWikiLinks(text)) {
      const file = this.plugin.app.metadataCache.getFirstLinkpathDest(link, this.issuePath || '');
      if (file instanceof TFile) add(file);
    }
    if (entries.length) this.renderChips();
    return entries;
  }

  /** Absolute path of the vault root (desktop FileSystemAdapter), else ''. */
  private vaultBasePath(): string {
    const adapter = this.plugin.app.vault.adapter as { getBasePath?: () => string };
    try {
      return typeof adapter.getBasePath === 'function' ? adapter.getBasePath() : '';
    } catch {
      return '';
    }
  }

  /** User's message — rendered as Markdown so inline `[[wikilinks]]` are clickable. */
  private appendUserBubble(text: string): void {
    const root = this.timelineEl.createDiv({ cls: 'ovk-msg ovk-msg-user' });
    const head = root.createDiv({ cls: 'ovk-msg-head' });
    setIcon(head.createSpan({ cls: 'ovk-msg-avatar' }), 'user');
    head.createSpan({ cls: 'ovk-msg-name', text: 'You' });
    this.renderMarkdown(root.createDiv({ cls: 'ovk-msg-body' }), text);
    this.scrollToEnd();
  }

  private systemLine(text: string, kind: 'system' | 'error' = 'system'): void {
    const line = this.timelineEl.createDiv({ cls: `ovk-msg-sys ovk-msg-sys-${kind}` });
    setIcon(line.createSpan({ cls: 'ovk-msg-sysicon' }), kind === 'error' ? 'alert-triangle' : 'info');
    line.createSpan({ text });
    this.scrollToEnd();
  }

  private scrollToEnd(): void {
    this.timelineEl.scrollTop = this.timelineEl.scrollHeight;
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
