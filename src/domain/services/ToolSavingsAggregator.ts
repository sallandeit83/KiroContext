import { getFiniteNumber, getOwn, isRecord } from '../jsonGuards';
import type { ParsedSessionEvent } from '../models/SessionSnapshot';
import type { ToolSavingsSummary } from '../ports/McpConfigPort';

const FAST_TOOL_NAMES = new Set([
  'batch_search',
  'quick_outline',
  'read_slices',
  'apply_edits',
  'run_checks',
]);

const CONTEXT_TOOL_NAMES = new Set([
  'ctx_execute',
  'ctx_batch',
  'ctx_index',
  'ctx_search',
  'ctx_stats',
  'ctx_resume',
  'ctx_doctor',
  'ctx_purge',
]);

type ServerKind = 'fast' | 'context';

const TRUNCATED_SHOWED_RE = /showed\s+(\d+)\s+of\s+(\d+)\s+(bytes|chars)/gi;
const TRUNCATED_FOLDED_RE = /folded\s+(\d+)(?:\s+middle)?\s+(bytes|chars)/gi;
const TRUNCATED_GENERIC_RE = /\[truncated|\[process output omitted\]/i;

function parseHumanBytes(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  if (typeof value !== 'string') {
    return null;
  }
  const m = value.trim().match(/^(\d+(?:\.\d+)?)\s*(B|KB|KiB|MB|MiB|GB)?$/i);
  if (!m) {
    return null;
  }
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num < 0) {
    return null;
  }
  const unit = (m[2] ?? 'B').toUpperCase();
  if (unit === 'KB' || unit === 'KIB') {
    return Math.round(num * 1024);
  }
  if (unit === 'MB' || unit === 'MIB') {
    return Math.round(num * 1024 * 1024);
  }
  if (unit === 'GB') {
    return Math.round(num * 1024 * 1024 * 1024);
  }
  return Math.round(num);
}

function isToolOf(toolName: string, names: ReadonlySet<string>): boolean {
  return [...names].some(
    (name) => toolName === name || toolName.endsWith(`_${name}`) || toolName.endsWith(`/${name}`),
  );
}

function classifyServer(toolName: string, serverName?: string): ServerKind | null {
  const s = (serverName ?? '').trim().toLowerCase();
  if (s === 'fast' || s === 'agy-dart_fast' || s.endsWith('_fast')) {
    return 'fast';
  }
  if (s === 'context' || s === 'agy-dart_context' || s.endsWith('_context')) {
    return 'context';
  }

  const t = toolName.trim().toLowerCase();
  if (isToolOf(t, FAST_TOOL_NAMES)) {
    return 'fast';
  }
  return isToolOf(t, CONTEXT_TOOL_NAMES) ? 'context' : null;
}

interface ParsedContextStats {
  kind: 'cumulative' | 'perCall';
  savedBytes: number;
  tokensSaved: number;
}

function savedStats(
  kind: ParsedContextStats['kind'],
  bytes: number,
  reportedTokens?: number,
): ParsedContextStats {
  return { kind, savedBytes: Math.round(bytes), tokensSaved: Math.round(reportedTokens ?? bytes / 4) };
}

/** Bytes a ctx tool reports as raw minus returned, or undefined when either is absent. */
function byteDifference(
  source: Record<string, unknown>,
  rawKey: string,
  returnedKey: string,
): number | undefined {
  const raw = getFiniteNumber(source, rawKey);
  const returned = getFiniteNumber(source, returnedKey);
  return raw !== undefined && returned !== undefined && raw >= returned ? raw - returned : undefined;
}

/** Session totals as reported by ctx_stats, either at the top level or under `stats`. */
function readTotals(source: Record<string, unknown>): ParsedContextStats | null {
  const keptOut = getFiniteNumber(source, 'keptOutBytes');
  if (keptOut !== undefined && keptOut >= 0) {
    return savedStats('cumulative', keptOut, getFiniteNumber(source, 'tokensKeptOut'));
  }
  const difference = byteDifference(source, 'totalRawBytes', 'totalReturnedBytes');
  return difference === undefined ? null : savedStats('cumulative', Math.round(difference));
}

