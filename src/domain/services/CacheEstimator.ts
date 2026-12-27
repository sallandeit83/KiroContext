import type { ParsedSessionEvent } from '../models/SessionSnapshot';
import type {
  CacheEvaluationReport,
  CacheVerdict,
  LlmActivityPhase,
  LlmActivityState,
  TurnMetric,
  TurnStepSignals,
} from '../models/TurnMetric';
import { CacheMissAttributor } from './CacheMissAttributor';
import { ModelPricingRegistry, type ModelPricingProfile } from './ModelPricingRegistry';

interface RawLlmStep {
  timestampMs: number;
  requestStartMs?: number;
  mainCredit: number;
  contextPct: number;
  outputChars: number;
  reasoningModelId?: string;
  noteModelName?: string;
  effortLevel?: string;
  hasEffortChange: boolean;
  hasCompaction: boolean;
  hasMultimodalMedia: boolean;
  hasSystemInjection: boolean;
}

export interface CacheEvaluateOptions {
  readonly effectiveTtlSec?: number;
}

const PAIR_WINDOW_MS = 2500;

/** Signals gathered for the LLM step that has not been billed yet. */
const emptyStepDraft = (
  requestStartMs?: number,
): Omit<RawLlmStep, 'timestampMs' | 'mainCredit' | 'contextPct'> => ({
  requestStartMs,
  outputChars: 0,
  hasEffortChange: false,
  hasCompaction: false,
  hasMultimodalMedia: false,
  hasSystemInjection: false,
});

export class CacheEstimator {
  private readonly registry: ModelPricingRegistry;
  private readonly missAttributor: CacheMissAttributor;

  constructor(registry?: ModelPricingRegistry, missAttributor?: CacheMissAttributor) {
    this.registry = registry ?? new ModelPricingRegistry();
    this.missAttributor = missAttributor ?? new CacheMissAttributor();
  }

  evaluate(
    modelId: string,
    events: readonly ParsedSessionEvent[],
    options?: CacheEvaluateOptions,
  ): CacheEvaluationReport {
    const profile = this.registry.resolve(modelId);
    const steps = this.extractLlmSteps(events);
    const rawTurns = this.classifySteps(steps, profile);
    const effectiveTtlSec = options?.effectiveTtlSec ?? profile.defaultTtlSec;
    const attributed = this.missAttributor.attribute(rawTurns, { effectiveTtlSec });
    const turns = attributed.turns;

    const counts: Record<CacheVerdict, number> = { COLD: 0, HIT: 0, PARTIAL: 0, MISS: 0 };
    let estimatedSavedCredits = 0;
    let refillWasteCredits = 0;

    for (const turn of turns) {
      counts[turn.verdict] += 1;
      estimatedSavedCredits += turn.estimatedSavedCredit;
      refillWasteCredits += turn.refillWasteCredit;
    }
    const { COLD: coldCount, HIT: hitCount, PARTIAL: partialCount, MISS: missCount } = counts;

    const evaluableCount = hitCount + partialCount + missCount;
    const hitRatePercent =
      evaluableCount > 0 ? Number(((hitCount / evaluableCount) * 100).toFixed(1)) : 0;

    const totalMainCredits = turns.length > 0 ? turns[turns.length - 1]!.totalMainCredit : 0;
    const baselineWithoutCache = totalMainCredits + estimatedSavedCredits;
    const estimatedSavingsPercent =
      baselineWithoutCache > 0
        ? Number(((estimatedSavedCredits / baselineWithoutCache) * 100).toFixed(1))
        : 0;

    const lastTurn = turns.length > 0 ? turns[turns.length - 1]! : null;
    const lastLlmAtMs = lastTurn ? lastTurn.timestampMs : null;
    const llmActivity = this.extractLlmActivity(events, lastLlmAtMs);
    const warmRatio = profile.wCold > 0 ? profile.wWarm / profile.wCold : 0.28;
    const warmToColdRatioPercent = Number((warmRatio * 100).toFixed(1));
    const singleHitSavingsPercent = Number(((1 - warmRatio) * 100).toFixed(1));
    const coldToWarmMultiplier =
      profile.wWarm > 0 ? Number((profile.wCold / profile.wWarm).toFixed(2)) : 3.5;

    return {
      modelId: profile.modelId,
      turns,
      recentTurns: turns.slice(-15),
      kpi: {
        totalSteps: turns.length,
        coldCount,
        hitCount,
        partialCount,
        missCount,
        hitRatePercent,
        totalMainCredits: Number(totalMainCredits.toFixed(4)),
        estimatedSavedCredits: Number(estimatedSavedCredits.toFixed(4)),
        estimatedSavingsPercent,
        refillWasteCredits: Number(refillWasteCredits.toFixed(4)),
        isEstimated: !profile.calibrated,
        pricingBasis: {
          modelId: profile.modelId,
          wWarm: profile.wWarm,
          wCold: profile.wCold,
          warmToColdRatioPercent,
          singleHitSavingsPercent,
          coldToWarmMultiplier,
        },
      },
      missAttribution: attributed.summary,
      lastLlmAtMs,
      llmActivity,
      firstContextPct: turns.length > 0 ? turns[0]!.contextPct : this.findFirstContextPct(events),
      latestContextPct: lastTurn ? lastTurn.contextPct : this.findLatestContextPct(events),
      contextWindowTokens: profile.contextWindowTokens,
      defaultTtlSec: profile.defaultTtlSec,
    };
  }

