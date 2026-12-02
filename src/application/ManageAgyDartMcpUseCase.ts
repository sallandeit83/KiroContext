import type {
  AgyDartStatusSnapshot,
  McpConfigPort,
  McpConfigureResult,
} from '../domain/ports/McpConfigPort';

export class ManageAgyDartMcpUseCase {
  constructor(private readonly mcpConfigPort: McpConfigPort) {}

  async getStatus(workspacePaths: readonly string[]): Promise<AgyDartStatusSnapshot> {
    return this.mcpConfigPort.detect(workspacePaths);
  }

  async configureWorkspace(workspacePath: string): Promise<McpConfigureResult> {
    return this.mcpConfigPort.configureWorkspace(workspacePath);
  }

  getSteeringFilePath(workspacePath: string): string {
    return this.mcpConfigPort.getSteeringFilePath(workspacePath);
  }
}