function parseContextStatsJson(snippet: string): ParsedContextStats | null {
  const trimmed = snippet.trim();
  if (!trimmed.startsWith('{')) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }

  const direct = readTotals(parsed);
  if (direct) {
    return direct;
  }

  // ctx_stats / ctx_resume nested stats object
  const stats = getOwn(parsed, 'stats');
  if (isRecord(stats)) {
    const nested = readTotals(stats);
    if (nested) {
      return nested;
    }
    const saved = parseHumanBytes(getOwn(stats, 'savedBytes'));
    if (saved !== null) {
      return savedStats('cumulative', saved, getFiniteNumber(stats, 'tokensSaved'));
    }
  }

  // Per-call ctx_execute format
  const perCall = byteDifference(parsed, 'rawBytes', 'returnedBytes');
  return perCall ? savedStats('perCall', Math.round(perCall)) : null;
}

/** Bytes a fast tool says it cut from its output, or null when the text carries no figures. */
function explicitTruncatedBytes(snippet: string): number | null {
  let saved: number | null = null;
  for (const match of snippet.matchAll(TRUNCATED_SHOWED_RE)) {
    const shown = Number(match[1]);
    const total = Number(match[2]);
    if (Number.isFinite(shown) && Number.isFinite(total) && total > shown) {
      saved = (saved ?? 0) + total - shown;
    }
  }
  for (const match of snippet.matchAll(TRUNCATED_FOLDED_RE)) {
    const folded = Number(match[1]);
    if (Number.isFinite(folded) && folded > 0) {
      saved = (saved ?? 0) + folded;
    }
  }
  return saved;
}

export class ToolSavingsAggregator {
  aggregate(events: readonly ParsedSessionEvent[]): ToolSavingsSummary {
    const callKinds = new Map<string, ServerKind>();
    const calls: Record<ServerKind, number> = { fast: 0, context: 0 };
    let truncatedCalls = 0;
    let fastSavedBytes = 0;
    let latestContextSavedBytes = 0;
    let latestContextTokensSaved = 0;
    let perCallContextSavedBytes = 0;

    const countCall = (toolCallId: string, kind: ServerKind): void => {
      callKinds.set(toolCallId, kind);
      calls[kind] += 1;
    };

    for (const ev of events) {
      if (ev.type === 'tool_call') {
        const kind = classifyServer(ev.toolName, ev.serverName);
        if (kind) {
          countCall(ev.toolCallId, kind);
        }
        continue;
      }
      if (ev.type !== 'tool_result') {
        continue;
      }

      let kind = callKinds.get(ev.toolCallId);
      if (!kind && (ev.serverName || ev.actionType)) {
        const fallbackKind = classifyServer(ev.actionType ?? '', ev.serverName);
        if (fallbackKind) {
          kind = fallbackKind;
          countCall(ev.toolCallId, fallbackKind);
        }
      }
      if (!kind || !ev.resultSnippet) {
        continue;
      }

      const stats = kind === 'context' ? parseContextStatsJson(ev.resultSnippet) : null;
      if (stats) {
        if (stats.kind === 'cumulative') {
          latestContextSavedBytes = stats.savedBytes;
          latestContextTokensSaved = stats.tokensSaved;
        } else {
          perCallContextSavedBytes += stats.savedBytes;
          truncatedCalls += 1;
        }
        continue;
      }

      const truncated = explicitTruncatedBytes(ev.resultSnippet);
      if (truncated !== null) {
        truncatedCalls += 1;
        fastSavedBytes += truncated;
      } else if (TRUNCATED_GENERIC_RE.test(ev.resultSnippet)) {
        truncatedCalls += 1;
      }
    }

    const contextSavedBytes = Math.max(latestContextSavedBytes, perCallContextSavedBytes);
    const contextTokensSaved =
      latestContextSavedBytes >= perCallContextSavedBytes && latestContextSavedBytes > 0
        ? latestContextTokensSaved
        : Math.round(perCallContextSavedBytes / 4);

    return {
      fastCalls: calls.fast,
      contextCalls: calls.context,
      totalCalls: calls.fast + calls.context,
      truncatedCalls,
      savedBytes: fastSavedBytes + contextSavedBytes,
      estimatedSavedTokens: Math.round(fastSavedBytes / 4) + contextTokensSaved,
    };
  }
}
