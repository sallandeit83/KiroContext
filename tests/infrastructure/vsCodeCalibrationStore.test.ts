import { describe, expect, it } from 'vitest';
import { VsCodeCalibrationStore } from '../../src/infrastructure/storage/VsCodeCalibrationStore';

describe('VsCodeCalibrationStore', () => {
  it('persists and retrieves per-model TTL observations using Memento-like storage', async () => {
    const backing = new Map<string, unknown>();
    const memento = {
      get<T>(key: string): T | undefined {
        return backing.get(key) as T | undefined;
      },
      async update(key: string, value: unknown): Promise<void> {
        backing.set(key, value);
      },
    };

    const store = new VsCodeCalibrationStore(memento);
    expect(await store.load('claude-opus-5.5')).toBeNull();

    await store.save('claude-opus-5.5', {
      modelId: 'claude-opus-5.5',
      observations: [{ gapSec: 280, outcome: 'HIT', observedAtMs: 1000, sessionId: 's1' }],
      updatedAtMs: 1000,
    });

    const loaded = await store.load('claude-opus-5.5');
    expect(loaded?.observations).toHaveLength(1);
    expect(loaded?.observations[0]?.gapSec).toBe(280);
    expect(backing.has('kiroContext.ttlCalibration.v3.claude-opus-5.5')).toBe(true);
  });
});
