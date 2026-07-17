import { ItemView, Notice, TFile, WorkspaceLeaf, setIcon } from 'obsidian';
import { ClaudeBridge, subscriptionEnv, type BridgeEvent, type SpawnLike, type TimelineEntry } from './agent-bridge';
import { isSessionId, newSessionId } from './agent-session';
import { buildIssuePrompt } from './core';
import type ObsidianVibeKanbanPlugin from './main';
import type { IssueData } from './types';

export const VIBE_KANBAN_AGENT_VIEW_TYPE = 'obsidian-vibe-kanban-agent';

const EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;

/**
 * The Cursor-style copilot: a chat panel that drives the user's installed,
 * authenticated `claude` CLI (no API key) through the stream-json protocol,
 * bound to a card's resumable session. Ported interaction model from the
 * like_keras Agent Console.
 */
export class VibeKanbanAgentView extends ItemView {
  private issuePath = '';
  private issue: IssueData | null = null;
  private bridge: ClaudeBridge | null = null;
  private running = false;
  private primed = false;
  private effort = 'high';
  private timelineEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private sendButton!: HTMLButtonElement;
  private statusEl!: HTMLElement;
  private entries = new Map<string, { root: HTMLElement; body: HTMLElement }>();
  private rawSummaryEl: HTMLElement | null = null;
  private rawBodyEl: HTMLElement | null = null;
  private rawCount = 0;
  private rawUnknown = 0;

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
    this.bridge?.close();
    this.bridge = null;
    this.contentEl.empty();
  }

  async setState(state: unknown): Promise<void> {
    const candidate = state as { path?: string } | null;
    if (candidate?.path && candidate.path !== this.issuePath) {
      this.bridge?.close();
      this.bridge = null;
      this.primed = false;
      this.entries.clear();
      this.issuePath = candidate.path;
    }
    await this.render();
  }

  getState(): Record<string, unknown> {
    return { path: this.issuePath };
  }

  async showIssue(file: TFile): Promise<void> {
    if (file.path !== this.issuePath) {
      this.bridge?.close();
      this.bridge = null;
      this.primed = false;
      this.entries.clear();
    }
    this.issuePath = file.path;
    await this.render();
  }

  private async render(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    this.entries.clear();
    const file = this.issuePath ? this.plugin.app.vault.getAbstractFileByPath(this.issuePath) : null;
    if (!(file instanceof TFile)) {
      root.createDiv({ cls: 'ovk-agent-empty', text: 'Open a card and press Start/Resume session to chat with its agent here.' });
      return;
    }
    this.issue = await this.plugin.store.toIssue(file);
    this.effort = EFFORTS.includes(this.issue.effort as (typeof EFFORTS)[number]) ? this.issue.effort : 'high';

    this.renderHeader(root, this.issue);
    this.timelineEl = root.createDiv({ cls: 'ovk-agent-timeline' });
    this.renderRawDrawer(root);
    this.renderComposer(root);
    if (this.issue.agent !== 'claude-code') {
      this.systemLine(`This build's live copilot supports Claude Code; ${this.issue.agent} session resume is available from the AI panel.`);
    }
  }

  private renderHeader(root: HTMLElement, issue: IssueData): void {
    const header = root.createDiv({ cls: 'ovk-agent-header' });
    const identity = header.createDiv({ cls: 'ovk-agent-identity' });
    identity.createSpan({ cls: 'ovk-agent-eyebrow', text: issue.id });
    identity.createEl('h3', { cls: 'ovk-agent-title', text: issue.basename });
    const meta = header.createDiv({ cls: 'ovk-agent-meta' });
    meta.createSpan({ cls: 'ovk-agent-provider', text: 'Claude Code' });
    meta.createSpan({ cls: 'ovk-agent-nokeys', text: 'no API keys' });

    const controls = header.createDiv({ cls: 'ovk-agent-controls' });
    const effortLabel = controls.createEl('label', { cls: 'ovk-agent-effort' });
    effortLabel.createSpan({ text: 'Effort' });
    const select = effortLabel.createEl('select');
    for (const level of EFFORTS) select.createEl('option', { value: level, text: level });
    select.value = this.effort;
    select.onchange = () => { this.effort = select.value; };
    this.statusEl = controls.createSpan({ cls: 'ovk-agent-status', text: 'idle' });
  }

  private renderComposer(root: HTMLElement): void {
    const composer = root.createDiv({ cls: 'ovk-agent-composer' });
    this.inputEl = composer.createEl('textarea', {
      cls: 'ovk-agent-input',
      attr: { rows: '3', placeholder: 'Message the agent…  (Enter to send, Shift+Enter for newline)' }
    });
    this.inputEl.onkeydown = (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void this.onSend();
      }
    };
    const row = composer.createDiv({ cls: 'ovk-agent-composer-row' });
    row.createSpan({ cls: 'ovk-agent-hint', text: 'Runs your installed claude · resumes the card session' });
    this.sendButton = row.createEl('button', { cls: 'ovk-agent-send', text: 'Send' });
    this.sendButton.type = 'button';
    this.sendButton.onclick = () => void this.onSend();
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
    if (this.rawBodyEl) {
      const line = this.rawBodyEl.createEl('pre', { cls: `ovk-agent-raw-line${known ? '' : ' is-unknown'}` });
      line.setText(String(event.type ?? '?') + '  ' + safeJson(event).slice(0, 2000));
    }
  }

  private async ensureBridge(): Promise<ClaudeBridge | null> {
    if (this.bridge) return this.bridge;
    if (!this.issue) return null;
    const spawn = this.nodeSpawn();
    if (!spawn) {
      new Notice('The live agent needs the desktop app (Node child_process is unavailable here).');
      return null;
    }
    // Bind to the card's resumable session; create + persist one on first use.
    let sessionId = this.issue.session;
    let hasHistory = isSessionId(sessionId);
    const file = this.plugin.app.vault.getAbstractFileByPath(this.issuePath);
    if (!hasHistory && file instanceof TFile) {
      sessionId = newSessionId();
      await this.plugin.store.update(file, { session: sessionId });
      hasHistory = false;
    }
    const ambientEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    this.bridge = new ClaudeBridge({
      spawn,
      cwd: this.issue.workspace,
      sessionId,
      hasHistory,
      env: subscriptionEnv(ambientEnv),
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
    if (!text || this.running) return;
    const bridge = await this.ensureBridge();
    if (!bridge) return;
    this.inputEl.value = '';

    // Seed the card-as-contract on the very first message so the agent knows it
    // is working a Kanban card. After that, follow-ups continue the session.
    const message = this.primed || !this.issue ? text : `${buildIssuePrompt(this.issue)}\n\n---\n${text}`;
    this.primed = true;

    this.appendUserBubble(text);
    this.setRunning(true);
    if (this.issue?.status === 'todo') {
      const file = this.plugin.app.vault.getAbstractFileByPath(this.issuePath);
      if (file instanceof TFile) void this.plugin.store.update(file, { status: 'in-progress' });
    }
    try {
      bridge.sendPrompt(message, this.effort);
    } catch (error) {
      this.setRunning(false);
      this.systemLine(String(error instanceof Error ? error.message : error), 'error');
    }
  }

  private onBridgeEvent(event: BridgeEvent): void {
    if (event.type === 'entry') this.renderEntry(event.mode, event.entry);
    else if (event.type === 'session') this.persistSession(event.sessionId);
    else if (event.type === 'phase') this.onPhase(event.phase);
    else if (event.type === 'native') this.onNative(event.event, event.known);
    else if (event.type === 'error') this.systemLine(event.message, 'error');
  }

  private onPhase(phase: 'running' | 'done' | 'error' | 'stopped'): void {
    if (phase === 'running') this.setRunning(true);
    else this.setRunning(false);
    if (phase === 'error') this.statusEl.setText('error');
    if (phase === 'stopped') this.statusEl.setText('stopped');
  }

  private setRunning(running: boolean): void {
    this.running = running;
    this.statusEl.setText(running ? 'running…' : 'idle');
    this.sendButton.setText(running ? 'Stop' : 'Send');
    this.sendButton.onclick = running ? () => this.bridge?.interrupt() : () => void this.onSend();
  }

  private persistSession(sessionId: string): void {
    if (!isSessionId(sessionId)) return;
    const file = this.plugin.app.vault.getAbstractFileByPath(this.issuePath);
    if (file instanceof TFile && this.issue && this.issue.session !== sessionId) {
      this.issue = { ...this.issue, session: sessionId };
      void this.plugin.store.update(file, { session: sessionId });
    }
  }

  /** Build a Vibe Kanban-style message shell (avatar + name head, body). */
  private createShell(kind: string, title: string, icon: string): { root: HTMLElement; body: HTMLElement } {
    const root = this.timelineEl.createDiv({ cls: `ovk-msg ovk-msg-${kind}` });
    const head = root.createDiv({ cls: 'ovk-msg-head' });
    setIcon(head.createSpan({ cls: 'ovk-msg-avatar' }), icon);
    head.createSpan({ cls: 'ovk-msg-name', text: title });
    head.createSpan({ cls: 'ovk-msg-dot' });
    const body = root.createDiv({ cls: 'ovk-msg-body' });
    return { root, body };
  }

  private renderEntry(mode: 'merge' | 'append', entry: TimelineEntry): void {
    let record = this.entries.get(entry.id);
    if (!record) {
      const icon = entry.kind === 'reasoning' ? 'brain'
        : entry.kind === 'tool' ? toolIcon(entry.title)
        : entry.kind === 'approval' ? 'shield-alert'
        : entry.kind === 'usage' ? 'gauge'
        : 'sparkles';
      const title = entry.kind === 'assistant' ? 'Claude' : entry.title;
      record = this.createShell(entry.kind, title, icon);
      this.entries.set(entry.id, record);
    }
    record.root.setAttr('data-status', entry.status ?? '');
    if (entry.kind === 'approval' && entry.status === 'pending') {
      this.renderApproval(record.body, entry);
    } else if (entry.kind === 'tool' && entry.data?.output) {
      record.body.setText(String(entry.data.output));
    } else if (entry.content !== undefined) {
      if (mode === 'append') record.body.setText(record.body.getText() + entry.content);
      else record.body.setText(entry.content);
    }
    this.scrollToEnd();
  }

  private renderApproval(body: HTMLElement, entry: TimelineEntry): void {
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

  private appendUserBubble(text: string): void {
    const shell = this.createShell('user', 'You', 'user');
    shell.body.setText(text);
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

function toolIcon(tool: string): string {
  const name = tool.toLowerCase();
  if (name.includes('bash') || name.includes('command')) return 'terminal';
  if (name.includes('read')) return 'file-text';
  if (name.includes('write') || name.includes('edit')) return 'pencil';
  if (name.includes('glob') || name.includes('grep') || name.includes('search')) return 'search';
  if (name.includes('web') || name.includes('fetch')) return 'globe';
  if (name.includes('task') || name.includes('agent')) return 'bot';
  return 'wrench';
}
