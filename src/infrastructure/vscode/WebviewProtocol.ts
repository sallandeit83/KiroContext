import type { ContextComposition } from '../../domain/models/ContextComposition';
import type {
  CacheKpiSummary,
  CacheMissAttributionSummary,
  LlmActivityPhase,
  TurnMetric,
} from '../../domain/models/TurnMetric';
import type { AgyDartStatusSnapshot } from '../../domain/ports/McpConfigPort';
import type { AutoRetryState } from '../../domain/services/AutoRetryPolicy';
import type { KeepaliveState } from '../../domain/services/KeepalivePolicy';
import type { TtlConfidence, TtlHealthStatus, TtlSource } from '../../domain/value-objects/TtlWindow';

export interface SessionOptionItem {
  readonly id: string;
  readonly shortId: string;
  readonly title: string;
  readonly modelDisplay: string;
  readonly lastModifiedAt: string;
}

export interface SidebarViewModel {
  readonly hasSession: boolean;
  readonly selectionMode: 'auto' | 'manual';
  readonly sessions: readonly SessionOptionItem[];
  readonly activeSession?: {
    readonly id: string;
    readonly shortId: string;
    readonly title: string;
    readonly modelId: string;
    readonly modelDisplay: string;
    readonly status: string;
  };
  readonly ttl?: {
    readonly ttlSec: number;
    readonly remainingSec: number;
    readonly lastLlmAtMs: number | null;
    readonly source: TtlSource;
    readonly confidence: TtlConfidence;
    readonly health: TtlHealthStatus;
    readonly lowerBoundSec?: number;
    readonly upperBoundSec?: number;
    readonly activityPhase?: LlmActivityPhase;
    readonly lastActivityAtMs?: number | null;
  };
  readonly contextPct: number;
  readonly kpi?: CacheKpiSummary;
  readonly composition?: ContextComposition;
  readonly recentTurns: readonly TurnMetric[];
  readonly missAttribution?: CacheMissAttributionSummary;
  readonly keepalive: KeepaliveState & {
    readonly autoSendSupported: boolean;
    readonly transportLabel: string;
    readonly transportHint: string;
    readonly promptText: string;
  };
  readonly autoRetry: AutoRetryState & {
    readonly autoSendSupported: boolean;
    readonly promptText: string;
  };
  readonly handoff: {
    readonly primaryMode: 'warm' | 'cold';
    readonly modifiedFileCount: number;
    readonly recentUserCount: number;
    readonly hasAssistantConclusion: boolean;
    readonly coldMaxChars: number;
  };
  readonly mcpStatus: AgyDartStatusSnapshot;
  readonly updatedAtMs: number;
}

export type HostToWebviewMessage =
  | { readonly type: 'state'; readonly payload: SidebarViewModel }
  | {
      readonly type: 'toast';
      readonly payload: { readonly level: 'info' | 'warn' | 'error'; readonly text: string };
    }
  | {
      readonly type: 'handoffPreview';
      readonly payload: {
        readonly mode: 'warm' | 'cold';
        readonly prompt: string;
        readonly charCount: number;
      };
    };

export type WebviewToHostMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'refresh' }
  | { readonly type: 'copySessionId' }
  | { readonly type: 'selectSession'; readonly sessionId: string }
  | { readonly type: 'toggleKeepalive'; readonly enabled: boolean }
  | { readonly type: 'toggleExpiryAlert'; readonly enabled: boolean }
  | { readonly type: 'updateKeepaliveConfig'; readonly leadSec?: number; readonly maxCount?: number }
  | { readonly type: 'resetKeepalive' }
  | { readonly type: 'copyKeepalivePrompt' }
  | { readonly type: 'toggleAutoRetry'; readonly enabled: boolean }
  | { readonly type: 'updateAutoRetryConfig'; readonly maxRetries?: number; readonly delaySec?: number }
  | { readonly type: 'cancelAutoRetryPending' }
  | { readonly type: 'resetAutoRetry' }
  | { readonly type: 'sendContinueNow' }
  | { readonly type: 'copyWarmHandoff'; readonly outputPath?: string }
  | { readonly type: 'copyColdHandoff' }
  | { readonly type: 'requestColdPreview' }
  | { readonly type: 'configureMcp' }
  | { readonly type: 'openSteering' };
