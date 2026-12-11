import type {
  CacheMissAttributionSummary,
  CacheMissCause,
  CacheMissCauseCounts,
  DriftBreakdown,
  DriftReadState,
  ShortGapColdAttribution,
  ShortGapColdSummary,
  TurnMetric,
} from '../models/TurnMetric';

export const SHORT_GAP_MIN_SEC = 20;
export const SHORT_GAP_UNDER_SEC = 60;
export const FULL_COLD_SLOPE_POSITION = 0.85;

export interface AttributeMissesOptions {
  readonly effectiveTtlSec: number;
}

export interface AttributeMissesResult {
  readonly turns: TurnMetric[];
  readonly summary: CacheMissAttributionSummary;
}

export function createEmptyMissAttribution(): CacheMissAttributionSummary {
  return {
    totalMisses: 0,
    byCause: {
      ttl_idle_expiry: 0,
      compaction_or_truncation: 0,
      model_switch: 0,
      effort_change: 0,
      system_injection: 0,
      multimodal_media: 0,
      prefix_drift: 0,
    },
    driftBreakdown: {
      fullCold: 0,
      partialHit: 0,
      unreported: 0,
    },
    shortGapCold: {
      count: 0,
      under60sCount: 0,
      minGapSec: null,
      maxGapSec: null,
      shortGapHotCount: 0,
      attribution: 'none',
    },
  };
}

export class CacheMissAttributor {
  attribute(
    turns: readonly TurnMetric[],
    options: AttributeMissesOptions,
  ): AttributeMissesResult {
    const effectiveTtlSec = Math.max(1, options.effectiveTtlSec);

    const byCause: Record<CacheMissCause, number> = {
      ttl_idle_expiry: 0,
      compaction_or_truncation: 0,
      model_switch: 0,
      effort_change: 0,
      system_injection: 0,
      multimodal_media: 0,
      prefix_drift: 0,
    };

    let fullCold = 0;
    let partialHit = 0;
    let unreported = 0;

    let shortGapCount = 0;
    let shortGapUnder60sCount = 0;
    let shortGapMinSec: number | null = null;
    let shortGapMaxSec: number | null = null;
    let shortGapHotCount = 0;
    let totalMisses = 0;

    const attributedTurns: TurnMetric[] = turns.map((turn) => {
      const signals = turn.signals;
      const sameModel = !signals?.modelSwitched;

      if (turn.verdict === 'HIT') {
        if (sameModel && turn.stepGapSec !== null && turn.stepGapSec < SHORT_GAP_MIN_SEC) {
          shortGapHotCount += 1;
        }
        return turn.missCause !== undefined || turn.driftState !== undefined
          ? { ...turn, missCause: undefined, driftState: undefined }
          : turn;
      }

      if (turn.verdict !== 'MISS') {
        return turn.missCause !== undefined || turn.driftState !== undefined
          ? { ...turn, missCause: undefined, driftState: undefined }
          : turn;
      }

      totalMisses += 1;
      const cause = this.resolveCause(turn, effectiveTtlSec);
      byCause[cause] += 1;

      let driftState: DriftReadState | undefined;
      if (cause === 'prefix_drift') {
        driftState = this.resolveDriftState(turn);
        if (driftState === 'full_cold') {
          fullCold += 1;
          if (
            sameModel &&
            turn.stepGapSec !== null &&
            turn.stepGapSec >= SHORT_GAP_MIN_SEC &&
            turn.stepGapSec < effectiveTtlSec
          ) {
            const gapSec = Math.round(turn.stepGapSec);
            shortGapCount += 1;
            if (gapSec <= SHORT_GAP_UNDER_SEC) {
              shortGapUnder60sCount += 1;
            }
            if (shortGapMinSec === null || gapSec < shortGapMinSec) {
              shortGapMinSec = gapSec;
            }
            if (shortGapMaxSec === null || gapSec > shortGapMaxSec) {
              shortGapMaxSec = gapSec;
            }
          }
        } else if (driftState === 'partial_hit') {
          partialHit += 1;
        } else {
          unreported += 1;
        }
      }

      return {
        ...turn,
        missCause: cause,
        driftState,
      };
    });

    const attribution: ShortGapColdAttribution =
      shortGapCount === 0
        ? 'none'
        : shortGapHotCount >= 1 && shortGapUnder60sCount >= 1
          ? 'server_cliff_likely'
          : 'unknown';

    const byCauseSummary: CacheMissCauseCounts = { ...byCause };
    const driftBreakdown: DriftBreakdown = {
      fullCold,
      partialHit,
      unreported,
    };
    const shortGapCold: ShortGapColdSummary = {
      count: shortGapCount,
      under60sCount: shortGapUnder60sCount,
      minGapSec: shortGapMinSec,
      maxGapSec: shortGapMaxSec,
      shortGapHotCount,
      attribution,
    };

    return {
      turns: attributedTurns,
      summary: {
        totalMisses,
        byCause: byCauseSummary,
        driftBreakdown,
        shortGapCold,
      },
    };
  }

  private resolveCause(turn: TurnMetric, effectiveTtlSec: number): CacheMissCause {
    const signals = turn.signals;
    if (signals?.modelSwitched) {
      return 'model_switch';
    }
    if (signals?.effortChanged) {
      return 'effort_change';
    }
    if (signals?.hasCompaction || (turn.prevContextPct > 0 && turn.contextPct < turn.prevContextPct - 2)) {
      return 'compaction_or_truncation';
    }
    const effectiveGapSec = turn.calibrationGapSec ?? turn.stepGapSec;
    if (effectiveGapSec !== null && effectiveGapSec >= effectiveTtlSec) {
      return 'ttl_idle_expiry';
    }
    if (signals?.hasMultimodalMedia) {
      return 'multimodal_media';
    }
    if (signals?.hasSystemInjection) {
      return 'system_injection';
    }
    return 'prefix_drift';
  }

  private resolveDriftState(turn: TurnMetric): DriftReadState {
    if (turn.slopePosition === null || turn.slopePosition === undefined) {
      return 'unreported';
    }
    return turn.slopePosition >= FULL_COLD_SLOPE_POSITION ? 'full_cold' : 'partial_hit';
  }
}
