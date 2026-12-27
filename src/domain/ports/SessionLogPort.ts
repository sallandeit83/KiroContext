import type { ParsedSessionEvent } from '../models/SessionSnapshot';

export interface SessionLogDelta {
  readonly events: readonly ParsedSessionEvent[];
  /** The log was truncated or replaced, so `events` restarts from the beginning. */
  readonly wasReset: boolean;
}

/** The append-only event log of one attached session. */
export interface SessionLogPort {
  attachSession(sessionDir: string): void;
  readIncremental(): Promise<SessionLogDelta>;
  /** Only signals; the caller decides when to read. */
  startWatching(
    onChange: () => void,
    debounceMs?: number,
    pollIntervalMs?: number,
    onMetaChange?: () => void,
  ): void;
  dispose(): void;
}
