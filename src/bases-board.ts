import {
  BasesEntry,
  type BasesPropertyId,
  BasesView,
  Keymap,
  Notice,
  type QueryController,
  TFile,
  setIcon
} from 'obsidian';
import { agentLabel, setAgentContextProperty, stripWikiSyntax } from './core';
import { openFreshCard } from './card-open';
import { folderFromInFolderFilter } from './board-template';
import { CardDragManager } from './drag';
import type ObsidianVibeKanbanPlugin from './main';
import { formatElapsed, hasRunningAgentSession, runningSince } from './session-registry';
import {
  ISSUE_MARKER,
  ISSUE_PROPERTIES,
  STATUS_DEFINITIONS,
  type IssueData
} from './types';

export const VIBE_KANBAN_BASE_VIEW_TYPE = 'obsidian-vibe-kanban';

type BoardEntry = {
  entry: BasesEntry;
  issue: IssueData;
};

type Column = {
  value: string;
  label: string;
  color: string;
};

function fileIconFor(extension: string): string {
  const ext = extension.toLowerCase();
  if (['json', 'yaml', 'yml', 'toml'].includes(ext)) return 'braces';
  if (['js', 'ts', 'tsx', 'jsx', 'py', 'rs', 'go', 'c', 'cpp', 'h', 'sh', 'html', 'css'].includes(ext)) return 'file-code';
  if (['csv', 'tsv', 'xlsx'].includes(ext)) return 'table';
  if (['zip', 'tar', 'gz', 'tgz'].includes(ext)) return 'file-archive';
  if (['mp4', 'mov', 'webm', 'gif'].includes(ext)) return 'file-video';
  if (['log', 'txt', 'md', 'pdf'].includes(ext)) return 'file-text';
  return 'file';
}

function makeButton(parent: HTMLElement, text: string, cls: string, onClick: () => void): HTMLButtonElement {
  const button = parent.createEl('button', { text, cls });
  button.type = 'button';
  button.onclick = onClick;
  return button;
}

function notePropertyName(property: BasesPropertyId | null): string | null {
  return property?.startsWith('note.') ? property.slice('note.'.length) : null;
}

function entryValue(entry: BasesEntry, property: BasesPropertyId): string {
  return entry.getValue(property)?.toString().trim() ?? '';
}

function humanize(value: string): string {
  return value
    .replaceAll('-', ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase()) || 'Unassigned';
}

function statusColor(value: string): string {
  return STATUS_DEFINITIONS.find((status) => status.id === value as IssueData['status'])?.color ?? 'var(--interactive-accent)';
}

function statusColumns(statusProperty: BasesPropertyId, entries: BoardEntry[]): Column[] {
  const known: string[] = statusProperty === `note.${ISSUE_PROPERTIES.status}`
    ? STATUS_DEFINITIONS.map((status) => status.id)
    : [];
  const present = entries.map(({ entry }) => entryValue(entry, statusProperty) || '');
  const values = [...known, ...present.filter((value, index) => !known.includes(value) && present.indexOf(value) === index)];
  return values.map((value) => ({ value, label: humanize(value), color: statusColor(value) }));
}

function fileLink(plugin: ObsidianVibeKanbanPlugin, file: TFile): string {
  const linktext = plugin.app.metadataCache.fileToLinktext(file, '', true);
  return `[[${linktext}]]`;
}

/**
 * A visual layout for an Obsidian Base. The Base remains authoritative for the
 * result set, filters, formulas, sorting, and limits; this class only renders
 * those entries as a Kanban board and writes ordinary frontmatter on drag/drop.
 */
export class VibeKanbanBasesView extends BasesView {
  readonly type = VIBE_KANBAN_BASE_VIEW_TYPE;

  private readonly root: HTMLElement;
  private dragged: BoardEntry | null = null;
  private readonly drag = new CardDragManager();
  private selectedPath: string | null = null;
  private renderVersion = 0;
  private resizeObserver: ResizeObserver | null = null;
  /** Ticks the "Working 11m 27s" clocks in place; only alive while a card runs. */
  private tickHandle: number | null = null;

  constructor(
    controller: QueryController,
    parentEl: HTMLElement,
    private readonly plugin: ObsidianVibeKanbanPlugin
  ) {
    super(controller);
    this.root = parentEl.createDiv({ cls: 'ovk-bases-root' });
  }

  onDataUpdated(): void {
    this.configureWideEmbed();
    void this.render();
  }

  onunload(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.stopTick();
    this.root.empty();
  }

