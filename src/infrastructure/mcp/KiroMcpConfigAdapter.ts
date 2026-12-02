import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  AgyDartStatusSnapshot,
  McpConfigPort,
  McpConfigureResult,
  McpServerStatus,
} from '../../domain/ports/McpConfigPort';
import type { VsCodeCommandsLike } from '../keepalive/IdeCommandKeepaliveTransport';

export const KIRO_MCP_REFRESH_COMMAND = 'kiroAgent.views.mcpServerStatus.refresh';
export const KIRO_MCP_RECONNECT_COMMAND = 'kiroAgent.mcp.reconnectServer';

export interface KiroMcpConfigAdapterOptions {
  readonly kiroHome?: string;
  readonly pluginPath?: string;
  readonly commands?: VsCodeCommandsLike;
}

const DEFAULT_AGY_DART_PATH = 'C:\\Users\\admin\\.gemini\\config\\plugins\\agy-dart';

const AGY_DART_STEERING_CONTENT = `---
inclusion: always
---

# Context-Care MCP 路由规范

本工作区已启用 \`fast\` 与 \`context\` 两个轻量上下文优化 MCP，遵循以下路由规则以降低上下文膨胀并保持提示词缓存稳定：

- **批量搜索 / 切片读取 / 多文件编辑 / 短时检查**（\`fast\`，必传 \`cwd\`）：
  - 2 次及以上搜索优先使用 \`batch_search\`；
  - 大文件先用 \`read_slices({ outlines })\` 或精确 \`lineRanges\` 按需读取，避免整文件倾倒；
  - 多处编辑优先用 \`apply_edits\` 并附带短 \`verify\`；
  - 独立短检查（测试、typecheck、构建）用 \`run_checks\` 并发执行。
- **超长日志 / JSON / 文档过滤**（\`context\`）：
  - 输出超过 16 KB 的日志、JSON、CSV 或接口返回，优先用 \`ctx_execute\` 在沙盒内过滤，仅返回关键结论；
  - 长文档或规范检索优先用 \`ctx_index\` + \`ctx_search\`。
- **安全边界**：本文件独立维护，不覆盖工作区原有的 \`AGENTS.md\` 或其他 Steering 规则。
`;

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

