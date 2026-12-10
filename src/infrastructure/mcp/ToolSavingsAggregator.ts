import type { ParsedSessionEvent } from '../../domain/models/SessionSnapshot';
import type { ToolSavingsSummary } from '../../domain/ports/McpConfigPort';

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

const TRUNCATED_SHOWED_RE = /showed\s+(\d+)\s+of\s+(\d+)\s+(bytes|chars)/gi;
const TRUNCATED_FOLDED_RE = /folded\s+(\d+)(?:\s+middle)?\s+(bytes|chars)/gi;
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

interface ParsedContextStats {
  kind: 'cumulative' | 'perCall';
  savedBytes: number;
  tokensSaved: number;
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

  // Case 1: ctx_stats direct format { totalRawBytes, totalReturnedBytes, keptOutBytes, tokensKeptOut }
  const keptOut = getOwn(parsed, 'keptOutBytes');
  if (typeof keptOut === 'number' && Number.isFinite(keptOut) && keptOut >= 0) {
    const tokensRaw = getOwn(parsed, 'tokensKeptOut');
    const tokens =
      typeof tokensRaw === 'number' && Number.isFinite(tokensRaw)
        ? Math.round(tokensRaw)
        : Math.round(keptOut / 4);
    return { kind: 'cumulative', savedBytes: Math.round(keptOut), tokensSaved: tokens };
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
    return { kind: 'cumulative', savedBytes: saved, tokensSaved: Math.round(saved / 4) };
  }

  // Case 2: ctx_stats / ctx_resume nested stats object
  const stats = getOwn(parsed, 'stats');
  if (isRecord(stats)) {
    const nestedKeptOut = getOwn(stats, 'keptOutBytes');
    if (typeof nestedKeptOut === 'number' && Number.isFinite(nestedKeptOut) && nestedKeptOut >= 0) {
      const tokensRaw = getOwn(stats, 'tokensKeptOut');
      const tokens =
        typeof tokensRaw === 'number' && Number.isFinite(tokensRaw)
          ? Math.round(tokensRaw)
          : Math.round(nestedKeptOut / 4);
      return { kind: 'cumulative', savedBytes: Math.round(nestedKeptOut), tokensSaved: tokens };
    }

    const nestedRaw = getOwn(stats, 'totalRawBytes');
    const nestedRet = getOwn(stats, 'totalReturnedBytes');
    if (
      typeof nestedRaw === 'number' &&
      typeof nestedRet === 'number' &&
      Number.isFinite(nestedRaw) &&
      Number.isFinite(nestedRet) &&
      nestedRaw >= nestedRet
    ) {
      const saved = Math.round(nestedRaw - nestedRet);
      return { kind: 'cumulative', savedBytes: saved, tokensSaved: Math.round(saved / 4) };
    }

    const saved = parseHumanBytes(getOwn(stats, 'savedBytes'));
    const tokensRaw = getOwn(stats, 'tokensSaved');
    if (saved !== null) {
      const tokens =
        typeof tokensRaw === 'number' && Number.isFinite(tokensRaw)
          ? Math.round(tokensRaw)
          : Math.round(saved / 4);
      return { kind: 'cumulative', savedBytes: saved, tokensSaved: tokens };
    }
  }

  // Case 3: per-call ctx_execute format { rawBytes, returnedBytes }
  const callRaw = getOwn(parsed, 'rawBytes');
  const callRet = getOwn(parsed, 'returnedBytes');
  if (
    typeof callRaw === 'number' &&
    typeof callRet === 'number' &&
    Number.isFinite(callRaw) &&
    Number.isFinite(callRet) &&
    callRaw > callRet
  ) {
    const saved = Math.round(callRaw - callRet);
    return { kind: 'perCall', savedBytes: saved, tokensSaved: Math.round(saved / 4) };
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
    let perCallContextSavedBytes = 0;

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
        let kind = callKinds.get(ev.toolCallId);
        if (!kind && (ev.serverName || ev.actionType)) {
          const fallbackKind = classifyServer(ev.actionType ?? '', ev.serverName);
          if (fallbackKind) {
            kind = fallbackKind;
            callKinds.set(ev.toolCallId, fallbackKind);
            if (fallbackKind === 'fast') {
              fastCalls += 1;
            } else {
              contextCalls += 1;
            }
          }
        }
        if (!kind || !ev.resultSnippet) {
          continue;
        }

        if (kind === 'context') {
          const stats = parseContextStatsJson(ev.resultSnippet);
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

        TRUNCATED_FOLDED_RE.lastIndex = 0;
        while ((match = TRUNCATED_FOLDED_RE.exec(ev.resultSnippet)) !== null) {
          const folded = Number(match[1]);
          if (Number.isFinite(folded) && folded > 0) {
            callSaved += folded;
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

    const contextSavedBytes = Math.max(latestContextSavedBytes, perCallContextSavedBytes);
    const contextTokensSaved =
      latestContextSavedBytes >= perCallContextSavedBytes && latestContextSavedBytes > 0
        ? latestContextTokensSaved
        : Math.round(perCallContextSavedBytes / 4);
    const savedBytes = fastSavedBytes + contextSavedBytes;
    const estimatedSavedTokens = Math.round(fastSavedBytes / 4) + contextTokensSaved;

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
