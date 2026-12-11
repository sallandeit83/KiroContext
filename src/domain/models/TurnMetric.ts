export type CacheVerdict = 'COLD' | 'HIT' | 'PARTIAL' | 'MISS';

export type CacheMissCause =
  | 'ttl_idle_expiry'
  | 'compaction_or_truncation'
  | 'model_switch'
  | 'effort_change'
  | 'system_injection'
  | 'multimodal_media'
  | 'prefix_drift';

export type DriftReadState = 'full_cold' | 'partial_hit' | 'unreported';

export type ShortGapColdAttribution = 'none' | 'server_cliff_likely' | 'unknown';

export interface TurnStepSignals {
  readonly modelSwitched: boolean;
  readonly effortChanged: boolean;
  readonly hasCompaction: boolean;
  readonly hasMultimodalMedia: boolean;
  readonly hasSystemInjection: boolean;
}

export interface CacheMissCauseCounts {
  readonly ttl_idle_expiry: number;
  readonly compaction_or_truncation: number;
  readonly model_switch: number;
  readonly effort_change: number;
  readonly system_injection: number;
  readonly multimodal_media: number;
  readonly prefix_drift: number;
}

export interface DriftBreakdown {
  readonly fullCold: number;
  readonly partialHit: number;
  readonly unreported: number;
}

export interface ShortGapColdSummary {
  readonly count: number;
  readonly under60sCount: number;
  readonly minGapSec: number | null;
  readonly maxGapSec: number | null;
  readonly shortGapHotCount: number;
  readonly attribution: ShortGapColdAttribution;
}

export interface CacheMissAttributionSummary {
  readonly totalMisses: number;
  readonly byCause: CacheMissCauseCounts;
  readonly driftBreakdown: DriftBreakdown;
  readonly shortGapCold: ShortGapColdSummary;
}

export interface TurnMetric {
  readonly turnIndex: number;
  readonly timestampMs: number;
  readonly stepGapSec: number | null;
  readonly calibrationGapSec?: number | null;
  readonly prevContextPct: number;
  readonly contextPct: number;
  readonly deltaCredit: number;
  readonly totalMainCredit: number;
  readonly outputChars: number;
  readonly adjustedSlope: number | null;
  readonly slopePosition?: number | null;
  readonly verdict: CacheVerdict;
  readonly reason: string;
  readonly missCause?: CacheMissCause;
  readonly driftState?: DriftReadState;
  readonly stepModelId?: string;
  readonly signals?: TurnStepSignals;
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

export type LlmActivityPhase = 'idle' | 'llm_streaming' | 'tool_running';

export interface LlmActivityState {
  readonly phase: LlmActivityPhase;
  readonly lastActivityAtMs: number | null;
  readonly effectiveLastLlmAtMs: number | null;
}

export const LLM_STREAMING_STALE_MS = 180_000;

export function resolveLiveActivityPhase(
  phase: LlmActivityPhase | undefined,
  lastActivityAtMs: number | null | undefined,
  nowMs: number,
  maxStaleMs = LLM_STREAMING_STALE_MS,
): LlmActivityPhase {
  if (!phase || phase === 'idle') {
    return 'idle';
  }
  if (
    phase === 'llm_streaming' &&
    typeof lastActivityAtMs === 'number' &&
    Number.isFinite(lastActivityAtMs) &&
    nowMs - lastActivityAtMs > maxStaleMs
  ) {
    return 'idle';
  }
  return phase;
}

export interface CacheEvaluationReport {
  readonly modelId: string;
  readonly turns: readonly TurnMetric[];
  readonly recentTurns: readonly TurnMetric[];
  readonly kpi: CacheKpiSummary;
  readonly missAttribution: CacheMissAttributionSummary;
  readonly lastLlmAtMs: number | null;
  readonly llmActivity: LlmActivityState;
  readonly firstContextPct: number;
  readonly latestContextPct: number;
  readonly contextWindowTokens: number;
  readonly defaultTtlSec: number;
}
