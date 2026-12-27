import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  AgyDartStatusSnapshot,
  McpConfigPort,
  McpConfigureResult,
  McpRuntimeSource,
  McpRuntimeVersions,
  McpServerStatus,
} from '../../domain/ports/McpConfigPort';
import type { VsCodeCommandsLike } from '../keepalive/IdeCommandKeepaliveTransport';
import { BundledMcpRuntimeSyncer, readMcpManifestVersions } from './BundledMcpRuntimeSyncer';

export const KIRO_MCP_REFRESH_COMMAND = 'kiroAgent.views.mcpServerStatus.refresh';
export const KIRO_MCP_RECONNECT_COMMAND = 'kiroAgent.mcp.reconnectServer';

export interface KiroMcpConfigAdapterOptions {
  readonly kiroHome?: string;
  readonly pluginPath?: string;
  readonly bundledMcpPath?: string;
  readonly managedMcpPath?: string;
  readonly commands?: VsCodeCommandsLike;
}

const DEFAULT_CONTEXT_CARE_PATH = join(homedir(), '.gemini', 'config', 'plugins', 'agy-dart');

const DEFAULT_FAST_AUTO_APPROVE = [
  'batch_search',
  'quick_outline',
  'read_slices',
  'apply_edits',
  'run_checks',
] as const;

const DEFAULT_CONTEXT_AUTO_APPROVE = [
  'ctx_execute',
  'ctx_index',
  'ctx_search',
  'ctx_batch',
  'ctx_stats',
  'ctx_doctor',
  'ctx_resume',
  'ctx_purge',
] as const;

const AGY_DART_STEERING_CONTENT = `---
inclusion: always
---

# Context-Care MCP 高优先级路由规范（MANDATORY）

本工作区已启用 \`fast\` 与 \`context\` 两个上下文优化 MCP。**在执行检索、批量读改、并发检查或解析大文件/大输出前，必须优先路由到 \`fast\` / \`context\`**，减少模型往返轮次并阻断大体积数据污染上下文：

## 0. Kiro 懒加载前置要求（不可跳过）
- 若当前工具列表尚未展开 \`fast\` 或 \`context\` 工具，**必须先调用 \`load_resource\` 加载**（例如 \`tool::fast::batch_search\`、\`tool::fast::quick_outline\`、\`tool::fast::read_slices\`、\`tool::fast::apply_edits\`、\`tool::fast::run_checks\`、\`tool::context::ctx_execute\`、\`tool::context::ctx_index\`、\`tool::context::ctx_search\`），**禁止**因为工具懒加载未展开就直接退回串行 \`execute_pwsh\` / \`grep_search\` / \`read_file\`。

## 1. \`context\` MCP（大文件 / 表格 / 大输出强制优先）
- **适用对象**：日志、JSON、CSV、**\`xlsx\` / Excel 表格**、大 SQL 查询结果、接口返回、长文档。
- **强制规则**：
  - 任何文件解析、命令执行或查询输出预计 **> 16 KB** 时，**禁止**直接用 \`execute_pwsh\` 将原始全量文本打印到标准输出进入上下文；**必须优先通过 \`ctx_execute\`**（先 \`load_resource("tool::context::ctx_execute")\`）在沙盒内完成解析、聚合与过滤（单次返回上限 ~8 KB；脚本内优先过滤或折叠长参数/重复字段再输出，避免原样全文打印触发截断后反复分页；若依赖工作区 \`node_modules\`，在脚本内显式指定 \`cwd\` 或通过 \`createRequire\` 引入）。
  - 长文档、规范、大文本多次检索时，优先用 \`ctx_index\` + \`ctx_search\` 按需取片段，原始全文不入上下文。

## 2. \`fast\` MCP（批量检索 / 大纲骨架 / 切片读取 / 多点编辑 / 并发检查优先，必传 \`cwd\`）
- **搜索**：仅 1 个极简搜索可用原生 \`grep_search\` / \`file_search\`；只要需要 **≥2 个独立搜索**（或混合 \`text\`/\`regex\`/\`symbol\`/\`related\`/\`glob\`/\`git\`），**必须合并为单次 \`batch_search\`**（\`symbol\` 定义优先、\`related\` 查 import/测试/共变文件、\`enclosing: true\` 展开外层函数/类；默认已过滤 lockfile/\`*.min.*\`/\`*.map\`；大仓务必带 \`path\` 或 \`glob\` 收缩范围；若窄条件 0 命中，下一步直接放宽模式或改用 \`files_with_matches\`，禁止连续窄条件试错）。
- **大纲与读文件**：单文件小范围按行读取可用原生 \`read_file\`；探索未知大文件（>800 行）或 **≥3 个文件结构** 时优先用 \`quick_outline\`（\`mode: "skeleton"\` 仅看签名骨架不带实现体，大幅省 token）；需读取指定函数/类实现体或多段切片时用 \`read_slices\` 的 \`symbols\`（如 \`"path::Cls.method"\`）或精确 \`lineRanges\`，禁止整文件倾倒。
- **编辑文件**：单文件编辑（含单文件多处编辑，且无需 inline \`verify\`）优先使用原生 \`str_replace\` / \`fs_write\`；**同一轮需修改 ≥2 个文件，或修改后需立即附带短 \`verify\`（<45s）** 时，优先合并为 1 次 \`apply_edits\`。
- **并发检查**：**≥2 个独立短检查**（测试、typecheck、构建，<60s）优先用 \`run_checks\` 并发执行（支持 \`failFast: true\` 遇错即停，默认 \`CI=1\` 防 watch 卡死）。

## 3. 失败逃生与安全边界
- **失败逃生条款**：若 \`fast\` / \`context\` 工具出现 \`target\` 匹配失败、参数转义报错或 MCP 异常，**最多重试 1 次**，未解决则立即回退原生 \`str_replace\` / \`fs_write\` / \`execute_pwsh\` 完成任务，禁止反复重试导致死循环。
- **安全边界**：本文件独立维护，不覆盖工作区原有的 \`AGENTS.md\` 或其他 Steering 规则。
`;

