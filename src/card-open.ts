/**
 * How a freshly created card is opened so the user can name it immediately.
 *
 * Two pure, testable seams live here because the behaviour is subtle and has
 * regressed before (OVK-53): a new card must open with its inline title (the
 * card's H1) focused *and* fully selected, exactly like Obsidian's own Ctrl+N,
 * so the user just types the name — no second click, no clearing the placeholder.
 */

/**
 * The `openFile` open-state that lands the cursor on a note's inline title with
 * every character selected. `eState: { rename: 'all' }` is the same ephemeral
 * state Obsidian sets when *it* creates a note, so the title arrives highlighted;
 * `state.mode: 'source'` forces the editing view so there is a title to rename.
 *
 * Structurally an Obsidian `OpenViewState` — kept obsidian-import-free so it can
 * be unit-tested without the app runtime.
 */
export interface CardOpenState {
  active: boolean;
  state: { mode: 'source' };
  eState: { rename: 'all' };
}

/**
 * Build the open-state for a card. Returns `undefined` (Obsidian's own default
 * open behaviour) unless `focusTitle` is set, in which case the returned state
 * selects the inline title for immediate renaming.
 */
export function cardOpenState(focusTitle: boolean): CardOpenState | undefined {
  if (!focusTitle) return undefined;
  return { active: true, state: { mode: 'source' }, eState: { rename: 'all' } };
}

/** The two focus-affecting steps of opening a just-created card. */
export interface FreshCardOpen {
  /** Reveal the card's agent dock — activates the right sidebar, taking focus. */
  revealAgentDock: () => void | Promise<void>;
  /** Open the card and focus + select its inline title for immediate renaming. */
  focusCardTitle: () => void | Promise<void>;
}

/**
 * Open a just-created "Untitled" card so the user can type its name at once.
 *
 * The ordering is load-bearing. `revealAgentDock` activates the right sidebar,
 * which moves focus off the editor. If it ran *after* the title focus it would
 * steal the inline-title rename selection, and the card would open with nothing
 * highlighted — the exact regression OVK-53 reports. So the dock is revealed
 * FIRST and focusing the title is always the LAST focus-affecting step.
 */
export async function openFreshCard(steps: FreshCardOpen): Promise<void> {
  await steps.revealAgentDock();
  await steps.focusCardTitle();
}
