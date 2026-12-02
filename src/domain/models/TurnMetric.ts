export type CacheVerdict = 'COLD' | 'HIT' | 'PARTIAL' | 'MISS';

export interface TurnMetric {
  readonly turnIndex: number;
  readonly timestampMs: number;
  readonly stepGapSec: number | null;
  readonly prevContextPct: number;
  readonly contextPct: number;
  readonly deltaCredit: number;
  readonly totalMainCredit: number;
  readonly outputChars: number;
  readonly adjustedSlope: number | null;
  readonly verdict: CacheVerdict;
  readonly reason: string;
  readonly estimatedSavedCredit: number;
  readonly refillWasteCredit: number;
  readonly isCalibrationCandidate: boolean;
}

export interface CachePricingBasis {
  readonly modelId: string;
  readonly wWarm: number;
  readonly wCold: number;
  readonly warmToColdRatioPercent: number;
  readonly singleHitSavingsPercent: number;
  readonly coldToWarmMultiplier: number;
}

export interface CacheKpiSummary {
  readonly totalSteps: number;
  readonly coldCount: number;
  readonly hitCount: number;
  readonly partialCount: number;
  readonly missCount: number;
  readonly hitRatePercent: number;
  readonly totalMainCredits: number;
  readonly estimatedSavedCredits: number;
  readonly estimatedSavingsPercent: number;
  readonly refillWasteCredits: number;
  readonly isEstimated: boolean;
  readonly pricingBasis: CachePricingBasis;
}

export interface CacheEvaluationReport {
  readonly modelId: string;
  readonly turns: readonly TurnMetric[];
  readonly recentTurns: readonly TurnMetric[];
  readonly kpi: CacheKpiSummary;
  readonly lastLlmAtMs: number | null;
  readonly latestContextPct: number;
  readonly contextWindowTokens: number;
  readonly defaultTtlSec: number;
}
