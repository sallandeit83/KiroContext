import { getFiniteNumber, getOwn, isRecord } from '../../domain/jsonGuards';
import type { ParsedSessionEvent, SteeringDocStats } from '../../domain/models/SessionSnapshot';
import { countCjkChars } from '../../domain/services/TokenEstimator';

function asString(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value === null || value === undefined) {
    return '';
  }
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

function text(obj: Record<string, unknown>, key: string): string {
  return asString(getOwn(obj, key));
}

/** Trimmed text, or undefined when blank. */
function optionalText(obj: Record<string, unknown>, key: string): string | undefined {
  return text(obj, key).trim() || undefined;
}

/** Like `optionalText`, but only for values that already are strings. */
function nonBlank(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function decodeUriBasename(uriOrPath: string): string {
  let decoded = uriOrPath;
  try {
    decoded = decodeURIComponent(uriOrPath);
  } catch {
    // Keep raw string if URI has malformed percent sequences
  }
  const normalized = decoded.replace(/\\/g, '/');
  return normalized.split('/').pop() || uriOrPath;
}

function extractSteeringDocs(rawDocs: unknown): SteeringDocStats[] {
  if (!Array.isArray(rawDocs)) {
    return [];
  }
  const docs: SteeringDocStats[] = [];
  for (let i = 0; i < rawDocs.length; i++) {
    const item = rawDocs[i];
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) {
        continue;
      }
      docs.push({
        id: trimmed,
        displayName: decodeUriBasename(trimmed),
        chars: 0,
        cjkChars: 0,
      });
      continue;
    }
    if (!isRecord(item)) {
      continue;
    }
    const displayName = text(item, 'displayName') || text(item, 'name') || undefined;
    const id = text(item, 'id') || displayName || text(item, 'path') || `doc-${i}`;
    const content = text(item, 'content');
    docs.push({
      id,
      displayName,
      chars: content.length,
      cjkChars: countCjkChars(content),
    });
  }
  return docs;
}

const SAVINGS_MARKER_RE =
  /truncated|keptOutBytes|savedBytes|totalRawBytes|rawBytes|returnedBytes|savingsPercent|tokensKeptOut|tokensSaved|omitted/i;

const COMPACT_STATS_KEYS = [
  'rawBytes',
  'returnedBytes',
  'totalRawBytes',
  'totalReturnedBytes',
  'keptOutBytes',
  'tokensKeptOut',
  'stats',
] as const;

const COMPACTION_KIND_RE = /summariz|truncat|compact/i;
const AGENT_NOTE_MODEL_RE = /The current model is\s+([^\n<]+)/i;
const SESSION_CONTEXT_TAG_RE = /<session_context>[\s\S]*?<\/session_context>/i;

function normalizeReasoningModelId(raw: unknown): string | undefined {
  return nonBlank(raw)?.replace(/^qdev::/i, '');
}

function normalizeEffortLevel(raw: unknown): string | undefined {
  const value = isRecord(raw)
    ? (getOwn(raw, 'effortLevel') ??
      getOwn(raw, 'reasoningEffort') ??
      getOwn(raw, 'level') ??
      getOwn(raw, 'value'))
    : raw;
  return nonBlank(value)?.toLowerCase();
}

function kiroMetaOf(payload: Record<string, unknown>): Record<string, unknown> | null {
  const meta = getOwn(payload, '_meta');
  const kiro = isRecord(meta) ? getOwn(meta, 'kiro') : undefined;
  return isRecord(kiro) ? kiro : null;
}

function effortLevelOf(source: Record<string, unknown>): string | undefined {
  return normalizeEffortLevel(getOwn(source, 'effortLevel') ?? getOwn(source, 'reasoningEffort'));
}

function extractPayloadEffortLevel(payload: Record<string, unknown>): string | undefined {
  const kiro = kiroMetaOf(payload);
  return effortLevelOf(payload) ?? (kiro ? effortLevelOf(kiro) : undefined);
}

function extractKiroMeta(payload: Record<string, unknown>): {
  toolOrigin?: string;
  serverName?: string;
} {
  const kiro = kiroMetaOf(payload);
  if (!kiro) {
    return {};
  }
  const origin = getOwn(kiro, 'toolOrigin');
  return {
    toolOrigin: typeof origin === 'string' ? origin : undefined,
    serverName: nonBlank(getOwn(kiro, 'serverName')),
  };
}

function isNonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

function hasToolResultImages(rawContent: string, payload: Record<string, unknown>): boolean {
  if (isNonEmptyArray(getOwn(payload, 'images'))) {
    return true;
  }
  const parsed = rawContent.includes('imageBase64Urls') ? parseJsonRecord(rawContent) : null;
  return parsed !== null && isNonEmptyArray(getOwn(parsed, 'imageBase64Urls'));
}

function unwrapMcpResponseText(rawContent: string): string {
  const parsed = rawContent.includes('"response"') ? parseJsonRecord(rawContent) : null;
  const response = parsed ? getOwn(parsed, 'response') : undefined;
  return typeof response === 'string' ? response : rawContent;
}

function extractResultSnippet(rawContent: string): string | undefined {
  if (!rawContent || !SAVINGS_MARKER_RE.test(rawContent)) {
    return undefined;
  }
  const unwrapped = unwrapMcpResponseText(rawContent);
  if (!SAVINGS_MARKER_RE.test(unwrapped)) {
    return undefined;
  }
  if (unwrapped.length <= 4096) {
    return unwrapped;
  }
  const parsed = parseJsonRecord(unwrapped);
  if (parsed) {
    const stats = COMPACT_STATS_KEYS.flatMap((key) => {
      const value = getOwn(parsed, key);
      return value === undefined ? [] : [[key, value] as const];
    });
    if (stats.length > 0) {
      return JSON.stringify(Object.fromEntries(stats));
    }
  }
  const matchedLines = unwrapped
    .split(/\r?\n/)
    .filter((line) => SAVINGS_MARKER_RE.test(line));
  if (matchedLines.length === 0) {
    return unwrapped.slice(0, 2048);
  }
  return matchedLines.join('\n').slice(0, 2048);
}

function parseProxyToolId(args: unknown): { serverName: string; toolName: string } | null {
  if (!isRecord(args)) {
    return null;
  }
  const rawId = getOwn(args, 'tool_id');
  if (typeof rawId !== 'string') {
    return null;
  }
  const parts = rawId
    .trim()
    .split('::')
    .map((p) => p.trim())
    .filter(Boolean);
  // Expected format: tool::<serverName>::<toolName>
  if (parts.length < 3 || parts[0]!.toLowerCase() !== 'tool') {
    return null;
  }
  const serverName = parts[1]!;
  const toolName = parts.slice(2).join('_');
  return serverName && toolName ? { serverName, toolName } : null;
}

function extractEditedFilePath(toolName: string, args: unknown): string | undefined {
  if (!isRecord(args)) {
    return undefined;
  }
  if (toolName === 'fs_write' || toolName === 'str_replace') {
    return nonBlank(getOwn(args, 'path'));
  }
  if (toolName === 'delete_file') {
    return nonBlank(getOwn(args, 'targetFile') ?? getOwn(args, 'path'));
  }
  return undefined;
}

function extractEditedFilePaths(toolName: string, args: unknown): readonly string[] | undefined {
  if (!isRecord(args)) {
    return undefined;
  }
  const lower = toolName.toLowerCase();
  if (lower !== 'apply_edits' && !lower.endsWith('_apply_edits')) {
    return undefined;
  }
  const nestedArgs = getOwn(args, 'arguments');
  const effectiveArgs = isRecord(nestedArgs) ? nestedArgs : args;
  if (getOwn(effectiveArgs, 'dryRun') === true) {
    return undefined;
  }
  const edits = getOwn(effectiveArgs, 'edits');
  if (!Array.isArray(edits)) {
    return undefined;
  }
  const paths = edits.flatMap((item) => {
    const path = isRecord(item) ? nonBlank(getOwn(item, 'path')) : undefined;
    return path ? [path] : [];
  });
  return paths.length > 0 ? paths : undefined;
}

export class MessagesJsonlParser {
  private pendingLineBuffer = '';
  public corruptLineCount = 0;

  reset(): void {
    this.pendingLineBuffer = '';
    this.corruptLineCount = 0;
  }

