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

    expect(ttl.ttlSec).toBe(300);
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
    expect(filtered.ttlSec).toBe(300);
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

  it('does not inflate TTL above default from isolated or rare lazy-eviction warm hits (>300s)', () => {
    const calibrator = new EmpiricalTtlCalibrator();

    // Only 1 isolated warm hit above 300s alongside normal <300s hits
    const oneOver = calibrator.computeWindow({
      modelId: 'claude-opus-5.5',
      defaultTtlSec: 300,
      observations: [
        { gapSec: 120, outcome: 'HIT', observedAtMs: 1000, sessionId: 's1' },
        { gapSec: 276, outcome: 'HIT', observedAtMs: 2000, sessionId: 's1' },
        { gapSec: 322, outcome: 'HIT', observedAtMs: 3000, sessionId: 's1' },
      ],
      currentSessionId: 's1',
    });
    expect(oneOver.ttlSec).toBe(300);
    expect(oneOver.source).toBe('default');

    // Even 2 occasional lazy-eviction hits without tight MISS bracket stay conservative at default 300s
    const twoOver = calibrator.computeWindow({
      modelId: 'claude-opus-5.5',
      defaultTtlSec: 300,
      observations: [
        { gapSec: 276, outcome: 'HIT', observedAtMs: 1000, sessionId: 's1' },
        { gapSec: 303, outcome: 'HIT', observedAtMs: 2000, sessionId: 's2' },
        { gapSec: 318, outcome: 'HIT', observedAtMs: 3000, sessionId: 's2' },
      ],
      currentSessionId: 's2',
    });
    expect(twoOver.ttlSec).toBe(300);
    expect(twoOver.source).toBe('default');
  });

  it('extends TTL conservatively using 95% of second-highest warm hit only when >=3 warm hits consistently exceed default', () => {
    const calibrator = new EmpiricalTtlCalibrator();
    const ttl = calibrator.computeWindow({
      modelId: 'claude-opus-5.5',
      defaultTtlSec: 300,
      observations: [
        { gapSec: 480, outcome: 'HIT', observedAtMs: 1000, sessionId: 's1' },
        { gapSec: 540, outcome: 'HIT', observedAtMs: 2000, sessionId: 's1' },
        { gapSec: 580, outcome: 'HIT', observedAtMs: 3000, sessionId: 's2' },
      ],
      currentSessionId: 's2',
    });

    // 95% of second-highest (540) = 513s
    expect(ttl.ttlSec).toBe(513);
    expect(ttl.source).toBe('history');
    expect(ttl.confidence).toBe('medium');
  });

  it('keeps default TTL when bracket [L, U] straddles default without falsifying it (e.g. L=296s, U=381s)', () => {
    const calibrator = new EmpiricalTtlCalibrator();
    const ttl = calibrator.computeWindow({
      modelId: 'claude-opus-5.5',
      defaultTtlSec: 300,
      observations: [
        { gapSec: 274, outcome: 'HIT', observedAtMs: 1000, sessionId: 's1' },
        { gapSec: 296.3, outcome: 'HIT', observedAtMs: 2000, sessionId: 's1' },
        { gapSec: 381.2, outcome: 'MISS', observedAtMs: 3000, sessionId: 's2' },
      ],
      currentSessionId: 's3',
    });

    expect(ttl.ttlSec).toBe(300);
    expect(ttl.lowerBoundSec).toBe(296);
    expect(ttl.upperBoundSec).toBe(381);
    expect(ttl.source).toBe('history');
    expect(ttl.confidence).toBe('medium');
  });

  it('converges to bracket midpoint when [L, U] lies strictly below (with >=2 early MISSes) or strictly above default TTL', () => {
    const calibrator = new EmpiricalTtlCalibrator();

    const tighter = calibrator.computeWindow({
      modelId: 'claude-opus-5.5',
      defaultTtlSec: 300,
      observations: [
        { gapSec: 220, outcome: 'HIT', observedAtMs: 1000, sessionId: 's1' },
        { gapSec: 240, outcome: 'HIT', observedAtMs: 2000, sessionId: 's1' },
        { gapSec: 280, outcome: 'MISS', observedAtMs: 3000, sessionId: 's1' },
        { gapSec: 285, outcome: 'MISS', observedAtMs: 4000, sessionId: 's1' },
      ],
      currentSessionId: 's1',
    });
    expect(tighter.ttlSec).toBe(260);
    expect(tighter.source).toBe('session');

    const wider = calibrator.computeWindow({
      modelId: 'claude-opus-5.5',
      defaultTtlSec: 300,
      observations: [
        { gapSec: 320, outcome: 'HIT', observedAtMs: 1000, sessionId: 's1' },
        { gapSec: 330, outcome: 'HIT', observedAtMs: 2000, sessionId: 's2' },
        { gapSec: 370, outcome: 'MISS', observedAtMs: 3000, sessionId: 's2' },
      ],
      currentSessionId: 's2',
    });
    expect(wider.ttlSec).toBe(350);
    expect(wider.source).toBe('history');
  });

  it('does not pull TTL below default from a single isolated <default boundary MISS (e.g. L=222s, U=294s)', () => {
    const calibrator = new EmpiricalTtlCalibrator();

    const singleEarlyMiss = calibrator.computeWindow({
      modelId: 'claude-opus-5.5',
      defaultTtlSec: 300,
      observations: [
        { gapSec: 182.5, outcome: 'HIT', observedAtMs: 1000, sessionId: 's1' },
        { gapSec: 222.1, outcome: 'HIT', observedAtMs: 2000, sessionId: 's1' },
        { gapSec: 294.1, outcome: 'MISS', observedAtMs: 3000, sessionId: 's1' },
      ],
      currentSessionId: 's1',
    });
    expect(singleEarlyMiss.ttlSec).toBe(300);
    expect(singleEarlyMiss.source).toBe('default');

    // When a second normal >=default MISS also exists, ignore the isolated early MISS and keep 300s
    const withNormalMiss = calibrator.computeWindow({
      modelId: 'claude-opus-5.5',
      defaultTtlSec: 300,
      observations: [
        { gapSec: 222.1, outcome: 'HIT', observedAtMs: 2000, sessionId: 's1' },
        { gapSec: 294.1, outcome: 'MISS', observedAtMs: 3000, sessionId: 's1' },
        { gapSec: 320.0, outcome: 'MISS', observedAtMs: 4000, sessionId: 's2' },
      ],
      currentSessionId: 's2',
    });
    expect(withNormalMiss.ttlSec).toBe(300);
    expect(withNormalMiss.upperBoundSec).toBe(320);
    expect(withNormalMiss.source).toBe('history');
  });
});
