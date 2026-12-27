import type { ExternalFixedPromptStats } from '../models/ContextComposition';

export interface FixedPromptSourcePort {
  collect(workspacePaths: readonly string[]): Promise<ExternalFixedPromptStats>;
}
