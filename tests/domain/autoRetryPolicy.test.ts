import { describe, expect, it } from 'vitest';
import type {
  DetectedInterruption,
  SessionInterruptionState,
} from '../../src/domain/services/InterruptionDetector';
import { AutoRetryPolicy } from '../../src/domain/services/AutoRetryPolicy';

function makeInterruption(overrides: Partial<DetectedInterruption> = {}): DetectedInterruption {
  return {
    id: overrides.id ?? 'exec-1',
    eventIndex: overrides.eventIndex ?? 10,
    occurredAtMs: overrides.occurredAtMs ?? 10_000,
    stopReason: overrides.stopReason ?? 'error',
    errorType: overrides.errorType ?? 'ConnectionResetError',
    retryErrorType: overrides.retryErrorType,
    message: overrides.message ?? 'Your connection was interrupted.',
    category: overrides.category ?? 'retryable_network',
    retryable: overrides.retryable ?? true,
    label: overrides.label ?? '网络连接中断',
  };
}

function makeState(
  interruption: DetectedInterruption | null,
  extra: Partial<SessionInterruptionState> = {},
): SessionInterruptionState {
  return {
    inTurn: extra.inTurn ?? false,
    hasPendingInteraction: extra.hasPendingInteraction ?? false,
    latestTurnOutcome: extra.latestTurnOutcome ?? (interruption ? 'interrupted' : 'none'),
    activeInterruption: interruption,
    eventCount: extra.eventCount ?? (interruption ? interruption.eventIndex + 1 : 10),
  };
}

