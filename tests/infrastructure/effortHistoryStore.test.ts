import { describe, expect, it } from 'vitest';
import type { ParsedSessionEvent } from '../../src/domain/models/SessionSnapshot';
import type { EffortChangeRecord } from '../../src/domain/ports/EffortHistoryPort';
import {
  computeEffortChangeTimestampMs,
  mergeEventsWithEffortChanges,
} from '../../src/domain/services/EffortChanges';
import { VsCodeEffortHistoryStore } from '../../src/infrastructure/storage/VsCodeEffortHistoryStore';
import type { MementoLike } from '../../src/infrastructure/storage/VsCodeCalibrationStore';

class MemoryMemento implements MementoLike {
  private readonly data = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }
  async update(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }
}

describe('VsCodeEffortHistoryStore', () => {
  it('records baseline effortLevel without emitting a change, then persists subsequent transitions', async () => {
    const memento = new MemoryMemento();
    const store = new VsCodeEffortHistoryStore(memento);

    const first = await store.recordEffortLevel('sess_1', 'high', 1000);
    expect(first).toEqual([]);

    const same = await store.recordEffortLevel('sess_1', 'HIGH', 2000);
    expect(same).toEqual([]);

    const changed = await store.recordEffortLevel('sess_1', 'low', 3000);
    expect(changed).toEqual([
      { timestampMs: 3000, previousEffortLevel: 'high', effortLevel: 'low' },
    ]);

    const changedAgain = await store.recordEffortLevel('sess_1', 'medium', 4000);
    expect(changedAgain).toEqual([
      { timestampMs: 3000, previousEffortLevel: 'high', effortLevel: 'low' },
      { timestampMs: 4000, previousEffortLevel: 'low', effortLevel: 'medium' },
    ]);

    // Reload with a fresh store instance backed by the same memento
    const reloadedStore = new VsCodeEffortHistoryStore(memento);
    expect(reloadedStore.loadChanges('sess_1')).toEqual(changedAgain);
  });

  it('stably merges effort_level_change records into session events by timestamp without disturbing existing order', () => {
    const events: ParsedSessionEvent[] = [
      { type: 'credit_split', timestampMs: 1000, main: 2.0, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: 1005, usagePercentage: 12 },
      { type: 'user', timestampMs: 5000, content: 'OK', chars: 2, cjkChars: 0 },
      { type: 'credit_split', timestampMs: 6000, main: 3.5, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: 6005, usagePercentage: 12.1 },
    ];
    const changes: EffortChangeRecord[] = [
      { timestampMs: 4500, previousEffortLevel: 'high', effortLevel: 'medium' },
    ];

    const merged = mergeEventsWithEffortChanges(events, changes);
    expect(merged.map((e) => e.type)).toEqual([
      'credit_split',
      'context_usage',
      'effort_level_change',
      'user',
      'credit_split',
      'context_usage',
    ]);
  });

  it('anchors effort change timestamp before newly arrived credit_split when meta change and turn completion race', () => {
    const deltaEvents: ParsedSessionEvent[] = [
      { type: 'user', timestampMs: 5000, content: 'OK', chars: 2, cjkChars: 0 },
      { type: 'credit_split', timestampMs: 6000, main: 3.5, delegated: 0, auxiliary: 0 },
    ];

    const ts = computeEffortChangeTimestampMs(6200, deltaEvents);
    expect(ts).toBe(4999);
  });
});
