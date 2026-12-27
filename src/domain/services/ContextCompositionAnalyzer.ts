import type {
  CompositionCategoryKey,
  CompositionCategorySlice,
  ContextComposition,
  ExternalFixedPromptStats,
  FixedPromptBreakdown,
} from '../models/ContextComposition';
import type { ParsedSessionEvent } from '../models/SessionSnapshot';
import { estimateTokensFromCounts } from './TokenEstimator';

const FILE_READ_TOOLS = new Set([
  'read_file',
  'read_files',
  'read_code',
  'load_resource',
]);

type ConversationCategoryKey = Exclude<CompositionCategoryKey, 'projectPrompts'>;

const CATEGORY_META: readonly { key: CompositionCategoryKey; label: string }[] = [
  { key: 'projectPrompts', label: '项目固定提示词' },
  { key: 'reasoning', label: '思考链' },
  { key: 'fileRead', label: '文件读取' },
  { key: 'toolOutput', label: '工具输出' },
  { key: 'assistantSay', label: '助手回复' },
  { key: 'userInput', label: '用户输入' },
  { key: 'toolCall', label: '工具调用' },
];

interface Bucket {
  chars: number;
  cjkChars: number;
}

interface StoredDoc {
  id: string;
  name: string;
  chars: number;
  cjkChars: number;
}

interface FixedDocGroup {
  files: string[];
  chars: number;
  cjkChars: number;
}

export interface CompositionAnalyzeOptions {
  readonly anchoredTotalTokens?: number;
  readonly firstStepContextTokens?: number;
  readonly externalFixedPrompts?: ExternalFixedPromptStats;
}

const ESTIMATED_TOKENS_PER_LOADED_MCP_SERVER = 150;

function isAgentsFile(id: string, name: string): boolean {
  const combined = `${id} ${name}`.toLowerCase();
  return /(^|[\\/])(agents|claude)\.md(\b|$)/i.test(combined) || name.toLowerCase() === 'agents.md';
}

function deriveDocName(id: string, displayName?: string): string {
  if (displayName && displayName.trim()) {
    return displayName.trim();
  }
  let clean = id;
  try {
    clean = decodeURIComponent(id);
  } catch {
    // Keep raw id on malformed percent sequence
  }
  const last = clean.replace(/\\/g, '/').split('/').pop();
  return last || id;
}

function normalizeDocKey(name: string): string {
  return name.trim().toLowerCase().replace(/\.md$/i, '');
}

