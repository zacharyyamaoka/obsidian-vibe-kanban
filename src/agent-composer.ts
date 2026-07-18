/**
 * Cursor-style composer policy: a blank composer during a live turn means
 * "interrupt"; typing restores Send so the user can queue a follow-up.
 */
export type ComposerAction = 'start' | 'send' | 'stop';

export function composerAction(running: boolean, hasText: boolean, hasStarted: boolean): ComposerAction {
  if (running && !hasText) return 'stop';
  return hasStarted ? 'send' : 'start';
}
