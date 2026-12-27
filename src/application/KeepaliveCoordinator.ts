import type { CacheVerdict } from '../domain/models/TurnMetric';
import type {
  KeepaliveSendResult,
  KeepaliveTransportMode,
  KeepaliveTransportPort,
} from '../domain/ports/KeepaliveTransportPort';
import type { KeepaliveConfig, KeepalivePolicy, KeepaliveState } from '../domain/services/KeepalivePolicy';
import { AutoSendChannel, type EnableResult } from './AutoSendChannel';

export interface KeepaliveTransportInfo {
  readonly mode: KeepaliveTransportMode;
  readonly label: string;
  readonly hint: string;
  readonly autoSendSupported: boolean;
}

export interface KeepaliveSnapshot extends KeepaliveState {
  readonly autoSendSupported: boolean;
  readonly transportMode: KeepaliveTransportMode;
  readonly transportLabel: string;
  readonly transportHint: string;
}

export interface KeepaliveTickInput {
  readonly sessionId: string;
  readonly remainingTtlSec: number;
  readonly lastLlmAtMs: number | null;
  readonly promptText: string;
}

export interface KeepaliveTickResult {
  readonly alertTriggered: boolean;
  /** Settles when the user dismisses the popup; callers must not block other work on it. */
  readonly alertDone?: Promise<KeepaliveSendResult>;
  readonly autoTriggered: boolean;
  readonly autoResult?: KeepaliveSendResult;
  readonly circuitJustTripped: boolean;
  readonly maxReachedNow: boolean;
}

export interface TurnOutcomeResult {
  readonly circuitJustTripped: boolean;
  readonly tripReason: string | null;
}

export class KeepaliveCoordinator {
  private readonly channel: AutoSendChannel;
  private busy = false;

  constructor(
    private readonly policy: KeepalivePolicy,
    autoTransports: readonly KeepaliveTransportPort[],
    private readonly alertTransport: KeepaliveTransportPort,
  ) {
    this.channel = new AutoSendChannel(autoTransports);
  }

  async probeTransport(): Promise<KeepaliveTransportInfo> {
    await this.channel.probe();
    return this.getTransportInfo();
  }

  getTransportInfo(): KeepaliveTransportInfo {
    const active = this.channel.active ?? this.alertTransport;
    return {
      mode: active.mode,
      label: active.label,
      hint: active.hint,
      autoSendSupported: this.channel.active !== null,
    };
  }

  setAutoEnabled(enabled: boolean): EnableResult {
    if (!enabled) {
      this.policy.setEnabled(false);
      return { ok: true };
    }
    if (!this.channel.active) {
      return { ok: false, reason: '当前环境未检测到可用的自动续温通道' };
    }
    // Re-checking the switch after a limit or circuit trip restarts the count (handled by the policy)
    this.policy.setEnabled(true);
    return { ok: true };
  }

  setExpiryAlertEnabled(enabled: boolean): void {
    this.policy.setExpiryAlertEnabled(enabled);
  }

  updateConfig(config: Partial<KeepaliveConfig>): void {
    this.policy.updateConfig(config);
  }

  onSessionChanged(newSessionId: string | null): void {
    this.policy.onSessionChanged(newSessionId);
  }

  observeTurnVerdict(verdict: CacheVerdict): TurnOutcomeResult {
    const wasTripped = this.policy.getState().circuitTripped;
    this.policy.observePostKeepaliveOutcome(verdict);
    const nowState = this.policy.getState();
    return {
      circuitJustTripped: !wasTripped && nowState.circuitTripped,
      tripReason: nowState.tripReason,
    };
  }

  getSnapshot(): KeepaliveSnapshot {
    const info = this.getTransportInfo();
    return {
      ...this.policy.getState(),
      autoSendSupported: info.autoSendSupported,
      transportMode: info.mode,
      transportLabel: info.label,
      transportHint: info.hint,
    };
  }

  async tick(input: KeepaliveTickInput): Promise<KeepaliveTickResult> {
    const anchorMs = input.lastLlmAtMs;
    const idle = {
      alertTriggered: false,
      autoTriggered: false,
      circuitJustTripped: false,
      maxReachedNow: false,
    };
    if (anchorMs === null) {
      return idle;
    }

    // 1. Independent expiry popup (never consumes keepalive count, trips the circuit or holds the send lock)
    const alertDone = this.raiseExpiryAlert(input, anchorMs);
    const alert = alertDone ? { alertTriggered: true, alertDone } : {};
    if (this.busy) {
      return { ...idle, ...alert };
    }

    // 2. Auto keepalive (strictly guarded by KeepalivePolicy)
    this.busy = true;
    try {
      const decision = this.policy.evaluate({
        remainingTtlSec: input.remainingTtlSec,
        lastLlmAtMs: anchorMs,
      });
      if (!decision.shouldTrigger) {
        return { ...idle, ...alert };
      }

      const autoResult = await this.channel.send(input.sessionId, input.promptText, '未检测到可用的自动续温通道');
      const prevState = this.policy.getState();
      if (autoResult.ok) {
        this.policy.recordSuccess(anchorMs);
      } else {
        this.policy.recordFailure(anchorMs, autoResult.message);
      }
      const nextState = this.policy.getState();
      return {
        ...idle,
        ...alert,
        autoTriggered: true,
        autoResult,
        circuitJustTripped: !prevState.circuitTripped && nextState.circuitTripped,
        maxReachedNow:
          autoResult.ok &&
          prevState.triggeredCount < prevState.maxCount &&
          nextState.triggeredCount >= nextState.maxCount,
      };
    } finally {
      this.busy = false;
    }
  }

  private raiseExpiryAlert(
    input: KeepaliveTickInput,
    anchorMs: number,
  ): Promise<KeepaliveSendResult> | null {
    const due = this.policy.evaluateExpiryAlert({
      remainingTtlSec: input.remainingTtlSec,
      lastLlmAtMs: anchorMs,
    });
    if (!due) {
      return null;
    }
    // Recorded before the popup resolves so later ticks do not raise it again
    this.policy.recordExpiryAlert(anchorMs);
    return this.alertTransport.send(input.sessionId, input.promptText).catch((err: unknown) => ({
      ok: false,
      mode: this.alertTransport.mode,
      message: err instanceof Error ? err.message : String(err),
    }));
  }
}
