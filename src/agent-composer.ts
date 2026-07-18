/**
 * Cursor-style composer policy: a blank composer during a live turn means
 * "interrupt"; typing restores Send so the user can queue a follow-up.
 */
export type ComposerAction = 'start' | 'send' | 'stop';

export function composerAction(running: boolean, hasText: boolean, hasStarted: boolean): ComposerAction {
  // A live turn necessarily has an active session, even while the session record
  // is still being persisted. Treat any typed draft as a follow-up Send rather
  // than exposing the misleading first-turn "Start agent" action.
  if (running) return hasText ? 'send' : 'stop';
  return hasStarted ? 'send' : 'start';
}
