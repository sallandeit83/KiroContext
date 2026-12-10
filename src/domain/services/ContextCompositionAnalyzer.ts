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
          convBuckets.userInput.chars += event.chars;
          convBuckets.userInput.cjkChars += event.cjkChars;
          if (!firstStepSeen) {
            firstStepConvChars += event.chars;
            firstStepConvCjk += event.cjkChars;
          }
          break;
        }
        case 'assistant': {
          const target =
            event.operationType === 'Reasoning' ? convBuckets.reasoning : convBuckets.assistantSay;
          target.chars += event.chars;
          target.cjkChars += event.cjkChars;
          if (!firstStepSeen) {
            firstStepConvChars += event.chars;
            firstStepConvCjk += event.cjkChars;
          }
          break;
        }
        case 'tool_call': {
          if (event.toolCallId) {
            toolNameByCallId.set(event.toolCallId, event.toolName);
          }
          if (event.serverName && event.serverName.trim()) {
            loadedMcpServers.add(event.serverName.trim().toLowerCase());
          }
          convBuckets.toolCall.chars += event.argsChars;
          convBuckets.toolCall.cjkChars += event.argsCjkChars;
          if (!firstStepSeen) {
            firstStepConvChars += event.argsChars;
            firstStepConvCjk += event.argsCjkChars;
          }
          break;
        }
        case 'tool_result': {
          const toolName = toolNameByCallId.get(event.toolCallId) ?? '';
          const target = FILE_READ_TOOLS.has(toolName)
            ? convBuckets.fileRead
            : convBuckets.toolOutput;
          target.chars += event.chars;
          target.cjkChars += event.cjkChars;
          if (!firstStepSeen) {
            firstStepConvChars += event.chars;
            firstStepConvCjk += event.cjkChars;
          }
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
    const sessionAgentsFiles: string[] = [];
    let sessionAgentsChars = 0;
    let sessionAgentsCjk = 0;
    const sessionSteeringFiles: string[] = [];
    let sessionSteeringChars = 0;
    let sessionSteeringCjk = 0;

    for (const doc of steeringDocsByKey.values()) {
      if (isAgentsFile(doc.id, doc.name)) {
        sessionAgentsFiles.push(doc.name);
        if (doc.chars > 0) {
          sessionAgentsChars += doc.chars;
          sessionAgentsCjk += doc.cjkChars;
        } else if (ext && ext.agentsMdChars > 0) {
          sessionAgentsChars += ext.agentsMdChars;
          sessionAgentsCjk += ext.agentsMdCjkChars;
        }
      } else {
        sessionSteeringFiles.push(doc.name);
        if (doc.chars > 0) {
          sessionSteeringChars += doc.chars;
          sessionSteeringCjk += doc.cjkChars;
        } else {
          const disk = extSteeringByKey.get(normalizeDocKey(doc.name));
          if (disk) {
            sessionSteeringChars += disk.chars;
            sessionSteeringCjk += disk.cjkChars;
          }
        }
      }
    }

    const hasSessionAgents = sessionAgentsFiles.length > 0;
    const agentsFiles = hasSessionAgents ? sessionAgentsFiles : [...(ext?.agentsMdFiles ?? [])];
    const agentsChars = hasSessionAgents ? sessionAgentsChars : (ext?.agentsMdChars ?? 0);
    const agentsCjk = hasSessionAgents ? sessionAgentsCjk : (ext?.agentsMdCjkChars ?? 0);

    const hasSessionSteering = sessionSteeringFiles.length > 0;
    const steeringFiles = hasSessionSteering ? sessionSteeringFiles : [...(ext?.steeringFiles ?? [])];
    const steeringChars = hasSessionSteering ? sessionSteeringChars : (ext?.steeringChars ?? 0);
    const steeringCjk = hasSessionSteering ? sessionSteeringCjk : (ext?.steeringCjkChars ?? 0);

    const skillNames = [...(ext?.skillNames ?? [])];
    const skillChars = ext?.skillChars ?? 0;
    const skillCjk = ext?.skillCjkChars ?? 0;

    const mcpServerNames = [...(ext?.mcpServerNames ?? [])];
    const loadedServerCount = loadedMcpServers.size;
    const rawMcpTokens =
      (ext?.mcpEstimatedTokens ?? 0) + loadedServerCount * ESTIMATED_TOKENS_PER_LOADED_MCP_SERVER;

    const rawAgentsTokens = estimateTokensFromCounts(agentsChars, agentsCjk);
    const rawSteeringTokens = estimateTokensFromCounts(steeringChars, steeringCjk);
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

    const prefixChars = agentsChars + steeringChars + skillChars + basePrefixChars;

    const rawConvTokens: Record<ConversationCategoryKey, number> = {
      reasoning: estimateTokensFromCounts(convBuckets.reasoning.chars, convBuckets.reasoning.cjkChars),
      fileRead: estimateTokensFromCounts(convBuckets.fileRead.chars, convBuckets.fileRead.cjkChars),
      toolOutput: estimateTokensFromCounts(convBuckets.toolOutput.chars, convBuckets.toolOutput.cjkChars),
      assistantSay: estimateTokensFromCounts(convBuckets.assistantSay.chars, convBuckets.assistantSay.cjkChars),
      userInput: estimateTokensFromCounts(convBuckets.userInput.chars, convBuckets.userInput.cjkChars),
      toolCall: estimateTokensFromCounts(convBuckets.toolCall.chars, convBuckets.toolCall.cjkChars),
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
      agentsMd: { files: agentsFiles, chars: agentsChars, estimatedTokens: agentsTokens },
      steering: { files: steeringFiles, chars: steeringChars, estimatedTokens: steeringTokens },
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

    const tokensByKey: Record<CompositionCategoryKey, number> = {
      projectPrompts: projectPromptsTokens,
      reasoning: Math.round(rawConvTokens.reasoning * convScale),
      fileRead: Math.round(rawConvTokens.fileRead * convScale),
      toolOutput: Math.round(rawConvTokens.toolOutput * convScale),
      assistantSay: Math.round(rawConvTokens.assistantSay * convScale),
      userInput: Math.round(rawConvTokens.userInput * convScale),
      toolCall: Math.round(rawConvTokens.toolCall * convScale),
    };

    const charsByKey: Record<CompositionCategoryKey, number> = {
      projectPrompts: prefixChars,
      reasoning: convBuckets.reasoning.chars,
      fileRead: convBuckets.fileRead.chars,
      toolOutput: convBuckets.toolOutput.chars,
      assistantSay: convBuckets.assistantSay.chars,
      userInput: convBuckets.userInput.chars,
      toolCall: convBuckets.toolCall.chars,
    };

    const totalUsedTokens = Object.values(tokensByKey).reduce((sum, n) => sum + n, 0);

    let highestCategory: CompositionCategoryKey | null = null;
    let highestTokens = 0;

    const categories: CompositionCategorySlice[] = CATEGORY_META.map(({ key, label }) => {
      const estimatedTokens = tokensByKey[key];
      const chars = charsByKey[key];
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
