import type {
  DetectedInterruption,
  SessionInterruptionState,
} from './InterruptionDetector';

export interface AutoRetryConfig {
  readonly maxRetries: number;
  readonly delaySec: number;
  readonly defaultEnabled?: boolean;
  readonly sessionHardLimit?: number;
}

export interface PendingRetryPlan {
  readonly interruptionId: string;
  readonly errorType: string;
  readonly errorLabel: string;
  readonly message: string;
  readonly delaySec: number;
  readonly scheduledAtMs: number;
  readonly attemptNumber: number;
}

export interface AutoRetryState {
  readonly enabled: boolean;
  readonly consecutiveRetries: number;
  readonly maxRetries: number;
  readonly totalSessionRetries: number;
  readonly sessionHardLimit: number;
  readonly delaySec: number;
  readonly circuitTripped: boolean;
  readonly tripReason: string | null;
  readonly pauseReason: string | null;
  readonly pendingRetry: PendingRetryPlan | null;
  readonly activeInterruption: DetectedInterruption | null;
}

export interface AutoRetryObserveResult {
  readonly scheduledNow: boolean;
  readonly circuitJustTripped: boolean;
  readonly limitReachedNow: boolean;
  readonly cancelledByActivity: boolean;
  readonly tripReason: string | null;
  readonly pauseReason: string | null;
}

export interface AutoRetryDueDecision {
  readonly shouldTrigger: boolean;
  readonly reason:
    | 'trigger'
    | 'disabled'
    | 'circuit_tripped'
    | 'no_pending'
    | 'waiting_delay';
  readonly plan?: PendingRetryPlan;
}

const MIN_THROTTLE_DELAY_SEC = 15;
const MAX_BACKOFF_DELAY_SEC = 60;
const DEFAULT_SESSION_HARD_LIMIT = 20;

export class AutoRetryPolicy {
  private enabled: boolean;
  private defaultEnabled: boolean;
  private maxRetries: number;
  private delaySec: number;
  private sessionHardLimit: number;

  private sessionId: string | null = null;
  private armedEventIndex = 0;
  private consecutiveRetries = 0;
  private totalSessionRetries = 0;
  private consecutiveTransportFailures = 0;
  private circuitTripped = false;
  private tripReason: string | null = null;
  private pauseReason: string | null = null;
  private pendingRetry: PendingRetryPlan | null = null;
  private activeInterruption: DetectedInterruption | null = null;
  private handledInterruptionIds = new Set<string>();
  private lastSuccessEventCount = -1;
  private manuallyDisabled = false;

  constructor(config: AutoRetryConfig) {
    this.maxRetries = this.clampMaxRetries(config.maxRetries);
    this.delaySec = this.clampDelaySec(config.delaySec);
    this.defaultEnabled = config.defaultEnabled ?? true;
    this.enabled = this.defaultEnabled;
    this.sessionHardLimit = this.clampHardLimit(config.sessionHardLimit ?? DEFAULT_SESSION_HARD_LIMIT);
  }

  private clampMaxRetries(n: number): number {
    return Math.min(10, Math.max(1, Math.round(Number.isFinite(n) ? n : 3)));
  }

  private clampDelaySec(n: number): number {
    return Math.min(60, Math.max(3, Math.round(Number.isFinite(n) ? n : 5)));
  }

  private clampHardLimit(n: number): number {
    return Math.min(100, Math.max(1, Math.round(Number.isFinite(n) ? n : DEFAULT_SESSION_HARD_LIMIT)));
  }

  updateConfig(config: Partial<AutoRetryConfig>): void {
    if (config.maxRetries !== undefined) {
      this.maxRetries = this.clampMaxRetries(config.maxRetries);
      if (this.consecutiveRetries >= this.maxRetries && this.enabled) {
        this.enabled = false;
        this.pauseReason = `连续重试已达上限（${this.maxRetries} 次），已自动暂停`;
        this.pendingRetry = null;
      }
    }
    if (config.delaySec !== undefined) {
      this.delaySec = this.clampDelaySec(config.delaySec);
    }
    if (config.defaultEnabled !== undefined) {
      this.defaultEnabled = config.defaultEnabled;
    }
    if (config.sessionHardLimit !== undefined) {
      this.sessionHardLimit = this.clampHardLimit(config.sessionHardLimit);
    }
  }

  onSessionAttached(newSessionId: string | null, currentEventCount = 0): void {
    if (newSessionId === this.sessionId && newSessionId !== null) {
      return;
    }
    this.sessionId = newSessionId;
    this.armedEventIndex = Math.max(0, currentEventCount);
    this.enabled = newSessionId !== null ? this.defaultEnabled : false;
    this.consecutiveRetries = 0;
    this.totalSessionRetries = 0;
    this.consecutiveTransportFailures = 0;
    this.circuitTripped = false;
    this.tripReason = null;
    this.pauseReason = null;
    this.pendingRetry = null;
    this.activeInterruption = null;
    this.handledInterruptionIds.clear();
    this.lastSuccessEventCount = -1;
    this.manuallyDisabled = false;
  }