  private configureWideEmbed(): void {
    // The breakout layout lives in CSS, but it must be capped at the EDITOR PANE
    // width, not the viewport — otherwise the board overflows CM6's scroller (which
    // is narrower than the window because of the sidebars) and its outer columns
    // get clipped ("cut off at the reading edges"). CSS can't read the pane width,
    // so measure it here and publish it as `--ovk-pane` on the embed wrapper; the
    // stylesheet caps the breakout at `var(--ovk-pane)`. The embed attaches to the
    // DOM asynchronously (CM6 virtualizes it), so retry across the attach and keep
    // `--ovk-pane` fresh on pane resize.
    this.root.removeClass('ovk-wide-embed');
    for (const prop of ['width', 'max-width', 'margin-left']) {
      this.root.style.removeProperty(prop);
    }
    let tries = 0;
    const sync = (): void => {
      const wrapper = this.root.closest('.internal-embed, .cm-embed-block, .bases-embed') as HTMLElement | null;
      const pane = (this.root.closest('.cm-scroller')
        ?? this.root.closest('.markdown-preview-view')
        ?? this.root.closest('.view-content')) as HTMLElement | null;
      if (!wrapper || !pane || pane.clientWidth === 0) {
        if (tries++ < 30) requestAnimationFrame(sync);
        return;
      }
      wrapper.style.setProperty('--ovk-pane', `${pane.clientWidth}px`);
      this.resizeObserver?.disconnect();
      this.resizeObserver = new ResizeObserver(() => {
        if (pane.clientWidth > 0) wrapper.style.setProperty('--ovk-pane', `${pane.clientWidth}px`);
      });
      this.resizeObserver.observe(pane);
    };
    requestAnimationFrame(sync);
  }

  private async render(): Promise<void> {
    const version = ++this.renderVersion;
    const entries = [...this.data.data];
    const boardEntries = await Promise.all(entries.map(async (entry) => ({
      entry,
      issue: await this.plugin.store.toIssue(entry.file)
    })));
    if (version !== this.renderVersion || !this.root.isConnected) return;

    const statusProperty = this.config.getAsPropertyId('statusProperty')
      ?? (`note.${ISSUE_PROPERTIES.status}` as BasesPropertyId);
    const orderProperty = this.config.getAsPropertyId('orderProperty')
      ?? (`note.${ISSUE_PROPERTIES.order}` as BasesPropertyId);
    const columns = statusColumns(statusProperty, boardEntries);
    this.root.empty();

    const board = this.root.createDiv({ cls: 'ovk-board ovk-bases-board' });
    board.style.setProperty('--ovk-column-count', String(Math.max(columns.length, 1)));
    board.style.setProperty('--ovk-min-board-width', `${Math.max(columns.length, 1) * 205}px`);
    this.renderHeader(board, boardEntries, statusProperty, orderProperty, columns);
    const body = board.createDiv({ cls: 'ovk-body' });
    const canvas = body.createDiv({ cls: 'ovk-canvas' });

    if (!columns.length) {
      canvas.createDiv({
        cls: 'ovk-base-config-hint',
        text: 'Choose a note property under View options → Status property to create board columns.'
      });
      this.syncTick();
      return;
    }

    const lanes = canvas.createDiv({ cls: 'ovk-lanes ovk-bases-lanes' });
    for (const column of columns) {
      this.renderColumn(lanes, column, boardEntries, statusProperty, orderProperty);
    }
    this.syncTick();
  }

  /** Run the shared clock only while at least one card is live; stop it otherwise. */
  private syncTick(): void {
    if (this.root.querySelector('.ovk-card-elapsed')) {
      this.updateElapsed();
      if (this.tickHandle === null) this.tickHandle = window.setInterval(() => this.updateElapsed(), 1000);
    } else {
      this.stopTick();
    }
  }

  /** Advance every live clock in place — plain text writes, no card rebuild. */
  private updateElapsed(): void {
    const clocks = this.root.querySelectorAll<HTMLElement>('.ovk-card-elapsed');
    if (!clocks.length) {
      this.stopTick();
      return;
    }
    const now = Date.now();
    clocks.forEach((clock) => {
      const since = Number(clock.dataset.since);
      if (Number.isFinite(since)) clock.textContent = formatElapsed(now - since);
    });
  }

