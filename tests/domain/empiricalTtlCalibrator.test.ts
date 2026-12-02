import { describe, expect, it } from 'vitest';
import { EmpiricalTtlCalibrator } from '../../src/domain/services/EmpiricalTtlCalibrator';

describe('EmpiricalTtlCalibrator', () => {
  it('falls back to default 300s with low confidence when samples are insufficient', () => {
    const calibrator = new EmpiricalTtlCalibrator();
    const ttl = calibrator.computeWindow({
      modelId: 'claude-opus-5.5',
      defaultTtlSec: 300,
      observations: [
        { gapSec: 120, outcome: 'HIT', observedAtMs: 1000, sessionId: 's1' },
      ],
      currentSessionId: 's1',
    });

    expect(ttl.ttlSec).toBe(300);
    expect(ttl.source).toBe('default');
    expect(ttl.confidence).toBe('low');
  });

  it('converges empirical TTL between confirmed warm lower bound L and cold upper bound U across sessions', () => {
    const calibrator = new EmpiricalTtlCalibrator();
    const ttl = calibrator.computeWindow({
      modelId: 'claude-opus-5.5',
      defaultTtlSec: 300,
      observations: [
        { gapSec: 260, outcome: 'HIT', observedAtMs: 1000, sessionId: 's1' },
        { gapSec: 295, outcome: 'HIT', observedAtMs: 2000, sessionId: 's1' },
        { gapSec: 325, outcome: 'MISS', observedAtMs: 3000, sessionId: 's2' },
        { gapSec: 340, outcome: 'MISS', observedAtMs: 4000, sessionId: 's2' },
      ],
      currentSessionId: 's2',
    });

    expect(ttl.ttlSec).toBe(310);
    expect(ttl.lowerBoundSec).toBe(295);
    expect(ttl.upperBoundSec).toBe(325);
    expect(ttl.source).toBe('history');
    expect(ttl.confidence).toBe('high');
  });

  it('filters out anomalous early MISS below confirmed warm hits and honors explicit TTL override', () => {
    const calibrator = new EmpiricalTtlCalibrator();
    const filtered = calibrator.computeWindow({
      modelId: 'claude-opus-5.5',
      defaultTtlSec: 300,
      observations: [
        { gapSec: 270, outcome: 'HIT', observedAtMs: 1000, sessionId: 's1' },
        { gapSec: 290, outcome: 'HIT', observedAtMs: 2000, sessionId: 's1' },
        { gapSec: 45, outcome: 'MISS', observedAtMs: 2500, sessionId: 's1' }, // anomalous server eviction
        { gapSec: 330, outcome: 'MISS', observedAtMs: 3000, sessionId: 's1' },
      ],
      currentSessionId: 's1',
    });

    expect(filtered.lowerBoundSec).toBe(290);
    expect(filtered.upperBoundSec).toBe(330);
    expect(filtered.ttlSec).toBe(310);
    expect(filtered.source).toBe('session');

    const explicit = calibrator.computeWindow({
      modelId: 'claude-opus-5.5',
      defaultTtlSec: 300,
      observations: [],
      currentSessionId: 's1',
      explicitTtlSec: 600,
    });
    expect(explicit.ttlSec).toBe(600);
    expect(explicit.source).toBe('explicit');
    expect(explicit.confidence).toBe('high');
  });

  it('does not distort TTL toward huge overnight MISS gaps when bracket [L, U] is wide around default', () => {
    const calibrator = new EmpiricalTtlCalibrator();
    const ttl = calibrator.computeWindow({
      modelId: 'claude-opus-5.5',
      defaultTtlSec: 300,
      observations: [
        { gapSec: 210, outcome: 'HIT', observedAtMs: 1000, sessionId: 's1' },
        { gapSec: 240, outcome: 'HIT', observedAtMs: 2000, sessionId: 's1' },
        { gapSec: 42432, outcome: 'MISS', observedAtMs: 3000, sessionId: 's1' },
      ],
      currentSessionId: 's1',
    });

    expect(ttl.ttlSec).toBe(300);
    expect(ttl.source).toBe('default');
    expect(ttl.confidence).toBe('low');
  });
});
