import type { ParsedSessionEvent } from '../models/SessionSnapshot';
import type { EffortChangeRecord } from '../ports/EffortHistoryPort';

export function computeEffortChangeTimestampMs(
  observedAtMs: number,
  deltaEvents: readonly ParsedSessionEvent[],
): number {
  let anchorMs = observedAtMs;
  for (const evt of deltaEvents) {
    if (
      (evt.type === 'user' || evt.type === 'turn_start' || evt.type === 'credit_split') &&
      evt.timestampMs > 0 &&
      evt.timestampMs <= anchorMs
    ) {
      anchorMs = evt.timestampMs - 1;
    }
  }
  return Math.max(1, anchorMs);
}

export function mergeEventsWithEffortChanges(
  events: readonly ParsedSessionEvent[],
  changes: readonly EffortChangeRecord[],
): ParsedSessionEvent[] {
  if (changes.length === 0) {
    return [...events];
  }
  const synthetic: ParsedSessionEvent[] = changes.map((c) => ({
    type: 'effort_level_change',
    timestampMs: c.timestampMs,
    previousEffortLevel: c.previousEffortLevel,
    effortLevel: c.effortLevel,
  }));

  const sortedChanges = [...synthetic].sort((a, b) => a.timestampMs - b.timestampMs);
  const merged: ParsedSessionEvent[] = [];
  let changeIdx = 0;

  for (const evt of events) {
    while (
      changeIdx < sortedChanges.length &&
      evt.timestampMs > 0 &&
      sortedChanges[changeIdx]!.timestampMs <= evt.timestampMs
    ) {
      merged.push(sortedChanges[changeIdx]!);
      changeIdx += 1;
    }
    merged.push(evt);
  }
  while (changeIdx < sortedChanges.length) {
    merged.push(sortedChanges[changeIdx]!);
    changeIdx += 1;
  }
  return merged;
}
