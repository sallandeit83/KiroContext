import type { ParsedSessionEvent } from '../../domain/models/SessionSnapshot';
import type { ToolSavingsSummary } from '../../domain/ports/McpConfigPort';

const FAST_TOOL_NAMES = new Set([
  'batch_search',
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

const TRUNCATED_SHOWED_RE = /showed\s+(\d+)\s+of\s+(\d+)\s+(bytes|chars)/gi;
const TRUNCATED_GENERIC_RE = /\[truncated|\[process output omitted\]/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getOwn<T = unknown>(obj: Record<string, unknown>, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? (obj[key] as T) : undefined;
}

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

function classifyServer(
  toolName: string,
  serverName?: string,
): 'fast' | 'context' | null {
  const s = (serverName ?? '').trim().toLowerCase();
  if (s === 'fast' || s === 'agy-dart_fast' || s.endsWith('_fast')) {
    return 'fast';
  }
  if (s === 'context' || s === 'agy-dart_context' || s.endsWith('_context')) {
    return 'context';
  }

  const t = toolName.trim().toLowerCase();
  for (const name of FAST_TOOL_NAMES) {
    if (t === name || t.endsWith(`_${name}`) || t.endsWith(`/${name}`)) {
      return 'fast';
    }
  }
  for (const name of CONTEXT_TOOL_NAMES) {
    if (t === name || t.endsWith(`_${name}`) || t.endsWith(`/${name}`)) {
      return 'context';
    }
  }
  return null;
}

function parseContextStatsJson(snippet: string): {
  savedBytes: number;
  tokensSaved: number;
} | null {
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

  // Case 1: ctx_stats direct format { totalRawBytes, totalReturnedBytes, keptOutBytes, tokensKeptOut }
  const keptOut = getOwn(parsed, 'keptOutBytes');
  if (typeof keptOut === 'number' && Number.isFinite(keptOut) && keptOut >= 0) {
    const tokensRaw = getOwn(parsed, 'tokensKeptOut');
    const tokens =
      typeof tokensRaw === 'number' && Number.isFinite(tokensRaw)
        ? Math.round(tokensRaw)
        : Math.round(keptOut / 4);
    return { savedBytes: Math.round(keptOut), tokensSaved: tokens };
  }

  const rawBytes = getOwn(parsed, 'totalRawBytes');
  const retBytes = getOwn(parsed, 'totalReturnedBytes');
  if (
    typeof rawBytes === 'number' &&
    typeof retBytes === 'number' &&
    Number.isFinite(rawBytes) &&
    Number.isFinite(retBytes) &&
    rawBytes >= retBytes
  ) {
    const saved = Math.round(rawBytes - retBytes);
    return { savedBytes: saved, tokensSaved: Math.round(saved / 4) };
  }

  // Case 2: ctx_resume nested format { stats: { savedBytes: "43.4 KB", tokensSaved: 11102 } }
  const stats = getOwn(parsed, 'stats');
  if (isRecord(stats)) {
    const saved = parseHumanBytes(getOwn(stats, 'savedBytes'));
    const tokensRaw = getOwn(stats, 'tokensSaved');
    if (saved !== null) {
      const tokens =
        typeof tokensRaw === 'number' && Number.isFinite(tokensRaw)
          ? Math.round(tokensRaw)
          : Math.round(saved / 4);
      return { savedBytes: saved, tokensSaved: tokens };
    }
  }

  return null;
}

export class ToolSavingsAggregator {
  aggregate(events: readonly ParsedSessionEvent[]): ToolSavingsSummary {
    const callKinds = new Map<string, 'fast' | 'context'>();
    let fastCalls = 0;
    let contextCalls = 0;
    let truncatedCalls = 0;
    let fastSavedBytes = 0;
    let latestContextSavedBytes = 0;
    let latestContextTokensSaved = 0;

    for (const ev of events) {
      if (ev.type === 'tool_call') {
        const kind = classifyServer(ev.toolName, ev.serverName);
        if (!kind) {
          continue;
        }
        callKinds.set(ev.toolCallId, kind);
        if (kind === 'fast') {
          fastCalls += 1;
        } else {
          contextCalls += 1;
        }
        continue;
      }

      if (ev.type === 'tool_result') {
        const kind = callKinds.get(ev.toolCallId);
        if (!kind || !ev.resultSnippet) {
          continue;
        }

        if (kind === 'context') {
          const stats = parseContextStatsJson(ev.resultSnippet);
          if (stats) {
            latestContextSavedBytes = stats.savedBytes;
            latestContextTokensSaved = stats.tokensSaved;
            continue;
          }
        }

        let matchedExplicit = false;
        let callSaved = 0;
        TRUNCATED_SHOWED_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = TRUNCATED_SHOWED_RE.exec(ev.resultSnippet)) !== null) {
          const shown = Number(match[1]);
          const total = Number(match[2]);
          if (Number.isFinite(shown) && Number.isFinite(total) && total > shown) {
            callSaved += total - shown;
            matchedExplicit = true;
          }
        }

        if (matchedExplicit) {
          truncatedCalls += 1;
          fastSavedBytes += callSaved;
        } else if (TRUNCATED_GENERIC_RE.test(ev.resultSnippet)) {
          truncatedCalls += 1;
        }
      }
    }

    const savedBytes = fastSavedBytes + latestContextSavedBytes;
    const estimatedSavedTokens = Math.round(fastSavedBytes / 4) + latestContextTokensSaved;

    return {
      fastCalls,
      contextCalls,
      totalCalls: fastCalls + contextCalls,
      truncatedCalls,
      savedBytes,
      estimatedSavedTokens,
    };
  }
}
