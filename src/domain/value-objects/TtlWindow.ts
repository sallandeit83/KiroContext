export type TtlSource = 'default' | 'session' | 'history' | 'explicit';
export type TtlConfidence = 'low' | 'medium' | 'high';
export type TtlHealthStatus = 'safe' | 'warn' | 'danger' | 'expired';

export interface TtlWindowProps {
  readonly ttlSec: number;
  readonly source: TtlSource;
  readonly confidence: TtlConfidence;
  readonly lowerBoundSec?: number;
  readonly upperBoundSec?: number;
}

export class TtlWindow {
  public readonly ttlSec: number;
  public readonly source: TtlSource;
  public readonly confidence: TtlConfidence;
  public readonly lowerBoundSec?: number;
  public readonly upperBoundSec?: number;

  private constructor(props: TtlWindowProps) {
    this.ttlSec = props.ttlSec;
    this.source = props.source;
    this.confidence = props.confidence;
    this.lowerBoundSec = props.lowerBoundSec;
    this.upperBoundSec = props.upperBoundSec;
  }

  static create(props: TtlWindowProps): TtlWindow {
    const safeTtl = Number.isFinite(props.ttlSec) && props.ttlSec > 0 ? Math.round(props.ttlSec) : 300;
    return new TtlWindow({ ...props, ttlSec: safeTtl });
  }

  remainingSecAt(lastLlmAtMs: number | null, nowMs: number): number {
    if (lastLlmAtMs === null || !Number.isFinite(lastLlmAtMs)) {
      return 0;
    }
    const elapsedSec = Math.max(0, (nowMs - lastLlmAtMs) / 1000);
    return Math.max(0, Math.round(this.ttlSec - elapsedSec));
  }

  statusAt(lastLlmAtMs: number | null, nowMs: number): TtlHealthStatus {
    const remaining = this.remainingSecAt(lastLlmAtMs, nowMs);
    if (remaining <= 0) {
      return 'expired';
    }
    if (remaining <= 30) {
      return 'danger';
    }
    if (remaining <= 90) {
      return 'warn';
    }
    return 'safe';
  }
}
