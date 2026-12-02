import type { ParsedSessionEvent } from '../models/SessionSnapshot';
import type { CacheEvaluationReport, CacheVerdict, TurnMetric } from '../models/TurnMetric';
import { ModelPricingRegistry, type ModelPricingProfile } from './ModelPricingRegistry';

interface RawLlmStep {
  timestampMs: number;
  mainCredit: number;
  contextPct: number;
  outputChars: number;
}

const PAIR_WINDOW_MS = 2500;

export class CacheEstimator {
  private readonly registry: ModelPricingRegistry;

  constructor(registry?: ModelPricingRegistry) {
    this.registry = registry ?? new ModelPricingRegistry();
  }

  evaluate(modelId: string, events: readonly ParsedSessionEvent[]): CacheEvaluationReport {
    const profile = this.registry.resolve(modelId);
    const steps = this.extractLlmSteps(events);
    const turns = this.classifySteps(steps, profile);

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
      lastLlmAtMs: lastTurn ? lastTurn.timestampMs : null,
      latestContextPct: lastTurn ? lastTurn.contextPct : this.findLatestContextPct(events),
      contextWindowTokens: profile.contextWindowTokens,
      defaultTtlSec: profile.defaultTtlSec,
    };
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

  private extractLlmSteps(events: readonly ParsedSessionEvent[]): RawLlmStep[] {
    const steps: RawLlmStep[] = [];
    let pendingOutputChars = 0;
    let pendingCredit: { timestampMs: number; main: number } | null = null;
    let pendingUsage: { timestampMs: number; pct: number } | null = null;
    let lastKnownPct = 0;
    let lastMainCredit: number | null = null;

    const flushStep = (timestampMs: number, mainCredit: number, contextPct: number) => {
      steps.push({
        timestampMs,
        mainCredit,
        contextPct,
        outputChars: pendingOutputChars,
      });
      pendingOutputChars = 0;
      pendingCredit = null;
      pendingUsage = null;
    };

    for (const event of events) {
      if (event.type === 'assistant') {
        pendingOutputChars += event.chars;
        continue;
      }
      if (event.type === 'tool_call') {
        pendingOutputChars += event.argsChars;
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
    const slopeSpread = Math.max(1e-6, profile.wCold - profile.wWarm);

    for (let i = 0; i < steps.length; i++) {
      const cur = steps[i]!;
      const prev = i > 0 ? steps[i - 1]! : null;
      const turnIndex = i + 1;

      if (!prev || prev.contextPct <= 0) {
        turns.push({
          turnIndex,
          timestampMs: cur.timestampMs,
          stepGapSec: null,
          prevContextPct: 0,
          contextPct: cur.contextPct,
          deltaCredit: cur.mainCredit,
          totalMainCredit: cur.mainCredit,
          outputChars: cur.outputChars,
          adjustedSlope: null,
          verdict: 'COLD',
          reason: '首轮冷启动',
          estimatedSavedCredit: 0,
          refillWasteCredit: 0,
          isCalibrationCandidate: false,
        });
        continue;
      }

      const deltaCredit = Math.max(0, cur.mainCredit - prev.mainCredit);
      const stepGapSec = Math.max(0, (cur.timestampMs - prev.timestampMs) / 1000);
      const prevPct = prev.contextPct;
      const curPct = cur.contextPct;

      if (curPct < prevPct - 2) {
        const refillWasteCredit = Math.max(0, slopeSpread * Math.min(prevPct, curPct));
        turns.push({
          turnIndex,
          timestampMs: cur.timestampMs,
          stepGapSec,
          prevContextPct: prevPct,
          contextPct: curPct,
          deltaCredit,
          totalMainCredit: cur.mainCredit,
          outputChars: cur.outputChars,
          adjustedSlope: null,
          verdict: 'MISS',
          reason: `上下文压缩/重置 (${prevPct.toFixed(1)}% → ${curPct.toFixed(1)}%)`,
          estimatedSavedCredit: 0,
          refillWasteCredit,
          isCalibrationCandidate: false,
        });
        continue;
      }

      const deltaPct = Math.max(0, curPct - prevPct);
      const outputCost = profile.wOut * (cur.outputChars / 1000);
      const deltaInputCost = profile.wDeltaPct * deltaPct;
      const adjustedSlope = (deltaCredit - outputCost - deltaInputCost) / prevPct;
      const position = (adjustedSlope - profile.wWarm) / slopeSpread;

      let verdict: CacheVerdict;
      let reason: string;
      let estimatedSavedCredit = 0;
      let refillWasteCredit = 0;

      if (position <= 0.35) {
        verdict = 'HIT';
        reason = `热命中斜率 ${adjustedSlope.toFixed(4)} cr/%`;
        estimatedSavedCredit = Math.max(0, slopeSpread * prevPct);
      } else if (position >= 0.65) {
        verdict = 'MISS';
        reason = `冷重填斜率 ${adjustedSlope.toFixed(4)} cr/%`;
        refillWasteCredit = Math.max(0, slopeSpread * prevPct);
      } else {
        verdict = 'PARTIAL';
        reason = `灰区部分命中 ${adjustedSlope.toFixed(4)} cr/%`;
        estimatedSavedCredit = Math.max(0, (profile.wCold - Math.max(profile.wWarm, adjustedSlope)) * prevPct);
      }

      const outputDominant = deltaCredit <= 0 || outputCost >= 0.6 * deltaCredit;
      const isCalibrationCandidate =
        prevPct >= 8 &&
        !outputDominant &&
        stepGapSec > 0 &&
        stepGapSec <= 3600 &&
        (verdict === 'HIT' || verdict === 'MISS');

      turns.push({
        turnIndex,
        timestampMs: cur.timestampMs,
        stepGapSec,
        prevContextPct: prevPct,
        contextPct: curPct,
        deltaCredit,
        totalMainCredit: cur.mainCredit,
        outputChars: cur.outputChars,
        adjustedSlope: Number(adjustedSlope.toFixed(5)),
        verdict,
        reason,
        estimatedSavedCredit,
        refillWasteCredit,
        isCalibrationCandidate,
      });
    }

    return turns;
  }
}