  private stopTick(): void {
    if (this.tickHandle !== null) {
      window.clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
  }

  private renderHeader(
    parent: HTMLElement,
    entries: BoardEntry[],
    statusProperty: BasesPropertyId,
    orderProperty: BasesPropertyId,
    columns: Column[]
  ): void {
    const header = parent.createDiv({ cls: 'ovk-board-header ovk-bases-header' });
    const identity = header.createDiv({ cls: 'ovk-identity' });
    const logo = identity.createSpan({ cls: 'ovk-logo' });
    setIcon(logo, 'columns-3');
    const heading = identity.createDiv({ cls: 'ovk-heading' });
    heading.createEl('h2', { text: this.config.name || 'Vibe Kanban' });
    heading.createDiv({
      cls: 'ovk-scope',
      text: `${entries.length} ${entries.length === 1 ? 'note' : 'notes'} · filters and sort come from this Base`
    });

    // When the board is embedded in a note, it can be opened full-screen — its
    // backing `.base` as its own tab, so the inline embed becomes the whole-pane
    // board (Zach: "an expand icon in the right corner … or if I ctrl click on the
    // top bar" — and "when I click the top bar it should open"). Both affordances
    // point at the same base and only appear on an embed; `embedBaseFile()` is null
    // on the already-full-screen tab. Two interactions, never a window: a plain
    // click opens the full board in the SAME tab (reuses this pane, so the back
    // arrow returns to the note); Ctrl/Cmd-click opens it in a NEW tab — the same
    // convention as the expand button below.
    const fullBoardBase = this.embedBaseFile();
    if (fullBoardBase) {
      identity.addClass('ovk-identity-expandable');
      identity.setAttr('title', `Open the full board (${fullBoardBase.basename}) · Ctrl/Cmd-click for a new tab`);
      identity.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        void this.openFullBoard(fullBoardBase, Boolean(Keymap.isModEvent(event)));
      });
    }

    const controls = header.createDiv({ cls: 'ovk-controls' });
    const isWriteable = Boolean(notePropertyName(statusProperty));
    const defaultColumn = columns.find((column) => column.value === 'todo') ?? columns[0];
    const newButton = makeButton(controls, 'New issue', 'ovk-button ovk-button-primary', () => {
      if (!defaultColumn) return;
      void this.createIssue(defaultColumn.value, entries, statusProperty, orderProperty);
    });
    newButton.disabled = !isWriteable || !defaultColumn;
    if (!isWriteable) newButton.title = 'Choose a frontmatter property for board columns before creating cards.';

