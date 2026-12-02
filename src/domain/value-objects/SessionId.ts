export class SessionId {
  private constructor(public readonly value: string) {}

  static create(raw: string): SessionId {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error('SessionId must not be empty');
    }
    return new SessionId(trimmed);
  }

  short(): string {
    if (this.value.length <= 14) {
      return this.value;
    }
    return `${this.value.slice(0, 9)}...${this.value.slice(-3)}`;
  }

  equals(other: SessionId): boolean {
    return this.value === other.value;
  }
}
