import { TtlWindow, type TtlConfidence, type TtlSource } from '../value-objects/TtlWindow';

export interface TtlObservation {
  readonly gapSec: number;
  readonly outcome: 'HIT' | 'MISS';
  readonly observedAtMs: number;
  readonly sessionId: string;
}

export interface EmpiricalTtlInput {
  readonly modelId: string;
  readonly defaultTtlSec: number;
  readonly observations: readonly TtlObservation[];
  readonly currentSessionId: string;
  readonly explicitTtlSec?: number;
}

export class EmpiricalTtlCalibrator {
  static readonly MAX_STORED_OBSERVATIONS = 120;

  mergeObservations(
    existing: readonly TtlObservation[],
    incoming: readonly TtlObservation[],
  ): TtlObservation[] {
    const dedup = new Map<string, TtlObservation>();
    for (const obs of [...existing, ...incoming]) {
      const key = `${obs.sessionId}:${obs.observedAtMs}:${Math.round(obs.gapSec)}:${obs.outcome}`;
      dedup.set(key, obs);
    }
    return [...dedup.values()]
      .sort((a, b) => a.observedAtMs - b.observedAtMs)
      .slice(-EmpiricalTtlCalibrator.MAX_STORED_OBSERVATIONS);
  }

  computeWindow(input: EmpiricalTtlInput): TtlWindow {
    if (input.explicitTtlSec && input.explicitTtlSec > 0) {
      return TtlWindow.create({
        ttlSec: input.explicitTtlSec,
        source: 'explicit',
        confidence: 'high',
      });
    }

    const warmObs = input.observations
      .filter((o) => o.outcome === 'HIT' && Number.isFinite(o.gapSec) && o.gapSec > 0)
      .sort((a, b) => b.gapSec - a.gapSec);

    const rawMissObs = input.observations
      .filter((o) => o.outcome === 'MISS' && Number.isFinite(o.gapSec) && o.gapSec > 0)
      .sort((a, b) => a.gapSec - b.gapSec);

    // Robust warm lower bound L: reject isolated extreme high outlier if >=2 warm samples exist
    let lowerBoundSec: number | undefined;
    if (warmObs.length >= 2) {
      const top = warmObs[0]!.gapSec;
      const second = warmObs[1]!.gapSec;
      const isExtremeOutlier = top > second * 1.4 && top > input.defaultTtlSec * 1.3;
      lowerBoundSec = Math.round(isExtremeOutlier ? second : top);
    } else if (warmObs.length === 1) {
      lowerBoundSec = Math.round(warmObs[0]!.gapSec);
    }

    // Filter out anomalous early cold misses well below confirmed warm hits
    const validMissObs =
      lowerBoundSec !== undefined
        ? rawMissObs.filter((o) => o.gapSec >= lowerBoundSec! * 0.85)
        : rawMissObs;

    let upperBoundSec: number | undefined;
    if (validMissObs.length >= 1) {
      upperBoundSec = Math.round(validMissObs[0]!.gapSec);
    }

    const sessionIds = new Set(input.observations.map((o) => o.sessionId));
    const derivedSource: TtlSource =
      sessionIds.size > 1 || (sessionIds.size === 1 && !sessionIds.has(input.currentSessionId))
        ? 'history'
        : 'session';

    // Bracketed convergence [L, U] — only converge when the bracket is genuinely informative
    // (avoid averaging a normal warm hit with an overnight multi-hour MISS)
    if (
      lowerBoundSec !== undefined &&
      upperBoundSec !== undefined &&
      upperBoundSec > lowerBoundSec
    ) {
      const bracketWidth = upperBoundSec - lowerBoundSec;
      const isTightEnough = bracketWidth <= Math.max(120, Math.round(lowerBoundSec * 0.5));
      if (isTightEnough) {
        const ttlSec = Math.round((lowerBoundSec + upperBoundSec) / 2);
        const hasMultiSamples = warmObs.length >= 2 && validMissObs.length >= 1;
        const confidence: TtlConfidence =
          hasMultiSamples && bracketWidth <= 60 ? 'high' : 'medium';

        return TtlWindow.create({
          ttlSec,
          source: derivedSource,
          confidence,
          lowerBoundSec,
          upperBoundSec,
        });
      }
    }

    // One-sided extension when multiple warm samples exceed default TTL
    if (warmObs.length >= 2 && lowerBoundSec !== undefined && lowerBoundSec > input.defaultTtlSec) {
      return TtlWindow.create({
        ttlSec: lowerBoundSec,
        source: derivedSource,
        confidence: 'medium',
        lowerBoundSec,
      });
    }

    // One-sided tightening when multiple cold misses fall below default TTL
    if (
      validMissObs.length >= 2 &&
      upperBoundSec !== undefined &&
      upperBoundSec < input.defaultTtlSec
    ) {
      return TtlWindow.create({
        ttlSec: Math.max(60, Math.round(upperBoundSec * 0.9)),
        source: derivedSource,
        confidence: 'medium',
        upperBoundSec,
      });
    }

    return TtlWindow.create({
      ttlSec: input.defaultTtlSec,
      source: 'default',
      confidence: 'low',
      lowerBoundSec,
      upperBoundSec,
    });
  }
}
