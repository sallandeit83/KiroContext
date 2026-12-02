import { describe, expect, it } from 'vitest';
import { CacheEstimator } from '../../src/domain/services/CacheEstimator';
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
});
