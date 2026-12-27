import type { LlmActivityPhase } from '../domain/models/TurnMetric';
import type { KeepaliveSendResult } from '../domain/ports/KeepaliveTransportPort';
import {
  IDLE_OBSERVATION,
  type AutoRetryConfig,
  type AutoRetryObserveResult,
  type AutoRetryPolicy,
  type AutoRetryState,
} from '../domain/services/AutoRetryPolicy';
import type { SessionInterruptionState } from '../domain/services/InterruptionDetector';
import type { AutoSendChannel, EnableResult } from './AutoSendChannel';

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
}

const IDLE_TICK: AutoRetryTickResult = {
  triggered: false,
  circuitJustTripped: false,
};

export class AutoRetryCoordinator {
  private busy = false;

  constructor(
    private readonly policy: AutoRetryPolicy,
    private readonly channel: AutoSendChannel,
  ) {}

  get isSending(): boolean {
    return this.busy;
  }

  onSessionAttached(newSessionId: string | null, currentEventCount = 0): void {
    this.policy.onSessionAttached(newSessionId, currentEventCount);
  }

  setEnabled(enabled: boolean, currentEventCount?: number): EnableResult {
    if (!enabled) {
      this.policy.setEnabled(false);
      return { ok: true };
    }
    if (!this.channel.active) {
      return { ok: false, reason: '当前环境未检测到可用的自动发送通道' };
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

  observeState(state: SessionInterruptionState, nowMs: number): AutoRetryObserveResult {
    return this.channel.active ? this.policy.observe(state, nowMs) : IDLE_OBSERVATION;
  }

  getSnapshot(): AutoRetrySnapshot {
    const state = this.policy.getState();
    const autoSendSupported = this.channel.active !== null;
    return {
      ...state,
      enabled: autoSendSupported ? state.enabled : false,
      autoSendSupported,
    };
  }

  async tick(input: AutoRetryTickInput): Promise<AutoRetryTickResult> {
    if (
      this.busy ||
      input.livePhase !== 'idle' ||
      input.sessionStatus === 'waiting_on_user' ||
      !this.channel.active ||
      input.sessionId !== this.policy.attachedSessionId
    ) {
      return IDLE_TICK;
    }

    const { shouldTrigger, plan } = this.policy.evaluateDue(input.nowMs);
    if (!shouldTrigger || !plan) {
      return IDLE_TICK;
    }

    this.busy = true;
    try {
      const sendResult = await this.channel.send(
        input.sessionId,
        input.promptText,
        '未检测到可用的自动发送通道',
      );
      // The session was switched while sending, so the policy now describes another one
      if (input.sessionId !== this.policy.attachedSessionId) {
        return IDLE_TICK;
      }
      const attempt = { triggered: true, sendResult, attemptNumber: plan.attemptNumber };
      if (sendResult.ok) {
        this.policy.recordSendSuccess(plan.interruptionId);
        return { ...attempt, circuitJustTripped: false };
      }
      const { circuitJustTripped } = this.policy.recordSendFailure(plan.interruptionId, sendResult.message);
      return { ...attempt, circuitJustTripped };
    } finally {
      this.busy = false;
    }
  }
}
