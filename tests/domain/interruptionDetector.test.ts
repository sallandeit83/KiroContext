import { describe, expect, it } from 'vitest';
import type { ParsedSessionEvent } from '../../src/domain/models/SessionSnapshot';
import { InterruptionDetector } from '../../src/domain/services/InterruptionDetector';

describe('InterruptionDetector', () => {
  const detector = new InterruptionDetector();

  it('classifies real Kiro network/TLS/throttle/model errors as retryable interruptions', () => {
    const cases: Array<{
      errorType: string;
      retryErrorType?: string;
      message: string;
      expectedCategory: string;
    }> = [
      {
        errorType: 'ConnectionResetError',
        message: 'Your connection was interrupted. Please try again in a moment.',
        expectedCategory: 'retryable_network',
      },
      {
        errorType: 'ERR_SSL_BAD_DECRYPT',
        message: 'Something went wrong: [Error] 46824704:error:1e000065:OPENSSL_internal:BAD_DECRYPT',
        expectedCategory: 'retryable_network',
      },
      {
        errorType: 'Error',
        message: 'Something went wrong: [Error] Failed to establish a socket connection to proxies: PROXY 127.0.0.1:7890',
        expectedCategory: 'retryable_network',
      },
      {
        errorType: 'ClientNetworkError',
        retryErrorType: 'TRANSIENT',
        message: 'A network error occurred. Please check your connection and try again.',
        expectedCategory: 'retryable_network',
      },
      {
        errorType: 'ModelThrottleError',
        retryErrorType: 'THROTTLING',
        message: 'Claude Opus 5.5 is experiencing high traffic. Try again, or select another model.',
        expectedCategory: 'retryable_throttle',
      },
      {
        errorType: 'ServiceThrottleError',
        retryErrorType: 'THROTTLING',
        message: 'Too many requests, please wait before trying again.',
        expectedCategory: 'retryable_throttle',
      },
      {
        errorType: 'InvalidModelError',
        retryErrorType: 'CLIENT_ERROR',
        message: 'The selected model is not available. Please select a different model and try again.',
        expectedCategory: 'retryable_model',
      },
    ];

    for (const item of cases) {
      const events: ParsedSessionEvent[] = [
        { type: 'user', timestampMs: 1000, content: 'go', chars: 2, cjkChars: 0 },
        { type: 'turn_start', timestampMs: 1010, executionId: 'exec-1' },
        {
          type: 'display_error',
          timestampMs: 5000,
          executionId: 'exec-1',
          errorType: item.errorType,
          ...(item.retryErrorType ? { retryErrorType: item.retryErrorType } : {}),
          message: item.message,
        },
        {
          type: 'session_event',
          timestampMs: 5005,
          category: 'session_pause',
          executionId: 'exec-1',
          status: 'failed',
        },
        {
          type: 'turn_end',
          timestampMs: 5002,
          stopReason: 'error',
          executionId: 'exec-1',
        },
      ];

      const state = detector.detect(events);
      expect(state.inTurn).toBe(false);
      expect(state.latestTurnOutcome).toBe('interrupted');
      expect(state.activeInterruption).not.toBeNull();
      expect(state.activeInterruption?.retryable).toBe(true);
      expect(state.activeInterruption?.category).toBe(item.expectedCategory);
      expect(state.activeInterruption?.id).toBe('exec-1');
    }
  });

  it('classifies quota exhaustion, auth denial, context length limit, and content refusal as non-retryable fatal errors', () => {
    const fatalCases: Array<{
      errorType: string;
      retryErrorType?: string;
      message: string;
      expectedCategory: string;
    }> = [
      {
        errorType: 'UsageLimitReachedError',
        retryErrorType: 'CLIENT_ERROR',
        message: "You've reached your monthly usage limit. Please return next month to continue building.",
        expectedCategory: 'fatal_quota',
      },
      {
        errorType: 'AccessDeniedError',
        retryErrorType: 'CLIENT_ERROR',
        message: 'Access denied. Please check your authentication.',
        expectedCategory: 'fatal_auth',
      },
      {
        errorType: 'ValidationException',
        retryErrorType: 'CLIENT_ERROR',
        message: 'Input is too long: maximum context length exceeded.',
        expectedCategory: 'fatal_context_limit',
      },
    ];

    for (const item of fatalCases) {
      const events: ParsedSessionEvent[] = [
        { type: 'turn_start', timestampMs: 1000, executionId: 'exec-fatal' },
        {
          type: 'display_error',
          timestampMs: 2000,
          executionId: 'exec-fatal',
          errorType: item.errorType,
          retryErrorType: item.retryErrorType,
          message: item.message,
        },
        { type: 'turn_end', timestampMs: 2001, stopReason: 'error', executionId: 'exec-fatal' },
      ];

      const state = detector.detect(events);
      expect(state.activeInterruption?.retryable).toBe(false);
      expect(state.activeInterruption?.category).toBe(item.expectedCategory);
    }

    const refusalState = detector.detect([
      { type: 'turn_start', timestampMs: 1000, executionId: 'exec-refuse' },
      { type: 'turn_end', timestampMs: 2000, stopReason: 'refusal', executionId: 'exec-refuse' },
    ]);
    expect(refusalState.activeInterruption?.retryable).toBe(false);
    expect(refusalState.activeInterruption?.category).toBe('fatal_refusal');
  });

  it('does NOT treat user-cancelled or normal end_turn as an interruption', () => {
    const cancelled = detector.detect([
      { type: 'turn_start', timestampMs: 1000, executionId: 'exec-c' },
      { type: 'turn_end', timestampMs: 2000, stopReason: 'cancelled', executionId: 'exec-c' },
      {
        type: 'session_event',
        timestampMs: 2001,
        category: 'session_pause',
        executionId: 'exec-c',
        status: 'aborted',
      },
    ]);
    expect(cancelled.activeInterruption).toBeNull();
    expect(cancelled.latestTurnOutcome).toBe('cancelled');

    const normal = detector.detect([
      { type: 'turn_start', timestampMs: 1000, executionId: 'exec-ok' },
      { type: 'turn_end', timestampMs: 2000, stopReason: 'end_turn', executionId: 'exec-ok' },
    ]);
    expect(normal.activeInterruption).toBeNull();
    expect(normal.latestTurnOutcome).toBe('success');
  });

  it('clears active interruption as soon as user sends a follow-up message or a new turn starts', () => {
    const events: ParsedSessionEvent[] = [
      { type: 'turn_start', timestampMs: 1000, executionId: 'exec-1' },
      {
        type: 'display_error',
        timestampMs: 2000,
        executionId: 'exec-1',
        errorType: 'ConnectionResetError',
        message: 'Your connection was interrupted.',
      },
      { type: 'turn_end', timestampMs: 2001, stopReason: 'error', executionId: 'exec-1' },
      { type: 'user', timestampMs: 5000, content: '继续', chars: 2, cjkChars: 2 },
    ];

    const state = detector.detect(events);
    expect(state.activeInterruption).toBeNull();
  });

  it('does not trigger interruption on bare display_error before turn_end/session_pause lands', () => {
    const events: ParsedSessionEvent[] = [
      { type: 'turn_start', timestampMs: 1000, executionId: 'exec-1' },
      {
        type: 'display_error',
        timestampMs: 2000,
        executionId: 'exec-1',
        errorType: 'ConnectionResetError',
        message: 'Your connection was interrupted.',
      },
    ];

    const state = detector.detect(events);
    expect(state.inTurn).toBe(true);
    expect(state.activeInterruption).toBeNull();
  });

  it('tracks unresolved pending_interaction and clears it on interaction_resolved', () => {
    const waiting = detector.detect([
      { type: 'turn_start', timestampMs: 1000, executionId: 'exec-p' },
      {
        type: 'pending_interaction',
        timestampMs: 1500,
        toolCallId: 'tc-1',
        interactionType: 'tool_approval',
      },
    ]);
    expect(waiting.hasPendingInteraction).toBe(true);

    const resolved = detector.detect([
      { type: 'turn_start', timestampMs: 1000, executionId: 'exec-p' },
      {
        type: 'pending_interaction',
        timestampMs: 1500,
        toolCallId: 'tc-1',
        interactionType: 'tool_approval',
      },
      { type: 'interaction_resolved', timestampMs: 2000, toolCallId: 'tc-1' },
    ]);
    expect(resolved.hasPendingInteraction).toBe(false);
  });

  it('handles legacy turn_end(failed) without display_error as retryable_unknown', () => {
    const state = detector.detect([
      { type: 'turn_start', timestampMs: 1000, executionId: 'exec-legacy' },
      { type: 'turn_end', timestampMs: 2000, stopReason: 'failed', executionId: 'exec-legacy' },
    ]);
    expect(state.activeInterruption).not.toBeNull();
    expect(state.activeInterruption?.retryable).toBe(true);
    expect(state.activeInterruption?.category).toBe('retryable_unknown');
    expect(state.activeInterruption?.id).toBe('exec-legacy');
  });
});
