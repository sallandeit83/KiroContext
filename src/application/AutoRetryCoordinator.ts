import type { LlmActivityPhase } from '../domain/models/TurnMetric';
import type {
  KeepaliveSendResult,
  KeepaliveTransportPort,
} from '../domain/ports/KeepaliveTransportPort';
import type {
  AutoRetryConfig,
  AutoRetryObserveResult,
  AutoRetryPolicy,
  AutoRetryState,
} from '../domain/services/AutoRetryPolicy';
import type { SessionInterruptionState } from '../domain/services/InterruptionDetector';

export interface AutoRetrySnapshot extends AutoRetryState {
  readonly autoSendSupported: boolean;
}

export interface AutoRetryTickInput {
  readonly sessionId: string;
  readonly promptText: string;
  readonly nowMs: number;
  readonly livePhase: LlmActivityPhase;
  readonly sessionStatus: string;
}

export interface AutoRetryTickResult {
  readonly triggered: boolean;
  readonly sendResult?: KeepaliveSendResult;
  readonly attemptNumber?: number;
  readonly circuitJustTripped: boolean;
  readonly hardLimitTripped: boolean;
  readonly consecutiveLimitReached: boolean;
}

export interface SetAutoRetryEnabledResult {
  readonly ok: boolean;
  readonly reason?: string;
}

export class AutoRetryCoordinator {
  private activeAutoTransport: KeepaliveTransportPort | null = null;
  private busy = false;

  constructor(
    private readonly policy: AutoRetryPolicy,
    private readonly autoTransports: readonly KeepaliveTransportPort[],
  ) {}

  async probeTransport(): Promise<boolean> {
    this.activeAutoTransport = null;
    for (const transport of this.autoTransports) {
      if (!transport.supportsAutoSend) {
        continue;
      }
      try {
        if (await transport.isAvailable()) {
          this.activeAutoTransport = transport;
          break;
        }
      } catch {
        // Probe failure skips to next candidate
      }
    }
    return this.activeAutoTransport !== null;
  }

  get isSending(): boolean {
    return this.busy;
  }

  onSessionAttached(newSessionId: string | null, currentEventCount = 0): void {
    this.policy.onSessionAttached(newSessionId, currentEventCount);
  }

  setEnabled(enabled: boolean, currentEventCount?: number): SetAutoRetryEnabledResult {
    if (!enabled) {
      this.policy.setEnabled(false);
      return { ok: true };
    }
    if (!this.activeAutoTransport) {
      return { ok: false, reason: '当前环境未检测到可用的自动发送通道' };
    }
    const state = this.policy.getState();
    if (state.circuitTripped) {
      return { ok: false, reason: state.tripReason ?? '异常重试断路器已熔断，请先重置' };
    }
    if (state.consecutiveRetries >= state.maxRetries) {
      return { ok: false, reason: '连续重试次数已达上限，请先重置' };
    }
    this.policy.setEnabled(true, currentEventCount);
    return { ok: true };
  }

  updateConfig(config: Partial<AutoRetryConfig>): void {
    this.policy.updateConfig(config);
  }

  cancelPending(): boolean {
    return this.policy.cancelPending();
  }

  reset(currentEventCount?: number): void {
    this.policy.reset(currentEventCount);
  }

  observeState(state: SessionInterruptionState, nowMs: number): AutoRetryObserveResult {
    if (!this.activeAutoTransport) {
      return {
        scheduledNow: false,
        circuitJustTripped: false,
        limitReachedNow: false,
        cancelledByActivity: false,
        tripReason: null,
        pauseReason: null,
      };
    }
    return this.policy.observe(state, nowMs);
  }

  getSnapshot(): AutoRetrySnapshot {
    const state = this.policy.getState();
    const autoSendSupported = this.activeAutoTransport !== null;
    return {
      ...state,
      enabled: autoSendSupported ? state.enabled : false,
      autoSendSupported,
    };
  }

  async sendContinueNow(sessionId: string, promptText: string): Promise<KeepaliveSendResult> {
    if (this.busy) {
      return {
        ok: false,
        mode: this.activeAutoTransport?.mode ?? 'alert-fallback',
        message: '正在发送继续指令，请稍候',
      };
    }
    const currentState = this.policy.getState();
    if (currentState.pendingRetry) {
      this.policy.markHandled(currentState.pendingRetry.interruptionId);
    } else if (currentState.activeInterruption) {
      this.policy.markHandled(currentState.activeInterruption.id);
    }

    this.busy = true;
    try {
      return await this.sendViaAutoChain(sessionId, promptText);
    } finally {
      this.busy = false;
    }
  }

  async tick(input: AutoRetryTickInput): Promise<AutoRetryTickResult> {
    if (this.busy) {
      return {
        triggered: false,
        circuitJustTripped: false,
        hardLimitTripped: false,
        consecutiveLimitReached: false,
      };
    }

    if (input.livePhase !== 'idle' || input.sessionStatus === 'waiting_on_user') {
      return {
        triggered: false,
        circuitJustTripped: false,
        hardLimitTripped: false,
        consecutiveLimitReached: false,
      };
    }

    if (!this.activeAutoTransport) {
      return {
        triggered: false,
        circuitJustTripped: false,
        hardLimitTripped: false,
        consecutiveLimitReached: false,
      };
    }

    const decision = this.policy.evaluateDue(input.nowMs);
    if (!decision.shouldTrigger || !decision.plan) {
      return {
        triggered: false,
        circuitJustTripped: false,
        hardLimitTripped: false,
        consecutiveLimitReached: false,
      };
    }

    const plan = decision.plan;
    this.busy = true;
    try {
      const sendResult = await this.sendViaAutoChain(input.sessionId, input.promptText);
      if (sendResult.ok) {
        const outcome = this.policy.recordSendSuccess(plan.interruptionId);
        return {
          triggered: true,
          sendResult,
          attemptNumber: plan.attemptNumber,
          circuitJustTripped: outcome.hardLimitTripped,
          hardLimitTripped: outcome.hardLimitTripped,
          consecutiveLimitReached: outcome.consecutiveLimitReached,
        };
      }

      const failOutcome = this.policy.recordSendFailure(plan.interruptionId, sendResult.message);
      return {
        triggered: true,
        sendResult,
        attemptNumber: plan.attemptNumber,
        circuitJustTripped: failOutcome.circuitJustTripped,
        hardLimitTripped: false,
        consecutiveLimitReached: false,
      };
    } finally {
      this.busy = false;
    }
  }

  private async sendViaAutoChain(
    sessionId: string,
    promptText: string,
  ): Promise<KeepaliveSendResult> {
    let firstFailure: KeepaliveSendResult | null = null;

    for (const transport of this.autoTransports) {
      if (!transport.supportsAutoSend) {
        continue;
      }
      let available = false;
      try {
        available = await transport.isAvailable();
      } catch {
        available = false;
      }
      if (!available) {
        continue;
      }

      try {
        const res = await transport.send(sessionId, promptText);
        if (res.ok) {
          this.activeAutoTransport = transport;
          return res;
        }
        if (!firstFailure) {
          firstFailure = res;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!firstFailure) {
          firstFailure = {
            ok: false,
            mode: transport.mode,
            message,
          };
        }
      }
    }

    if (firstFailure) {
      return firstFailure;
    }

    this.activeAutoTransport = null;
    return {
      ok: false,
      mode: 'alert-fallback',
      message: '未检测到可用的自动发送通道',
    };
  }
}
