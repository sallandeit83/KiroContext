import type { AutoRetrySnapshot } from '../../application/AutoRetryCoordinator';
import type { KeepaliveSnapshot } from '../../application/KeepaliveCoordinator';
import type { ActiveSession } from '../../application/SessionController';
import type { SessionSummary } from '../../domain/models/SessionSnapshot';
import { resolveLiveActivityPhase } from '../../domain/models/TurnMetric';
import type { AgyDartStatusSnapshot } from '../../domain/ports/McpConfigPort';
import type { HandoffDraftStats } from '../../domain/models/HandoffDraft';
import { SessionId } from '../../domain/value-objects/SessionId';
import type { SidebarViewModel } from './WebviewProtocol';

export interface SidebarViewModelInput {
  readonly sessions: readonly SessionSummary[];
  readonly selectionMode: 'auto' | 'manual';
  readonly active: Readonly<ActiveSession> | null;
  readonly coldStats: HandoffDraftStats | null;
  readonly coldMaxChars: number;
  readonly keepalive: KeepaliveSnapshot;
  readonly autoRetry: AutoRetrySnapshot;
  readonly prompts: { readonly keepalive: string; readonly autoRetry: string };
  readonly mcpStatus: AgyDartStatusSnapshot;
  readonly updateInfo?: SidebarViewModel['updateInfo'];
  readonly nowMs: number;
}

const shortId = (id: string): string => SessionId.create(id).short();

export function buildSidebarViewModel(input: SidebarViewModelInput): SidebarViewModel {
  const { active, coldStats, coldMaxChars, nowMs } = input;
  const shared = {
    selectionMode: input.selectionMode,
    sessions: input.sessions.map((s) => ({
      id: s.id,
      shortId: shortId(s.id),
      title: s.title,
      modelDisplay: s.modelDisplay,
    })),
    keepalive: { ...input.keepalive, promptText: input.prompts.keepalive },
    autoRetry: { ...input.autoRetry, promptText: input.prompts.autoRetry },
    mcpStatus: { ...input.mcpStatus, savings: active?.toolSavings },
    updateInfo: input.updateInfo,
  };

  if (!active || !coldStats) {
    return {
      ...shared,
      hasSession: false,
      contextPct: 0,
      recentTurns: [],
      handoff: {
        primaryMode: 'cold',
        modifiedFileCount: 0,
        recentUserCount: 0,
        hasAssistantConclusion: false,
        coldMaxChars,
      },
    };
  }

  const { summary, monitor } = active;
  const { cacheReport, ttlWindow } = monitor;
  const activity = cacheReport.llmActivity;
  const livePhase = resolveLiveActivityPhase(activity.phase, activity.lastActivityAtMs, nowMs);
  const anchorMs = activity.effectiveLastLlmAtMs;
  const isWarm = livePhase === 'llm_streaming' || ttlWindow.remainingSecAt(anchorMs, nowMs) > 0;

  return {
    ...shared,
    hasSession: true,
    activeSession: {
      id: summary.id,
      shortId: shortId(summary.id),
      title: summary.title,
      modelDisplay: summary.modelDisplay,
    },
    ttl: {
      ttlSec: ttlWindow.ttlSec,
      lastLlmAtMs: anchorMs,
      source: ttlWindow.source,
      lowerBoundSec: ttlWindow.lowerBoundSec,
      upperBoundSec: ttlWindow.upperBoundSec,
      activityPhase: livePhase,
      lastActivityAtMs: activity.lastActivityAtMs,
    },
    contextPct: cacheReport.latestContextPct,
    kpi: cacheReport.kpi,
    composition: monitor.composition,
    recentTurns: cacheReport.recentTurns,
    missAttribution: cacheReport.missAttribution,
    handoff: {
      primaryMode: isWarm ? 'warm' : 'cold',
      modifiedFileCount: coldStats.modifiedFileCount,
      recentUserCount: coldStats.recentUserCount,
      hasAssistantConclusion: coldStats.hasAssistantConclusion,
      coldMaxChars,
    },
  };
}
