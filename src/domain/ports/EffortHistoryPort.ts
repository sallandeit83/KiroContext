export interface EffortChangeRecord {
  readonly timestampMs: number;
  readonly previousEffortLevel: string;
  readonly effortLevel: string;
}

export interface EffortHistoryPort {
  /** Records the level seen for a session and returns every change observed so far. */
  recordEffortLevel(
    sessionId: string,
    effortLevel: string | undefined,
    observedAtMs: number,
  ): Promise<EffortChangeRecord[]>;
}