function mergeAutoApprove(existing: unknown, defaults: readonly string[]): string[] {
  const merged = new Set<string>();
  if (Array.isArray(existing)) {
    for (const item of existing) {
      if (typeof item === 'string' && item.trim().length > 0) {
        merged.add(item);
      }
    }
  }
  for (const item of defaults) {
    merged.add(item);
  }
  return [...merged];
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

function formatBackupTimestamp(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${now.getTime()}`;
}

export class KiroMcpConfigAdapter implements McpConfigPort {
  private readonly kiroHome: string;
  private readonly customPluginPath: string;
  private readonly bundledMcpPath: string;
  private readonly managedMcpPath: string;
  private readonly commands?: VsCodeCommandsLike;
  private readonly runtimeSyncer = new BundledMcpRuntimeSyncer();

  constructor(options: KiroMcpConfigAdapterOptions = {}) {
    this.kiroHome = options.kiroHome?.trim() ? options.kiroHome.trim() : join(homedir(), '.kiro');
    this.customPluginPath = options.pluginPath?.trim() ?? '';
    this.bundledMcpPath = options.bundledMcpPath?.trim() ?? '';
    this.managedMcpPath =
      options.managedMcpPath?.trim() || join(this.kiroHome, 'kiro-context-mcp');
    this.commands = options.commands;
  }

  getSteeringFilePath(workspacePath: string): string {
    return join(workspacePath, '.kiro', 'steering', 'context-care-routing.md');
  }

  private async resolveRuntime(): Promise<{
    runtimeDir: string;
    installed: boolean;
    source: McpRuntimeSource;
    versions?: McpRuntimeVersions;
  }> {
    if (this.customPluginPath) {
      const [fastOk, ctxOk, versions] = await Promise.all([
        exists(join(this.customPluginPath, 'fast', 'mcp-server.mjs')),
        exists(join(this.customPluginPath, 'context', 'server.js')),
        readMcpManifestVersions(this.customPluginPath),
      ]);
      return {
        runtimeDir: this.customPluginPath,
        installed: fastOk && ctxOk,
        source: 'custom',
        versions,
      };
    }

    if (this.bundledMcpPath) {
      const syncRes = await this.runtimeSyncer.sync(this.bundledMcpPath, this.managedMcpPath);
      if (syncRes.ok) {
        return {
          runtimeDir: syncRes.runtimeDir,
          installed: true,
          source: 'bundled',
          versions: syncRes.versions,
        };
      }
      // Fallback directly to extension bundled dir if managed sync encountered a permission error
      const [bundledFastOk, bundledCtxOk, bundledVersions] = await Promise.all([
        exists(join(this.bundledMcpPath, 'fast', 'mcp-server.mjs')),
        exists(join(this.bundledMcpPath, 'context', 'server.js')),
        readMcpManifestVersions(this.bundledMcpPath),
      ]);
      if (bundledFastOk && bundledCtxOk) {
        return {
          runtimeDir: this.bundledMcpPath,
          installed: true,
          source: 'bundled',
          versions: bundledVersions,
        };
      }
    }

    const [fastOk, ctxOk, versions] = await Promise.all([
      exists(join(DEFAULT_CONTEXT_CARE_PATH, 'fast', 'mcp-server.mjs')),
      exists(join(DEFAULT_CONTEXT_CARE_PATH, 'context', 'server.js')),
      readMcpManifestVersions(DEFAULT_CONTEXT_CARE_PATH),
    ]);
    return {
      runtimeDir: DEFAULT_CONTEXT_CARE_PATH,
      installed: fastOk && ctxOk,
      source: 'external',
      versions,
    };
  }

  async detect(workspacePaths: readonly string[]): Promise<AgyDartStatusSnapshot> {
    const [runtime, userServers] = await Promise.all([
      this.resolveRuntime(),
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
      pluginPath: runtime.runtimeDir,
      pluginInstalled: runtime.installed,
      runtimeSource: runtime.source,
      versions: runtime.versions,
      fast: resolveServer('fast'),
      context: resolveServer('context'),
      steeringInstalled,
      steeringPath,
    };
  }

  async configureWorkspace(workspacePath: string): Promise<McpConfigureResult> {
    const configPath = join(workspacePath, '.kiro', 'settings', 'mcp.json');
    const runtime = await this.resolveRuntime();
    const fastScript = join(runtime.runtimeDir, 'fast', 'mcp-server.mjs');
    const ctxScript = join(runtime.runtimeDir, 'context', 'server.js');

    if (!runtime.installed) {
      return {
        ok: false,
        configPath,
        reconnectedServers: [],
        refreshedView: false,
        message: `未检测到完整的 Context-Care MCP 服务端脚本（请检查设置项 kiroContext.contextCarePath：${runtime.runtimeDir}）`,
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
      autoApprove: mergeAutoApprove(getOwn(existingFast, 'autoApprove'), DEFAULT_FAST_AUTO_APPROVE),
    };

    const existingCtxEnvRaw = getOwn(existingCtx, 'env');
    const existingCtxEnv: Record<string, unknown> = isRecord(existingCtxEnvRaw)
      ? { ...existingCtxEnvRaw }
      : {};

    servers[ctxKey] = {
      ...existingCtx,
      command: 'node',
      args: [ctxScript],
      env: {
        ...existingCtxEnv,
        AGY_DART_WORKSPACE: workspacePath,
      },
      disabled: false,
      autoApprove: mergeAutoApprove(getOwn(existingCtx, 'autoApprove'), DEFAULT_CONTEXT_AUTO_APPROVE),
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
        (target === 'context' &&
          argsStr.includes('server.js') &&
          (argsStr.includes('agy-dart') ||
            argsStr.includes('kiro-context') ||
            /[\\/]context[\\/]server\.js/i.test(argsStr)))
      ) {
        return { key, entry };
      }
    }
    return undefined;
  }
}
