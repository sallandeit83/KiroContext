import type { EffortChangeRecord, EffortHistoryPort } from '../../domain/ports/EffortHistoryPort';
import type { MementoLike } from './VsCodeCalibrationStore';

interface StoredSessionEffortState {
  readonly lastEffortLevel: string;
  readonly changes: readonly EffortChangeRecord[];
  readonly updatedAtMs: number;
}

type StoredEffortHistoryMap = Record<string, StoredSessionEffortState>;

const STORAGE_KEY = 'kiroContext.effortHistory.v1';
const MAX_TRACKED_SESSIONS = 50;
const MAX_CHANGES_PER_SESSION = 100;

function normalizeEffort(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim().toLowerCase();
  return trimmed || undefined;
}

export class VsCodeEffortHistoryStore implements EffortHistoryPort {
  constructor(private readonly memento: MementoLike) {}

  loadChanges(sessionId: string): EffortChangeRecord[] {
    const map = this.readAll();
    const entry = Object.hasOwn(map, sessionId) ? map[sessionId] : undefined;
    if (!entry || !Array.isArray(entry.changes)) {
      return [];
    }
    return [...entry.changes];
  }

  async recordEffortLevel(
    sessionId: string,
    effortLevel: string | undefined,
    observedAtMs: number,
  ): Promise<EffortChangeRecord[]> {
    const normalized = normalizeEffort(effortLevel);
    if (!sessionId || !normalized) {
      return this.loadChanges(sessionId);
    }

    const map = this.readAll();
    const existing = Object.hasOwn(map, sessionId) ? map[sessionId] : undefined;

    if (!existing) {
      map[sessionId] = {
        lastEffortLevel: normalized,
        changes: [],
        updatedAtMs: observedAtMs,
      };
      await this.writeAll(map);
      return [];
    }

    if (existing.lastEffortLevel === normalized) {
      return [...existing.changes];
    }

    const nextChanges: EffortChangeRecord[] = [
      ...existing.changes,
      {
        timestampMs: observedAtMs,
        previousEffortLevel: existing.lastEffortLevel,
        effortLevel: normalized,
      },
    ].slice(-MAX_CHANGES_PER_SESSION);

    map[sessionId] = {
      lastEffortLevel: normalized,
      changes: nextChanges,
      updatedAtMs: observedAtMs,
    };
    await this.writeAll(map);
    return nextChanges;
  }

  private readAll(): StoredEffortHistoryMap {
    const raw = this.memento.get<StoredEffortHistoryMap>(STORAGE_KEY);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {};
    }
    return { ...raw };
  }

  private async writeAll(map: StoredEffortHistoryMap): Promise<void> {
    const entries = Object.entries(map);
    let trimmed = map;
    if (entries.length > MAX_TRACKED_SESSIONS) {
      entries.sort((a, b) => (b[1]?.updatedAtMs ?? 0) - (a[1]?.updatedAtMs ?? 0));
      trimmed = Object.fromEntries(entries.slice(0, MAX_TRACKED_SESSIONS));
    }
    await this.memento.update(STORAGE_KEY, trimmed);
  }
}