describe('AutoRetryPolicy', () => {
  it('defaults to enabled ON and protects against historical errors via armedEventIndex watermark', () => {
    const policy = new AutoRetryPolicy({ maxRetries: 3, delaySec: 5 });
    expect(policy.getState().enabled).toBe(true);

    // Attach to a session that ALREADY ended with an old error at event index 8 (total 10 events)
    policy.onSessionAttached('sess_old', 10);
    expect(policy.getState().enabled).toBe(true);

    const oldErr = makeInterruption({ id: 'exec-old', eventIndex: 8 });
    policy.observe(makeState(oldErr, { eventCount: 10 }), 20_000);

    // Must NOT schedule auto-retry for historical error, but still exposes activeInterruption for manual button
    expect(policy.getState().pendingRetry).toBeNull();
    expect(policy.getState().activeInterruption?.id).toBe('exec-old');
    expect(policy.evaluateDue(30_000).shouldTrigger).toBe(false);

    // A NEW error occurring AFTER watermark (eventIndex 12 >= 10) SHOULD schedule retry
    const newErr = makeInterruption({ id: 'exec-new', eventIndex: 12 });
    policy.observe(makeState(newErr, { eventCount: 13 }), 30_000);
    const pending = policy.getState().pendingRetry;
    expect(pending).not.toBeNull();
    expect(pending?.interruptionId).toBe('exec-new');
    expect(pending?.delaySec).toBe(5);
    expect(pending?.scheduledAtMs).toBe(35_000);
    expect(policy.evaluateDue(34_999).shouldTrigger).toBe(false);
    expect(policy.evaluateDue(35_000).shouldTrigger).toBe(true);
  });

  it('applies exponential backoff for consecutive retries, minimum 15s for throttling, and resets consecutive counter after a successful turn', () => {
    const policy = new AutoRetryPolicy({ maxRetries: 3, delaySec: 5 });
    policy.onSessionAttached('sess_1', 0);

    // Attempt 1 (network): 5s
    policy.observe(makeState(makeInterruption({ id: 'e1', eventIndex: 3 }), { eventCount: 4 }), 10_000);
    expect(policy.getState().pendingRetry?.delaySec).toBe(5);
    policy.recordSendSuccess('e1');
    expect(policy.getState().consecutiveRetries).toBe(1);

    // Attempt 2 (network, consecutive): 10s
    policy.observe(makeState(makeInterruption({ id: 'e2', eventIndex: 6 }), { eventCount: 7 }), 20_000);
    expect(policy.getState().pendingRetry?.delaySec).toBe(10);
    policy.recordSendSuccess('e2');
    expect(policy.getState().consecutiveRetries).toBe(2);

    // Model recovers and finishes a turn normally -> consecutiveRetries resets to 0
    policy.observe(
      makeState(null, { latestTurnOutcome: 'success', eventCount: 12 }),
      40_000,
    );
    expect(policy.getState().consecutiveRetries).toBe(0);

    // Next throttle error starts from min 15s (not 20s)
    policy.observe(
      makeState(
        makeInterruption({
          id: 'e3',
          eventIndex: 15,
          errorType: 'ModelThrottleError',
          retryErrorType: 'THROTTLING',
          category: 'retryable_throttle',
          label: '模型限流/高负载',
        }),
        { eventCount: 16 },
      ),
      50_000,
    );
    expect(policy.getState().pendingRetry?.delaySec).toBe(15);
  });

  it('stops auto-retrying after reaching maxRetries consecutive failures and trips circuit on fatal errors', () => {
    const policy = new AutoRetryPolicy({ maxRetries: 2, delaySec: 5 });
    policy.onSessionAttached('sess_2', 0);

    policy.observe(makeState(makeInterruption({ id: 'e1', eventIndex: 1 }), { eventCount: 2 }), 1000);
    policy.recordSendSuccess('e1');
    policy.observe(makeState(makeInterruption({ id: 'e2', eventIndex: 3 }), { eventCount: 4 }), 2000);
    policy.recordSendSuccess('e2');

    // Consecutive limit (2) reached -> next error must not auto-schedule and disables toggle
    policy.observe(makeState(makeInterruption({ id: 'e3', eventIndex: 5 }), { eventCount: 6 }), 3000);
    expect(policy.getState().pendingRetry).toBeNull();
    expect(policy.getState().enabled).toBe(false);
    expect(policy.getState().pauseReason).toContain('2');

    // Re-checking the switch restores enabled ON and advances watermark
    policy.setEnabled(true, 6);
    expect(policy.getState().enabled).toBe(true);
    expect(policy.getState().consecutiveRetries).toBe(0);
    expect(policy.getState().circuitTripped).toBe(false);

    // Fatal quota error trips circuit immediately without consuming retries
    const fatalRes = policy.observe(
      makeState(
        makeInterruption({
          id: 'e-quota',
          eventIndex: 8,
          errorType: 'UsageLimitReachedError',
          category: 'fatal_quota',
          retryable: false,
          label: '额度已达上限',
        }),
        { eventCount: 9 },
      ),
      10_000,
    );
    expect(fatalRes.circuitJustTripped).toBe(true);
    expect(policy.getState().circuitTripped).toBe(true);
    expect(policy.getState().enabled).toBe(false);
    expect(policy.getState().pendingRetry).toBeNull();
  });

  it('cancels pending retry on user intervention, pending interaction, or manual cancel without turning off switch', () => {
    const policy = new AutoRetryPolicy({ maxRetries: 3, delaySec: 5 });
    policy.onSessionAttached('sess_3', 0);

    policy.observe(makeState(makeInterruption({ id: 'e1', eventIndex: 2 }), { eventCount: 3 }), 1000);
    expect(policy.getState().pendingRetry?.interruptionId).toBe('e1');

    // User cancels just this retry
    policy.cancelPending();
    expect(policy.getState().pendingRetry).toBeNull();
    expect(policy.getState().enabled).toBe(true);

    // Re-observing the same interruption does NOT re-schedule it
    policy.observe(makeState(makeInterruption({ id: 'e1', eventIndex: 2 }), { eventCount: 3 }), 2000);
    expect(policy.getState().pendingRetry).toBeNull();

    // New interruption schedules again, then user intervenes (activeInterruption becomes null) -> clears pending
    policy.observe(makeState(makeInterruption({ id: 'e2', eventIndex: 5 }), { eventCount: 6 }), 3000);
    expect(policy.getState().pendingRetry?.interruptionId).toBe('e2');
    policy.observe(makeState(null, { inTurn: true, eventCount: 7 }), 4000);
    expect(policy.getState().pendingRetry).toBeNull();
  });

  it('has no per-session total, however many times it has already continued', () => {
    const policy = new AutoRetryPolicy({ maxRetries: 3, delaySec: 5 });
    policy.onSessionAttached('sess_4', 0);
    for (let i = 1; i <= 25; i++) {
      const interruption = makeInterruption({ id: `e${i}`, eventIndex: i * 3 });
      policy.observe(makeState(interruption, { eventCount: i * 3 + 1 }), i * 1000);
      expect(policy.getState().pendingRetry?.interruptionId).toBe(`e${i}`);
      policy.recordSendSuccess(`e${i}`);
      expect(policy.getState().circuitTripped).toBe(false);
      expect(policy.getState().enabled).toBe(true);
      policy.observe(makeState(null, { latestTurnOutcome: 'success', eventCount: i * 3 + 2 }), i * 1000 + 500);
    }
  });

  it('follows the log down when it shrinks, so later interruptions are still continued', () => {
    const policy = new AutoRetryPolicy({ maxRetries: 3, delaySec: 5 });
    policy.onSessionAttached('sess_cut', 100);
    policy.observe(makeState(null, { eventCount: 4 }), 1000);
    policy.observe(makeState(makeInterruption({ id: 'new', eventIndex: 5 }), { eventCount: 6 }), 2000);
    expect(policy.getState().pendingRetry?.interruptionId).toBe('new');
  });

  it('trips circuit after 2 consecutive transport failures', () => {
    const policy2 = new AutoRetryPolicy({ maxRetries: 5, delaySec: 5 });
    policy2.onSessionAttached('sess_5', 0);
    policy2.recordSendFailure('f1', 'IDE 超时');
    expect(policy2.getState().circuitTripped).toBe(false);
    policy2.recordSendFailure('f2', 'IDE 超时');
    expect(policy2.getState().circuitTripped).toBe(true);
    expect(policy2.getState().enabled).toBe(false);
  });

  it('auto-resets on the next new interruption in the same session after limit pause or circuit trip, without manual reset', () => {
    const policy = new AutoRetryPolicy({ maxRetries: 2, delaySec: 5 });
    policy.onSessionAttached('sess_auto_reset', 0);

    // Exhaust consecutive limit (2) -> e3 pauses auto-retry
    policy.observe(makeState(makeInterruption({ id: 'e1', eventIndex: 1 }), { eventCount: 2 }), 1000);
    policy.recordSendSuccess('e1');
    policy.observe(makeState(makeInterruption({ id: 'e2', eventIndex: 3 }), { eventCount: 4 }), 2000);
    policy.recordSendSuccess('e2');
    policy.observe(makeState(makeInterruption({ id: 'e3', eventIndex: 5 }), { eventCount: 6 }), 3000);
    expect(policy.getState().enabled).toBe(false);
    expect(policy.getState().pendingRetry).toBeNull();

    // Re-observing the same e3 must NOT auto-reset or re-trigger
    policy.observe(makeState(makeInterruption({ id: 'e3', eventIndex: 5 }), { eventCount: 6 }), 4000);
    expect(policy.getState().enabled).toBe(false);
    expect(policy.getState().pendingRetry).toBeNull();

    // Next NEW retryable interruption e4 in the same session auto-resets and schedules attempt 1/2
    const res4 = policy.observe(makeState(makeInterruption({ id: 'e4', eventIndex: 8 }), { eventCount: 9 }), 10_000);
    expect(res4.scheduledNow).toBe(true);
    expect(policy.getState().enabled).toBe(true);
    expect(policy.getState().consecutiveRetries).toBe(0);
    expect(policy.getState().pauseReason).toBeNull();
    expect(policy.getState().pendingRetry?.interruptionId).toBe('e4');
    expect(policy.getState().pendingRetry?.attemptNumber).toBe(1);

    // Fatal error trips circuit
    policy.observe(
      makeState(
        makeInterruption({
          id: 'e-fatal',
          eventIndex: 10,
          errorType: 'UsageLimitReachedError',
          category: 'fatal_quota',
          retryable: false,
          label: '额度已达上限',
        }),
        { eventCount: 11 },
      ),
      20_000,
    );
    expect(policy.getState().circuitTripped).toBe(true);
    expect(policy.getState().enabled).toBe(false);

    // Later in the same session, a NEW retryable interruption auto-resets the tripped circuit
    const res5 = policy.observe(makeState(makeInterruption({ id: 'e5', eventIndex: 14 }), { eventCount: 15 }), 30_000);
    expect(res5.scheduledNow).toBe(true);
    expect(policy.getState().circuitTripped).toBe(false);
    expect(policy.getState().tripReason).toBeNull();
    expect(policy.getState().enabled).toBe(true);
    expect(policy.getState().pendingRetry?.interruptionId).toBe('e5');
  });

  it('respects manual switch OFF and does NOT auto-reset on subsequent interruptions', () => {
    const policy = new AutoRetryPolicy({ maxRetries: 3, delaySec: 5 });
    policy.onSessionAttached('sess_manual_off', 0);

    policy.setEnabled(false);
    expect(policy.getState().enabled).toBe(false);

    const res = policy.observe(makeState(makeInterruption({ id: 'e1', eventIndex: 2 }), { eventCount: 3 }), 5000);
    expect(res.scheduledNow).toBe(false);
    expect(policy.getState().enabled).toBe(false);
    expect(policy.getState().pendingRetry).toBeNull();
  });
});
