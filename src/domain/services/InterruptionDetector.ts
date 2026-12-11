import type { ParsedSessionEvent } from '../models/SessionSnapshot';

export type InterruptionCategory =
  | 'retryable_network'
  | 'retryable_throttle'
  | 'retryable_model'
  | 'retryable_unknown'
  | 'fatal_quota'
  | 'fatal_auth'
  | 'fatal_context_limit'
  | 'fatal_refusal';

export interface DetectedInterruption {
  readonly id: string;
  readonly eventIndex: number;
  readonly occurredAtMs: number;
  readonly stopReason: string;
  readonly errorType: string;
  readonly retryErrorType?: string;
  readonly message: string;
  readonly category: InterruptionCategory;
  readonly retryable: boolean;
  readonly label: string;
}

export interface SessionInterruptionState {
  readonly inTurn: boolean;
  readonly hasPendingInteraction: boolean;
  readonly latestTurnOutcome: 'none' | 'success' | 'interrupted' | 'cancelled';
  readonly activeInterruption: DetectedInterruption | null;
  readonly eventCount: number;
}

interface DisplayErrorMemo {
  readonly timestampMs: number;
  readonly executionId?: string;
  readonly errorType: string;
  readonly retryErrorType?: string;
  readonly message: string;
}

const QUOTA_ERROR_TYPE_RE = /UsageLimit|QuotaExceeded|InsufficientCredits|BillingLimit/i;
const QUOTA_MSG_RE = /monthly usage limit|usage limit|quota exceeded|insufficient credits|credit limit/i;

const AUTH_ERROR_TYPE_RE = /AccessDenied|Unauthorized|AuthenticationError|InvalidToken|TokenExpired/i;
const AUTH_MSG_RE = /access denied|check your authentication|unauthorized|not logged in|token expired|invalid credentials/i;

const CONTEXT_LIMIT_TYPE_RE = /ContextLength|ContentLength|MaxTokensExceeded/i;
const CONTEXT_LIMIT_MSG_RE =
  /context length|maximum context|input is too long|prompt is too long|token limit exceeded|exceeds? the maximum/i;

const THROTTLE_TYPE_RE = /ModelThrottle|ServiceThrottle|Throttling|RateLimit|TooManyRequests/i;
const THROTTLE_MSG_RE = /high traffic|too many requests|rate limit|throttl|overloaded|\b429\b/i;

const NETWORK_TYPE_RE =
  /ConnectionReset|ClientNetwork|ERR_SSL|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|Socket|FetchError|NetworkError/i;
const NETWORK_MSG_RE =
  /connection was interrupted|network error|bad_decrypt|openssl|socket connection|proxy|econnreset|etimedout|enotfound|epipe|fetch failed|timed out|stream.*disconnect|tls|ssl/i;

const MODEL_TRANSIENT_TYPE_RE = /InvalidModel|ServiceUnavailable|InternalServer|BadGateway/i;
const MODEL_TRANSIENT_MSG_RE =
  /selected model is not available|service unavailable|internal server error|bad gateway|temporarily unavailable|\b50[0234]\b/i;

const ERROR_ASSOCIATION_WINDOW_MS = 5000;

export function classifyInterruption(input: {
  readonly stopReason?: string;
  readonly errorType?: string;
  readonly retryErrorType?: string;
  readonly message?: string;
}): {
  readonly category: InterruptionCategory;
  readonly retryable: boolean;
  readonly label: string;
} {
  const stopReason = (input.stopReason ?? '').trim().toLowerCase();
  const errorType = (input.errorType ?? '').trim();
  const retryErrorType = (input.retryErrorType ?? '').trim().toUpperCase();
  const message = (input.message ?? '').trim();

  if (stopReason === 'refusal' || stopReason === 'content_filtered') {
    return { category: 'fatal_refusal', retryable: false, label: '内容安全拦截' };
  }

  if (QUOTA_ERROR_TYPE_RE.test(errorType) || QUOTA_MSG_RE.test(message)) {
    return { category: 'fatal_quota', retryable: false, label: '额度已达上限' };
  }

  if (AUTH_ERROR_TYPE_RE.test(errorType) || AUTH_MSG_RE.test(message)) {
    return { category: 'fatal_auth', retryable: false, label: '认证/权限异常' };
  }

  if (CONTEXT_LIMIT_TYPE_RE.test(errorType) || CONTEXT_LIMIT_MSG_RE.test(message)) {
    return { category: 'fatal_context_limit', retryable: false, label: '上下文长度超限' };
  }

  if (
    retryErrorType === 'THROTTLING' ||
    THROTTLE_TYPE_RE.test(errorType) ||
    THROTTLE_MSG_RE.test(message)
  ) {
    return { category: 'retryable_throttle', retryable: true, label: '模型限流/高负载' };
  }

  if (
    retryErrorType === 'TRANSIENT' ||
    NETWORK_TYPE_RE.test(errorType) ||
    NETWORK_MSG_RE.test(message)
  ) {
    return { category: 'retryable_network', retryable: true, label: '网络连接中断' };
  }

  if (
    retryErrorType === 'SERVER_ERROR' ||
    MODEL_TRANSIENT_TYPE_RE.test(errorType) ||
    MODEL_TRANSIENT_MSG_RE.test(message)
  ) {
    return { category: 'retryable_model', retryable: true, label: '模型/服务瞬时异常' };
  }

  return { category: 'retryable_unknown', retryable: true, label: '会话异常中断' };
}

