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

    let coldCount = 0;
    let hitCount = 0;
    let partialCount = 0;
    let missCount = 0;
    let estimatedSavedCredits = 0;
    let refillWasteCredits = 0;

    for (const turn of turns) {
      if (turn.verdict === 'COLD') {
        coldCount += 1;
      } else if (turn.verdict === 'HIT') {
        hitCount += 1;
      } else if (turn.verdict === 'PARTIAL') {
        partialCount += 1;
      } else {
        missCount += 1;
      }
      estimatedSavedCredits += turn.estimatedSavedCredit;
      refillWasteCredits += turn.refillWasteCredit;
    }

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

    for (const event of events) {
      if (event.type === 'turn_start') {
        inTurn = true;
        pendingToolCalls.clear();
        bumpActivity(event.timestampMs);
      } else if (event.type === 'turn_end') {
        inTurn = false;
        pendingToolCalls.clear();
        bumpActivity(event.timestampMs);
      } else if (event.type === 'session_event') {
        if (event.category === 'session_pause') {
          inTurn = false;
          pendingToolCalls.clear();
          bumpActivity(event.timestampMs);
        }
      } else if (event.type === 'assistant') {
        if (event.timestampMs > 0 && (latestLlmOutputAtMs === null || event.timestampMs > latestLlmOutputAtMs)) {
          latestLlmOutputAtMs = event.timestampMs;
        }
        bumpActivity(event.timestampMs);
      } else if (event.type === 'tool_call') {
        if (event.toolCallId) {
          pendingToolCalls.add(event.toolCallId);
        }
        if (event.timestampMs > 0 && (latestLlmOutputAtMs === null || event.timestampMs > latestLlmOutputAtMs)) {
          latestLlmOutputAtMs = event.timestampMs;
        }
        bumpActivity(event.timestampMs);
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
    let pendingOutputChars = 0;
    let pendingCredit: { timestampMs: number; main: number } | null = null;
    let pendingUsage: { timestampMs: number; pct: number } | null = null;
    let lastKnownPct = 0;
    let lastMainCredit: number | null = null;
    let pendingReasoningModelId: string | undefined;
    let pendingNoteModelName: string | undefined;
    let pendingEffortLevel: string | undefined;
    let pendingEffortChange = false;
    let pendingCompaction = false;
    let pendingMultimodalMedia = false;
    let pendingSystemInjection = false;
    let pendingRequestStartMs: number | undefined;
    let nextStepRequestStartMs: number | undefined;
    let hasSeenCurrentStepOutput = false;

    const recordRequestTrigger = (ts: number) => {
      if (ts > 0 && (pendingRequestStartMs === undefined || ts > pendingRequestStartMs)) {
        pendingRequestStartMs = ts;
      }
    };

    const recordNextStepTrigger = (ts: number) => {
      if (ts > 0 && (nextStepRequestStartMs === undefined || ts > nextStepRequestStartMs)) {
        nextStepRequestStartMs = ts;
      }
    };

    const flushStep = (timestampMs: number, mainCredit: number, contextPct: number) => {
      steps.push({
        timestampMs,
        requestStartMs: pendingRequestStartMs,
        mainCredit,
        contextPct,
        outputChars: pendingOutputChars,
        reasoningModelId: pendingReasoningModelId,
        noteModelName: pendingNoteModelName,
        effortLevel: pendingEffortLevel,
        hasEffortChange: pendingEffortChange,
        hasCompaction: pendingCompaction,
        hasMultimodalMedia: pendingMultimodalMedia,
        hasSystemInjection: pendingSystemInjection,
      });
      pendingOutputChars = 0;
      pendingCredit = null;
      pendingUsage = null;
      pendingReasoningModelId = undefined;
      pendingNoteModelName = undefined;
      pendingEffortLevel = undefined;
      pendingEffortChange = false;
      pendingCompaction = false;
      pendingMultimodalMedia = false;
      pendingSystemInjection = false;
      pendingRequestStartMs = nextStepRequestStartMs;
      nextStepRequestStartMs = undefined;
      hasSeenCurrentStepOutput = false;
    };

    for (const event of events) {
      const hasSeenStep = steps.length > 0 || pendingCredit !== null;

      if (event.type === 'assistant') {
        hasSeenCurrentStepOutput = true;
        pendingOutputChars += event.chars;
        if (event.reasoningModelId) {
          pendingReasoningModelId = event.reasoningModelId;
        }
        if (event.effortLevel) {
          pendingEffortLevel = event.effortLevel;
        }
        continue;
      }
      if (event.type === 'effort_level_change') {
        if (event.effortLevel) {
          pendingEffortLevel = event.effortLevel;
        }
        if (
          hasSeenStep &&
          (!event.previousEffortLevel || event.previousEffortLevel !== event.effortLevel)
        ) {
          pendingEffortChange = true;
        }
        continue;
      }
      if (event.type === 'tool_call') {
        hasSeenCurrentStepOutput = true;
        pendingOutputChars += event.argsChars;
        continue;
      }
      if (event.type === 'user') {
        recordRequestTrigger(event.timestampMs);
        if (hasSeenStep && event.hasImages) {
          pendingMultimodalMedia = true;
        }
        continue;
      }
      if (event.type === 'turn_start') {
        recordRequestTrigger(event.timestampMs);
        continue;
      }
      if (event.type === 'tool_result') {
        if (hasSeenCurrentStepOutput) {
          // A fast tool_result emitted after assistant/tool_call but before credit_split
          // triggers the NEXT LLM step and must not overwrite the current step's request start.
          recordNextStepTrigger(event.timestampMs);
        } else {
          recordRequestTrigger(event.timestampMs);
        }
        if (hasSeenStep && event.hasImages) {
          pendingMultimodalMedia = true;
        }
        continue;
      }
      if (event.type === 'compaction') {
        if (hasSeenStep) {
          pendingCompaction = true;
        }
        continue;
      }
      if (event.type === 'steering_inclusion' || event.type === 'session_start') {
        if (hasSeenStep) {
          pendingSystemInjection = true;
        }
        continue;
      }
      if (event.type === 'hook_invoked') {
        if (hasSeenStep) {
          pendingSystemInjection = true;
        }
        continue;
      }
      if (event.type === 'agent_note') {
        if (event.modelName) {
          pendingNoteModelName = event.modelName;
        }
        if (hasSeenStep && event.isSystemInjection) {
          pendingSystemInjection = true;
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

      if (!prev || prev.contextPct <= 0) {
        turns.push({
          turnIndex,
          timestampMs: cur.timestampMs,
          stepGapSec: null,
          calibrationGapSec: null,
          prevContextPct: 0,
          contextPct: cur.contextPct,
          deltaCredit: cur.mainCredit,
          totalMainCredit: cur.mainCredit,
          outputChars: cur.outputChars,
          adjustedSlope: null,
          slopePosition: null,
          verdict: 'COLD',
          reason: '首轮冷启动',
          stepModelId: activeReasoningModelId,
          estimatedSavedCredit: 0,
          refillWasteCredit: 0,
          isCalibrationCandidate: false,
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
        const refillWasteCredit = Math.max(0, slopeSpread * Math.min(prevPct, curPct));
        turns.push({
          turnIndex,
          timestampMs: cur.timestampMs,
          stepGapSec,
          calibrationGapSec: minCalibrationGapSec,
          prevContextPct: prevPct,
          contextPct: curPct,
          deltaCredit,
          totalMainCredit: cur.mainCredit,
          outputChars: cur.outputChars,
          adjustedSlope: null,
          slopePosition: null,
          verdict: 'MISS',
          reason: `上下文压缩/重置 (${prevPct.toFixed(1)}% → ${curPct.toFixed(1)}%)`,
          stepModelId: activeReasoningModelId,
          signals,
          estimatedSavedCredit: 0,
          refillWasteCredit,
          isCalibrationCandidate: false,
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
        estimatedSavedCredit = 0;
        refillWasteCredit = 0;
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
        turnIndex,
        timestampMs: cur.timestampMs,
        stepGapSec,
        calibrationGapSec,
        prevContextPct: prevPct,
        contextPct: curPct,
        deltaCredit,
        totalMainCredit: cur.mainCredit,
        outputChars: cur.outputChars,
        adjustedSlope: Number(adjustedSlope.toFixed(5)),
        slopePosition: Number(position.toFixed(4)),
        verdict,
        reason,
        stepModelId: activeReasoningModelId,
        signals,
        estimatedSavedCredit,
        refillWasteCredit,
        isCalibrationCandidate,
      });
    }

    return turns;
  }
}
