export interface SessionSummary {
  readonly id: string;
  readonly workspaceHash: string;
  readonly title: string;
  readonly modelId: string;
  readonly modelDisplay: string;
  readonly effortLevel?: string;
  readonly workspacePaths: readonly string[];
  readonly status: string;
  readonly createdAt: string;
  readonly lastModifiedAt: string;
  readonly sessionDir: string;
}

export interface SteeringDocStats {
  readonly id: string;
  readonly displayName?: string;
  readonly chars: number;
  readonly cjkChars?: number;
}

export type ParsedSessionEvent =
  | {
      readonly type: 'session_start';
      readonly timestampMs: number;
      readonly contentChars: number;
      readonly contentCjkChars?: number;
      readonly steeringDocs: readonly SteeringDocStats[];
    }
  | {
      readonly type: 'steering_inclusion';
      readonly timestampMs: number;
      readonly docs: readonly SteeringDocStats[];
    }
  | {
      readonly type: 'user';
      readonly timestampMs: number;
      readonly content: string;
      readonly chars: number;
      readonly cjkChars: number;
      readonly hasImages?: boolean;
    }
  | {
      readonly type: 'assistant';
      readonly timestampMs: number;
      readonly operationType: 'Reasoning' | 'Say' | 'Other';
      readonly content: string;
      readonly chars: number;
      readonly cjkChars: number;
      readonly reasoningModelId?: string;
      readonly effortLevel?: string;
    }
  | {
      readonly type: 'tool_call';
      readonly timestampMs: number;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly argsChars: number;
      readonly argsCjkChars: number;
      readonly editedFilePath?: string;
      readonly editedFilePaths?: readonly string[];
      readonly toolOrigin?: string;
      readonly serverName?: string;
    }
  | {
      readonly type: 'tool_result';
      readonly timestampMs: number;
      readonly toolCallId: string;
      readonly chars: number;
      readonly cjkChars: number;
      readonly success: boolean;
      readonly resultSnippet?: string;
      readonly hasImages?: boolean;
      readonly serverName?: string;
      readonly actionType?: string;
    }
  | {
      readonly type: 'compaction';
      readonly timestampMs: number;
      readonly kind: string;
      readonly truncatedMessageCount?: number;
    }
  | {
      readonly type: 'agent_note';
      readonly timestampMs: number;
      readonly modelName?: string;
      readonly isSystemInjection: boolean;
    }
  | {
      readonly type: 'hook_invoked';
      readonly timestampMs: number;
      readonly hookName?: string;
    }
  | {
      readonly type: 'credit_split';
      readonly timestampMs: number;
      readonly main: number;
      readonly delegated: number;
      readonly auxiliary: number;
    }
  | {
      readonly type: 'context_usage';
      readonly timestampMs: number;
      readonly usagePercentage: number;
    }
  | {
      readonly type: 'turn_start';
      readonly timestampMs: number;
      readonly executionId?: string;
    }
  | {
      readonly type: 'turn_end';
      readonly timestampMs: number;
      readonly stopReason?: string;
      readonly executionId?: string;
    }
  | {
      readonly type: 'session_event';
      readonly timestampMs: number;
      readonly category: string;
      readonly executionId?: string;
      readonly status?: string;
    }
  | {
      readonly type: 'display_error';
      readonly timestampMs: number;
      readonly executionId?: string;
      readonly message: string;
      readonly errorType: string;
      readonly retryErrorType?: string;
      readonly errorSource?: string;
    }
  | {
      readonly type: 'pending_interaction';
      readonly timestampMs: number;
      readonly toolCallId?: string;
      readonly interactionType?: string;
    }
  | {
      readonly type: 'interaction_resolved';
      readonly timestampMs: number;
      readonly toolCallId?: string;
    }
  | {
      readonly type: 'effort_level_change';
      readonly timestampMs: number;
      readonly effortLevel: string;
      readonly previousEffortLevel?: string;
    }
  | {
      readonly type: 'other';
      readonly timestampMs: number;
      readonly rawType: string;
    };
