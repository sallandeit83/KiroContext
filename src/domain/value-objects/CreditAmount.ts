export class CreditAmount {
  private constructor(public readonly value: number) {}

  static create(raw: number): CreditAmount {
    if (!Number.isFinite(raw) || raw < 0) {
      return new CreditAmount(0);
    }
    return new CreditAmount(raw);
  }

  deltaFrom(previous: CreditAmount): number {
    return Math.max(0, this.value - previous.value);
  }

  format(decimals = 2): string {
    return this.value.toFixed(decimals);
  }
}
