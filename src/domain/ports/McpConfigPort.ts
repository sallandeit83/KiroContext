export type McpServerState = 'enabled' | 'disabled' | 'missing';
export type McpConfigScope = 'workspace' | 'user' | 'none';

export interface McpServerStatus {
  readonly name: 'fast' | 'context';
  readonly status: McpServerState;
  readonly scope: McpConfigScope;
}

export interface ToolSavingsSummary {
  readonly fastCalls: number;
  readonly contextCalls: number;
  readonly totalCalls: number;
  readonly truncatedCalls: number;
  readonly savedBytes: number;
  readonly estimatedSavedTokens: number;
}

export type McpRuntimeSource = 'bundled' | 'custom' | 'external';

export interface McpRuntimeVersions {
  readonly fast?: string;
  readonly context?: string;
}

export interface AgyDartStatusSnapshot {
  readonly pluginPath: string;
  readonly pluginInstalled: boolean;
  readonly runtimeSource?: McpRuntimeSource;
  readonly versions?: McpRuntimeVersions;
  readonly fast: McpServerStatus;
  readonly context: McpServerStatus;
  readonly steeringInstalled?: boolean;
  readonly steeringPath?: string;
  readonly savings?: ToolSavingsSummary;
}

export interface McpConfigureResult {
  readonly ok: boolean;
  readonly configPath: string;
  readonly backupPath?: string;
  readonly steeringPath?: string;
  readonly reconnectedServers: readonly string[];
  readonly refreshedView: boolean;
  readonly message: string;
}

export interface McpConfigPort {
  detect(workspacePaths: readonly string[]): Promise<AgyDartStatusSnapshot>;
  configureWorkspace(workspacePath: string): Promise<McpConfigureResult>;
  getSteeringFilePath(workspacePath: string): string;
}