  private findFirstContextPct(events: readonly ParsedSessionEvent[]): number {
    for (const evt of events) {
      if (evt.type === 'context_usage' && evt.usagePercentage > 0) {
        return evt.usagePercentage;
      }
    }
    return 0;
  }

  private findLatestContextPct(events: readonly ParsedSessionEvent[]): number {
    for (let i = events.length - 1; i >= 0; i--) {
      const evt = events[i];
      if (evt?.type === 'context_usage') {
        return evt.usagePercentage;
      }
    }
    return 0;
  }

  private extractLlmActivity(
    events: readonly ParsedSessionEvent[],
    lastLlmAtMs: number | null,
  ): LlmActivityState {
    let inTurn = false;
    const pendingToolCalls = new Set<string>();
    let lastActivityAtMs: number | null = lastLlmAtMs;
    let latestLlmOutputAtMs: number | null = null;
    let lastMainCredit: number | null = null;

    const bumpActivity = (ts: number) => {
      if (ts > 0 && (lastActivityAtMs === null || ts > lastActivityAtMs)) {
        lastActivityAtMs = ts;
      }
    };

    const bumpOutput = (ts: number) => {
      if (ts > 0 && (latestLlmOutputAtMs === null || ts > latestLlmOutputAtMs)) {
        latestLlmOutputAtMs = ts;
      }
      bumpActivity(ts);
    };

    for (const event of events) {
      if (
        event.type === 'turn_start' ||
        event.type === 'turn_end' ||
        (event.type === 'session_event' && event.category === 'session_pause')
      ) {
        inTurn = event.type === 'turn_start';
        pendingToolCalls.clear();
        bumpActivity(event.timestampMs);
      } else if (event.type === 'assistant') {
        bumpOutput(event.timestampMs);
      } else if (event.type === 'tool_call') {
        if (event.toolCallId) {
          pendingToolCalls.add(event.toolCallId);
        }
        bumpOutput(event.timestampMs);
      } else if (event.type === 'tool_result') {
        if (event.toolCallId) {
          pendingToolCalls.delete(event.toolCallId);
        }
        bumpActivity(event.timestampMs);
      } else if (event.type === 'credit_split') {
        const isMainAdvance =
          (lastMainCredit === null && event.main > 0) ||
          (lastMainCredit !== null && event.main > lastMainCredit + 1e-9);
        if (isMainAdvance) {
          lastMainCredit = event.main;
          bumpActivity(event.timestampMs);
        }
      } else if (event.type === 'context_usage') {
        bumpActivity(event.timestampMs);
      }
    }

    const phase: LlmActivityPhase = !inTurn
      ? 'idle'
      : pendingToolCalls.size > 0
        ? 'tool_running'
        : 'llm_streaming';

    let effectiveLastLlmAtMs: number | null = lastLlmAtMs;
    if (
      latestLlmOutputAtMs !== null &&
      (effectiveLastLlmAtMs === null || latestLlmOutputAtMs > effectiveLastLlmAtMs)
    ) {
      effectiveLastLlmAtMs = latestLlmOutputAtMs;
    }

    return {
      phase,
      lastActivityAtMs,
      effectiveLastLlmAtMs,
    };
  }

