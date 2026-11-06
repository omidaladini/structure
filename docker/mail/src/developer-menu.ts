import type { Key } from 'node:readline';
import type { DeveloperSettings } from './developer.js';

export type MailboxAgent = { id: string; label: string; harness: string; status: string };
export type MenuAction = { mode: 'keep' | 'telegram' } | { mode: 'agent'; target: string } | { retry: true };
export function routingLabel(settings: DeveloperSettings): string {
  return settings.mode === 'keep' ? 'keep + auto-ack' : settings.mode === 'agent' ? `forward to ${settings.target}` : 'forward to Telegram';
}
export class DeveloperMenu {
  open = false;
  choosingAgent = false;
  selected = 0;
  private candidates(agents: MailboxAgent[]) { return agents.filter(a => a.harness !== 'developer'); }
  key(key: Key, settings: DeveloperSettings, agents: MailboxAgent[]): MenuAction | undefined {
    if (key.name === 'escape' || key.name === 'm') { this.open = false; this.choosingAgent = false; return; }
    if (this.choosingAgent) {
      const choices = this.candidates(agents);
      this.selected = Math.max(0, Math.min(this.selected, choices.length - 1));
      if (key.name === 'up') this.selected = Math.max(0, this.selected - 1);
      if (key.name === 'down') this.selected = Math.min(choices.length - 1, this.selected + 1);
      if (key.name === 'return' && choices[this.selected]) return { mode: 'agent', target: choices[this.selected].id };
      return;
    }
    if (key.name === 'k') return { mode: 'keep' };
    if (key.name === 't' && settings.telegram_ready) return { mode: 'telegram' };
    if (key.name === 'a') { this.choosingAgent = true; this.selected = 0; }
    if (key.name === 'r') return { retry: true };
  }
  lines(settings: DeveloperSettings, agents: MailboxAgent[], height: number): string[] {
    if (this.choosingAgent) {
      const choices = this.candidates(agents);
      this.selected = Math.max(0, Math.min(this.selected, choices.length - 1));
      const available = Math.max(1, height - 2);
      const start = Math.max(0, this.selected - available + 1);
      return ["Forward as " + settings.label + ": choose an agent",
        ...choices.slice(start, start + available).map((a, i) => `${start + i === this.selected ? '>' : ' '} ${a.label} (${a.status})`),
        'Up/Down choose | Enter save | Esc close'];
    }
    return [
      `${settings.label} (${settings.id}): ${routingLabel(settings)}`,
      '[K] Keep + auto-ack (default)',
      '[A] Forward as ' + settings.label + ' to an agent',
      settings.telegram_ready ? `[T] Forward to Telegram (${settings.telegram_chat})` : '[T] Telegram unavailable: configure secrets.yaml',
      `[R] Retry Telegram deliveries (${settings.pending} pending)`,
      'Changes apply to new mail. Esc closes.',
    ];
  }
}
