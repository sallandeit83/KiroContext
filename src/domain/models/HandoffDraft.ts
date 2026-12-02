export type HandoffMode = 'warm' | 'cold';

export interface HandoffDraftStats {
  readonly charCount: number;
  readonly modifiedFileCount: number;
  readonly recentUserCount: number;
  readonly hasAssistantConclusion: boolean;
}

export interface HandoffDraft {
  readonly mode: HandoffMode;
  readonly prompt: string;
  readonly stats: HandoffDraftStats;
}
