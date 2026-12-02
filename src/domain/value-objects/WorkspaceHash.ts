export class WorkspaceHash {
  private constructor(public readonly value: string) {}

  static create(raw: string): WorkspaceHash {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error('WorkspaceHash must not be empty');
    }
    return new WorkspaceHash(trimmed);
  }

  equals(other: WorkspaceHash): boolean {
    return this.value === other.value;
  }
}
