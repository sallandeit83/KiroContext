import type { ParsedSessionEvent, SteeringDocStats } from '../../domain/models/SessionSnapshot';
import { countCjkChars } from '../../domain/services/TokenEstimator';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getOwn<T = unknown>(obj: Record<string, unknown>, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? (obj[key] as T) : undefined;
}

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

function asFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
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
    const displayName =
      asString(getOwn(item, 'displayName')) ||
      asString(getOwn(item, 'name')) ||
      undefined;
    const id =
      asString(getOwn(item, 'id')) ||
      displayName ||
      asString(getOwn(item, 'path')) ||
      `doc-${i}`;
    const content = asString(getOwn(item, 'content'));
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
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.replace(/^qdev::/i, '');
}

function normalizeEffortLevel(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    return trimmed || undefined;
  }
  if (isRecord(raw)) {
    const candidate =
      getOwn(raw, 'effortLevel') ??
      getOwn(raw, 'reasoningEffort') ??
      getOwn(raw, 'level') ??
      getOwn(raw, 'value');
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim().toLowerCase();
      return trimmed || undefined;
    }
  }
  return undefined;
}

function extractPayloadEffortLevel(payload: Record<string, unknown>): string | undefined {
  const direct = normalizeEffortLevel(
    getOwn(payload, 'effortLevel') ?? getOwn(payload, 'reasoningEffort'),
  );
  if (direct) {
    return direct;
  }
  const meta = getOwn(payload, '_meta');
  if (!isRecord(meta)) {
    return undefined;
  }
  const kiro = getOwn(meta, 'kiro');
  if (!isRecord(kiro)) {
    return undefined;
  }
  return normalizeEffortLevel(getOwn(kiro, 'effortLevel') ?? getOwn(kiro, 'reasoningEffort'));
}

function hasToolResultImages(rawContent: string, payload: Record<string, unknown>): boolean {
  const payloadImages = getOwn(payload, 'images');
  if (Array.isArray(payloadImages) && payloadImages.length > 0) {
    return true;
  }
  const trimmed = rawContent.trim();
  if (!trimmed.startsWith('{') || !trimmed.includes('imageBase64Urls')) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      const urls = getOwn(parsed, 'imageBase64Urls');
      if (Array.isArray(urls) && urls.length > 0) {
        return true;
      }
    }
  } catch {
    // Ignore malformed JSON tool_result content
  }
  return false;
}