  private extractLlmSteps(events: readonly ParsedSessionEvent[]): RawLlmStep[] {
    const steps: RawLlmStep[] = [];
    let draft = emptyStepDraft();
    let pendingCredit: { timestampMs: number; main: number } | null = null;
    let pendingUsage: { timestampMs: number; pct: number } | null = null;
    let lastKnownPct = 0;
    let lastMainCredit: number | null = null;
    let nextStepRequestStartMs: number | undefined;
    let hasSeenCurrentStepOutput = false;

    const later = (ts: number, current: number | undefined): number | undefined =>
      ts > 0 && (current === undefined || ts > current) ? ts : current;
    const recordRequestTrigger = (ts: number) => {
      draft.requestStartMs = later(ts, draft.requestStartMs);
    };

    const flushStep = (timestampMs: number, mainCredit: number, contextPct: number) => {
      steps.push({ ...draft, timestampMs, mainCredit, contextPct });
      draft = emptyStepDraft(nextStepRequestStartMs);
      pendingCredit = null;
      pendingUsage = null;
      nextStepRequestStartMs = undefined;
      hasSeenCurrentStepOutput = false;
    };

    for (const event of events) {
      const hasSeenStep = steps.length > 0 || pendingCredit !== null;

      if (event.type === 'assistant') {
        hasSeenCurrentStepOutput = true;
        draft.outputChars += event.chars;
        draft.reasoningModelId = event.reasoningModelId || draft.reasoningModelId;
        draft.effortLevel = event.effortLevel || draft.effortLevel;
        continue;
      }
      if (event.type === 'effort_level_change') {
        draft.effortLevel = event.effortLevel || draft.effortLevel;
        if (
          hasSeenStep &&
          (!event.previousEffortLevel || event.previousEffortLevel !== event.effortLevel)
        ) {
          draft.hasEffortChange = true;
        }
        continue;
      }
      if (event.type === 'tool_call') {
        hasSeenCurrentStepOutput = true;
        draft.outputChars += event.argsChars;
        continue;
      }
      if (event.type === 'turn_start') {
        recordRequestTrigger(event.timestampMs);
        continue;
      }
      if (event.type === 'user' || event.type === 'tool_result') {
        // A fast tool_result emitted after assistant/tool_call but before credit_split
        // triggers the NEXT LLM step and must not overwrite the current step's request start.
        if (event.type === 'tool_result' && hasSeenCurrentStepOutput) {
          nextStepRequestStartMs = later(event.timestampMs, nextStepRequestStartMs);
        } else {
          recordRequestTrigger(event.timestampMs);
        }
        if (hasSeenStep && event.hasImages) {
          draft.hasMultimodalMedia = true;
        }
        continue;
      }
      if (event.type === 'compaction') {
        if (hasSeenStep) {
          draft.hasCompaction = true;
        }
        continue;
      }
      if (
        event.type === 'steering_inclusion' ||
        event.type === 'session_start' ||
        event.type === 'hook_invoked'
      ) {
        if (hasSeenStep) {
          draft.hasSystemInjection = true;
        }
        continue;
      }
      if (event.type === 'agent_note') {
        draft.noteModelName = event.modelName || draft.noteModelName;
        if (hasSeenStep && event.isSystemInjection) {
          draft.hasSystemInjection = true;
        }
        continue;
      }
      if (event.type === 'credit_split') {
        // Ignore auxiliary/delegated-only credit updates where main model credit did not advance
        if (lastMainCredit !== null && event.main <= lastMainCredit + 1e-9) {
          continue;
        }
        if (lastMainCredit === null && event.main <= 0) {
          continue;
        }
        lastMainCredit = event.main;

        if (pendingCredit !== null) {
          flushStep(pendingCredit.timestampMs, pendingCredit.main, lastKnownPct);
        }
        if (pendingUsage !== null && Math.abs(event.timestampMs - pendingUsage.timestampMs) <= PAIR_WINDOW_MS) {
          const ts = Math.max(event.timestampMs, pendingUsage.timestampMs);
          lastKnownPct = pendingUsage.pct;
          flushStep(ts, event.main, pendingUsage.pct);
        } else {
          pendingCredit = { timestampMs: event.timestampMs, main: event.main };
          pendingUsage = null;
        }
        continue;
      }
      if (event.type === 'context_usage') {
        lastKnownPct = event.usagePercentage;
        if (pendingCredit !== null && Math.abs(event.timestampMs - pendingCredit.timestampMs) <= PAIR_WINDOW_MS) {
          const ts = Math.max(event.timestampMs, pendingCredit.timestampMs);
          flushStep(ts, pendingCredit.main, event.usagePercentage);
        } else {
          pendingUsage = { timestampMs: event.timestampMs, pct: event.usagePercentage };
        }
      }
    }

    if (pendingCredit !== null) {
      flushStep(pendingCredit.timestampMs, pendingCredit.main, lastKnownPct);
    }

    return steps;
  }

