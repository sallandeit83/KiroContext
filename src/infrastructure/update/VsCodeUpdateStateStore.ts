import type * as vscode from 'vscode';
import type { UpdateStateStorePort } from '../../domain/ports/UpdatePort';

const LAST_CHECKED_KEY = 'kiroContext.update.lastCheckedAtMs';
const IGNORED_VERSION_KEY = 'kiroContext.update.ignoredVersion';

export class VsCodeUpdateStateStore implements UpdateStateStorePort {
  constructor(private readonly state: vscode.Memento) {}

  getLastCheckedAtMs(): number {
    const raw = this.state.get<unknown>(LAST_CHECKED_KEY);
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
  }

  async setLastCheckedAtMs(timestampMs: number): Promise<void> {
    await this.state.update(LAST_CHECKED_KEY, timestampMs);
  }

  getIgnoredVersion(): string | null {
    const raw = this.state.get<unknown>(IGNORED_VERSION_KEY);
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  }

  async setIgnoredVersion(version: string | null): Promise<void> {
    await this.state.update(IGNORED_VERSION_KEY, version ?? undefined);
  }
}