function unwrapMcpResponseText(rawContent: string): string {
  const trimmed = rawContent.trim();
  if (!trimmed.startsWith('{') || !trimmed.includes('"response"')) {
    return rawContent;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      const resp = getOwn(parsed, 'response');
      if (typeof resp === 'string') {
        return resp;
      }
    }
  } catch {
    // Fallback to raw content
  }
  return rawContent;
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
  const trimmed = unwrapped.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        const compact: Record<string, unknown> = {};
        let hasAny = false;
        for (const key of COMPACT_STATS_KEYS) {
          const val = getOwn(parsed, key);
          if (val !== undefined) {
            compact[key] = val;
            hasAny = true;
          }
        }
        if (hasAny) {
          return JSON.stringify(compact);
        }
      }
    } catch {
      // Fall through to line-based snippet extraction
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

function extractKiroMeta(payload: Record<string, unknown>): {
  toolOrigin?: string;
  serverName?: string;
} {
  const meta = getOwn(payload, '_meta');
  if (!isRecord(meta)) {
    return {};
  }
  const kiro = getOwn(meta, 'kiro');
  if (!isRecord(kiro)) {
    return {};
  }
  const origin = getOwn(kiro, 'toolOrigin');
  const srv = getOwn(kiro, 'serverName');
  return {
    ...(typeof origin === 'string' ? { toolOrigin: origin } : {}),
    ...(typeof srv === 'string' && srv.trim() ? { serverName: srv.trim() } : {}),
  };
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
    const p = getOwn(args, 'path');
    return typeof p === 'string' && p.trim() ? p.trim() : undefined;
  }
  if (toolName === 'delete_file') {
    const p = getOwn(args, 'targetFile') ?? getOwn(args, 'path');
    return typeof p === 'string' && p.trim() ? p.trim() : undefined;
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
  if (!Array.isArray(edits) || edits.length === 0) {
    return undefined;
  }
  const paths: string[] = [];
  for (const item of edits) {
    if (!isRecord(item)) {
      continue;
    }
    const p = getOwn(item, 'path');
    if (typeof p === 'string' && p.trim()) {
      paths.push(p.trim());
    }
  }
  return paths.length > 0 ? paths : undefined;
}

export class MessagesJsonlParser {
  private pendingLineBuffer = '';
  public corruptLineCount = 0;

  constructor(private readonly onCorruptLine?: (line: string, error: unknown) => void) {}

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
    } catch (err) {
      this.corruptLineCount += 1;
      this.onCorruptLine?.(line, err);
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

    const payloadType = asString(getOwn(payload, 'type'));
    switch (payloadType) {
      case 'session_start': {
        const content = asString(getOwn(payload, 'content'));
        const steeringDocs = extractSteeringDocs(getOwn(payload, 'steeringDocuments'));
        return {
          type: 'session_start',
          timestampMs,
          contentChars: content.length,
          contentCjkChars: countCjkChars(content),
          steeringDocs,
        };
      }
      case 'steering_inclusion': {
        const docs = extractSteeringDocs(getOwn(payload, 'documents'));
        return {
          type: 'steering_inclusion',
          timestampMs,
          docs,
        };
      }
      case 'user': {
        const content = asString(getOwn(payload, 'content'));
        const docsRaw = getOwn(payload, 'documents');
        const docsText = Array.isArray(docsRaw) && docsRaw.length > 0 ? asString(docsRaw) : '';
        const imagesRaw = getOwn(payload, 'images');
        const hasImages = Array.isArray(imagesRaw) && imagesRaw.length > 0;
        const totalText = content + docsText;
        return {
          type: 'user',
          timestampMs,
          content,
          chars: totalText.length,
          cjkChars: countCjkChars(totalText),
          ...(hasImages ? { hasImages: true } : {}),
        };
      }
      case 'assistant': {
        const content = asString(getOwn(payload, 'content'));
        const opRaw = getOwn(payload, 'operationType');
        const operationType =
          opRaw === 'Reasoning' ? 'Reasoning' : opRaw === 'Say' ? 'Say' : 'Other';
        const reasoningModelId = normalizeReasoningModelId(getOwn(payload, 'reasoningModelId'));
        const effortLevel = extractPayloadEffortLevel(payload);
        return {
          type: 'assistant',
          timestampMs,
          operationType,
          content,
          chars: content.length,
          cjkChars: countCjkChars(content),
          ...(reasoningModelId ? { reasoningModelId } : {}),
          ...(effortLevel ? { effortLevel } : {}),
        };
      }
      case 'tool_call': {
        const toolCallId = asString(getOwn(payload, 'toolCallId'));
        const rawToolName = asString(getOwn(payload, 'toolName'));
        const args = getOwn(payload, 'args');
        const argsText = rawToolName + asString(args);
        const kiroMeta = extractKiroMeta(payload);
        const proxyTarget =
          rawToolName === 'tool_call' || !kiroMeta.serverName ? parseProxyToolId(args) : null;
        const serverName = kiroMeta.serverName ?? proxyTarget?.serverName;
        const toolName =
          rawToolName === 'tool_call' && proxyTarget
            ? `mcp_${proxyTarget.serverName}_${proxyTarget.toolName}`
            : rawToolName;
        const editedFilePaths = extractEditedFilePaths(toolName, args);
        return {
          type: 'tool_call',
          timestampMs,
          toolCallId,
          toolName,
          argsChars: argsText.length,
          argsCjkChars: countCjkChars(argsText),
          editedFilePath: extractEditedFilePath(toolName, args),
          ...(editedFilePaths ? { editedFilePaths } : {}),
          toolOrigin: kiroMeta.toolOrigin,
          serverName,
        };
      }
      case 'tool_result': {
        const toolCallId = asString(getOwn(payload, 'toolCallId'));
        const content = asString(getOwn(payload, 'content'));
        const success = getOwn(payload, 'success') !== false;
        const resultSnippet = extractResultSnippet(content);
        const hasImages = hasToolResultImages(content, payload);
        const kiroMeta = extractKiroMeta(payload);
        const actionTypeRaw = getOwn(payload, 'actionType');
        const actionType =
          typeof actionTypeRaw === 'string' && actionTypeRaw.trim()
            ? actionTypeRaw.trim()
            : undefined;
        return {
          type: 'tool_result',
          timestampMs,
          toolCallId,
          chars: content.length,
          cjkChars: countCjkChars(content),
          success,
          resultSnippet,
          ...(hasImages ? { hasImages: true } : {}),
          ...(kiroMeta.serverName ? { serverName: kiroMeta.serverName } : {}),
          ...(actionType ? { actionType } : {}),
        };
      }
      case 'tombstone': {
        const kind = asString(getOwn(payload, 'kind'));
        if (COMPACTION_KIND_RE.test(kind)) {
          const meta = getOwn(payload, 'metadata');
          const truncatedRaw = isRecord(meta) ? getOwn(meta, 'truncatedMessageCount') : undefined;
          const truncatedMessageCount =
            typeof truncatedRaw === 'number' && Number.isFinite(truncatedRaw)
              ? Math.max(0, Math.floor(truncatedRaw))
              : undefined;
          return {
            type: 'compaction',
            timestampMs,
            kind,
            ...(truncatedMessageCount !== undefined ? { truncatedMessageCount } : {}),
          };
        }
        return { type: 'other', timestampMs, rawType: `tombstone:${kind || 'unknown'}` };
      }
      case 'agent_note': {
        const content = asString(getOwn(payload, 'content'));
        const modelMatch = AGENT_NOTE_MODEL_RE.exec(content);
        const modelName = modelMatch?.[1]?.trim().replace(/\.+$/, '').trim() || undefined;
        const isPureSessionContext =
          SESSION_CONTEXT_TAG_RE.test(content.trim()) &&
          content.replace(SESSION_CONTEXT_TAG_RE, '').trim().length === 0;
        const isSystemInjection = !(Boolean(modelName) && isPureSessionContext);
        return {
          type: 'agent_note',
          timestampMs,
          ...(modelName ? { modelName } : {}),
          isSystemInjection,
        };
      }
      case 'ContextualHookInvoked': {
        const hookName = asString(getOwn(payload, 'name')) || undefined;
        return {
          type: 'hook_invoked',
          timestampMs,
          ...(hookName ? { hookName } : {}),
        };
      }
      case 'turn_start': {
        const executionId = asString(getOwn(payload, 'executionId')).trim() || undefined;
        return {
          type: 'turn_start',
          timestampMs,
          ...(executionId ? { executionId } : {}),
        };
      }
      case 'turn_end': {
        const stopReason = asString(getOwn(payload, 'stopReason')).trim() || undefined;
        const executionId = asString(getOwn(payload, 'executionId')).trim() || undefined;
        return {
          type: 'turn_end',
          timestampMs,
          ...(stopReason ? { stopReason } : {}),
          ...(executionId ? { executionId } : {}),
        };
      }
      case 'session_event': {
        const category = asString(getOwn(payload, 'category')) || 'unknown';
        const ctx = getOwn(payload, 'context');
        const executionId = isRecord(ctx)
          ? asString(getOwn(ctx, 'executionId')).trim() || undefined
          : undefined;
        const status = isRecord(ctx)
          ? asString(getOwn(ctx, 'status')).trim() || undefined
          : undefined;
        return {
          type: 'session_event',
          timestampMs,
          category,
          ...(executionId ? { executionId } : {}),
          ...(status ? { status } : {}),
        };
      }
      case 'pending_interaction': {
        const toolCallId = asString(getOwn(payload, 'toolCallId')).trim() || undefined;
        const interactionType = asString(getOwn(payload, 'interactionType')).trim() || undefined;
        return {
          type: 'pending_interaction',
          timestampMs,
          ...(toolCallId ? { toolCallId } : {}),
          ...(interactionType ? { interactionType } : {}),
        };
      }
      case 'interaction_resolved': {
        const toolCallId = asString(getOwn(payload, 'toolCallId')).trim() || undefined;
        return {
          type: 'interaction_resolved',
          timestampMs,
          ...(toolCallId ? { toolCallId } : {}),
        };
      }
      case 'session_metadata': {
        const key = asString(getOwn(payload, 'key'));
        const value = getOwn(payload, 'value');
        if (key === 'displayError' && isRecord(value)) {
          const message = asString(getOwn(value, 'message')).trim();
          const errorType = asString(getOwn(value, 'errorType')).trim() || 'UnknownError';
          const retryErrorType = asString(getOwn(value, 'retryErrorType')).trim() || undefined;
          const errorSource = asString(getOwn(value, 'errorSource')).trim() || undefined;
          const executionId = asString(getOwn(payload, 'executionId')).trim() || undefined;
          return {
            type: 'display_error',
            timestampMs,
            ...(executionId ? { executionId } : {}),
            message,
            errorType,
            ...(retryErrorType ? { retryErrorType } : {}),
            ...(errorSource ? { errorSource } : {}),
          };
        }
        if (key === 'creditSplit' && isRecord(value)) {
          return {
            type: 'credit_split',
            timestampMs,
            main: asFiniteNumber(getOwn(value, 'main')),
            delegated: asFiniteNumber(getOwn(value, 'delegated')),
            auxiliary: asFiniteNumber(getOwn(value, 'auxiliary')),
          };
        }
        if (key === 'contextUsage' && isRecord(value)) {
          return {
            type: 'context_usage',
            timestampMs,
            usagePercentage: asFiniteNumber(getOwn(value, 'usagePercentage')),
          };
        }
        if (key === 'effortLevel' || key === 'reasoningEffort') {
          const effortLevel = normalizeEffortLevel(value);
          if (effortLevel) {
            const previousEffortLevel = isRecord(value)
              ? normalizeEffortLevel(getOwn(value, 'previous') ?? getOwn(value, 'previousEffortLevel'))
              : undefined;
            return {
              type: 'effort_level_change',
              timestampMs,
              effortLevel,
              ...(previousEffortLevel ? { previousEffortLevel } : {}),
            };
          }
        }
        return { type: 'other', timestampMs, rawType: `session_metadata:${key}` };
      }
      default:
        return { type: 'other', timestampMs, rawType: payloadType || 'unknown' };
    }
  }
}
