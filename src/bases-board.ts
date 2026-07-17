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
import { agentLabel, stripWikiSyntax } from './core';
import { folderFromInFolderFilter } from './board-template';
import type ObsidianVibeKanbanPlugin from './main';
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
  private selectedPath: string | null = null;
  private renderVersion = 0;
  private resizeObserver: ResizeObserver | null = null;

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
    this.root.empty();
  }

  private configureWideEmbed(): void {
    const setStyle = (element: HTMLElement, property: string, value: string): void => {
      if (element.style.getPropertyValue(property) !== value) element.style.setProperty(property, value);
    };
    const clearStyle = (element: HTMLElement, property: string): void => {
      if (element.style.getPropertyValue(property)) element.style.removeProperty(property);
    };
    const reset = () => {
      this.root.removeClass('ovk-wide-embed');
      clearStyle(this.root, 'width');
      clearStyle(this.root, 'max-width');
      clearStyle(this.root, 'margin-left');
    };
    const apply = () => {
      // Re-query the whole chain every run: a Bases embed in Live Preview is
      // inserted AFTER onDataUpdated fires and is detached/reattached as CM6
      // virtualizes, so anything cached at setup time goes stale. Only widen when
      // we are genuinely an attached `.internal-embed`; the tab (file) view has
      // no embed host and keeps its native full-pane layout.
      const viewContent = this.root.closest('.view-content') as HTMLElement | null;
      const baseView = this.root.parentElement as HTMLElement | null;
      const embed = this.root.closest('.internal-embed') as HTMLElement | null;
      const leaf = this.root.closest('.workspace-leaf-content') as HTMLElement | null;
      if (!embed || !baseView || !viewContent) { reset(); return; }
      // Live Preview (CM6): the editor's `.cm-scroller` has `overflow-x: auto`,
      // which clips any content positioned left of the readable-line column —
      // and CSS coerces `overflow-x: visible` back to auto while `overflow-y`
      // scrolls, so it can't be un-clipped without breaking editor scrolling.
      // A centered pane-width breakout therefore loses its left columns there.
      // So only break out in Reading view; in Live Preview keep the board at the
      // text-column width and let its own columns scroll horizontally inside.
      if (this.root.closest('.cm-editor')) { reset(); return; }
      const availableWidth = Math.min(viewContent.clientWidth, leaf?.clientWidth ?? viewContent.clientWidth);
      if (!availableWidth) return;
      // `.cm-content > *` owns margins in Live Preview, so a negative margin gets
      // overridden. Keep the native-width embed host as the centering anchor and
      // expand our own renderer around it: width = full pane, then CSS
      // `left:50%; translateX(-50%)` centers it in the pane (see styles.css).
      clearStyle(embed, 'width');
      clearStyle(embed, 'max-width');
      clearStyle(embed, 'margin-left');
      setStyle(embed, 'overflow', 'visible');
      clearStyle(baseView, 'width');
      clearStyle(baseView, 'max-width');
      setStyle(baseView, 'overflow', 'visible');
      this.root.addClass('ovk-wide-embed');
      const width = Math.min(1540, Math.max(1, availableWidth - 32));
      setStyle(this.root, 'width', `${width}px`);
      setStyle(this.root, 'max-width', 'none');
      // Center in the PANE from measured geometry. Reading view and Live Preview
      // give the embed different containing blocks (reading-width sizer vs. the
      // full-width `.cm-content`), so a CSS `translateX(-50%)` — which centers in
      // the containing block — mis-centers Live Preview at wide widths (columns
      // clip off the left edge). Setting margin-left from the real pane rect is
      // correct in both. Clear it first so `naturalLeft` is the un-shifted origin.
      clearStyle(this.root, 'margin-left');
      const paneLeft = viewContent.getBoundingClientRect().left;
      const naturalLeft = this.root.getBoundingClientRect().left - paneLeft;
      const targetLeft = Math.max(0, (availableWidth - width) / 2);
      setStyle(this.root, 'margin-left', `${Math.round(targetLeft - naturalLeft)}px`);
    };
    apply();
    // Self-heal across the async attach: retry on the next frames so a late DOM
    // insertion (Live Preview / Bases) still widens without a manual resize.
    requestAnimationFrame(apply);
    window.setTimeout(apply, 60);
    window.setTimeout(apply, 200);
    // Track pane/leaf resize. Observe a stable ancestor when present, else the
    // root itself so a later attach/resize still re-runs apply.
    const observeTarget = (this.root.closest('.view-content') as HTMLElement | null)
      ?? (this.root.closest('.workspace-leaf-content') as HTMLElement | null)
      ?? this.root;
    if (!this.resizeObserver) this.resizeObserver = new ResizeObserver(apply);
    else this.resizeObserver.disconnect();
    this.resizeObserver.observe(observeTarget);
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
      return;
    }

    const lanes = canvas.createDiv({ cls: 'ovk-lanes ovk-bases-lanes' });
    for (const column of columns) {
      this.renderColumn(lanes, column, boardEntries, statusProperty, orderProperty);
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

    const controls = header.createDiv({ cls: 'ovk-controls' });
    const isWriteable = Boolean(notePropertyName(statusProperty));
    const defaultColumn = columns.find((column) => column.value === 'todo') ?? columns[0];
    const newButton = makeButton(controls, 'New issue', 'ovk-button ovk-button-primary', () => {
      if (!defaultColumn) return;
      void this.createIssue(defaultColumn.value, entries, statusProperty, orderProperty);
    });
    newButton.disabled = !isWriteable || !defaultColumn;
    if (!isWriteable) newButton.title = 'Choose a frontmatter property for board columns before creating cards.';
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
    cards.ondragover = (event) => event.preventDefault();
    cards.ondrop = (event) => {
      event.preventDefault();
      if (this.dragged) void this.moveIssue(this.dragged, column.value, entries, statusProperty, orderProperty);
    };
    if (!cardsForColumn.length) cards.createDiv({ cls: 'ovk-empty-column', text: 'Drop a note here' });
    for (const boardEntry of cardsForColumn) this.renderCard(cards, boardEntry);
  }

  private renderCard(parent: HTMLElement, boardEntry: BoardEntry): void {
    const { entry, issue } = boardEntry;
    const card = parent.createDiv({ cls: `ovk-card ovk-priority-${issue.priority}` });
    if (entry.file.path === this.selectedPath) card.addClass('is-selected');
    card.draggable = true;
    card.tabIndex = 0;
    card.setAttr('aria-label', `${issue.id}: ${issue.basename}`);
    card.ondragstart = (event) => {
      this.dragged = boardEntry;
      event.dataTransfer?.setData('text/plain', entry.file.path);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
      card.addClass('is-dragging');
    };
    card.ondragend = () => {
      this.dragged = null;
      card.removeClass('is-dragging');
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
    };
    card.ondblclick = (event) => {
      if (Keymap.isModEvent(event)) return;
      event.preventDefault();
      void this.plugin.openIssue(entry.file, 'same');
    };
    card.onkeydown = (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void this.plugin.openIssue(entry.file, Keymap.isModEvent(event) ? 'window' : 'same');
      } else if (event.key === ' ') {
        event.preventDefault();
        this.selectCard(card, entry.file.path);
      }
    };

    const top = card.createDiv({ cls: 'ovk-card-top' });
    const marker = top.createSpan({ cls: `ovk-priority-marker is-${issue.priority}` });
    marker.setAttr('aria-label', issue.priority === 'none' ? 'No priority' : `${issue.priority} priority`);
    top.createSpan({ cls: 'ovk-issue-id', text: issue.id });
    card.createDiv({ cls: 'ovk-card-title', text: issue.basename });
    const description = issue.description || issue.excerpt;
    if (description && description !== issue.basename) card.createDiv({ cls: 'ovk-card-excerpt', text: description });
    this.renderCardPreview(card, issue);

    const tags = [...issue.tags, ...issue.contexts.map(stripWikiSyntax).filter(Boolean)].slice(0, 3);
    if (tags.length) {
      const tagList = card.createDiv({ cls: 'ovk-card-tags' });
      for (const tag of tags) tagList.createSpan({ cls: 'ovk-tag', text: tag });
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
    orderProperty: BasesPropertyId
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
    const ordered = [
      ...entries.filter((item) => item.entry.file.path !== dragged.entry.file.path && entryValue(item.entry, statusProperty) === destination),
      dragged
    ];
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
      frontmatter[ISSUE_PROPERTIES.created] ??= timestamp;
      frontmatter[ISSUE_PROPERTIES.modified] = timestamp;
    });
    await this.plugin.openIssue(file);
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

  /** The `.base` file backing this view — an embedded board's source, or the tab's own file. */
  private baseFile(): TFile | null {
    const src = this.root.closest('.internal-embed')?.getAttribute('src');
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

    const evaluated = this.config.getEvaluatedFormula(this, 'newCardContext').toString().trim();
    if (!evaluated || evaluated === 'null') return [];
    if (/^!?\[\[.+\]\]$/.test(evaluated)) return [evaluated.replace(/^!/, '')];
    const file = this.plugin.app.vault.getAbstractFileByPath(evaluated);
    if (file instanceof TFile) return [fileLink(this.plugin, file)];
    return [`[[${stripWikiSyntax(evaluated).replace(/\.md$/i, '')}]]`];
  }
}
