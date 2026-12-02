import { describe, expect, it } from 'vitest';
import type { TurnMetric } from '../../src/domain/models/TurnMetric';
import { CacheMissAttributor } from '../../src/domain/services/CacheMissAttributor';

function makeTurn(overrides: Partial<TurnMetric> & { turnIndex: number }): TurnMetric {
  return {
    timestampMs: overrides.turnIndex * 60_000,
    stepGapSec: overrides.turnIndex === 1 ? null : 60,
    prevContextPct: overrides.turnIndex === 1 ? 0 : 20,
    contextPct: 22,
    deltaCredit: 0.8,
    totalMainCredit: overrides.turnIndex * 1.0,
    outputChars: 200,
    adjustedSlope: 0.035,
    slopePosition: 0.0,
    verdict: overrides.turnIndex === 1 ? 'COLD' : 'HIT',
    reason: '热命中',
    estimatedSavedCredit: 0,
    refillWasteCredit: 0,
    isCalibrationCandidate: true,
    ...overrides,
  };
}

describe('CacheMissAttributor', () => {
  it('attributes MISS turns across all 6 causes with agy-dart priority order', () => {
    const attributor = new CacheMissAttributor();
    const turns: TurnMetric[] = [
      makeTurn({ turnIndex: 1, verdict: 'COLD', stepGapSec: null }),
      // 1. model_switch beats compaction, ttl, media, system_injection
      makeTurn({
        turnIndex: 2,
        verdict: 'MISS',
        stepGapSec: 500,
        prevContextPct: 40,
        contextPct: 15,
        slopePosition: 1.0,
        signals: {
          modelSwitched: true,
          hasCompaction: true,
          hasMultimodalMedia: true,
          hasSystemInjection: true,
        },
      }),
      // 2. compaction_or_truncation beats ttl, media, system_injection
      makeTurn({
        turnIndex: 3,
        verdict: 'MISS',
        stepGapSec: 450,
        prevContextPct: 50,
        contextPct: 18,
        slopePosition: null,
        signals: {
          modelSwitched: false,
          hasCompaction: true,
          hasMultimodalMedia: true,
          hasSystemInjection: true,
        },
      }),
      // 3. ttl_idle_expiry beats media and system_injection
      makeTurn({
        turnIndex: 4,
        verdict: 'MISS',
        stepGapSec: 320,
        slopePosition: 0.98,
        signals: {
          modelSwitched: false,
          hasCompaction: false,
          hasMultimodalMedia: true,
          hasSystemInjection: true,
        },
      }),
      // 4. multimodal_media beats system_injection
      makeTurn({
        turnIndex: 5,
        verdict: 'MISS',
        stepGapSec: 45,
        slopePosition: 0.95,
        signals: {
          modelSwitched: false,
          hasCompaction: false,
          hasMultimodalMedia: true,
          hasSystemInjection: true,
        },
      }),
      // 5. system_injection when gap < TTL and no media/compaction/model switch
      makeTurn({
        turnIndex: 6,
        verdict: 'MISS',
        stepGapSec: 50,
        slopePosition: 0.92,
        signals: {
          modelSwitched: false,
          hasCompaction: false,
          hasMultimodalMedia: false,
          hasSystemInjection: true,
        },
      }),
      // 6a. prefix_drift full_cold (position >= 0.85)
      makeTurn({
        turnIndex: 7,
        verdict: 'MISS',
        stepGapSec: 37,
        slopePosition: 0.96,
      }),
      // 6b. prefix_drift partial_hit (0.65 <= position < 0.85)
      makeTurn({
        turnIndex: 8,
        verdict: 'MISS',
        stepGapSec: 42,
        slopePosition: 0.72,
      }),
      // 6c. prefix_drift unreported (slopePosition null, not compaction)
      makeTurn({
        turnIndex: 9,
        verdict: 'MISS',
        stepGapSec: 55,
        slopePosition: null,
      }),
      // PARTIAL and HIT turns are NOT counted as busts
      makeTurn({
        turnIndex: 10,
        verdict: 'PARTIAL',
        stepGapSec: 30,
        slopePosition: 0.5,
      }),
    ];

    const result = attributor.attribute(turns, { effectiveTtlSec: 300 });

    expect(result.turns[1]?.missCause).toBe('model_switch');
    expect(result.turns[2]?.missCause).toBe('compaction_or_truncation');
    expect(result.turns[3]?.missCause).toBe('ttl_idle_expiry');
    expect(result.turns[4]?.missCause).toBe('multimodal_media');
    expect(result.turns[5]?.missCause).toBe('system_injection');
    expect(result.turns[6]?.missCause).toBe('prefix_drift');
    expect(result.turns[6]?.driftState).toBe('full_cold');
    expect(result.turns[7]?.missCause).toBe('prefix_drift');
    expect(result.turns[7]?.driftState).toBe('partial_hit');
    expect(result.turns[8]?.missCause).toBe('prefix_drift');
    expect(result.turns[8]?.driftState).toBe('unreported');
    expect(result.turns[9]?.missCause).toBeUndefined();

    expect(result.summary.totalMisses).toBe(8);
    expect(result.summary.byCause).toEqual({
      ttl_idle_expiry: 1,
      compaction_or_truncation: 1,
      model_switch: 1,
      system_injection: 1,
      multimodal_media: 1,
      prefix_drift: 3,
    });
    expect(result.summary.driftBreakdown).toEqual({
      fullCold: 1,
      partialHit: 1,
      unreported: 1,
    });
  });

  it('detects server_cliff_likely when short-gap (20s..60s) full-cold prefix_drift coexists with <20s warm HIT', () => {
    const attributor = new CacheMissAttributor();
    const turns: TurnMetric[] = [
      makeTurn({ turnIndex: 1, verdict: 'COLD', stepGapSec: null }),
      makeTurn({ turnIndex: 2, verdict: 'HIT', stepGapSec: 12 }),
      makeTurn({ turnIndex: 3, verdict: 'MISS', stepGapSec: 37, slopePosition: 0.99 }),
    ];

    const result = attributor.attribute(turns, { effectiveTtlSec: 300 });

    expect(result.summary.shortGapCold).toEqual({
      count: 1,
      under60sCount: 1,
      minGapSec: 37,
      maxGapSec: 37,
      shortGapHotCount: 1,
      attribution: 'server_cliff_likely',
    });
  });

  it('classifies short-gap full-cold miss as unknown when there is no <20s warm HIT or gap exceeds 60s', () => {
    const attributor = new CacheMissAttributor();
    const turns: TurnMetric[] = [
      makeTurn({ turnIndex: 1, verdict: 'COLD', stepGapSec: null }),
      makeTurn({ turnIndex: 2, verdict: 'HIT', stepGapSec: 45 }),
      makeTurn({ turnIndex: 3, verdict: 'MISS', stepGapSec: 120, slopePosition: 0.95 }),
    ];

    const result = attributor.attribute(turns, { effectiveTtlSec: 300 });

    expect(result.summary.shortGapCold).toEqual({
      count: 1,
      under60sCount: 0,
      minGapSec: 120,
      maxGapSec: 120,
      shortGapHotCount: 0,
      attribution: 'unknown',
    });
  });

  it('ignores <20s misses and partial_hit drift turns for shortGapColdSummary', () => {
    const attributor = new CacheMissAttributor();
    const turns: TurnMetric[] = [
      makeTurn({ turnIndex: 1, verdict: 'COLD', stepGapSec: null }),
      makeTurn({ turnIndex: 2, verdict: 'HIT', stepGapSec: 10 }),
      makeTurn({ turnIndex: 3, verdict: 'MISS', stepGapSec: 15, slopePosition: 0.95 }),
      makeTurn({ turnIndex: 4, verdict: 'MISS', stepGapSec: 40, slopePosition: 0.72 }),
    ];

    const result = attributor.attribute(turns, { effectiveTtlSec: 300 });

    expect(result.summary.shortGapCold.count).toBe(0);
    expect(result.summary.shortGapCold.attribution).toBe('none');
  });
});
