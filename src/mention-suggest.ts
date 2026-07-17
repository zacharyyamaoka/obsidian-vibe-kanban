import { App, FuzzySuggestModal, TFile, setIcon } from 'obsidian';
import { detectMentionQuery, rankMentions, type MentionItem, type MentionTrigger } from './core';

/**
 * A Cursor / obsidian-copilot style mention picker bolted onto a plain
 * `<textarea>`. Obsidian's native `EditorSuggest` only works on CodeMirror
 * editors, and the agent composer is a raw textarea, so this builds the popup
 * itself: it watches the caret for a `[[` or `@` trigger, fuzzy-ranks vault
 * notes, and on accept rewrites the trigger token into a `[[wikilink]]`.
 *
 * Navigation keys are consumed via `handleKey`, which the composer calls at the
 * top of its own keydown handler — deterministic ordering, no capture-phase
 * event-propagation games with the existing Enter-to-send handler.
 */
export class MentionSuggest {
  private popup: HTMLElement | null = null;
  private items: MentionItem[] = [];
  private active = 0;
  private trigger: MentionTrigger | null = null;
  private blurTimer: number | null = null;

  constructor(
    private readonly textarea: HTMLTextAreaElement,
    /** Positioned-relative container the popup is anchored inside. */
    private readonly anchor: HTMLElement,
    private readonly getCandidates: () => MentionItem[],
    /** Called with the accepted note so the composer can pin it as context. */
    private readonly onPick: (item: MentionItem) => void
  ) {
    this.textarea.addEventListener('input', this.refresh);
    this.textarea.addEventListener('click', this.refresh);
    this.textarea.addEventListener('keyup', this.onKeyup);
    this.textarea.addEventListener('blur', this.onBlur);
  }

  destroy(): void {
    this.textarea.removeEventListener('input', this.refresh);
    this.textarea.removeEventListener('click', this.refresh);
    this.textarea.removeEventListener('keyup', this.onKeyup);
    this.textarea.removeEventListener('blur', this.onBlur);
    this.close();
  }

  isOpen(): boolean {
    return this.popup !== null;
  }

  /**
   * Let the picker consume navigation keys before the composer acts on them.
   * Returns true when the key was handled (the composer then returns early, so
   * Enter picks a note instead of sending, and arrows move the selection).
   */
  handleKey(event: KeyboardEvent): boolean {
    if (!this.popup) return false;
    switch (event.key) {
      case 'ArrowDown':
        this.move(1);
        event.preventDefault();
        return true;
      case 'ArrowUp':
        this.move(-1);
        event.preventDefault();
        return true;
      case 'Enter':
      case 'Tab':
        if (this.items.length) {
          this.accept();
          event.preventDefault();
          return true;
        }
        return false;
      case 'Escape':
        this.close();
        event.preventDefault();
        return true;
      default:
        return false;
    }
  }

  private onKeyup = (event: KeyboardEvent): void => {
    // Caret moves that don't fire `input` (arrows, home/end) still change the
    // active mention token — refresh unless the popup already ate this key.
    if (this.popup && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(event.key)) return;
    this.refresh();
  };

  private onBlur = (): void => {
    // Delay so a mousedown on a row (which keeps focus) isn't cut off.
    this.blurTimer = window.setTimeout(() => this.close(), 150);
  };

  private refresh = (): void => {
    if (this.blurTimer !== null) {
      window.clearTimeout(this.blurTimer);
      this.blurTimer = null;
    }
    const caret = this.textarea.selectionStart ?? this.textarea.value.length;
    const found = detectMentionQuery(this.textarea.value, caret);
    if (!found) {
      this.close();
      return;
    }
    this.trigger = found;
    this.items = rankMentions(found.query, this.getCandidates(), 8);
    if (!this.items.length) {
      this.close();
      return;
    }
    this.active = Math.min(this.active, this.items.length - 1);
    this.renderPopup();
  };

  private move(delta: number): void {
    if (!this.items.length) return;
    this.active = (this.active + delta + this.items.length) % this.items.length;
    this.renderPopup();
  }

  private accept(): void {
    const item = this.items[this.active];
    const trigger = this.trigger;
    if (!item || !trigger) return;
    const value = this.textarea.value;
    const caret = this.textarea.selectionStart ?? value.length;
    const before = value.slice(0, trigger.start);
    const after = value.slice(caret);
    const insert = `[[${item.basename}]]`;
    const spacer = after.startsWith(' ') || after.startsWith('\n') ? '' : ' ';
    this.textarea.value = before + insert + spacer + after;
    const pos = before.length + insert.length + spacer.length;
    this.textarea.setSelectionRange(pos, pos);
    this.textarea.focus();
    this.close();
    this.onPick(item);
    // Let the composer's own `input` listeners (autosize, etc.) run.
    this.textarea.dispatchEvent(new Event('input'));
  }

  close(): void {
    this.popup?.remove();
    this.popup = null;
    this.trigger = null;
    this.items = [];
    this.active = 0;
  }

  private renderPopup(): void {
    if (!this.popup) {
      this.popup = this.anchor.createDiv({ cls: 'ovk-mention-pop' });
    }
    const popup = this.popup;
    popup.empty();
    const header = popup.createDiv({ cls: 'ovk-mention-head' });
    header.setText(this.trigger?.trigger === '@' ? 'Add context — notes' : 'Link a note');
    this.items.forEach((item, index) => {
      const row = popup.createDiv({ cls: `ovk-mention-row${index === this.active ? ' is-active' : ''}` });
      setIcon(row.createSpan({ cls: 'ovk-mention-icon' }), 'file-text');
      row.createSpan({ cls: 'ovk-mention-name', text: item.basename });
      const folder = item.path.includes('/') ? item.path.slice(0, item.path.lastIndexOf('/')) : '';
      if (folder) row.createSpan({ cls: 'ovk-mention-path', text: folder });
      // mousedown (not click) so accept fires before the textarea blurs.
      row.addEventListener('mousedown', (event) => {
        event.preventDefault();
        this.active = index;
        this.accept();
      });
    });
    // Anchor the popup just above the textarea, matching its width.
    popup.style.left = `${this.textarea.offsetLeft}px`;
    popup.style.width = `${this.textarea.offsetWidth}px`;
    popup.style.bottom = `${this.anchor.offsetHeight - this.textarea.offsetTop + 4}px`;
    const activeRow = popup.querySelector('.ovk-mention-row.is-active');
    activeRow?.scrollIntoView({ block: 'nearest' });
  }
}

/**
 * The `+ Add context` button's picker — a native fuzzy modal over the vault's
 * Markdown notes. Complements the in-composer `[[`/`@` trigger for people who
 * prefer a full-screen search (Cursor's context menu equivalent).
 */
export class ContextPickerModal extends FuzzySuggestModal<TFile> {
  constructor(app: App, private readonly onChoose: (file: TFile) => void) {
    super(app);
    this.setPlaceholder('Add a note as agent context…');
  }

  getItems(): TFile[] {
    return this.app.vault.getMarkdownFiles().sort((a, b) => b.stat.mtime - a.stat.mtime);
  }

  getItemText(file: TFile): string {
    return file.path;
  }

  onChooseItem(file: TFile): void {
    this.onChoose(file);
  }
}