  setEnabled(enabled: boolean, currentEventCount?: number): boolean {
    if (!enabled) {
      this.manuallyDisabled = true;
      this.enabled = false;
      this.pendingRetry = null;
      return true;
    }
    this.manuallyDisabled = false;
    if (
      this.circuitTripped ||
      this.consecutiveRetries >= this.maxRetries ||
      this.totalSessionRetries >= this.sessionHardLimit
    ) {
      this.consecutiveRetries = 0;
      this.totalSessionRetries = 0;
      this.consecutiveTransportFailures = 0;
      this.circuitTripped = false;
      this.tripReason = null;
    }
    if (currentEventCount !== undefined) {
      this.armedEventIndex = Math.max(this.armedEventIndex, Math.max(0, currentEventCount));
    }
    this.pauseReason = null;
    this.enabled = true;
    return true;
  }

  reset(currentEventCount?: number): void {
    this.manuallyDisabled = false;
    this.consecutiveRetries = 0;
    this.totalSessionRetries = 0;
    this.consecutiveTransportFailures = 0;
    this.circuitTripped = false;
    this.tripReason = null;
    this.pauseReason = null;
    this.pendingRetry = null;
    if (currentEventCount !== undefined) {
      this.armedEventIndex = Math.max(0, currentEventCount);
    }
    if (this.sessionId !== null) {
      this.enabled = this.defaultEnabled;
    }
  }

  cancelPending(): boolean {
    if (!this.pendingRetry) {
      return false;
    }
    this.handledInterruptionIds.add(this.pendingRetry.interruptionId);
    this.pendingRetry = null;
    return true;
  }

  markHandled(interruptionId: string): void {
    if (interruptionId) {
      this.handledInterruptionIds.add(interruptionId);
    }
    if (this.pendingRetry?.interruptionId === interruptionId) {
      this.pendingRetry = null;
    }
  }

  observe(state: SessionInterruptionState, nowMs: number): AutoRetryObserveResult {
    this.activeInterruption = state.activeInterruption;

    // A normal completed turn resets consecutive failure counter and restores auto-paused state
    if (
      state.latestTurnOutcome === 'success' &&
      !state.inTurn &&
      state.eventCount !== this.lastSuccessEventCount
    ) {
      this.lastSuccessEventCount = state.eventCount;
      if (this.consecutiveRetries > 0) {
        this.consecutiveRetries = 0;
      }
      this.pauseReason = null;
      if (!this.manuallyDisabled && (!this.enabled || this.circuitTripped)) {
        this.circuitTripped = false;
        this.tripReason = null;
        this.consecutiveTransportFailures = 0;
        if (this.totalSessionRetries >= this.sessionHardLimit) {
          this.totalSessionRetries = 0;
        }
        this.enabled = this.defaultEnabled;
      }
    }

    // Cancel pending retry if agent resumed, user intervened, or awaiting tool approval
    if (state.inTurn || state.hasPendingInteraction || !state.activeInterruption) {
      const cancelledByActivity = this.pendingRetry !== null;
      this.pendingRetry = null;
      return {
        scheduledNow: false,
        circuitJustTripped: false,
        limitReachedNow: false,
        cancelledByActivity,
        tripReason: null,
        pauseReason: null,
      };
    }

    const interruption = state.activeInterruption;

    // Watermark protection: never auto-act on historical errors predating arm time
    if (interruption.eventIndex < this.armedEventIndex) {
      return {
        scheduledNow: false,
        circuitJustTripped: false,
        limitReachedNow: false,
        cancelledByActivity: false,
        tripReason: null,
        pauseReason: null,
      };
    }

    if (this.handledInterruptionIds.has(interruption.id)) {
      return {
        scheduledNow: false,
        circuitJustTripped: false,
        limitReachedNow: false,
        cancelledByActivity: false,
        tripReason: null,
        pauseReason: null,
      };
    }

    if (this.pendingRetry?.interruptionId === interruption.id) {
      return {
        scheduledNow: false,
        circuitJustTripped: false,
        limitReachedNow: false,
        cancelledByActivity: false,
        tripReason: null,
        pauseReason: null,
      };
    }

    if (this.manuallyDisabled) {
      return {
        scheduledNow: false,
        circuitJustTripped: false,
        limitReachedNow: false,
        cancelledByActivity: false,
        tripReason: null,
        pauseReason: null,
      };
    }

    // Auto-reset on the next NEW interruption in the same session when previously
    // auto-paused by retry limit or tripped by an earlier circuit break
    if (!this.enabled || this.circuitTripped) {
      this.consecutiveRetries = 0;
      this.totalSessionRetries = 0;
      this.consecutiveTransportFailures = 0;
      this.circuitTripped = false;
      this.tripReason = null;
      this.pauseReason = null;
      this.enabled = true;
    }

    // Fatal errors immediately trip circuit without consuming retry quota
    if (!interruption.retryable) {
      this.handledInterruptionIds.add(interruption.id);
      this.circuitTripped = true;
      this.enabled = false;
      this.pendingRetry = null;
      this.tripReason = `检测到不可重试错误（${interruption.label}），自动继续已熔断停用`;
      return {
        scheduledNow: false,
        circuitJustTripped: true,
        limitReachedNow: false,
        cancelledByActivity: false,
        tripReason: this.tripReason,
        pauseReason: null,
      };
    }

    // Consecutive retry limit reached -> auto-pause and alert user
    if (this.consecutiveRetries >= this.maxRetries) {
      this.handledInterruptionIds.add(interruption.id);
      this.enabled = false;
      this.pendingRetry = null;
      this.pauseReason = `连续重试已达上限（${this.maxRetries} 次）仍发生异常，已自动暂停`;
      return {
        scheduledNow: false,
        circuitJustTripped: false,
        limitReachedNow: true,
        cancelledByActivity: false,
        tripReason: null,
        pauseReason: this.pauseReason,
      };
    }

    // Session hard limit reached -> circuit trip
    if (this.totalSessionRetries >= this.sessionHardLimit) {
      this.handledInterruptionIds.add(interruption.id);
      this.circuitTripped = true;
      this.enabled = false;
      this.pendingRetry = null;
      this.tripReason = `本会话累计自动重试已达安全上限（${this.sessionHardLimit} 次），已熔断停用`;
      return {
        scheduledNow: false,
        circuitJustTripped: true,
        limitReachedNow: false,
        cancelledByActivity: false,
        tripReason: this.tripReason,
        pauseReason: null,
      };
    }

    const baseDelay =
      interruption.category === 'retryable_throttle'
        ? Math.max(this.delaySec, MIN_THROTTLE_DELAY_SEC)
        : this.delaySec;
    const effectiveDelaySec = Math.min(
      MAX_BACKOFF_DELAY_SEC,
      Math.round(baseDelay * Math.pow(2, this.consecutiveRetries)),
    );

    this.pendingRetry = {
      interruptionId: interruption.id,
      errorType: interruption.errorType,
      errorLabel: interruption.label,
      message: interruption.message,
      delaySec: effectiveDelaySec,
      scheduledAtMs: nowMs + effectiveDelaySec * 1000,
      attemptNumber: this.consecutiveRetries + 1,
    };

    return {
      scheduledNow: true,
      circuitJustTripped: false,
      limitReachedNow: false,
      cancelledByActivity: false,
      tripReason: null,
      pauseReason: null,
    };
  }

