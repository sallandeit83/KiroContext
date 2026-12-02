export interface SessionSummary {
  readonly id: string;
  readonly workspaceHash: string;
  readonly title: string;
  readonly modelId: string;
  readonly modelDisplay: string;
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
    }
  | {
      readonly type: 'assistant';
      readonly timestampMs: number;
      readonly operationType: 'Reasoning' | 'Say' | 'Other';
      readonly content: string;
      readonly chars: number;
      readonly cjkChars: number;
    }
  | {
      readonly type: 'tool_call';
      readonly timestampMs: number;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly argsChars: number;
      readonly argsCjkChars: number;
      readonly editedFilePath?: string;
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
      readonly type: 'other';
      readonly timestampMs: number;
      readonly rawType: string;
    };
