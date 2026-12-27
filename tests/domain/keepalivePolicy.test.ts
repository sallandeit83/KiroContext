import { describe, expect, it } from 'vitest';
import { KeepalivePolicy } from '../../src/domain/services/KeepalivePolicy';

describe('KeepalivePolicy', () => {
  it('starts disabled by default and resets to OFF on session switch', () => {
    const policy = new KeepalivePolicy({ maxCount: 3, leadSec: 40 });
    expect(policy.getState().enabled).toBe(false);

    policy.setEnabled(true);
    expect(policy.getState().enabled).toBe(true);

    policy.onSessionChanged('sess_new');
    expect(policy.getState().enabled).toBe(false);
    expect(policy.getState().triggeredCount).toBe(0);
  });

  it('never triggers when session TTL is already expired (<= 0s)', () => {
    const policy = new KeepalivePolicy({ maxCount: 3, leadSec: 40 });
    policy.setEnabled(true);

    const decision = policy.evaluate({
      remainingTtlSec: 0,
      lastLlmAtMs: 1_000_000,
    });
    expect(decision.shouldTrigger).toBe(false);
    expect(decision.reason).toBe('expired');
  });

  it('triggers once per LLM step when remaining TTL enters lead window and stops at maxCount', () => {
    const policy = new KeepalivePolicy({ maxCount: 2, leadSec: 40 });
    policy.setEnabled(true);

    expect(policy.evaluate({ remainingTtlSec: 90, lastLlmAtMs: 1000 }).shouldTrigger).toBe(false);

    const first = policy.evaluate({ remainingTtlSec: 35, lastLlmAtMs: 1000 });
    expect(first.shouldTrigger).toBe(true);
    policy.recordSuccess(1000);

    // Same lastLlmAtMs must not fire twice
    expect(policy.evaluate({ remainingTtlSec: 25, lastLlmAtMs: 1000 }).shouldTrigger).toBe(false);

    // New LLM step advances anchor
    const second = policy.evaluate({ remainingTtlSec: 30, lastLlmAtMs: 2000 });
    expect(second.shouldTrigger).toBe(true);
    policy.recordSuccess(2000);

    // Max count reached -> automatically disabled
    expect(policy.getState().enabled).toBe(false);
    expect(policy.getState().triggeredCount).toBe(2);
    expect(policy.evaluate({ remainingTtlSec: 30, lastLlmAtMs: 3000 }).shouldTrigger).toBe(false);
  });

  it('trips circuit breaker when keepalive is followed by a cold MISS or consecutive failures', () => {
    const policy = new KeepalivePolicy({ maxCount: 3, leadSec: 40 });
    policy.setEnabled(true);
    policy.recordSuccess(1000);

    policy.observePostKeepaliveOutcome('MISS');
    expect(policy.getState().circuitTripped).toBe(true);
    expect(policy.getState().enabled).toBe(false);

    policy.reset();
    expect(policy.getState().circuitTripped).toBe(false);
    expect(policy.getState().triggeredCount).toBe(0);
  });

  it('evaluates expiryAlert independently of autoKeepalive and alerts once per LLM step without consuming keepalive count', () => {
    const policy = new KeepalivePolicy({ maxCount: 3, leadSec: 40 });
    expect(policy.getState().expiryAlertEnabled).toBe(false);
    expect(policy.getState().enabled).toBe(false);

    policy.setExpiryAlertEnabled(true);
    expect(policy.getState().expiryAlertEnabled).toBe(true);
    expect(policy.getState().enabled).toBe(false);

    // Outside lead window -> no alert
    expect(policy.evaluateExpiryAlert({ remainingTtlSec: 100, lastLlmAtMs: 1000 })).toBe(false);
    // Expired -> no alert
    expect(policy.evaluateExpiryAlert({ remainingTtlSec: 0, lastLlmAtMs: 1000 })).toBe(false);
    // Inside lead window -> fires once
    expect(policy.evaluateExpiryAlert({ remainingTtlSec: 35, lastLlmAtMs: 1000 })).toBe(true);
    policy.recordExpiryAlert(1000);
    expect(policy.evaluateExpiryAlert({ remainingTtlSec: 20, lastLlmAtMs: 1000 })).toBe(false);
    // Must not consume auto-keepalive count
    expect(policy.getState().triggeredCount).toBe(0);

    // New LLM step -> can alert again
    expect(policy.evaluateExpiryAlert({ remainingTtlSec: 30, lastLlmAtMs: 2000 })).toBe(true);
  });

  it('auto-resets count and tripped circuit when user explicitly re-enables auto-keepalive', () => {
    const policy = new KeepalivePolicy({ maxCount: 1, leadSec: 40 });
    policy.setEnabled(true);
    policy.recordSuccess(1000);
    expect(policy.getState().enabled).toBe(false);
    expect(policy.getState().triggeredCount).toBe(1);

    // Re-enabling manually resets count and turns back ON
    policy.setEnabled(true);
    expect(policy.getState().enabled).toBe(true);
    expect(policy.getState().triggeredCount).toBe(0);

    // After circuit trip, re-enabling manually clears circuit breaker
    policy.recordSuccess(2000);
    policy.observePostKeepaliveOutcome('MISS');
    expect(policy.getState().circuitTripped).toBe(true);
    policy.setEnabled(true);
    expect(policy.getState().circuitTripped).toBe(false);
    expect(policy.getState().enabled).toBe(true);

    // Clamps maxCount to upper bound 5
    policy.updateConfig({ maxCount: 10 });
    expect(policy.getState().maxCount).toBe(5);
  });

  it('falls back to the default of 2 sends for an unusable maxCount', () => {
    expect(new KeepalivePolicy({ maxCount: Number.NaN, leadSec: 40 }).getState().maxCount).toBe(2);
  });
});