export class InterruptionDetector {
  detect(events: readonly ParsedSessionEvent[]): SessionInterruptionState {
    let inTurn = false;
    const pendingInteractions = new Set<string>();
    let anonymousPendingCount = 0;
    let latestTurnOutcome: 'none' | 'success' | 'interrupted' | 'cancelled' = 'none';
    let activeInterruption: DetectedInterruption | null = null;

    const displayErrorsByExecId = new Map<string, DisplayErrorMemo>();
    let lastDisplayError: DisplayErrorMemo | null = null;

    const resolveDisplayError = (
      executionId: string | undefined,
      timestampMs: number,
    ): DisplayErrorMemo | null => {
      if (executionId) {
        const exact = displayErrorsByExecId.get(executionId);
        if (exact) {
          return exact;
        }
      }
      if (
        lastDisplayError &&
        Math.abs(timestampMs - lastDisplayError.timestampMs) <= ERROR_ASSOCIATION_WINDOW_MS
      ) {
        return lastDisplayError;
      }
      return null;
    };

    const buildInterruption = (
      index: number,
      timestampMs: number,
      executionId: string | undefined,
      stopReason: string,
    ): DetectedInterruption => {
      const matched = resolveDisplayError(executionId, timestampMs);
      const errorType = matched?.errorType || 'UnknownError';
      const retryErrorType = matched?.retryErrorType;
      const message = matched?.message || `回合异常终止（${stopReason}）`;
      const classified = classifyInterruption({
        stopReason,
        errorType,
        retryErrorType,
        message,
      });
      const id = executionId || `idx-${index}-${timestampMs}`;
      // Preserve earliest eventIndex when session_event(failed) and turn_end(error) share the same executionId
      const existingSame =
        activeInterruption && activeInterruption.id === id ? activeInterruption : null;
      return {
        id,
        eventIndex: existingSame ? existingSame.eventIndex : index,
        occurredAtMs: Math.max(timestampMs, matched?.timestampMs ?? 0),
        stopReason,
        errorType,
        ...(retryErrorType ? { retryErrorType } : {}),
        message,
        category: classified.category,
        retryable: classified.retryable,
        label: classified.label,
      };
    };

    for (let i = 0; i < events.length; i++) {
      const evt = events[i]!;
      switch (evt.type) {
        case 'user': {
          // A new user message supersedes any previous unrecovered interruption
          activeInterruption = null;
          break;
        }
        case 'turn_start': {
          inTurn = true;
          pendingInteractions.clear();
          anonymousPendingCount = 0;
          activeInterruption = null;
          break;
        }
        case 'pending_interaction': {
          if (evt.toolCallId) {
            pendingInteractions.add(evt.toolCallId);
          } else {
            anonymousPendingCount += 1;
          }
          break;
        }
        case 'interaction_resolved': {
          if (evt.toolCallId) {
            pendingInteractions.delete(evt.toolCallId);
          } else if (anonymousPendingCount > 0) {
            anonymousPendingCount -= 1;
          }
          break;
        }
        case 'display_error': {
          const memo: DisplayErrorMemo = {
            timestampMs: evt.timestampMs,
            executionId: evt.executionId,
            errorType: evt.errorType,
            retryErrorType: evt.retryErrorType,
            message: evt.message,
          };
          lastDisplayError = memo;
          if (evt.executionId) {
            displayErrorsByExecId.set(evt.executionId, memo);
          }
          break;
        }
        case 'session_event': {
          if (evt.category !== 'session_pause') {
            break;
          }
          inTurn = false;
          pendingInteractions.clear();
          anonymousPendingCount = 0;
          const status = (evt.status ?? '').toLowerCase();
          if (status === 'failed') {
            latestTurnOutcome = 'interrupted';
            activeInterruption = buildInterruption(i, evt.timestampMs, evt.executionId, 'error');
          } else if (status === 'aborted' || status === 'cancelled') {
            latestTurnOutcome = 'cancelled';
            activeInterruption = null;
          } else if (status === 'success') {
            latestTurnOutcome = 'success';
            activeInterruption = null;
          }
          break;
        }
        case 'turn_end': {
          inTurn = false;
          pendingInteractions.clear();
          anonymousPendingCount = 0;
          const stopReason = (evt.stopReason ?? '').toLowerCase();
          if (stopReason === 'cancelled' || stopReason === 'aborted') {
            latestTurnOutcome = 'cancelled';
            activeInterruption = null;
          } else if (
            stopReason === 'error' ||
            stopReason === 'failed' ||
            stopReason === 'refusal' ||
            stopReason === 'content_filtered'
          ) {
            latestTurnOutcome = 'interrupted';
            activeInterruption = buildInterruption(i, evt.timestampMs, evt.executionId, stopReason);
          } else {
            latestTurnOutcome = 'success';
            activeInterruption = null;
          }
          break;
        }
        default:
          break;
      }
    }

    return {
      inTurn,
      hasPendingInteraction: pendingInteractions.size > 0 || anonymousPendingCount > 0,
      latestTurnOutcome,
      activeInterruption,
      eventCount: events.length,
    };
  }
}
