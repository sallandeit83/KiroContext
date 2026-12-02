export class ContextUsage {
  private constructor(public readonly percentage: number) {}

  static create(rawPercentage: number): ContextUsage {
    if (!Number.isFinite(rawPercentage)) {
      return new ContextUsage(0);
    }
    const clamped = Math.min(100, Math.max(0, rawPercentage));
    return new ContextUsage(clamped);
  }

  estimatedTokens(contextWindowTokens: number): number {
    if (!Number.isFinite(contextWindowTokens) || contextWindowTokens <= 0) {
      return 0;
    }
    return Math.round((this.percentage / 100) * contextWindowTokens);
  }

  equals(other: ContextUsage): boolean {
    return this.percentage === other.percentage;
  }
}