    if (fullBoardBase) {
      const expand = controls.createEl('button', {
        cls: 'ovk-icon-button ovk-expand',
        attr: { type: 'button', 'aria-label': 'Open the full board', title: 'Open the full board (Ctrl/Cmd-click for a new tab)' }
      });
      setIcon(expand, 'maximize-2');
      expand.onclick = (event) => {
        event.preventDefault();
        void this.openFullBoard(fullBoardBase, Boolean(Keymap.isModEvent(event)));
      };
    }
  }

  private renderColumn(
    parent: HTMLElement,
    column: Column,
    entries: BoardEntry[],
    statusProperty: BasesPropertyId,
    orderProperty: BasesPropertyId
  ): void {
    const cardsForColumn = entries.filter(({ entry }) => entryValue(entry, statusProperty) === column.value);
    const columnEl = parent.createDiv({ cls: 'ovk-column', attr: { 'data-status': column.value } });
    const header = columnEl.createDiv({ cls: 'ovk-column-header' });
    const heading = header.createDiv({ cls: 'ovk-column-heading' });
    heading.createSpan({ cls: 'ovk-status-dot', attr: { style: `--ovk-status-color: ${column.color}` } });
    heading.createSpan({ text: column.label });
    const actions = header.createDiv({ cls: 'ovk-column-actions' });
    actions.createSpan({ cls: 'ovk-count', text: String(cardsForColumn.length) });
    const addButton = actions.createEl('button', {
      cls: 'ovk-column-add',
      attr: { 'aria-label': `Add issue to ${column.label}`, title: `Add issue to ${column.label}` }
    });
    addButton.type = 'button';
    setIcon(addButton, 'plus');
    addButton.onclick = () => void this.createIssue(column.value, entries, statusProperty, orderProperty);
    addButton.disabled = !notePropertyName(statusProperty);

    const cards = columnEl.createDiv({ cls: 'ovk-cards' });
    columnEl.ondragover = (event) => {
      if (this.dragged) this.drag.over(columnEl, cards, event);
    };
    columnEl.ondrop = (event) => {
      if (!this.dragged) return;
      event.preventDefault();
      const dragged = this.dragged;
      const index = this.drag.indexIn(cards);
      this.dragged = null;
      this.drag.clear(this.root);
      void this.moveIssue(dragged, column.value, entries, statusProperty, orderProperty, index);
    };
    if (!cardsForColumn.length) cards.createDiv({ cls: 'ovk-empty-column', text: 'Drop a note here' });
    const issues = entries.map(({ issue }) => issue);
    for (const boardEntry of cardsForColumn) this.renderCard(cards, boardEntry, issues);
  }

  private renderCard(parent: HTMLElement, boardEntry: BoardEntry, issues: IssueData[]): void {
    const { entry, issue } = boardEntry;
    const card = parent.createDiv({ cls: `ovk-card ovk-priority-${issue.priority}` });
    const running = hasRunningAgentSession(issue.sessions);
    if (running) card.addClass('is-running');
    if (issue.needsAttention) card.addClass('needs-attention');
    if (issue.blocked || issue.blockedBy.length) card.addClass('is-blocked');
    if (entry.file.path === this.selectedPath) card.addClass('is-selected');
    card.draggable = true;
    card.tabIndex = 0;
    card.setAttr('aria-label', `${issue.id}: ${issue.basename}${running ? ' — agent is working' : ''}${issue.needsAttention ? ` — needs attention: ${issue.attentionReason}` : ''}`);
    card.ondragstart = (event) => {
      this.dragged = boardEntry;
      event.dataTransfer?.setData('text/plain', entry.file.path);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
      this.drag.begin(this.root, card);
    };
    card.ondragend = () => {
      this.dragged = null;
      this.drag.clear(this.root);
    };
    // A single plain click only selects the card (so it can be dragged/acted on);
    // double-click opens it in the same window (the board is one back-navigation
    // away); Ctrl/Cmd-click opens it in a separate window.
    card.onclick = (event) => {
      if (this.dragged) return;
      if (Keymap.isModEvent(event)) {
        void this.plugin.openIssue(entry.file, 'window');
        return;
      }
      this.selectCard(card, entry.file.path);
      // A live card is primarily a conversation, not a static note. Keep the
      // ordinary double-click → note contract, but one click on active work opens
      // the left-side chat where its transcript and input already live.
      if (running) void this.plugin.openAgentChat(entry.file);
    };
    card.ondblclick = (event) => {
      if (Keymap.isModEvent(event)) return;
      event.preventDefault();
      void this.plugin.openIssue(entry.file, 'same');
    };
    card.onkeydown = (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (running && !Keymap.isModEvent(event)) void this.plugin.openAgentChat(entry.file);
        else void this.plugin.openIssue(entry.file, Keymap.isModEvent(event) ? 'window' : 'same');
      } else if (event.key === ' ') {
        event.preventDefault();
        this.selectCard(card, entry.file.path);
      }
    };

    const top = card.createDiv({ cls: 'ovk-card-top' });
    const marker = top.createSpan({ cls: `ovk-priority-marker is-${issue.priority}` });
    marker.setAttr('aria-label', issue.priority === 'none' ? 'No priority' : `${issue.priority} priority`);
    top.createSpan({ cls: 'ovk-issue-id', text: issue.id });
    if (issue.needsAttention) {
      const attention = top.createSpan({
        cls: 'ovk-card-attention',
        attr: { title: issue.attentionDetail || `Needs attention: ${humanize(issue.attentionReason)}` }
      });
      setIcon(attention.createSpan(), 'bell-ring');
      attention.createSpan({ text: humanize(issue.attentionReason || 'attention') });
    }
    if (running) {
      const activity = top.createSpan({ cls: 'ovk-card-activity', attr: { title: 'Agent is working in the background' } });
      setIcon(activity.createSpan({ cls: 'ovk-live-spinner' }), 'loader-circle');
      activity.createSpan({ cls: 'ovk-card-activity-label', text: 'Working' });
      // A live elapsed clock ("has it been grinding for way too long?"). The board
      // renders once per data update; this span carries its start epoch so a single
      // shared 1s tick can advance the text without rebuilding any cards.
      const since = runningSince(issue.sessions);
      if (since !== null) {
        const clock = activity.createSpan({ cls: 'ovk-card-elapsed', text: formatElapsed(Date.now() - since) });
        clock.dataset.since = String(since);
        clock.setAttr('aria-label', 'Time spent working');
      }
    }
    card.createDiv({ cls: 'ovk-card-title', text: issue.basename });
    const description = issue.description || issue.excerpt;
    if (description && description !== issue.basename) card.createDiv({ cls: 'ovk-card-excerpt', text: description });
    this.renderCardPreview(card, issue);

    const tags = [...issue.tags, ...issue.contexts.map(stripWikiSyntax).filter(Boolean)].slice(0, 3);
    if (tags.length) {
      const tagList = card.createDiv({ cls: 'ovk-card-tags' });
      for (const tag of tags) tagList.createSpan({ cls: 'ovk-tag', text: tag });
    }
    const children = issues.filter((candidate) => {
      const parent = stripWikiSyntax(candidate.parent);
      return parent === issue.basename || parent === issue.path || parent === issue.id;
    });
    if (children.length || issue.blocked || issue.blockedBy.length || issue.pullRequest) {
      const telemetry = card.createDiv({ cls: 'ovk-card-telemetry' });
      if (children.length) {
        const done = children.filter((child) => child.status === 'done').length;
        const progress = telemetry.createSpan({ cls: 'ovk-card-progress', attr: { title: `${done} of ${children.length} sub-issues complete` } });
        setIcon(progress.createSpan(), 'list-checks');
        progress.createSpan({ text: `${done}/${children.length}` });
      }
      if (issue.blocked || issue.blockedBy.length) {
        const blocked = telemetry.createSpan({ cls: 'ovk-card-blocked', attr: { title: `Blocked by ${issue.blockedBy.join(', ')}` } });
        setIcon(blocked.createSpan(), 'circle-slash-2');
        blocked.createSpan({ text: issue.blockedBy.length ? `${issue.blockedBy.length} blocked` : 'Blocked' });
      }
      if (issue.pullRequest) {
        const pr = telemetry.createSpan({ cls: 'ovk-card-pr', attr: { title: issue.pullRequest } });
        setIcon(pr.createSpan(), 'git-pull-request');
        pr.createSpan({ text: issue.pullRequestState || 'PR' });
      }
    }
    const footer = card.createDiv({ cls: 'ovk-card-footer' });
    const meta = footer.createDiv({ cls: 'ovk-card-meta' });
    meta.createSpan({ text: agentLabel(issue.agent) });
    meta.createSpan({ text: issue.effort });
    const aiButton = footer.createEl('button', {
      cls: 'ovk-card-ai',
      attr: { 'aria-label': 'Open AI session', title: 'Open AI session' }
    });
    aiButton.type = 'button';
    aiButton.draggable = false;
    setIcon(aiButton, 'bot');
    aiButton.onclick = (event) => {
      event.stopPropagation();
      void this.plugin.openAiSession(entry.file);
    };
    const workbenchButton = footer.createEl('button', {
      cls: 'ovk-card-ai ovk-card-workbench',
      attr: { 'aria-label': 'Open workbench', title: 'Open Git, review, process, and relationship workbench' }
    });
    workbenchButton.type = 'button';
    workbenchButton.draggable = false;
    setIcon(workbenchButton, 'panels-top-left');
    workbenchButton.onclick = (event) => {
      event.stopPropagation();
      void this.plugin.openWorkbench(entry.file);
    };
    const menuButton = footer.createEl('button', {
      cls: 'ovk-card-ai ovk-card-menu',
      attr: { 'aria-label': 'Issue actions', title: 'Issue actions' }
    });
    menuButton.type = 'button';
    menuButton.draggable = false;
    setIcon(menuButton, 'ellipsis');
    menuButton.onclick = (event) => {
      event.stopPropagation();
      this.plugin.openIssueActions(entry.file, event);
    };
  }

  /** Mark a single card as selected (visual only); one selection at a time, persisted across re-renders. */
  private selectCard(card: HTMLElement, path: string): void {
    this.selectedPath = path;
    for (const selected of Array.from(this.root.querySelectorAll('.ovk-card.is-selected'))) {
      if (selected !== card) selected.removeClass('is-selected');
    }
    card.addClass('is-selected');
  }

  /**
   * Render the card's representative content: an image thumbnail (the "white
   * box" preview) or a labelled file chip. Kept compact so cards stay scannable.
   */
  private renderCardPreview(card: HTMLElement, issue: IssueData): void {
    const preview = issue.preview;
    if (!preview) return;
    if (preview.kind === 'image') {
      const figure = card.createDiv({ cls: 'ovk-card-preview' });
      const img = figure.createEl('img', {
        attr: { src: preview.src, alt: preview.label, loading: 'lazy', draggable: 'false' }
      });
      // A moved or deleted attachment should collapse quietly, not leave a broken frame.
      img.onerror = () => figure.remove();
      return;
    }
    const chip = card.createDiv({ cls: 'ovk-card-file', attr: { title: preview.label } });
    setIcon(chip.createSpan({ cls: 'ovk-card-file-icon' }), fileIconFor(preview.extension));
    chip.createSpan({ cls: 'ovk-card-file-name', text: preview.label });
  }

  private async moveIssue(
    dragged: BoardEntry,
    destination: string,
    entries: BoardEntry[],
    statusProperty: BasesPropertyId,
    orderProperty: BasesPropertyId,
    index = Number.MAX_SAFE_INTEGER
  ): Promise<void> {
    const statusKey = notePropertyName(statusProperty);
    if (!statusKey) {
      new Notice('A Kanban column must be backed by a note frontmatter property.');
      return;
    }
    const currentStatus = entryValue(dragged.entry, statusProperty);
    const canReorder = this.canReorder(orderProperty);
    if (currentStatus === destination && !canReorder) return;

    await this.plugin.app.fileManager.processFrontMatter(dragged.entry.file, (frontmatter) => {
      frontmatter[statusKey] = destination;
      frontmatter[ISSUE_PROPERTIES.modified] = new Date().toISOString();
    });

    if (!canReorder) return;
    const orderKey = notePropertyName(orderProperty);
    if (!orderKey) return;
    const ordered = entries.filter((item) => item.entry.file.path !== dragged.entry.file.path && entryValue(item.entry, statusProperty) === destination);
    const insertAt = Math.min(Math.max(index, 0), ordered.length);
    ordered.splice(insertAt, 0, dragged);
    for (let index = 0; index < ordered.length; index += 1) {
      await this.plugin.app.fileManager.processFrontMatter(ordered[index].entry.file, (frontmatter) => {
        frontmatter[orderKey] = (index + 1) * 1000;
        frontmatter[ISSUE_PROPERTIES.modified] = new Date().toISOString();
      });
    }
  }

  private canReorder(orderProperty: BasesPropertyId): boolean {
    return notePropertyName(orderProperty) !== null
      && this.config.getSort().some((sort) => sort.property === orderProperty && sort.direction === 'ASC');
  }

  private async createIssue(
    status: string,
    entries: BoardEntry[],
    statusProperty: BasesPropertyId,
    orderProperty: BasesPropertyId
  ): Promise<void> {
    const statusKey = notePropertyName(statusProperty);
    if (!statusKey) {
      new Notice('Choose a frontmatter property for Status property before creating a card.');
      return;
    }
    const id = await this.plugin.reserveIssueId();
    const orderKey = notePropertyName(orderProperty);
    const nextOrder = entries
      .filter(({ entry }) => entryValue(entry, statusProperty) === status)
      .reduce((highest, { entry }) => Math.max(highest, Number(entryValue(entry, orderProperty)) || 0), 0) + 1000;
    const contexts = this.newCardContexts();
    const contextKey = notePropertyName(this.config.getAsPropertyId('contextProperty')
      ?? (`note.${ISSUE_PROPERTIES.contexts}` as BasesPropertyId));
    const timestamp = new Date().toISOString();

    // Create the card ourselves rather than via Bases' `createFileForView`, which
    // pops a centered "new note" preview. Owning the file lets us open it per the
    // user's window preference (same window by default, so the back arrow returns
    // to the board) with no floating popover.
    const folder = await this.resolveCardFolder(entries);
    await this.ensureFolder(folder);
    const path = this.uniqueCardPath(folder, 'Untitled');
    const file = await this.plugin.app.vault.create(path, '');
    await this.plugin.app.fileManager.processFrontMatter(file, (frontmatter) => {
      frontmatter[ISSUE_PROPERTIES.marker] = ISSUE_MARKER;
      frontmatter[ISSUE_PROPERTIES.id] = id;
      frontmatter[statusKey] = status;
      frontmatter[ISSUE_PROPERTIES.priority] ??= 'none';
      if (orderKey) frontmatter[orderKey] = nextOrder;
      if (contextKey && contexts.length) frontmatter[contextKey] = contexts;
      frontmatter[ISSUE_PROPERTIES.description] ??= '';
      frontmatter[ISSUE_PROPERTIES.preview] ??= '';
      frontmatter[ISSUE_PROPERTIES.workspace] ??= this.plugin.settings.defaultWorkspace;
      frontmatter[ISSUE_PROPERTIES.agent] ??= this.plugin.settings.defaultAgent;
      frontmatter[ISSUE_PROPERTIES.model] ??= this.plugin.settings.defaultModel;
      frontmatter[ISSUE_PROPERTIES.effort] ??= this.plugin.settings.defaultEffort;
      frontmatter[ISSUE_PROPERTIES.branch] ??= '';
      frontmatter[ISSUE_PROPERTIES.repository] ??= '';
      frontmatter[ISSUE_PROPERTIES.targetBranch] ??= '';
      frontmatter[ISSUE_PROPERTIES.worktree] ??= '';
      frontmatter[ISSUE_PROPERTIES.pullRequest] ??= '';
      frontmatter[ISSUE_PROPERTIES.pullRequestState] ??= '';
      frontmatter[ISSUE_PROPERTIES.profile] ??= this.plugin.settings.defaultProfile;
      frontmatter[ISSUE_PROPERTIES.needsAttention] ??= false;
      frontmatter[ISSUE_PROPERTIES.attentionReason] ??= '';
      frontmatter[ISSUE_PROPERTIES.attentionDetail] ??= '';
      frontmatter[ISSUE_PROPERTIES.parent] ??= '';
      frontmatter[ISSUE_PROPERTIES.related] ??= [];
      frontmatter[ISSUE_PROPERTIES.blockedBy] ??= [];
      frontmatter[ISSUE_PROPERTIES.blocks] ??= [];
      frontmatter[ISSUE_PROPERTIES.duplicates] ??= [];
      frontmatter[ISSUE_PROPERTIES.duplicateOf] ??= [];
      frontmatter[ISSUE_PROPERTIES.duplicatedBy] ??= [];
      frontmatter[ISSUE_PROPERTIES.blocked] ??= false;
      frontmatter[ISSUE_PROPERTIES.blockedCount] ??= 0;
      frontmatter[ISSUE_PROPERTIES.archived] ??= false;
      frontmatter[ISSUE_PROPERTIES.created] ??= timestamp;
      frontmatter[ISSUE_PROPERTIES.modified] = timestamp;
    });
    // Inject the hidden agent-context pointer (a frontmatter property) so a CLI agent
    // told to "implement this" knows it is a Kanban card and follows the shared protocol
    // note. Ensuring the note first keeps the pointer from dangling.
    if (this.plugin.settings.injectAgentContext) {
      await this.plugin.ensureAgentContextNote();
      await this.plugin.app.vault.process(file, (data) => setAgentContextProperty(data, this.plugin.settings.agentContextNote));
    }
    // This is a modal-less "Untitled" quick-create. Reveal the card-aware right dock
    // FIRST, then land the cursor on the inline title (selected) exactly like Ctrl+N,
    // so the user names the card without a second click. Order matters: activating the
    // dock takes focus, so it must run before the title focus, never after, or the
    // rename selection is stolen and nothing is highlighted (regression OVK-53).
    await openFreshCard({
      revealAgentDock: () => this.plugin.openAgentChat(file),
      focusCardTitle: () => this.plugin.openIssue(file, undefined, { focusTitle: true })
    });
  }

  /**
   * Resolve the folder a new card must land in so it still matches this Base's
   * query. Existing cards already sit inside the Base's `file.inFolder(...)`
   * scope, so their folder is the safest source; a still-empty board falls back
   * to reading the folder out of the Base file, then to the plugin default.
   */
  private async resolveCardFolder(entries: BoardEntry[]): Promise<string> {
    const parent = entries[0]?.entry.file.parent;
    if (parent) return parent.path === '/' ? '' : parent.path;
    const fromBase = await this.folderFromBaseFilter();
    if (fromBase !== null) return fromBase;
    return this.plugin.settings.issueFolder;
  }

  private async folderFromBaseFilter(): Promise<string | null> {
    const baseFile = this.baseFile();
    if (!baseFile) return null;
    const text = await this.plugin.app.vault.cachedRead(baseFile);
    return folderFromInFolderFilter(text);
  }

  /**
   * The link source of the embed this board is rendered inside (`Foo.base#View`),
   * or null when the board is the full-screen `.base` tab itself. Read from the
   * nearest embed wrapper that carries a `src`, so it names the base, never the host.
   */
  private embedSrc(): string | null {
    const host = this.root.closest(
      '.internal-embed[src], .cm-embed-block[src], .bases-embed[src]'
    ) as HTMLElement | null;
    return host?.getAttribute('src') ?? null;
  }

  /**
   * The `.base` file this board can expand into — resolved from the embed src so it
   * always points at the base, never the host note. Returns null when the board is
   * already full-screen (no embed wrapper) or the source can't be resolved, which
   * is what keeps the expand affordances off the standalone board tab.
   */
  private embedBaseFile(): TFile | null {
    const src = this.embedSrc();
    if (!src) return null;
    const linktext = src.split('#')[0].trim();
    const resolved = this.plugin.app.metadataCache.getFirstLinkpathDest(linktext, this.hostNoteFile()?.path ?? '');
    return resolved instanceof TFile ? resolved : null;
  }

  /**
   * Open the full-screen version of an embedded board: its backing `.base` becomes
   * the whole-pane board. Two interactions, never a separate window: a plain click
   * opens it in the **same tab** — `getLeaf(false)` reuses the active leaf in place,
   * so Obsidian's back arrow returns to the host note. Ctrl/Cmd-click opens it in a
   * **new tab** — `getLeaf(true)`, host note left open in its own tab. (Zach: "two
   * interactions — same tab on click, new tab on Ctrl-click; nothing opens a window.")
   */
  private async openFullBoard(base: TFile, newTab: boolean): Promise<void> {
    const leaf = this.plugin.app.workspace.getLeaf(newTab);
    await leaf.openFile(base);
    await this.plugin.app.workspace.revealLeaf(leaf);
  }

  /** The `.base` file backing this view — an embedded board's source, or the tab's own file. */
  private baseFile(): TFile | null {
    const src = this.embedSrc();
    if (src) {
      const linktext = src.split('#')[0].trim();
      const resolved = this.plugin.app.metadataCache.getFirstLinkpathDest(linktext, '');
      if (resolved instanceof TFile) return resolved;
    }
    let found: TFile | null = null;
    this.plugin.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view as { containerEl?: HTMLElement; file?: TFile };
      if (!found && view.containerEl?.contains(this.root) && view.file instanceof TFile) found = view.file;
    });
    return found;
  }

  private uniqueCardPath(folder: string, stem: string): string {
    const prefix = folder ? `${folder}/` : '';
    for (let suffix = 0; ; suffix += 1) {
      const path = `${prefix}${stem}${suffix ? ` ${suffix + 1}` : ''}.md`;
      if (!this.plugin.app.vault.getAbstractFileByPath(path)) return path;
    }
  }

  private async ensureFolder(folder: string): Promise<void> {
    if (!folder || this.plugin.app.vault.getAbstractFileByPath(folder)) return;
    await this.plugin.app.vault.createFolder(folder).catch(() => undefined);
  }

  private newCardContexts(): string[] {
    const configured = this.config.get('contextFile');
    const configuredPath = typeof configured === 'string' ? configured.trim() : '';
    const configuredFile = configuredPath ? this.plugin.app.vault.getAbstractFileByPath(configuredPath) : null;
    if (configuredFile instanceof TFile) return [fileLink(this.plugin, configuredFile)];

    let evaluated = '';
    try {
      evaluated = this.config.getEvaluatedFormula(this, 'newCardContext').toString().trim();
    } catch {
      evaluated = '';
    }
    if (evaluated && evaluated !== 'null') {
      if (/^!?\[\[.+\]\]$/.test(evaluated)) return [evaluated.replace(/^!/, '')];
      const file = this.plugin.app.vault.getAbstractFileByPath(evaluated);
      if (file instanceof TFile) return [fileLink(this.plugin, file)];
      return [`[[${stripWikiSyntax(evaluated).replace(/\.md$/i, '')}]]`];
    }

    // Fallback: link the note this board is embedded in. A "Linked to this note"
    // view filters on `file.hasLink(this.file)`, so a new card must link the host
    // note to satisfy the board's own filter and keep showing up on that page —
    // the key Bases interaction the user relies on. This makes the guarantee hold
    // even when the Base omits an explicit `newCardContext` / `contextFile` (e.g.
    // an embedded board dropped into a DP/FR note).
    const host = this.hostNoteFile();
    return host ? [fileLink(this.plugin, host)] : [];
  }

  /**
   * The Markdown note this board is embedded in — Bases' `this.file` for an
   * embedded view. Returns null for a standalone `.base` tab (whose leaf file is
   * the Base itself, which must never be linked as a card context).
   */
  private hostNoteFile(): TFile | null {
    let found: TFile | null = null;
    this.plugin.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view as { containerEl?: HTMLElement; file?: TFile };
      if (!found && view.file instanceof TFile && view.file.extension === 'md'
        && view.containerEl?.contains(this.root)) {
        found = view.file;
      }
    });
    return found;
  }
}
