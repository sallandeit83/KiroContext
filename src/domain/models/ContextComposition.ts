export type CompositionCategoryKey =
  | 'projectPrompts'
  | 'reasoning'
  | 'fileRead'
  | 'toolOutput'
  | 'assistantSay'
  | 'userInput'
  | 'toolCall';

export interface CompositionCategorySlice {
  readonly key: CompositionCategoryKey;
  readonly label: string;
  readonly chars: number;
  readonly estimatedTokens: number;
  readonly percentage: number;
}

export interface ExternalSteeringFileDetail {
  readonly name: string;
  readonly chars: number;
  readonly cjkChars: number;
}

export interface ExternalFixedPromptStats {
  readonly agentsMdFiles: readonly string[];
  readonly agentsMdChars: number;
  readonly agentsMdCjkChars: number;
  readonly steeringFiles: readonly string[];
  readonly steeringChars: number;
  readonly steeringCjkChars: number;
  readonly steeringFileDetails?: readonly ExternalSteeringFileDetail[];
  readonly skillNames: readonly string[];
  readonly skillChars: number;
  readonly skillCjkChars: number;
  readonly mcpServerNames: readonly string[];
  readonly mcpEstimatedTokens: number;
}

export interface FixedPromptBreakdown {
  readonly agentsMd: {
    readonly files: readonly string[];
    readonly chars: number;
    readonly estimatedTokens: number;
  };
  readonly steering: {
    readonly files: readonly string[];
    readonly chars: number;
    readonly estimatedTokens: number;
  };
  readonly skills: {
    readonly names: readonly string[];
    readonly chars: number;
    readonly estimatedTokens: number;
  };
  readonly mcp: {
    readonly enabledServerCount: number;
    readonly loadedServerCount?: number;
    readonly serverNames: readonly string[];
    readonly estimatedTokens: number;
  };
  readonly systemPrefix: {
    readonly chars: number;
    readonly estimatedTokens: number;
  };
  readonly kiroBuiltIn?: {
    readonly estimatedTokens: number;
  };
}

export interface ContextComposition {
  readonly prefixChars: number;
  readonly prefixEstimatedTokens: number;
  readonly conversationChars: number;
  readonly conversationEstimatedTokens: number;
  readonly totalEstimatedTokens: number;
  readonly highestCategory: CompositionCategoryKey | null;
  readonly fixedPromptBreakdown: FixedPromptBreakdown;
  readonly categories: readonly CompositionCategorySlice[];
}
