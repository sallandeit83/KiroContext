import type { CacheVerdict } from '../models/TurnMetric';

export interface KeepaliveConfig {
  readonly maxCount: number;
  readonly leadSec: number;
}

export interface KeepaliveState {
  readonly enabled: boolean;
  readonly expiryAlertEnabled: boolean;
  readonly triggeredCount: number;
  readonly maxCount: number;
  readonly leadSec: number;
  readonly circuitTripped: boolean;
  readonly tripReason: string | null;
  readonly awaitingVerification: boolean;
}

export interface KeepaliveDecision {
  readonly shouldTrigger: boolean;
  readonly reason:
    | 'trigger'
    | 'disabled'
    | 'circuit_tripped'
    | 'max_reached'
    | 'no_anchor'
    | 'expired'
    | 'already_triggered_for_step'
    | 'not_in_lead_window';
}

export class KeepalivePolicy {
  private enabled = false;
  private expiryAlertEnabled = false;
  private triggeredCount = 0;
  private maxCount: number;
  private leadSec: number;
  private circuitTripped = false;
  private tripReason: string | null = null;
  private lastTriggeredAnchorMs: number | null = null;
  private lastAlertAnchorMs: number | null = null;
  private consecutiveFailures = 0;
  private awaitingVerification = false;
  private sessionId: string | null = null;

  constructor(config: KeepaliveConfig) {
    this.maxCount = this.clampMaxCount(config.maxCount);
    this.leadSec = this.clampLeadSec(config.leadSec);
  }

  private clampMaxCount(n: number): number {
    return Math.min(5, Math.max(1, Math.round(Number.isFinite(n) ? n : 3)));
  }

  private clampLeadSec(n: number): number {
    return Math.min(180, Math.max(15, Math.round(Number.isFinite(n) ? n : 40)));
  }

  updateConfig(config: Partial<KeepaliveConfig>): void {
    if (config.maxCount !== undefined) {
      this.maxCount = this.clampMaxCount(config.maxCount);
      if (this.triggeredCount >= this.maxCount) {
        this.enabled = false;
      }
    }
    if (config.leadSec !== undefined) {
      this.leadSec = this.clampLeadSec(config.leadSec);
    }
  }

  setEnabled(enabled: boolean): void {
    if (enabled && (this.circuitTripped || this.triggeredCount >= this.maxCount)) {
      this.reset();
    }
    this.enabled = enabled;
  }

  setExpiryAlertEnabled(enabled: boolean): void {
    this.expiryAlertEnabled = enabled;
  }

  onSessionChanged(newSessionId: string | null): void {
    if (newSessionId === this.sessionId) {
      return;
    }
    this.sessionId = newSessionId;
    this.enabled = false;
    this.expiryAlertEnabled = false;
    this.triggeredCount = 0;
    this.circuitTripped = false;
    this.tripReason = null;
    this.lastTriggeredAnchorMs = null;
    this.lastAlertAnchorMs = null;
    this.consecutiveFailures = 0;
    this.awaitingVerification = false;
  }

  reset(): void {
    this.triggeredCount = 0;
    this.circuitTripped = false;
    this.tripReason = null;
    this.lastTriggeredAnchorMs = null;
    this.lastAlertAnchorMs = null;
    this.consecutiveFailures = 0;
    this.awaitingVerification = false;
  }

  evaluateExpiryAlert(input: {
    readonly remainingTtlSec: number;
    readonly lastLlmAtMs: number | null;
  }): boolean {
    if (!this.expiryAlertEnabled || input.lastLlmAtMs === null) {
      return false;
    }
    if (input.remainingTtlSec <= 0 || input.remainingTtlSec > this.leadSec) {
      return false;
    }
    return this.lastAlertAnchorMs !== input.lastLlmAtMs;
  }

  recordExpiryAlert(anchorMs: number): void {
    this.lastAlertAnchorMs = anchorMs;
  }

  evaluate(input: {
    readonly remainingTtlSec: number;
    readonly lastLlmAtMs: number | null;
  }): KeepaliveDecision {
    if (!this.enabled) {
      return { shouldTrigger: false, reason: 'disabled' };
    }
    if (this.circuitTripped) {
      return { shouldTrigger: false, reason: 'circuit_tripped' };
    }
    if (this.triggeredCount >= this.maxCount) {
      return { shouldTrigger: false, reason: 'max_reached' };
    }
    if (input.lastLlmAtMs === null) {
      return { shouldTrigger: false, reason: 'no_anchor' };
    }
    if (input.remainingTtlSec <= 0) {
      return { shouldTrigger: false, reason: 'expired' };
    }
    if (this.lastTriggeredAnchorMs === input.lastLlmAtMs) {
      return { shouldTrigger: false, reason: 'already_triggered_for_step' };
    }
    if (input.remainingTtlSec <= this.leadSec) {
      return { shouldTrigger: true, reason: 'trigger' };
    }
    return { shouldTrigger: false, reason: 'not_in_lead_window' };
  }

  recordSuccess(anchorMs: number): void {
    this.triggeredCount += 1;
    this.lastTriggeredAnchorMs = anchorMs;
    this.consecutiveFailures = 0;
    this.awaitingVerification = true;
    if (this.triggeredCount >= this.maxCount) {
      this.enabled = false;
    }
  }

  recordFailure(anchorMs: number, reason: string): void {
    this.lastTriggeredAnchorMs = anchorMs;
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= 2) {
      this.circuitTripped = true;
      this.tripReason = reason || '连续续温失败，已熔断停用';
      this.enabled = false;
    }
  }

  observePostKeepaliveOutcome(verdict: CacheVerdict): void {
    if (!this.awaitingVerification) {
      return;
    }
    this.awaitingVerification = false;
    if (verdict === 'MISS') {
      this.circuitTripped = true;
      this.tripReason = '续温后仍观测到冷失效，断路器已熔断停用';
      this.enabled = false;
    }
  }

  getState(): KeepaliveState {
    return {
      enabled: this.enabled,
      expiryAlertEnabled: this.expiryAlertEnabled,
      triggeredCount: this.triggeredCount,
      maxCount: this.maxCount,
      leadSec: this.leadSec,
      circuitTripped: this.circuitTripped,
      tripReason: this.tripReason,
      awaitingVerification: this.awaitingVerification,
    };
  }
}
