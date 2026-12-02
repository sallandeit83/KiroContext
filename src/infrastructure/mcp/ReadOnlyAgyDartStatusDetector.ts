import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type McpServerState = 'enabled' | 'disabled' | 'missing';
export type McpConfigScope = 'workspace' | 'user' | 'none';

export interface McpServerStatus {
  readonly name: 'fast' | 'context';
  readonly status: McpServerState;
  readonly scope: McpConfigScope;
}

export interface AgyDartStatusSnapshot {
  readonly pluginPath: string;
  readonly pluginInstalled: boolean;
  readonly fast: McpServerStatus;
  readonly context: McpServerStatus;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getOwn<T = unknown>(obj: Record<string, unknown>, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? (obj[key] as T) : undefined;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readMcpServers(filePath: string): Promise<Record<string, Record<string, unknown>>> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return {};
    }
    const servers = getOwn(parsed, 'mcpServers');
    if (!isRecord(servers)) {
      return {};
    }
    const result: Record<string, Record<string, unknown>> = {};
    for (const key of Object.keys(servers)) {
      const val = getOwn(servers, key);
      if (isRecord(val)) {
        result[key] = val;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export class ReadOnlyAgyDartStatusDetector {
  private readonly kiroHome: string;
  private readonly pluginPath: string;

  constructor(kiroHome?: string, pluginPath?: string) {
    this.kiroHome = kiroHome?.trim() ? kiroHome.trim() : join(homedir(), '.kiro');
    this.pluginPath =
      pluginPath?.trim() || 'C:\\Users\\admin\\.gemini\\config\\plugins\\agy-dart';
  }

  async detect(workspacePaths: readonly string[]): Promise<AgyDartStatusSnapshot> {
    const [fastScriptOk, ctxScriptOk, userServers] = await Promise.all([
      exists(join(this.pluginPath, 'fast', 'mcp-server.mjs')),
      exists(join(this.pluginPath, 'context', 'server.js')),
      readMcpServers(join(this.kiroHome, 'settings', 'mcp.json')),
    ]);

    const workspaceServers: Record<string, Record<string, unknown>> = {};
    for (const ws of workspacePaths) {
      const wsMap = await readMcpServers(join(ws, '.kiro', 'settings', 'mcp.json'));
      for (const key of Object.keys(wsMap)) {
        workspaceServers[key] = wsMap[key]!;
      }
    }

    const resolveServer = (name: 'fast' | 'context'): McpServerStatus => {
      const wsMatch = this.findMatchingEntry(workspaceServers, name);
      if (wsMatch) {
        return {
          name,
          status: getOwn(wsMatch, 'disabled') === true ? 'disabled' : 'enabled',
          scope: 'workspace',
        };
      }
      const userMatch = this.findMatchingEntry(userServers, name);
      if (userMatch) {
        return {
          name,
          status: getOwn(userMatch, 'disabled') === true ? 'disabled' : 'enabled',
          scope: 'user',
        };
      }
      return { name, status: 'missing', scope: 'none' };
    };

    return {
      pluginPath: this.pluginPath,
      pluginInstalled: fastScriptOk && ctxScriptOk,
      fast: resolveServer('fast'),
      context: resolveServer('context'),
    };
  }

  private findMatchingEntry(
    servers: Record<string, Record<string, unknown>>,
    target: 'fast' | 'context',
  ): Record<string, unknown> | undefined {
    if (Object.hasOwn(servers, target)) {
      return servers[target];
    }
    const prefixed = `agy-dart_${target}`;
    if (Object.hasOwn(servers, prefixed)) {
      return servers[prefixed];
    }
    for (const key of Object.keys(servers)) {
      const entry = servers[key]!;
      const args = getOwn(entry, 'args');
      const argsStr = Array.isArray(args) ? args.join(' ') : '';
      if (
        (target === 'fast' && argsStr.includes('mcp-server.mjs')) ||
        (target === 'context' && argsStr.includes('agy-dart') && argsStr.includes('server.js'))
      ) {
        return entry;
      }
    }
    return undefined;
  }
}
