import type { ObsidianVibeKanbanSettings } from './types';

export type NotificationEvent = 'completion' | 'attention';

export function notificationAllowed(
  settings: Pick<ObsidianVibeKanbanSettings, 'notificationsEnabled' | 'notifyOnCompletion' | 'notifyOnAttention' | 'quietMode'>,
  event: NotificationEvent
): boolean {
  if (!settings.notificationsEnabled || settings.quietMode) return false;
  return event === 'completion' ? settings.notifyOnCompletion : settings.notifyOnAttention;
}

/**
 * Local-only notification adapter. Attention remains durable in card YAML even
 * when desktop permission is absent or quiet mode suppresses the side effect.
 */
export class KanbanNotificationService {
  constructor(private readonly settings: () => ObsidianVibeKanbanSettings) {}

  permission(): NotificationPermission | 'unsupported' {
    const api = (globalThis as { Notification?: typeof Notification }).Notification;
    return api ? api.permission : 'unsupported';
  }

  async requestPermission(): Promise<NotificationPermission | 'unsupported'> {
    const api = (globalThis as { Notification?: typeof Notification }).Notification;
    if (!api) return 'unsupported';
    if (api.permission !== 'default') return api.permission;
    return api.requestPermission();
  }

  emit(event: NotificationEvent, title: string, body: string): boolean {
    const settings = this.settings();
    if (!notificationAllowed(settings, event)) return false;
    const api = (globalThis as { Notification?: typeof Notification }).Notification;
    if (api?.permission === 'granted') {
      const notification = new api(title, { body, tag: `obsidian-vibe-kanban:${event}` });
      notification.onclick = () => {
        const focus = (globalThis as { focus?: () => void }).focus;
        if (typeof focus === 'function') focus();
        notification.close();
      };
    }
    if (settings.notificationSound) this.playTone(event);
    return true;
  }

  private playTone(event: NotificationEvent): void {
    try {
      const RuntimeAudioContext = (globalThis as unknown as {
        AudioContext?: typeof AudioContext;
        webkitAudioContext?: typeof AudioContext;
      }).AudioContext ?? (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!RuntimeAudioContext) return;
      const context = new RuntimeAudioContext();
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.frequency.value = event === 'attention' ? 740 : 520;
      oscillator.type = 'sine';
      gain.gain.setValueAtTime(0.0001, context.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.09, context.currentTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.24);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start();
      oscillator.stop(context.currentTime + 0.25);
      oscillator.onended = () => void context.close();
    } catch {
      // Sound is an optional courtesy; never make workflow state depend on it.
    }
  }
}
