import type { CacheVerdict } from '../domain/models/TurnMetric';
import type {
  KeepaliveSendResult,
  KeepaliveTransportMode,
  KeepaliveTransportPort,
} from '../domain/ports/KeepaliveTransportPort';
import type { KeepaliveConfig, KeepalivePolicy, KeepaliveState } from '../domain/services/KeepalivePolicy';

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
  readonly alertResult?: KeepaliveSendResult;
  readonly autoTriggered: boolean;
  readonly autoResult?: KeepaliveSendResult;
  readonly circuitJustTripped: boolean;
  readonly maxReachedNow: boolean;
}

export interface SetAutoEnabledResult {
  readonly ok: boolean;
  readonly reason?: string;
}

export interface TurnOutcomeResult {
  readonly circuitJustTripped: boolean;
  readonly tripReason: string | null;
}

export class KeepaliveCoordinator {
  private activeAutoTransport: KeepaliveTransportPort | null = null;
  private busy = false;

  constructor(
    private readonly policy: KeepalivePolicy,
    private readonly autoTransports: readonly KeepaliveTransportPort[],
    private readonly alertTransport: KeepaliveTransportPort,
  ) {}

  async probeTransport(): Promise<KeepaliveTransportInfo> {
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
        // Probe failure on one transport simply skips to the next candidate
      }
    }
    return this.getTransportInfo();
  }

  getTransportInfo(): KeepaliveTransportInfo {
    const active = this.activeAutoTransport ?? this.alertTransport;
    return {
      mode: active.mode,
      label: active.label,
      hint: active.hint,
      autoSendSupported: this.activeAutoTransport !== null,
    };
  }

  setAutoEnabled(enabled: boolean): SetAutoEnabledResult {
    if (!enabled) {
      this.policy.setEnabled(false);
      return { ok: true };
    }
    if (!this.activeAutoTransport) {
      return { ok: false, reason: '当前环境未检测到可用的自动续温通道' };
    }
    const state = this.policy.getState();
    if (state.circuitTripped) {
      return { ok: false, reason: state.tripReason ?? '断路器已熔断，请先重置' };
    }
    if (state.triggeredCount >= state.maxCount) {
      return { ok: false, reason: '本会话已达续温次数上限，请先重置' };
    }
    this.policy.setEnabled(true);
    return { ok: true };
  }

  setExpiryAlertEnabled(enabled: boolean): void {
    this.policy.setExpiryAlertEnabled(enabled);
  }

  updateConfig(config: Partial<KeepaliveConfig>): void {
    this.policy.updateConfig(config);
  }

  reset(): void {
    this.policy.reset();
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
    if (this.busy || input.lastLlmAtMs === null) {
      return {
        alertTriggered: false,
        autoTriggered: false,
        circuitJustTripped: false,
        maxReachedNow: false,
      };
    }

    this.busy = true;
    try {
      const anchorMs = input.lastLlmAtMs;
      let alertTriggered = false;
      let alertResult: KeepaliveSendResult | undefined;

      // 1. Independent expiry popup alert (never consumes keepalive count or trips circuit)
      if (
        this.policy.evaluateExpiryAlert({
          remainingTtlSec: input.remainingTtlSec,
          lastLlmAtMs: anchorMs,
        })
      ) {
        alertTriggered = true;
        try {
          alertResult = await this.alertTransport.send(input.sessionId, input.promptText);
        } catch (err) {
          alertResult = {
            ok: false,
            mode: this.alertTransport.mode,
            message: err instanceof Error ? err.message : String(err),
          };
        }
        this.policy.recordExpiryAlert(anchorMs);
      }

      // 2. Auto keepalive (strictly guarded by KeepalivePolicy)
      const decision = this.policy.evaluate({
        remainingTtlSec: input.remainingTtlSec,
        lastLlmAtMs: anchorMs,
      });
      if (!decision.shouldTrigger) {
        return {
          alertTriggered,
          alertResult,
          autoTriggered: false,
          circuitJustTripped: false,
          maxReachedNow: false,
        };
      }

      const sendResult = await this.sendViaAutoChain(input.sessionId, input.promptText);
      const prevState = this.policy.getState();

      if (sendResult.ok) {
        this.policy.recordSuccess(anchorMs);
        const nextState = this.policy.getState();
        return {
          alertTriggered,
          alertResult,
          autoTriggered: true,
          autoResult: sendResult,
          circuitJustTripped: false,
          maxReachedNow: prevState.triggeredCount < prevState.maxCount && nextState.triggeredCount >= nextState.maxCount,
        };
      }

      this.policy.recordFailure(anchorMs, sendResult.message);
      const nextState = this.policy.getState();
      return {
        alertTriggered,
        alertResult,
        autoTriggered: true,
        autoResult: sendResult,
        circuitJustTripped: !prevState.circuitTripped && nextState.circuitTripped,
        maxReachedNow: false,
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
      mode: this.alertTransport.mode,
      message: '未检测到可用的自动续温通道',
    };
  }
}