  feedChunk(chunk: string): ParsedSessionEvent[] {
    if (!chunk) {
      return [];
    }
    const combined = this.pendingLineBuffer + chunk;
    const lines = combined.split(/\r?\n/);
    this.pendingLineBuffer = lines.pop() ?? '';

    const events: ParsedSessionEvent[] = [];
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        continue;
      }
      const parsed = this.parseLine(trimmed);
      if (parsed) {
        events.push(parsed);
      }
    }
    return events;
  }

  flush(): ParsedSessionEvent[] {
    const trimmed = this.pendingLineBuffer.trim();
    this.pendingLineBuffer = '';
    if (!trimmed) {
      return [];
    }
    const parsed = this.parseLine(trimmed);
    return parsed ? [parsed] : [];
  }

  private parseLine(line: string): ParsedSessionEvent | null {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      this.corruptLineCount += 1;
      return null;
    }

    if (!isRecord(raw)) {
      this.corruptLineCount += 1;
      return null;
    }

    const timestampStr = getOwn(raw, 'timestamp');
    const parsedTs = typeof timestampStr === 'string' ? Date.parse(timestampStr) : NaN;
    const timestampMs = Number.isFinite(parsedTs) ? parsedTs : 0;

    const payload = getOwn(raw, 'payload');
    if (!isRecord(payload)) {
      return { type: 'other', timestampMs, rawType: 'unknown' };
    }

    const payloadType = text(payload, 'type');
    switch (payloadType) {
      case 'session_start': {
        const content = text(payload, 'content');
        return {
          type: 'session_start',
          timestampMs,
          contentChars: content.length,
          contentCjkChars: countCjkChars(content),
          steeringDocs: extractSteeringDocs(getOwn(payload, 'steeringDocuments')),
        };
      }
      case 'steering_inclusion':
        return {
          type: 'steering_inclusion',
          timestampMs,
          docs: extractSteeringDocs(getOwn(payload, 'documents')),
        };
      case 'user': {
        const content = text(payload, 'content');
        const docs = getOwn(payload, 'documents');
        const totalText = content + (isNonEmptyArray(docs) ? asString(docs) : '');
        return {
          type: 'user',
          timestampMs,
          content,
          chars: totalText.length,
          cjkChars: countCjkChars(totalText),
          hasImages: isNonEmptyArray(getOwn(payload, 'images')) || undefined,
        };
      }
      case 'assistant': {
        const content = text(payload, 'content');
        const operation = getOwn(payload, 'operationType');
        return {
          type: 'assistant',
          timestampMs,
          operationType: operation === 'Reasoning' || operation === 'Say' ? operation : 'Other',
          content,
          chars: content.length,
          cjkChars: countCjkChars(content),
          reasoningModelId: normalizeReasoningModelId(getOwn(payload, 'reasoningModelId')),
          effortLevel: extractPayloadEffortLevel(payload),
        };
      }
      case 'tool_call': {
        const rawToolName = text(payload, 'toolName');
        const args = getOwn(payload, 'args');
        const argsText = rawToolName + asString(args);
        const kiroMeta = extractKiroMeta(payload);
        const proxyTarget =
          rawToolName === 'tool_call' || !kiroMeta.serverName ? parseProxyToolId(args) : null;
        const toolName =
          rawToolName === 'tool_call' && proxyTarget
            ? `mcp_${proxyTarget.serverName}_${proxyTarget.toolName}`
            : rawToolName;
        return {
          type: 'tool_call',
          timestampMs,
          toolCallId: text(payload, 'toolCallId'),
          toolName,
          argsChars: argsText.length,
          argsCjkChars: countCjkChars(argsText),
          editedFilePath: extractEditedFilePath(toolName, args),
          editedFilePaths: extractEditedFilePaths(toolName, args),
          toolOrigin: kiroMeta.toolOrigin,
          serverName: kiroMeta.serverName ?? proxyTarget?.serverName,
        };
      }
      case 'tool_result': {
        const content = text(payload, 'content');
        return {
          type: 'tool_result',
          timestampMs,
          toolCallId: text(payload, 'toolCallId'),
          chars: content.length,
          cjkChars: countCjkChars(content),
          success: getOwn(payload, 'success') !== false,
          resultSnippet: extractResultSnippet(content),
          hasImages: hasToolResultImages(content, payload) || undefined,
          serverName: extractKiroMeta(payload).serverName,
          actionType: nonBlank(getOwn(payload, 'actionType')),
        };
      }
      case 'tombstone': {
        const kind = text(payload, 'kind');
        if (!COMPACTION_KIND_RE.test(kind)) {
          return { type: 'other', timestampMs, rawType: `tombstone:${kind || 'unknown'}` };
        }
        const meta = getOwn(payload, 'metadata');
        const truncated = isRecord(meta) ? getFiniteNumber(meta, 'truncatedMessageCount') : undefined;
        return {
          type: 'compaction',
          timestampMs,
          kind,
          truncatedMessageCount: truncated === undefined ? undefined : Math.max(0, Math.floor(truncated)),
        };
      }
      case 'agent_note': {
        const content = text(payload, 'content');
        const modelName =
          AGENT_NOTE_MODEL_RE.exec(content)?.[1]?.trim().replace(/\.+$/, '').trim() || undefined;
        const isPureSessionContext =
          SESSION_CONTEXT_TAG_RE.test(content.trim()) &&
          content.replace(SESSION_CONTEXT_TAG_RE, '').trim().length === 0;
        return {
          type: 'agent_note',
          timestampMs,
          modelName,
          isSystemInjection: !(modelName && isPureSessionContext),
        };
      }
      case 'ContextualHookInvoked':
        return { type: 'hook_invoked', timestampMs, hookName: text(payload, 'name') || undefined };
      case 'turn_start':
        return { type: 'turn_start', timestampMs, executionId: optionalText(payload, 'executionId') };
      case 'turn_end':
        return {
          type: 'turn_end',
          timestampMs,
          stopReason: optionalText(payload, 'stopReason'),
          executionId: optionalText(payload, 'executionId'),
        };
      case 'session_event': {
        const context = getOwn(payload, 'context');
        const fields = isRecord(context) ? context : {};
        return {
          type: 'session_event',
          timestampMs,
          category: text(payload, 'category') || 'unknown',
          executionId: optionalText(fields, 'executionId'),
          status: optionalText(fields, 'status'),
        };
      }
      case 'pending_interaction':
        return {
          type: 'pending_interaction',
          timestampMs,
          toolCallId: optionalText(payload, 'toolCallId'),
          interactionType: optionalText(payload, 'interactionType'),
        };
      case 'interaction_resolved':
        return { type: 'interaction_resolved', timestampMs, toolCallId: optionalText(payload, 'toolCallId') };
      case 'session_metadata':
        return this.parseMetadata(payload, timestampMs);
      default:
        return { type: 'other', timestampMs, rawType: payloadType || 'unknown' };
    }
  }

  private parseMetadata(payload: Record<string, unknown>, timestampMs: number): ParsedSessionEvent {
    const key = text(payload, 'key');
    const value = getOwn(payload, 'value');
    if (key === 'displayError' && isRecord(value)) {
      return {
        type: 'display_error',
        timestampMs,
        executionId: optionalText(payload, 'executionId'),
        message: text(value, 'message').trim(),
        errorType: optionalText(value, 'errorType') ?? 'UnknownError',
        retryErrorType: optionalText(value, 'retryErrorType'),
      };
    }
    if (key === 'creditSplit' && isRecord(value)) {
      return {
        type: 'credit_split',
        timestampMs,
        main: getFiniteNumber(value, 'main') ?? 0,
        delegated: getFiniteNumber(value, 'delegated') ?? 0,
        auxiliary: getFiniteNumber(value, 'auxiliary') ?? 0,
      };
    }
    if (key === 'contextUsage' && isRecord(value)) {
      return {
        type: 'context_usage',
        timestampMs,
        usagePercentage: getFiniteNumber(value, 'usagePercentage') ?? 0,
      };
    }
    if (key === 'effortLevel' || key === 'reasoningEffort') {
      const effortLevel = normalizeEffortLevel(value);
      if (effortLevel) {
        const previousEffortLevel = isRecord(value)
          ? normalizeEffortLevel(getOwn(value, 'previous') ?? getOwn(value, 'previousEffortLevel'))
          : undefined;
        return { type: 'effort_level_change', timestampMs, effortLevel, previousEffortLevel };
      }
    }
    return { type: 'other', timestampMs, rawType: `session_metadata:${key}` };
  }
}