  private classifySteps(steps: readonly RawLlmStep[], profile: ModelPricingProfile): TurnMetric[] {
    const turns: TurnMetric[] = [];
    let activeReasoningModelId: string | undefined;
    let activeNoteModelName: string | undefined;
    let activeEffortLevel: string | undefined;

    for (let i = 0; i < steps.length; i++) {
      const cur = steps[i]!;
      const prev = i > 0 ? steps[i - 1]! : null;
      const turnIndex = i + 1;

      const prevReasoningModelId = activeReasoningModelId;
      const prevNoteModelName = activeNoteModelName;
      const prevEffortLevel = activeEffortLevel;
      if (cur.reasoningModelId) {
        activeReasoningModelId = cur.reasoningModelId;
      }
      if (cur.noteModelName) {
        activeNoteModelName = cur.noteModelName;
      }
      if (cur.effortLevel) {
        activeEffortLevel = cur.effortLevel;
      }

      const modelSwitched = Boolean(
        (prevReasoningModelId &&
          activeReasoningModelId &&
          prevReasoningModelId !== activeReasoningModelId) ||
          (!prevReasoningModelId &&
            !activeReasoningModelId &&
            prevNoteModelName &&
            activeNoteModelName &&
            prevNoteModelName !== activeNoteModelName),
      );
      const effortChanged = Boolean(
        cur.hasEffortChange ||
          (prevEffortLevel && activeEffortLevel && prevEffortLevel !== activeEffortLevel),
      );

      const stepProfile = activeReasoningModelId
        ? this.registry.resolve(activeReasoningModelId)
        : profile;
      const slopeSpread = Math.max(1e-6, stepProfile.wCold - stepProfile.wWarm);

      const base = {
        turnIndex,
        timestampMs: cur.timestampMs,
        contextPct: cur.contextPct,
        totalMainCredit: cur.mainCredit,
        outputChars: cur.outputChars,
        stepModelId: activeReasoningModelId,
      };
      const unmeasured = {
        adjustedSlope: null,
        slopePosition: null,
        estimatedSavedCredit: 0,
        isCalibrationCandidate: false,
      };

      if (!prev || prev.contextPct <= 0) {
        turns.push({
          ...base,
          ...unmeasured,
          stepGapSec: null,
          calibrationGapSec: null,
          prevContextPct: 0,
          deltaCredit: cur.mainCredit,
          verdict: 'COLD',
          reason: '首轮冷启动',
          refillWasteCredit: 0,
        });
        continue;
      }

      const deltaCredit = Math.max(0, cur.mainCredit - prev.mainCredit);
      const stepGapSec = Math.max(0, (cur.timestampMs - prev.timestampMs) / 1000);
      const hasValidCurRequestStart =
        cur.requestStartMs !== undefined &&
        cur.requestStartMs >= prev.timestampMs &&
        cur.requestStartMs <= cur.timestampMs;
      const minCalibrationGapSec = hasValidCurRequestStart
        ? Math.max(0, (cur.requestStartMs! - prev.timestampMs) / 1000)
        : stepGapSec;
      const hasValidPrevRequestStart =
        prev.requestStartMs !== undefined &&
        prev.requestStartMs <= prev.timestampMs &&
        prev.timestampMs - prev.requestStartMs <= 600_000;
      const maxCalibrationGapSec =
        hasValidCurRequestStart && hasValidPrevRequestStart
          ? Math.max(minCalibrationGapSec, (cur.requestStartMs! - prev.requestStartMs!) / 1000)
          : minCalibrationGapSec;
      const prevPct = prev.contextPct;
      const curPct = cur.contextPct;
      const signals: TurnStepSignals = {
        modelSwitched,
        effortChanged,
        hasCompaction: cur.hasCompaction || curPct < prevPct - 2,
        hasMultimodalMedia: cur.hasMultimodalMedia,
        hasSystemInjection: cur.hasSystemInjection,
      };

      if (curPct < prevPct - 2) {
        turns.push({
          ...base,
          ...unmeasured,
          stepGapSec,
          calibrationGapSec: minCalibrationGapSec,
          prevContextPct: prevPct,
          deltaCredit,
          verdict: 'MISS',
          reason: `上下文压缩/重置 (${prevPct.toFixed(1)}% → ${curPct.toFixed(1)}%)`,
          signals,
          refillWasteCredit: Math.max(0, slopeSpread * Math.min(prevPct, curPct)),
        });
        continue;
      }

      const deltaPct = Math.max(0, curPct - prevPct);
      const outputCost = stepProfile.wOut * (cur.outputChars / 1000);
      const deltaInputCost = stepProfile.wDeltaPct * deltaPct;
      const adjustedSlope = (deltaCredit - outputCost - deltaInputCost) / prevPct;
      const position = (adjustedSlope - stepProfile.wWarm) / slopeSpread;

      let verdict: CacheVerdict;
      let reason: string;
      let estimatedSavedCredit = 0;
      let refillWasteCredit = 0;

      const isLowSnrSmallContextJump = prevPct < 6 && deltaPct > prevPct * 0.25;

      if (position <= 0.35) {
        verdict = 'HIT';
        reason = `热命中斜率 ${adjustedSlope.toFixed(4)} cr/%`;
        estimatedSavedCredit = Math.max(0, slopeSpread * prevPct);
      } else if (position >= 0.65 && !isLowSnrSmallContextJump) {
        verdict = 'MISS';
        reason = `冷重填斜率 ${adjustedSlope.toFixed(4)} cr/%`;
        refillWasteCredit = Math.max(0, slopeSpread * prevPct);
      } else if (position >= 0.65 && isLowSnrSmallContextJump) {
        verdict = 'PARTIAL';
        reason = `小上下文大增量（低信噪比，不计失效）`;
      } else {
        verdict = 'PARTIAL';
        reason = `灰区部分命中 ${adjustedSlope.toFixed(4)} cr/%`;
        estimatedSavedCredit = Math.max(
          0,
          (stepProfile.wCold - Math.max(stepProfile.wWarm, adjustedSlope)) * prevPct,
        );
      }

      // Bounds discipline for TTL estimation:
      // - HIT provides a lower bound L: use conservative min gap (prev completion -> cur request start).
      // - MISS provides an upper bound U: include prior step's generation duration (prev request start -> cur request start)
      //   because prompt cache TTL starts when the prior request enters prefill, not when streaming finishes.
      const calibrationGapSec = verdict === 'MISS' ? maxCalibrationGapSec : minCalibrationGapSec;

      const outputDominant = deltaCredit <= 0 || outputCost >= 0.6 * deltaCredit;
      const hasNonIdleCauseSignal =
        signals.modelSwitched ||
        signals.effortChanged ||
        signals.hasCompaction ||
        signals.hasMultimodalMedia ||
        signals.hasSystemInjection;
      const isCalibrationCandidate =
        stepProfile.calibrated &&
        prevPct >= 8 &&
        !outputDominant &&
        !hasNonIdleCauseSignal &&
        calibrationGapSec > 0 &&
        calibrationGapSec <= 3600 &&
        (verdict === 'HIT' || verdict === 'MISS');

      turns.push({
        ...base,
        stepGapSec,
        calibrationGapSec,
        prevContextPct: prevPct,
        deltaCredit,
        adjustedSlope: Number(adjustedSlope.toFixed(5)),
        slopePosition: Number(position.toFixed(4)),
        verdict,
        reason,
        signals,
        estimatedSavedCredit,
        refillWasteCredit,
        isCalibrationCandidate,
      });
    }

    return turns;
  }
}
