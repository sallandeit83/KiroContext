import { describe, expect, it } from 'vitest';
import { CacheEstimator } from '../../src/domain/services/CacheEstimator';
import { resolveLiveActivityPhase } from '../../src/domain/models/TurnMetric';
import type { ParsedSessionEvent } from '../../src/domain/models/SessionSnapshot';

describe('CacheEstimator', () => {
  it('classifies first step as COLD, low output-adjusted slope as HIT, and high slope as MISS independently of time gap', () => {
    const t0 = Date.parse('2026-12-01T10:00:00.000Z');
    // opus-5.5: wWarm=0.0351, wCold=0.1226, wOut=0.100
    const events: ParsedSessionEvent[] = [
      // Step 1 (COLD): 20% ctx, 2.50 credits
      { type: 'credit_split', timestampMs: t0, main: 2.5, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 5, usagePercentage: 20.0 },

      // Step 2 (HIT): 60s later, output 500 chars (~0.05 cr), deltaPct=0, prevCtx=20%
      // Warm input cost ~ 20 * 0.0351 = 0.702 cr -> total delta ~ 0.752 cr
      {
        type: 'assistant',
        timestampMs: t0 + 58_000,
        operationType: 'Say',
        content: 'x'.repeat(500),
        chars: 500,
        cjkChars: 0,
      },
      { type: 'credit_split', timestampMs: t0 + 60_000, main: 3.25, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 60_005, usagePercentage: 20.0 },

      // Step 3 (MISS): 400s later, output 500 chars (~0.05 cr), deltaPct=0, prevCtx=20%
      // Cold input cost ~ 20 * 0.1226 = 2.452 cr -> total delta ~ 2.502 cr
      {
        type: 'assistant',
        timestampMs: t0 + 458_000,
        operationType: 'Say',
        content: 'y'.repeat(500),
        chars: 500,
        cjkChars: 0,
      },
      { type: 'credit_split', timestampMs: t0 + 460_000, main: 5.75, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 460_005, usagePercentage: 20.0 },
    ];

    const estimator = new CacheEstimator();
    const report = estimator.evaluate('claude-opus-5.5', events);

    expect(report.turns).toHaveLength(3);
    expect(report.turns[0]?.verdict).toBe('COLD');
    expect(report.turns[1]?.verdict).toBe('HIT');
    expect(report.turns[1]?.stepGapSec).toBeCloseTo(60, 0);
    expect(report.turns[1]?.isCalibrationCandidate).toBe(true);

    expect(report.turns[2]?.verdict).toBe('MISS');
    expect(report.turns[2]?.stepGapSec).toBeCloseTo(400, 0);
    expect(report.turns[2]?.isCalibrationCandidate).toBe(true);

    expect(report.kpi.hitCount).toBe(1);
    expect(report.kpi.missCount).toBe(1);
    expect(report.kpi.hitRatePercent).toBeCloseTo(50, 1);
    expect(report.kpi.estimatedSavedCredits).toBeCloseTo((0.1226 - 0.0351) * 20, 2);
    expect(report.kpi.refillWasteCredits).toBeCloseTo((0.1226 - 0.0351) * 20, 2);
    expect(report.lastLlmAtMs).toBe(t0 + 460_005);
    expect(report.contextWindowTokens).toBe(1_000_000);
    expect(estimator.evaluate('claude-sonnet-5.5', []).contextWindowTokens).toBe(1_000_000);
  });

  it('when context usage drops by more than 2%, classifies step as MISS (compaction) and excludes it from TTL calibration', () => {
    const t0 = Date.parse('2026-12-01T10:00:00.000Z');
    const events: ParsedSessionEvent[] = [
      { type: 'credit_split', timestampMs: t0, main: 5.0, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 5, usagePercentage: 55.0 },
      { type: 'credit_split', timestampMs: t0 + 30_000, main: 7.0, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 30_005, usagePercentage: 22.0 },
    ];

    const estimator = new CacheEstimator();
    const report = estimator.evaluate('claude-opus-5.5', events);

    expect(report.turns[1]?.verdict).toBe('MISS');
    expect(report.turns[1]?.isCalibrationCandidate).toBe(false);
    expect(report.turns[1]?.reason).toContain('压缩');
  });

  it('returns only the most recent 15 turns in recentTurns ordered oldest-to-newest', () => {
    const t0 = Date.parse('2026-12-01T10:00:00.000Z');
    const events: ParsedSessionEvent[] = [];
    let main = 1.0;
    for (let i = 0; i < 20; i++) {
      const ts = t0 + i * 30_000;
      main += 0.5;
      events.push(
        { type: 'credit_split', timestampMs: ts, main, delegated: 0, auxiliary: 0 },
        { type: 'context_usage', timestampMs: ts + 5, usagePercentage: 15 },
      );
    }

    const estimator = new CacheEstimator();
    const report = estimator.evaluate('claude-opus-5.5', events);

    expect(report.turns).toHaveLength(20);
    expect(report.recentTurns).toHaveLength(15);
    expect(report.recentTurns[0]?.turnIndex).toBe(6);
    expect(report.recentTurns[14]?.turnIndex).toBe(20);
  });

  it('ignores auxiliary/delegated-only creditSplit events where main credit does not increase, preventing phantom 0.00 turns and TTL reset', () => {
    const t0 = Date.parse('2026-12-02T06:29:00.000Z');
    const events: ParsedSessionEvent[] = [
      // Real main step 1
      { type: 'credit_split', timestampMs: t0, main: 21.98, delegated: 0, auxiliary: 0.006 },
      { type: 'context_usage', timestampMs: t0 + 2, usagePercentage: 14.26 },
      // Auxiliary-only credit update 26s later (main unchanged, no context_usage)
      { type: 'credit_split', timestampMs: t0 + 26_000, main: 21.98, delegated: 0, auxiliary: 0.76 },
      // Real main step 2, 287s after step 1
      { type: 'credit_split', timestampMs: t0 + 287_000, main: 22.71, delegated: 0, auxiliary: 0.76 },
      { type: 'context_usage', timestampMs: t0 + 287_002, usagePercentage: 14.30 },
      // Trailing auxiliary-only credit update 66s after step 2
      { type: 'credit_split', timestampMs: t0 + 353_000, main: 22.71, delegated: 0, auxiliary: 1.41 },
    ];

    const estimator = new CacheEstimator();
    const report = estimator.evaluate('claude-opus-5.5', events);

    expect(report.turns).toHaveLength(2);
    expect(report.turns[1]?.deltaCredit).toBeCloseTo(0.73, 2);
    expect(report.turns[1]?.stepGapSec).toBeCloseTo(287, 0);
    // TTL anchor must stay at real main step 2, NOT the trailing auxiliary event
    expect(report.lastLlmAtMs).toBe(t0 + 287_002);
  });

  it('propagates inter-step miss attribution signals (model_switch, multimodal_media, system_injection, compaction) and excludes them from TTL calibration', () => {
    const t0 = Date.parse('2026-12-02T08:00:00.000Z');
    // opus-5.5: wWarm=0.0351, wCold=0.1226; prevPct=20% => cold delta ~ 2.45 cr
    const events: ParsedSessionEvent[] = [
      // Step 1 (COLD) on opus-5.5
      { type: 'assistant', timestampMs: t0 - 1000, operationType: 'Reasoning', content: 'r1', chars: 2, cjkChars: 0, reasoningModelId: 'claude-opus-5.5' },
      { type: 'credit_split', timestampMs: t0, main: 2.5, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 5, usagePercentage: 20.0 },

      // Step 2 (MISS after 40s due to user image -> multimodal_media, NOT calibration candidate)
      { type: 'user', timestampMs: t0 + 30_000, content: 'see pic', chars: 7, cjkChars: 0, hasImages: true },
      { type: 'assistant', timestampMs: t0 + 39_000, operationType: 'Reasoning', content: 'r2', chars: 2, cjkChars: 0, reasoningModelId: 'claude-opus-5.5' },
      { type: 'credit_split', timestampMs: t0 + 40_000, main: 5.0, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 40_005, usagePercentage: 20.5 },

      // Step 3 (MISS after 50s due to mid-session steering_inclusion -> system_injection)
      { type: 'steering_inclusion', timestampMs: t0 + 80_000, docs: [{ id: 'rule.md', chars: 200 }] },
      { type: 'assistant', timestampMs: t0 + 89_000, operationType: 'Reasoning', content: 'r3', chars: 2, cjkChars: 0, reasoningModelId: 'claude-opus-5.5' },
      { type: 'credit_split', timestampMs: t0 + 90_000, main: 7.55, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 90_005, usagePercentage: 21.0 },

      // Step 4 (MISS after 30s due to model switch opus -> sonnet, sonnet wCold=0.0795 -> 21*0.0795=1.67 cr)
      { type: 'assistant', timestampMs: t0 + 119_000, operationType: 'Reasoning', content: 'r4', chars: 2, cjkChars: 0, reasoningModelId: 'claude-sonnet-5.5' },
      { type: 'credit_split', timestampMs: t0 + 120_000, main: 9.25, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 120_005, usagePercentage: 21.0 },
      // Step 5 (MISS after 40s due to effort_level_change high -> medium, NOT calibration candidate)
      { type: 'effort_level_change', timestampMs: t0 + 150_000, previousEffortLevel: 'high', effortLevel: 'medium' },
      { type: 'assistant', timestampMs: t0 + 159_000, operationType: 'Say', content: 'OK', chars: 2, cjkChars: 0 },
      { type: 'credit_split', timestampMs: t0 + 160_000, main: 10.95, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 160_005, usagePercentage: 21.1 },
    ];

    const estimator = new CacheEstimator();
    const report = estimator.evaluate('claude-opus-5.5', events);

    expect(report.turns).toHaveLength(5);
    expect(report.turns[1]?.verdict).toBe('MISS');
    expect(report.turns[1]?.missCause).toBe('multimodal_media');
    expect(report.turns[1]?.isCalibrationCandidate).toBe(false);

    expect(report.turns[2]?.verdict).toBe('MISS');
    expect(report.turns[2]?.missCause).toBe('system_injection');
    expect(report.turns[2]?.isCalibrationCandidate).toBe(false);

    expect(report.turns[3]?.verdict).toBe('MISS');
    expect(report.turns[3]?.missCause).toBe('model_switch');
    expect(report.turns[3]?.isCalibrationCandidate).toBe(false);

    expect(report.turns[4]?.verdict).toBe('MISS');
    expect(report.turns[4]?.missCause).toBe('effort_change');
    expect(report.turns[4]?.signals?.effortChanged).toBe(true);
    expect(report.turns[4]?.isCalibrationCandidate).toBe(false);

    expect(report.missAttribution.totalMisses).toBe(4);
    expect(report.missAttribution.byCause).toEqual({
      ttl_idle_expiry: 0,
      compaction_or_truncation: 0,
      model_switch: 1,
      effort_change: 1,
      system_injection: 1,
      multimodal_media: 1,
      prefix_drift: 0,
    });
  });

  it('tracks live llm_streaming and tool_running phases and advances effectiveLastLlmAtMs ahead of delayed creditSplit', () => {
    const t0 = Date.parse('2026-12-03T05:52:17.911Z');
    const estimator = new CacheEstimator();

    // 1. After Turn 21 finishes with turn_end -> idle
    const settledEvents: ParsedSessionEvent[] = [
      { type: 'credit_split', timestampMs: t0, main: 14.26, delegated: 0, auxiliary: 0.006 },
      { type: 'assistant', timestampMs: t0 + 1, operationType: 'Say', content: 'done', chars: 4, cjkChars: 0 },
      { type: 'context_usage', timestampMs: t0 + 1, usagePercentage: 10.8 },
      { type: 'turn_end', timestampMs: t0 + 5, stopReason: 'end_turn' },
    ];
    const idleReport = estimator.evaluate('claude-opus-5.5', settledEvents);
    expect(idleReport.llmActivity.phase).toBe('idle');
    expect(idleReport.llmActivity.effectiveLastLlmAtMs).toBe(t0 + 1);

    // 2. 230s later, user sends next prompt and Kiro emits turn_start -> llm_streaming
    const streamingEvents: ParsedSessionEvent[] = [
      ...settledEvents,
      { type: 'user', timestampMs: t0 + 230_000, content: 'next', chars: 4, cjkChars: 0 },
      { type: 'turn_start', timestampMs: t0 + 232_000 },
    ];
    const streamingReport = estimator.evaluate('claude-opus-5.5', streamingEvents);
    expect(streamingReport.llmActivity.phase).toBe('llm_streaming');
    expect(streamingReport.llmActivity.lastActivityAtMs).toBe(t0 + 232_000);
    // Strict billing anchor remains unchanged until creditSplit lands
    expect(streamingReport.lastLlmAtMs).toBe(t0 + 1);

    // 3. Model emits Reasoning 15s before creditSplit arrives -> effectiveLastLlmAtMs advances immediately
    const reasoningEvents: ParsedSessionEvent[] = [
      ...streamingEvents,
      {
        type: 'assistant',
        timestampMs: t0 + 265_000,
        operationType: 'Reasoning',
        content: 'thinking...',
        chars: 11,
        cjkChars: 0,
      },
    ];
    const reasoningReport = estimator.evaluate('claude-opus-5.5', reasoningEvents);
    expect(reasoningReport.llmActivity.phase).toBe('llm_streaming');
    expect(reasoningReport.llmActivity.effectiveLastLlmAtMs).toBe(t0 + 265_000);
    expect(reasoningReport.turns).toHaveLength(1);

    // 4. Model invokes a long-running tool -> tool_running (TTL must keep counting down from latest output)
    const toolRunningEvents: ParsedSessionEvent[] = [
      ...reasoningEvents,
      {
        type: 'tool_call',
        timestampMs: t0 + 266_000,
        toolCallId: 'tc-pwsh-1',
        toolName: 'execute_pwsh',
        argsChars: 20,
        argsCjkChars: 0,
      },
    ];
    const toolRunningReport = estimator.evaluate('claude-opus-5.5', toolRunningEvents);
    expect(toolRunningReport.llmActivity.phase).toBe('tool_running');
    expect(toolRunningReport.llmActivity.effectiveLastLlmAtMs).toBe(t0 + 266_000);

    // 5. Tool finishes -> back to llm_streaming while model processes tool result
    const afterToolEvents: ParsedSessionEvent[] = [
      ...toolRunningEvents,
      {
        type: 'tool_result',
        timestampMs: t0 + 275_000,
        toolCallId: 'tc-pwsh-1',
        chars: 100,
        cjkChars: 0,
        success: true,
      },
    ];
    const afterToolReport = estimator.evaluate('claude-opus-5.5', afterToolEvents);
    expect(afterToolReport.llmActivity.phase).toBe('llm_streaming');

    // 6. Stale guard: if no new events arrive for > 180s, falls back to idle
    expect(
      resolveLiveActivityPhase(
        afterToolReport.llmActivity.phase,
        afterToolReport.llmActivity.lastActivityAtMs,
        t0 + 275_000 + 60_000,
      ),
    ).toBe('llm_streaming');
    expect(
      resolveLiveActivityPhase(
        afterToolReport.llmActivity.phase,
        afterToolReport.llmActivity.lastActivityAtMs,
        t0 + 275_000 + 181_000,
      ),
    ).toBe('idle');
  });

  it('classifies small-context large-delta warm step (e.g. 3.75% -> 4.95% in 9s) as HIT instead of false MISS', () => {
    const t0 = Date.parse('2026-12-03T05:45:32.047Z');
    // Real step 4 from sess_323e73f9: prevPct=3.75%, curPct=4.95% (dPct=1.20%), dCr=0.602, outChars=588, gap=9.1s
    const events: ParsedSessionEvent[] = [
      { type: 'credit_split', timestampMs: t0, main: 1.1013, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 2, usagePercentage: 3.75 },
      {
        type: 'assistant',
        timestampMs: t0 + 8_500,
        operationType: 'Reasoning',
        content: 'x'.repeat(588),
        chars: 588,
        cjkChars: 0,
      },
      { type: 'credit_split', timestampMs: t0 + 9_100, main: 1.7036, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 9_102, usagePercentage: 4.95 },
    ];

    const estimator = new CacheEstimator();
    const report = estimator.evaluate('claude-opus-5.5', events);

    expect(report.turns).toHaveLength(2);
    expect(report.turns[1]?.verdict).toBe('HIT');
    expect(report.kpi.missCount).toBe(0);
    expect(report.firstContextPct).toBeCloseTo(3.75, 2);
  });

  it('marks non-calibrated models as estimated and excludes their steps from TTL calibration', () => {
    const t0 = Date.parse('2026-12-03T06:00:00.000Z');
    const events: ParsedSessionEvent[] = [
      { type: 'credit_split', timestampMs: t0, main: 1.0, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 5, usagePercentage: 15.0 },
      { type: 'credit_split', timestampMs: t0 + 60_000, main: 1.4, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 60_005, usagePercentage: 15.0 },
    ];

    const estimator = new CacheEstimator();
    const report = estimator.evaluate('claude-haiku-4.5', events);

    expect(report.kpi.isEstimated).toBe(true);
    expect(report.turns[1]?.isCalibrationCandidate).toBe(false);
  });

  it('calibrates claude-sonnet-5.6 (including qdev:: prefix) with 1:10.5 pricing, handles large-delta HIT and TTL MISS', () => {
    const t0 = Date.parse('2026-12-28T01:00:00.000Z');
    // sonnet-5.6 empirical profile: wWarm=0.0142, wCold=0.1489, wDeltaPct=0.2837, wOut=0.083, 1M window
    const events: ParsedSessionEvent[] = [
      // Step 1 (COLD): 20.12% ctx, ~2.996 cr
      { type: 'credit_split', timestampMs: t0, main: 2.996, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 5, usagePercentage: 20.12 },

      // Step 2 (HIT with large delta input +13.673%, empirical S1-T6): 45s later, dCr = 4.1631
      // warm(20.12 * 0.0142 = 0.2857) + delta(13.673 * 0.2837 = 3.8790) = 4.1647 -> HIT
      {
        type: 'assistant',
        timestampMs: t0 + 44_000,
        operationType: 'Say',
        content: 'ok',
        chars: 2,
        cjkChars: 0,
      },
      { type: 'credit_split', timestampMs: t0 + 45_000, main: 7.1591, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 45_005, usagePercentage: 33.793 },

      // Step 3 (MISS after 330s TTL expiry): prev=33.793%, dPct=0, dCr = 33.793 * 0.1489 = 5.0318
      {
        type: 'assistant',
        timestampMs: t0 + 374_000,
        operationType: 'Say',
        content: 'ok',
        chars: 2,
        cjkChars: 0,
      },
      { type: 'credit_split', timestampMs: t0 + 375_000, main: 12.1909, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 375_005, usagePercentage: 33.793 },
    ];

    const estimator = new CacheEstimator();
    const report = estimator.evaluate('qdev::claude-sonnet-5.6', events);

    expect(report.modelId).toBe('claude-sonnet-5.6');
    expect(report.contextWindowTokens).toBe(1_000_000);
    expect(report.defaultTtlSec).toBe(300);
    expect(report.kpi.isEstimated).toBe(false);
    expect(report.kpi.pricingBasis.wWarm).toBeCloseTo(0.0142, 4);
    expect(report.kpi.pricingBasis.wCold).toBeCloseTo(0.1489, 4);
    expect(report.kpi.pricingBasis.coldToWarmMultiplier).toBeCloseTo(10.49, 2);
    expect(report.kpi.pricingBasis.singleHitSavingsPercent).toBeCloseTo(90.5, 1);

    expect(report.turns).toHaveLength(3);
    expect(report.turns[0]?.verdict).toBe('COLD');
    expect(report.turns[1]?.verdict).toBe('HIT');
    expect(report.turns[1]?.isCalibrationCandidate).toBe(true);
    expect(report.turns[2]?.verdict).toBe('MISS');
    expect(report.turns[2]?.missCause).toBe('ttl_idle_expiry');
    expect(report.turns[2]?.isCalibrationCandidate).toBe(true);

    expect(report.kpi.estimatedSavedCredits).toBeCloseTo((0.1489 - 0.0142) * 20.12, 2);
    expect(report.kpi.refillWasteCredits).toBeCloseTo((0.1489 - 0.0142) * 33.793, 2);
  });

  it('switches per-step pricing slope when transitioning between claude-sonnet-5.5 and claude-sonnet-5.6 mid-session', () => {
    const t0 = Date.parse('2026-12-28T02:00:00.000Z');
    const events: ParsedSessionEvent[] = [
      // Step 1 (COLD) on sonnet-5.5 (20% -> ~1.59 cr)
      {
        type: 'assistant',
        timestampMs: t0 - 1_000,
        operationType: 'Reasoning',
        content: 'r1',
        chars: 2,
        cjkChars: 0,
        reasoningModelId: 'claude-sonnet-5.5',
      },
      { type: 'credit_split', timestampMs: t0, main: 1.59, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 5, usagePercentage: 20.0 },

      // Step 2 (MISS after 30s due to switching to sonnet-5.6: 20% * 0.1489 = 2.978 cr)
      {
        type: 'assistant',
        timestampMs: t0 + 29_000,
        operationType: 'Reasoning',
        content: 'r2',
        chars: 2,
        cjkChars: 0,
        reasoningModelId: 'claude-sonnet-5.6',
      },
      { type: 'credit_split', timestampMs: t0 + 30_000, main: 4.568, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 30_005, usagePercentage: 20.0 },

      // Step 3 (HIT on sonnet-5.6 25s later: 20% * 0.0142 = 0.284 cr)
      {
        type: 'assistant',
        timestampMs: t0 + 54_000,
        operationType: 'Reasoning',
        content: 'r3',
        chars: 2,
        cjkChars: 0,
        reasoningModelId: 'claude-sonnet-5.6',
      },
      { type: 'credit_split', timestampMs: t0 + 55_000, main: 4.852, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 55_005, usagePercentage: 20.0 },
    ];

    const estimator = new CacheEstimator();
    const report = estimator.evaluate('claude-sonnet-5.6', events);

    expect(report.turns).toHaveLength(3);
    expect(report.turns[1]?.verdict).toBe('MISS');
    expect(report.turns[1]?.missCause).toBe('model_switch');
    expect(report.turns[1]?.isCalibrationCandidate).toBe(false);
    expect(report.turns[1]?.refillWasteCredit).toBeCloseTo((0.1489 - 0.0142) * 20.0, 2);

    expect(report.turns[2]?.verdict).toBe('HIT');
    expect(report.turns[2]?.isCalibrationCandidate).toBe(true);
    expect(report.turns[2]?.estimatedSavedCredit).toBeCloseTo((0.1489 - 0.0142) * 20.0, 2);
  });

  it('excludes model thinking/generation duration from calibrationGapSec using request trigger timestamp', () => {
    const t0 = Date.parse('2026-12-10T07:23:40.000Z');
    // Real pattern from sess_9d431462 L296:
    // prev credit_split at t0, user sends next prompt at t0 + 296.3s, model thinks/generates for 25.7s,
    // credit_split lands at t0 + 322.0s.
    const events: ParsedSessionEvent[] = [
      { type: 'credit_split', timestampMs: t0, main: 26.01, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 5, usagePercentage: 15.3 },
      { type: 'user', timestampMs: t0 + 296_000, content: '开始执行', chars: 4, cjkChars: 4 },
      { type: 'turn_start', timestampMs: t0 + 296_300 },
      {
        type: 'assistant',
        timestampMs: t0 + 320_000,
        operationType: 'Reasoning',
        content: 'x'.repeat(800),
        chars: 800,
        cjkChars: 0,
      },
      { type: 'credit_split', timestampMs: t0 + 322_000, main: 26.79, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 322_005, usagePercentage: 15.4 },
    ];

    const estimator = new CacheEstimator();
    const report = estimator.evaluate('claude-opus-5.5', events);

    expect(report.turns).toHaveLength(2);
    expect(report.turns[1]?.verdict).toBe('HIT');
    expect(report.turns[1]?.stepGapSec).toBeCloseTo(322, 0);
    expect(report.turns[1]?.calibrationGapSec).toBeCloseTo(296.3, 1);
    expect(report.turns[1]?.isCalibrationCandidate).toBe(true);
  });

  it('uses the latest tool_result timestamp as request trigger for calibrationGapSec during tool loops', () => {
    const t0 = Date.parse('2026-12-10T08:00:00.000Z');
    const events: ParsedSessionEvent[] = [
      { type: 'credit_split', timestampMs: t0, main: 10.0, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 5, usagePercentage: 20.0 },
      { type: 'tool_result', timestampMs: t0 + 100_000, toolCallId: 'tc1', chars: 50, cjkChars: 0, success: true },
      { type: 'tool_result', timestampMs: t0 + 280_000, toolCallId: 'tc2', chars: 50, cjkChars: 0, success: true },
      { type: 'credit_split', timestampMs: t0 + 310_000, main: 10.72, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 310_005, usagePercentage: 20.1 },
    ];

    const estimator = new CacheEstimator();
    const report = estimator.evaluate('claude-opus-5.5', events);

    expect(report.turns[1]?.stepGapSec).toBeCloseTo(310, 0);
    expect(report.turns[1]?.calibrationGapSec).toBeCloseTo(280, 0);
  });

  it('does not let a pre-credit_split tool_result overwrite the current step request trigger', () => {
    const t0 = Date.parse('2026-12-10T08:34:28.000Z');
    // Real pattern from sess_7d08adae Turn 23:
    // prev credit_split at t0, user sends next prompt at t0 + 365.5s, model thinks & emits tool_call,
    // fast tool_result lands BEFORE credit_split at t0 + 381.1s, credit_split lands at t0 + 381.2s.
    const events: ParsedSessionEvent[] = [
      { type: 'credit_split', timestampMs: t0, main: 10.7, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 5, usagePercentage: 9.56 },
      { type: 'user', timestampMs: t0 + 365_500, content: '继续排查', chars: 4, cjkChars: 4 },
      { type: 'turn_start', timestampMs: t0 + 365_550 },
      {
        type: 'assistant',
        timestampMs: t0 + 380_300,
        operationType: 'Reasoning',
        content: 'x'.repeat(600),
        chars: 600,
        cjkChars: 0,
      },
      {
        type: 'tool_call',
        timestampMs: t0 + 381_100,
        toolCallId: 'tc1',
        toolName: 'mcp_fast_batch_search',
        argsChars: 120,
        argsCjkChars: 0,
      },
      {
        type: 'tool_result',
        timestampMs: t0 + 381_150,
        toolCallId: 'tc1',
        chars: 500,
        cjkChars: 0,
        success: true,
      },
      { type: 'credit_split', timestampMs: t0 + 381_200, main: 12.11, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 381_205, usagePercentage: 9.68 },
      // Next step triggered by tc1's tool_result at t0 + 381.15s, completes 12s later
      {
        type: 'assistant',
        timestampMs: t0 + 392_000,
        operationType: 'Say',
        content: 'done',
        chars: 4,
        cjkChars: 0,
      },
      { type: 'credit_split', timestampMs: t0 + 393_200, main: 12.45, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 393_205, usagePercentage: 9.8 },
    ];

    const estimator = new CacheEstimator();
    const report = estimator.evaluate('claude-opus-5.5', events);

    expect(report.turns).toHaveLength(3);
    expect(report.turns[1]?.verdict).toBe('MISS');
    expect(report.turns[1]?.stepGapSec).toBeCloseTo(381.2, 1);
    expect(report.turns[1]?.calibrationGapSec).toBeCloseTo(365.5, 1);
    expect(report.turns[2]?.stepGapSec).toBeCloseTo(12, 0);
  });

  it('uses prev requestStartMs as MISS calibrationGapSec origin so prior generation time does not fake sub-TTL expiry', () => {
    // Real pattern from sess_17f004ae Turn 43 -> Turn 44:
    // Turn 43 starts at t0 (cache prefill/refresh), takes 19s to complete at t0 + 19s.
    // Turn 44 starts at t0 + 313s (294s after Turn 43 completion, 313s after Turn 43 start) and MISSes.
    const t0 = Date.parse('2026-12-12T14:39:32.938Z');
    const events: ParsedSessionEvent[] = [
      { type: 'user', timestampMs: t0 - 12, content: 'turn 43 question', chars: 16, cjkChars: 0 },
      { type: 'turn_start', timestampMs: t0 },
      {
        type: 'assistant',
        timestampMs: t0 + 10_672,
        operationType: 'Reasoning',
        content: 'r'.repeat(600),
        chars: 600,
        cjkChars: 0,
      },
      { type: 'credit_split', timestampMs: t0 + 18_947, main: 20.6676, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 18_948, usagePercentage: 12.1968 },
      { type: 'user', timestampMs: t0 + 313_005, content: 'turn 44 follow-up', chars: 17, cjkChars: 0 },
      { type: 'turn_start', timestampMs: t0 + 313_023 },
      {
        type: 'assistant',
        timestampMs: t0 + 319_700,
        operationType: 'Reasoning',
        content: 'r'.repeat(941),
        chars: 941,
        cjkChars: 0,
      },
      { type: 'credit_split', timestampMs: t0 + 320_467, main: 22.2787, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 320_469, usagePercentage: 12.2509 },
    ];

    const estimator = new CacheEstimator();
    const report = estimator.evaluate('claude-opus-5.5', events);

    expect(report.turns).toHaveLength(2);
    expect(report.turns[1]?.verdict).toBe('MISS');
    // MISS upper bound must measure from prev request start (t0) -> cur request start (t0 + 313.023s),
    // not from prev completion (t0 + 18.947s) which would falsely report 294.1s (< 300s).
    expect(report.turns[1]?.calibrationGapSec).toBeCloseTo(313.0, 1);
    expect(report.turns[1]?.isCalibrationCandidate).toBe(true);
  });

  it('keeps HIT calibrationGapSec conservative from prev completion to cur request start even when prev had requestStartMs', () => {
    const t0 = Date.parse('2026-12-12T14:32:00.000Z');
    const events: ParsedSessionEvent[] = [
      { type: 'turn_start', timestampMs: t0 },
      { type: 'credit_split', timestampMs: t0 + 20_000, main: 10.0, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 20_005, usagePercentage: 10.5 },
      { type: 'turn_start', timestampMs: t0 + 242_000 },
      { type: 'credit_split', timestampMs: t0 + 250_000, main: 10.42, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 250_005, usagePercentage: 10.55 },
    ];

    const estimator = new CacheEstimator();
    const report = estimator.evaluate('claude-opus-5.5', events);

    expect(report.turns[1]?.verdict).toBe('HIT');
    // HIT lower bound must remain conservative: (t0 + 242s) - (t0 + 20s) = 222s
    expect(report.turns[1]?.calibrationGapSec).toBeCloseTo(222.0, 1);
  });
});