function formatBackupTimestamp(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${now.getTime()}`;
}

export class KiroMcpConfigAdapter implements McpConfigPort {
  private readonly kiroHome: string;
  private readonly pluginPath: string;
  private readonly commands?: VsCodeCommandsLike;

  constructor(options: KiroMcpConfigAdapterOptions = {}) {
    this.kiroHome = options.kiroHome?.trim() ? options.kiroHome.trim() : join(homedir(), '.kiro');
    this.pluginPath = options.pluginPath?.trim() || DEFAULT_AGY_DART_PATH;
    this.commands = options.commands;
  }

  getSteeringFilePath(workspacePath: string): string {
    return join(workspacePath, '.kiro', 'steering', 'context-care-routing.md');
  }

  async detect(workspacePaths: readonly string[]): Promise<AgyDartStatusSnapshot> {
    const [fastScriptOk, ctxScriptOk, userServers] = await Promise.all([
      exists(join(this.pluginPath, 'fast', 'mcp-server.mjs')),
      exists(join(this.pluginPath, 'context', 'server.js')),
      readMcpServers(join(this.kiroHome, 'settings', 'mcp.json')),
    ]);

    const workspaceServers: Record<string, Record<string, unknown>> = {};
    let steeringInstalled = false;
    let steeringPath: string | undefined;

    for (const ws of workspacePaths) {
      const wsMap = await readMcpServers(join(ws, '.kiro', 'settings', 'mcp.json'));
      for (const key of Object.keys(wsMap)) {
        workspaceServers[key] = wsMap[key]!;
      }
      const candidateSteering = this.getSteeringFilePath(ws);
      if (!steeringPath) {
        steeringPath = candidateSteering;
      }
      if (await exists(candidateSteering)) {
        steeringInstalled = true;
        steeringPath = candidateSteering;
      }
    }

    const resolveServer = (name: 'fast' | 'context'): McpServerStatus => {
      const wsMatch = this.findMatchingEntry(workspaceServers, name);
      if (wsMatch) {
        return {
          name,
          status: getOwn(wsMatch.entry, 'disabled') === true ? 'disabled' : 'enabled',
          scope: 'workspace',
        };
      }
      const userMatch = this.findMatchingEntry(userServers, name);
      if (userMatch) {
        return {
          name,
          status: getOwn(userMatch.entry, 'disabled') === true ? 'disabled' : 'enabled',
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
      steeringInstalled,
      steeringPath,
    };
  }

  async configureWorkspace(workspacePath: string): Promise<McpConfigureResult> {
    const configPath = join(workspacePath, '.kiro', 'settings', 'mcp.json');
    const fastScript = join(this.pluginPath, 'fast', 'mcp-server.mjs');
    const ctxScript = join(this.pluginPath, 'context', 'server.js');

    const [fastOk, ctxOk] = await Promise.all([exists(fastScript), exists(ctxScript)]);
    if (!fastOk || !ctxOk) {
      return {
        ok: false,
        configPath,
        reconnectedServers: [],
        refreshedView: false,
        message: `未检测到完整的 Context-Care MCP 服务端脚本（请检查设置项 kiroContext.agyDartPath：${this.pluginPath}）`,
      };
    }

    const settingsDir = join(workspacePath, '.kiro', 'settings');
    await mkdir(settingsDir, { recursive: true });

    let rootObj: Record<string, unknown> = {};
    let backupPath: string | undefined;

    if (await exists(configPath)) {
      const raw = await readFile(configPath, 'utf8');
      backupPath = `${configPath}.bak.${formatBackupTimestamp(new Date())}`;
      await writeFile(backupPath, raw, 'utf8');

      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed)) {
          return {
            ok: false,
            configPath,
            backupPath,
            reconnectedServers: [],
            refreshedView: false,
            message: '现有 mcp.json 根节点不是 JSON 对象，已自动备份但未覆盖',
          };
        }
        rootObj = { ...parsed };
      } catch {
        return {
          ok: false,
          configPath,
          backupPath,
          reconnectedServers: [],
          refreshedView: false,
          message: '现有 mcp.json 不是合法 JSON，已自动备份但未覆盖',
        };
      }
    }

    const rawServers = getOwn(rootObj, 'mcpServers');
    const servers: Record<string, Record<string, unknown>> = {};
    if (isRecord(rawServers)) {
      for (const key of Object.keys(rawServers)) {
        const val = getOwn(rawServers, key);
        if (isRecord(val)) {
          servers[key] = { ...val };
        }
      }
    }

    const fastKey = this.findMatchingEntry(servers, 'fast')?.key ?? 'fast';
    const ctxKey = this.findMatchingEntry(servers, 'context')?.key ?? 'context';

    const existingFast = Object.hasOwn(servers, fastKey) ? servers[fastKey]! : {};
    const existingCtx = Object.hasOwn(servers, ctxKey) ? servers[ctxKey]! : {};

    servers[fastKey] = {
      ...existingFast,
      command: 'node',
      args: [fastScript],
      disabled: false,
    };

    servers[ctxKey] = {
      ...existingCtx,
      command: 'node',
      args: [ctxScript],
      disabled: false,
    };

    rootObj.mcpServers = servers;
    await writeFile(configPath, `${JSON.stringify(rootObj, null, 2)}\n`, 'utf8');

    const steeringPath = this.getSteeringFilePath(workspacePath);
    await mkdir(join(workspacePath, '.kiro', 'steering'), { recursive: true });
    await writeFile(steeringPath, AGY_DART_STEERING_CONTENT, 'utf8');

    const { refreshedView, reconnectedServers } = await this.tryHotRefresh([fastKey, ctxKey]);

    const hotNote =
      refreshedView || reconnectedServers.length > 0
        ? '并已触发 MCP 状态热刷新'
        : '（若尚未生效，请在 Kiro MCP 面板点击重连）';

    return {
      ok: true,
      configPath,
      backupPath,
      steeringPath,
      reconnectedServers,
      refreshedView,
      message: `已完成 Context-Care MCP 增量配置与独立 Steering 规则写入${hotNote}`,
    };
  }

  private async tryHotRefresh(
    serverNames: readonly string[],
  ): Promise<{ refreshedView: boolean; reconnectedServers: string[] }> {
    if (!this.commands) {
      return { refreshedView: false, reconnectedServers: [] };
    }
    let available: string[] = [];
    try {
      available = await Promise.resolve(this.commands.getCommands(true));
    } catch {
      return { refreshedView: false, reconnectedServers: [] };
    }

    let refreshedView = false;
    const reconnectedServers: string[] = [];

    if (available.includes(KIRO_MCP_REFRESH_COMMAND)) {
      try {
        await Promise.resolve(this.commands.executeCommand(KIRO_MCP_REFRESH_COMMAND));
        refreshedView = true;
      } catch {
        // Non-fatal
      }
    }

    if (available.includes(KIRO_MCP_RECONNECT_COMMAND)) {
      for (const serverName of serverNames) {
        try {
          await Promise.resolve(
            this.commands.executeCommand(KIRO_MCP_RECONNECT_COMMAND, { serverName }),
          );
          reconnectedServers.push(serverName);
        } catch {
          // Non-fatal
        }
      }
    }

    return { refreshedView, reconnectedServers };
  }

  private findMatchingEntry(
    servers: Record<string, Record<string, unknown>>,
    target: 'fast' | 'context',
  ): { key: string; entry: Record<string, unknown> } | undefined {
    if (Object.hasOwn(servers, target)) {
      return { key: target, entry: servers[target]! };
    }
    const prefixed = `agy-dart_${target}`;
    if (Object.hasOwn(servers, prefixed)) {
      return { key: prefixed, entry: servers[prefixed]! };
    }
    for (const key of Object.keys(servers)) {
      const entry = servers[key]!;
      const args = getOwn(entry, 'args');
      const argsStr = Array.isArray(args) ? args.join(' ') : '';
      if (
        (target === 'fast' && argsStr.includes('mcp-server.mjs')) ||
        (target === 'context' && argsStr.includes('agy-dart') && argsStr.includes('server.js'))
      ) {
        return { key, entry };
      }
    }
    return undefined;
  }
}