export class ContextCompositionAnalyzer {
  analyze(
    events: readonly ParsedSessionEvent[],
    options?: CompositionAnalyzeOptions,
  ): ContextComposition {
    const convBuckets: Record<ConversationCategoryKey, Bucket> = {
      reasoning: { chars: 0, cjkChars: 0 },
      fileRead: { chars: 0, cjkChars: 0 },
      toolOutput: { chars: 0, cjkChars: 0 },
      assistantSay: { chars: 0, cjkChars: 0 },
      userInput: { chars: 0, cjkChars: 0 },
      toolCall: { chars: 0, cjkChars: 0 },
    };

    const toolNameByCallId = new Map<string, string>();
    const steeringDocsByKey = new Map<string, StoredDoc>();
    const loadedMcpServers = new Set<string>();
    let basePrefixChars = 0;
    let basePrefixCjk = 0;
    let firstStepSeen = false;
    let firstStepConvChars = 0;
    let firstStepConvCjk = 0;

    const addConversation = (key: ConversationCategoryKey, chars: number, cjkChars: number): void => {
      convBuckets[key].chars += chars;
      convBuckets[key].cjkChars += cjkChars;
      if (!firstStepSeen) {
        firstStepConvChars += chars;
        firstStepConvCjk += cjkChars;
      }
    };

    const recordSteeringDoc = (doc: {
      readonly id: string;
      readonly displayName?: string;
      readonly chars: number;
      readonly cjkChars?: number;
    }): void => {
      const name = deriveDocName(doc.id, doc.displayName);
      const key = normalizeDocKey(name);
      const existing = steeringDocsByKey.get(key);
      if (!existing || doc.chars > existing.chars) {
        steeringDocsByKey.set(key, {
          id: doc.id,
          name,
          chars: Math.max(0, doc.chars),
          cjkChars: doc.cjkChars ?? 0,
        });
      }
    };

    for (const event of events) {
      switch (event.type) {
        case 'session_start': {
          basePrefixChars = Math.max(basePrefixChars, event.contentChars);
          basePrefixCjk = Math.max(basePrefixCjk, event.contentCjkChars ?? 0);
          for (const doc of event.steeringDocs) {
            recordSteeringDoc(doc);
          }
          break;
        }
        case 'steering_inclusion': {
          for (const doc of event.docs) {
            recordSteeringDoc(doc);
          }
          break;
        }
        case 'user': {
          addConversation('userInput', event.chars, event.cjkChars);
          break;
        }
        case 'assistant': {
          const key = event.operationType === 'Reasoning' ? 'reasoning' : 'assistantSay';
          addConversation(key, event.chars, event.cjkChars);
          break;
        }
        case 'tool_call': {
          if (event.toolCallId) {
            toolNameByCallId.set(event.toolCallId, event.toolName);
          }
          if (event.serverName && event.serverName.trim()) {
            loadedMcpServers.add(event.serverName.trim().toLowerCase());
          }
          addConversation('toolCall', event.argsChars, event.argsCjkChars);
          break;
        }
        case 'tool_result': {
          const toolName = toolNameByCallId.get(event.toolCallId) ?? '';
          const key = FILE_READ_TOOLS.has(toolName) ? 'fileRead' : 'toolOutput';
          addConversation(key, event.chars, event.cjkChars);
          break;
        }
        case 'context_usage': {
          if (event.usagePercentage > 0) {
            firstStepSeen = true;
          }
          break;
        }
        default:
          break;
      }
    }

    const ext = options?.externalFixedPrompts;
    const extSteeringByKey = new Map<string, { chars: number; cjkChars: number }>();
    for (const detail of ext?.steeringFileDetails ?? []) {
      extSteeringByKey.set(normalizeDocKey(detail.name), {
        chars: detail.chars,
        cjkChars: detail.cjkChars,
      });
    }

    // Separate AGENTS.md vs Steering from session_start / steering_inclusion,
    // hydrating URI-only (chars === 0) entries from on-disk workspace stats.
    const sessionAgents: FixedDocGroup = { files: [], chars: 0, cjkChars: 0 };
    const sessionSteering: FixedDocGroup = { files: [], chars: 0, cjkChars: 0 };
    const diskAgents =
      ext && ext.agentsMdChars > 0
        ? { chars: ext.agentsMdChars, cjkChars: ext.agentsMdCjkChars }
        : undefined;

    for (const doc of steeringDocsByKey.values()) {
      const isAgents = isAgentsFile(doc.id, doc.name);
      const group = isAgents ? sessionAgents : sessionSteering;
      const size =
        doc.chars > 0
          ? doc
          : isAgents
            ? diskAgents
            : extSteeringByKey.get(normalizeDocKey(doc.name));
      group.files.push(doc.name);
      group.chars += size?.chars ?? 0;
      group.cjkChars += size?.cjkChars ?? 0;
    }

    // What the session reports wins; otherwise fall back to the files found on disk
    const agents: FixedDocGroup =
      sessionAgents.files.length > 0
        ? sessionAgents
        : {
            files: [...(ext?.agentsMdFiles ?? [])],
            chars: ext?.agentsMdChars ?? 0,
            cjkChars: ext?.agentsMdCjkChars ?? 0,
          };
    const steering: FixedDocGroup =
      sessionSteering.files.length > 0
        ? sessionSteering
        : {
            files: [...(ext?.steeringFiles ?? [])],
            chars: ext?.steeringChars ?? 0,
            cjkChars: ext?.steeringCjkChars ?? 0,
          };

    const skillNames = [...(ext?.skillNames ?? [])];
    const skillChars = ext?.skillChars ?? 0;
    const skillCjk = ext?.skillCjkChars ?? 0;

    const mcpServerNames = [...(ext?.mcpServerNames ?? [])];
    const loadedServerCount = loadedMcpServers.size;
    const rawMcpTokens =
      (ext?.mcpEstimatedTokens ?? 0) + loadedServerCount * ESTIMATED_TOKENS_PER_LOADED_MCP_SERVER;

    const rawAgentsTokens = estimateTokensFromCounts(agents.chars, agents.cjkChars);
    const rawSteeringTokens = estimateTokensFromCounts(steering.chars, steering.cjkChars);
    const rawSkillTokens = estimateTokensFromCounts(skillChars, skillCjk);
    const rawSystemPrefixTokens = estimateTokensFromCounts(basePrefixChars, basePrefixCjk);
    const rawVisibleFixedTokens =
      rawAgentsTokens + rawSteeringTokens + rawSkillTokens + rawMcpTokens + rawSystemPrefixTokens;

    const firstStepTokens = options?.firstStepContextTokens;
    const firstStepConvEst = estimateTokensFromCounts(firstStepConvChars, firstStepConvCjk);
    const rawKiroBuiltInTokens =
      firstStepTokens !== undefined && Number.isFinite(firstStepTokens) && firstStepTokens > 0
        ? Math.max(0, Math.round(firstStepTokens - rawVisibleFixedTokens - firstStepConvEst))
        : 0;

    const rawFixedTokens = rawVisibleFixedTokens + rawKiroBuiltInTokens;

    const prefixChars = agents.chars + steering.chars + skillChars + basePrefixChars;

    const tokensOf = (key: ConversationCategoryKey): number =>
      estimateTokensFromCounts(convBuckets[key].chars, convBuckets[key].cjkChars);
    const rawConvTokens: Record<ConversationCategoryKey, number> = {
      reasoning: tokensOf('reasoning'),
      fileRead: tokensOf('fileRead'),
      toolOutput: tokensOf('toolOutput'),
      assistantSay: tokensOf('assistantSay'),
      userInput: tokensOf('userInput'),
      toolCall: tokensOf('toolCall'),
    };

    const rawConvTotalTokens = Object.values(rawConvTokens).reduce((sum, n) => sum + n, 0);
    const conversationChars = Object.values(convBuckets).reduce((sum, b) => sum + b.chars, 0);

    // Anchor ONLY to USED context tokens; keep fixed prompts uncompacted unless exceeding 85% of used window
    const anchored = options?.anchoredTotalTokens;
    const hasAnchoredUsage = anchored !== undefined && Number.isFinite(anchored) && anchored > 0;
    const hasActiveContext = rawConvTotalTokens > 0 || conversationChars > 0 || hasAnchoredUsage;

    if (!hasActiveContext) {
      return {
        prefixChars: 0,
        prefixEstimatedTokens: 0,
        conversationChars: 0,
        conversationEstimatedTokens: 0,
        totalEstimatedTokens: 0,
        highestCategory: null,
        fixedPromptBreakdown: {
          agentsMd: { files: [], chars: 0, estimatedTokens: 0 },
          steering: { files: [], chars: 0, estimatedTokens: 0 },
          skills: { names: [], chars: 0, estimatedTokens: 0 },
          mcp: {
            enabledServerCount: 0,
            loadedServerCount: 0,
            serverNames: [],
            estimatedTokens: 0,
          },
          systemPrefix: { chars: 0, estimatedTokens: 0 },
        },
        categories: CATEGORY_META.map(({ key, label }) => ({
          key,
          label,
          chars: 0,
          estimatedTokens: 0,
          percentage: 0,
        })),
      };
    }

    let fixedScale = 1;
    let convScale = 1;

    if (hasAnchoredUsage) {
      if (rawConvTotalTokens === 0 && rawFixedTokens > 0) {
        fixedScale = anchored / rawFixedTokens;
      } else if (rawFixedTokens > 0 && rawConvTotalTokens > 0) {
        const maxFixedAllowed = anchored * 0.85;
        const effectiveFixed = Math.min(rawFixedTokens, maxFixedAllowed);
        fixedScale = effectiveFixed / rawFixedTokens;
        const remainingForConv = Math.max(0, anchored - effectiveFixed);
        convScale = remainingForConv / rawConvTotalTokens;
      } else if (rawConvTotalTokens > 0) {
        convScale = anchored / rawConvTotalTokens;
      }
    }

    const agentsTokens = Math.round(rawAgentsTokens * fixedScale);
    const steeringTokens = Math.round(rawSteeringTokens * fixedScale);
    const skillTokens = Math.round(rawSkillTokens * fixedScale);
    const mcpTokens = Math.round(rawMcpTokens * fixedScale);
    const systemPrefixTokens = Math.round(rawSystemPrefixTokens * fixedScale);
    const kiroBuiltInTokens = Math.round(rawKiroBuiltInTokens * fixedScale);
    const projectPromptsTokens =
      agentsTokens +
      steeringTokens +
      skillTokens +
      mcpTokens +
      systemPrefixTokens +
      kiroBuiltInTokens;

    const fixedPromptBreakdown: FixedPromptBreakdown = {
      agentsMd: { files: agents.files, chars: agents.chars, estimatedTokens: agentsTokens },
      steering: { files: steering.files, chars: steering.chars, estimatedTokens: steeringTokens },
      skills: { names: skillNames, chars: skillChars, estimatedTokens: skillTokens },
      mcp: {
        enabledServerCount: mcpServerNames.length,
        loadedServerCount,
        serverNames: mcpServerNames,
        estimatedTokens: mcpTokens,
      },
      systemPrefix: { chars: basePrefixChars, estimatedTokens: systemPrefixTokens },
      ...(kiroBuiltInTokens > 0 ? { kiroBuiltIn: { estimatedTokens: kiroBuiltInTokens } } : {}),
    };

    const scaled = (key: ConversationCategoryKey): number => Math.round(rawConvTokens[key] * convScale);
    const tokensByKey: Record<CompositionCategoryKey, number> = {
      projectPrompts: projectPromptsTokens,
      reasoning: scaled('reasoning'),
      fileRead: scaled('fileRead'),
      toolOutput: scaled('toolOutput'),
      assistantSay: scaled('assistantSay'),
      userInput: scaled('userInput'),
      toolCall: scaled('toolCall'),
    };

    const totalUsedTokens = Object.values(tokensByKey).reduce((sum, n) => sum + n, 0);

    let highestCategory: CompositionCategoryKey | null = null;
    let highestTokens = 0;

    const categories: CompositionCategorySlice[] = CATEGORY_META.map(({ key, label }) => {
      const estimatedTokens = tokensByKey[key];
      const chars = key === 'projectPrompts' ? prefixChars : convBuckets[key].chars;
      const percentage =
        totalUsedTokens > 0 ? Number(((estimatedTokens / totalUsedTokens) * 100).toFixed(1)) : 0;
      if (estimatedTokens > highestTokens) {
        highestTokens = estimatedTokens;
        highestCategory = key;
      }
      return { key, label, chars, estimatedTokens, percentage };
    });

    const conversationEstimatedTokens = totalUsedTokens - projectPromptsTokens;

    return {
      prefixChars,
      prefixEstimatedTokens: projectPromptsTokens,
      conversationChars,
      conversationEstimatedTokens,
      totalEstimatedTokens: totalUsedTokens,
      highestCategory,
      fixedPromptBreakdown,
      categories,
    };
  }
}
