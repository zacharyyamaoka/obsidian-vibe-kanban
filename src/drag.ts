/**
 * Shared drag-and-drop affordances for the kanban columns — the responsive
 * feedback Vibe Kanban gives while a card is in the air:
 *  - the destination column lights up, so it is obvious the card *will* land there;
 *  - a live insertion line opens between cards, so it is obvious *where* it lands;
 *  - the picked-up card fades in place, so its origin stays visible.
 *
 * This is DOM only. Each board keeps its own typed "what is being dragged"
 * payload and its own move/persist logic; the manager just tracks the transient
 * indicator + highlighted column and reports the drop index the cursor points at.
 * Both the note board (board.ts) and the Bases board (bases-board.ts) drive it.
 */
export class CardDragManager {
  private indicator: HTMLElement | null = null;
  private targetColumn: HTMLElement | null = null;

  /** Called from a card's `dragstart`. Fades the source card (deferred by a tick
   *  so the browser's drag image is captured crisp, at full opacity). */
  begin(root: HTMLElement, card: HTMLElement): void {
    root.addClass('ovk-dragging-active');
    window.setTimeout(() => card.addClass('is-dragging'), 0);
  }

  /** Called from a column's `dragover`. Marks this column as the destination and
   *  slots the insertion line where the card would drop, given the cursor Y. */
  over(column: HTMLElement, cards: HTMLElement, event: DragEvent): void {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    if (this.targetColumn !== column) {
      this.targetColumn?.removeClass('is-drop-target');
      column.addClass('is-drop-target');
      this.targetColumn = column;
    }
    this.position(cards, event.clientY);
  }

  /** The order index the insertion line points at — how many other (non-dragged)
   *  cards precede it in this column. `MAX_SAFE_INTEGER` (append) if not placed. */
  indexIn(cards: HTMLElement): number {
    if (!this.indicator || this.indicator.parentElement !== cards) return Number.MAX_SAFE_INTEGER;
    let index = 0;
    for (const child of Array.from(cards.children)) {
      if (child === this.indicator) return index;
      if (child.classList.contains('ovk-card') && !child.classList.contains('is-dragging')) index += 1;
    }
    return index;
  }

  /** Called from `dragend`/`drop`. Removes every transient drag decoration. */
  clear(root: HTMLElement): void {
    root.removeClass('ovk-dragging-active');
    this.indicator?.remove();
    this.indicator = null;
    this.targetColumn?.removeClass('is-drop-target');
    this.targetColumn = null;
    for (const card of Array.from(root.querySelectorAll('.ovk-card.is-dragging'))) {
      card.classList.remove('is-dragging');
    }
  }

  private position(cards: HTMLElement, clientY: number): void {
    const indicator = this.ensureIndicator();
    const following = (Array.from(cards.querySelectorAll(':scope > .ovk-card:not(.is-dragging)')) as HTMLElement[])
      .find((card) => {
        const box = card.getBoundingClientRect();
        return clientY < box.top + box.height / 2;
      });
    if (following) {
      cards.insertBefore(indicator, following);
      return;
    }
    const empty = cards.querySelector(':scope > .ovk-empty-column');
    if (empty) cards.insertBefore(indicator, empty);
    else cards.appendChild(indicator);
  }

  private ensureIndicator(): HTMLElement {
    if (!this.indicator) this.indicator = createDiv({ cls: 'ovk-drop-indicator' });
    return this.indicator;
  }
}
