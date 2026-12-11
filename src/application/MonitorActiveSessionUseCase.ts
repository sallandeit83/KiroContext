import type {
  ContextComposition,
  ExternalFixedPromptStats,
} from '../domain/models/ContextComposition';
import type { ParsedSessionEvent, SessionSummary } from '../domain/models/SessionSnapshot';
import type { CacheEvaluationReport } from '../domain/models/TurnMetric';
import type { CalibrationStorePort } from '../domain/ports/CalibrationStorePort';
import { CacheEstimator } from '../domain/services/CacheEstimator';
import { CacheMissAttributor } from '../domain/services/CacheMissAttributor';
import { ContextCompositionAnalyzer } from '../domain/services/ContextCompositionAnalyzer';
import {
  EmpiricalTtlCalibrator,
  type TtlObservation,
} from '../domain/services/EmpiricalTtlCalibrator';
import { filterModifiedCodeFiles } from '../domain/services/ModifiedFileFilter';
import { ContextUsage } from '../domain/value-objects/ContextUsage';
import type { TtlHealthStatus, TtlWindow } from '../domain/value-objects/TtlWindow';

export interface MonitorEvaluateInput {
  readonly session: SessionSummary;
  readonly events: readonly ParsedSessionEvent[];
  readonly snapshotModifiedFiles: readonly string[];
  readonly externalFixedPrompts?: ExternalFixedPromptStats;
  readonly nowMs?: number;
  readonly explicitTtlSec?: number;
}

export interface SessionMonitorState {
  readonly session: SessionSummary;
  readonly composition: ContextComposition;
  readonly cacheReport: CacheEvaluationReport;
  readonly ttlWindow: TtlWindow;
  readonly remainingTtlSec: number;
  readonly ttlHealth: TtlHealthStatus;
  readonly modifiedFiles: readonly string[];
  readonly lastUpdatedAtMs: number;
}

export class MonitorActiveSessionUseCase {
  private readonly compositionAnalyzer: ContextCompositionAnalyzer;
  private readonly cacheEstimator: CacheEstimator;
  private readonly ttlCalibrator: EmpiricalTtlCalibrator;
  private readonly missAttributor: CacheMissAttributor;

  constructor(
    private readonly calibrationStore: CalibrationStorePort,
    deps?: {
      compositionAnalyzer?: ContextCompositionAnalyzer;
      cacheEstimator?: CacheEstimator;
      ttlCalibrator?: EmpiricalTtlCalibrator;
      missAttributor?: CacheMissAttributor;
    },
  ) {
    this.compositionAnalyzer = deps?.compositionAnalyzer ?? new ContextCompositionAnalyzer();
    this.cacheEstimator = deps?.cacheEstimator ?? new CacheEstimator();
    this.ttlCalibrator = deps?.ttlCalibrator ?? new EmpiricalTtlCalibrator();
    this.missAttributor = deps?.missAttributor ?? new CacheMissAttributor();
  }

  async evaluate(input: MonitorEvaluateInput): Promise<SessionMonitorState> {
    const nowMs = input.nowMs ?? Date.now();
    const cacheReport = this.cacheEstimator.evaluate(input.session.modelId, input.events);

    const contextUsage = ContextUsage.create(cacheReport.latestContextPct);
    const anchoredTokens =
      contextUsage.percentage > 0
        ? contextUsage.estimatedTokens(cacheReport.contextWindowTokens)
        : undefined;
    const firstStepTokens =
      cacheReport.firstContextPct > 0
        ? ContextUsage.create(cacheReport.firstContextPct).estimatedTokens(
            cacheReport.contextWindowTokens,
          )
        : undefined;

    const composition = this.compositionAnalyzer.analyze(input.events, {
      anchoredTotalTokens: anchoredTokens,
      firstStepContextTokens: firstStepTokens,
      externalFixedPrompts: input.externalFixedPrompts,
    });

    const newObservations: TtlObservation[] = cacheReport.turns
      .filter((t) => t.isCalibrationCandidate && (t.calibrationGapSec ?? t.stepGapSec) !== null && (t.verdict === 'HIT' || t.verdict === 'MISS'))
      .map((t) => ({
        gapSec: (t.calibrationGapSec ?? t.stepGapSec)!,
        outcome: t.verdict as 'HIT' | 'MISS',
        observedAtMs: t.timestampMs,
        sessionId: input.session.id,
      }));

    const existingState = await this.calibrationStore.load(input.session.modelId);
    const mergedObservations = this.ttlCalibrator.mergeObservations(
      existingState?.observations ?? [],
      newObservations,
    );

    if (
      newObservations.length > 0 &&
      mergedObservations.length !== (existingState?.observations.length ?? 0)
    ) {
      await this.calibrationStore.save(input.session.modelId, {
        modelId: input.session.modelId,
        observations: mergedObservations,
        updatedAtMs: nowMs,
      });
    }

    const ttlWindow = this.ttlCalibrator.computeWindow({
      modelId: input.session.modelId,
      defaultTtlSec: cacheReport.defaultTtlSec,
      observations: mergedObservations,
      currentSessionId: input.session.id,
      explicitTtlSec: input.explicitTtlSec,
    });

    const attributed = this.missAttributor.attribute(cacheReport.turns, {
      effectiveTtlSec: ttlWindow.ttlSec,
    });
    const calibratedCacheReport: CacheEvaluationReport = {
      ...cacheReport,
      turns: attributed.turns,
      recentTurns: attributed.turns.slice(-15),
      missAttribution: attributed.summary,
    };

    const ttlAnchorMs = calibratedCacheReport.llmActivity.effectiveLastLlmAtMs;
    const remainingTtlSec = ttlWindow.remainingSecAt(ttlAnchorMs, nowMs);
    const ttlHealth = ttlWindow.statusAt(ttlAnchorMs, nowMs);

    const modifiedFileSet = new Set<string>();
    for (const evt of input.events) {
      if (evt.type === 'tool_call') {
        if (evt.editedFilePath) {
          modifiedFileSet.add(evt.editedFilePath.replace(/\\/g, '/'));
        }
        if (evt.editedFilePaths) {
          for (const p of evt.editedFilePaths) {
            if (p.trim()) {
              modifiedFileSet.add(p.replace(/\\/g, '/'));
            }
          }
        }
      }
    }
    for (const file of input.snapshotModifiedFiles) {
      if (file.trim()) {
        modifiedFileSet.add(file.replace(/\\/g, '/'));
      }
    }

    return {
      session: input.session,
      composition,
      cacheReport: calibratedCacheReport,
      ttlWindow,
      remainingTtlSec,
      ttlHealth,
      modifiedFiles: filterModifiedCodeFiles([...modifiedFileSet]).sort(),
      lastUpdatedAtMs: nowMs,
    };
  }
}