  evaluateDue(nowMs: number): AutoRetryDueDecision {
    if (!this.enabled) {
      return { shouldTrigger: false, reason: 'disabled' };
    }
    if (this.circuitTripped) {
      return { shouldTrigger: false, reason: 'circuit_tripped' };
    }
    if (!this.pendingRetry) {
      return { shouldTrigger: false, reason: 'no_pending' };
    }
    if (nowMs < this.pendingRetry.scheduledAtMs) {
      return { shouldTrigger: false, reason: 'waiting_delay', plan: this.pendingRetry };
    }
    return { shouldTrigger: true, reason: 'trigger', plan: this.pendingRetry };
  }

  recordSendSuccess(interruptionId: string): {
    readonly hardLimitTripped: boolean;
    readonly consecutiveLimitReached: boolean;
  } {
    this.handledInterruptionIds.add(interruptionId);
    this.pendingRetry = null;
    this.consecutiveRetries += 1;
    this.totalSessionRetries += 1;
    this.consecutiveTransportFailures = 0;

    if (this.totalSessionRetries >= this.sessionHardLimit) {
      this.circuitTripped = true;
      this.enabled = false;
      this.tripReason = `本会话累计自动重试已达安全上限（${this.sessionHardLimit} 次），已熔断停用`;
      return { hardLimitTripped: true, consecutiveLimitReached: false };
    }

    return {
      hardLimitTripped: false,
      consecutiveLimitReached: this.consecutiveRetries >= this.maxRetries,
    };
  }

  recordSendFailure(interruptionId: string, reason: string): { readonly circuitJustTripped: boolean } {
    this.handledInterruptionIds.add(interruptionId);
    this.pendingRetry = null;
    this.consecutiveTransportFailures += 1;
    if (this.consecutiveTransportFailures >= 2) {
      this.circuitTripped = true;
      this.enabled = false;
      this.tripReason = reason || '自动继续通道连续发送失败，已熔断停用';
      return { circuitJustTripped: true };
    }
    return { circuitJustTripped: false };
  }

  getState(): AutoRetryState {
    return {
      enabled: this.enabled,
      consecutiveRetries: this.consecutiveRetries,
      maxRetries: this.maxRetries,
      totalSessionRetries: this.totalSessionRetries,
      sessionHardLimit: this.sessionHardLimit,
      delaySec: this.delaySec,
      circuitTripped: this.circuitTripped,
      tripReason: this.tripReason,
      pauseReason: this.pauseReason,
      pendingRetry: this.pendingRetry,
      activeInterruption: this.activeInterruption,
    };
  }
}
