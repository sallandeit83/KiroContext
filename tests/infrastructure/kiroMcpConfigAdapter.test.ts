import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KiroMcpConfigAdapter } from '../../src/infrastructure/mcp/KiroMcpConfigAdapter';
import type { VsCodeCommandsLike } from '../../src/infrastructure/keepalive/IdeCommandKeepaliveTransport';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createFakePlugin(root: string): Promise<string> {
  const pluginDir = join(root, 'agy-dart');
  await mkdir(join(pluginDir, 'fast'), { recursive: true });
  await mkdir(join(pluginDir, 'context'), { recursive: true });
  await writeFile(join(pluginDir, 'fast', 'mcp-server.mjs'), '// fast', 'utf8');
  await writeFile(join(pluginDir, 'context', 'server.js'), '// context', 'utf8');
  return pluginDir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('KiroMcpConfigAdapter', () => {
  it('creates timestamped backup, incrementally merges fast & context preserving existing servers, writes standalone steering without touching AGENTS.md, and triggers hot refresh', async () => {
    const root = await makeTempDir('kiro-mcp-adapter-');
    const kiroHome = join(root, 'kiro-home');
    const ws = join(root, 'workspace');
    const pluginDir = await createFakePlugin(root);

    await mkdir(join(ws, '.kiro', 'settings'), { recursive: true });
    await mkdir(join(ws, '.kiro', 'steering'), { recursive: true });
    await writeFile(join(ws, 'AGENTS.md'), '# Original AGENTS.md\nDo not touch', 'utf8');
    await writeFile(join(ws, '.kiro', 'steering', 'custom.md'), '# Custom rule', 'utf8');
    await writeFile(
      join(ws, '.kiro', 'settings', 'mcp.json'),
      JSON.stringify(
        {
          customTopKey: 'keep-me',
          mcpServers: {
            fetch: { command: 'uvx', args: ['mcp-server-fetch'], disabled: false },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const executeCommand = vi.fn(async () => undefined);
    const commands: VsCodeCommandsLike = {
      getCommands: vi.fn(async () => [
        'kiroAgent.views.mcpServerStatus.refresh',
        'kiroAgent.mcp.reconnectServer',
      ]),
      executeCommand,
    };

    const adapter = new KiroMcpConfigAdapter({ kiroHome, pluginPath: pluginDir, commands });
    const result = await adapter.configureWorkspace(ws);

    expect(result.ok).toBe(true);
    expect(result.backupPath).toBeDefined();
    expect(result.steeringPath).toBe(join(ws, '.kiro', 'steering', 'context-care-routing.md'));
    expect(result.refreshedView).toBe(true);
    expect(result.reconnectedServers).toEqual(['fast', 'context']);

    // Verify timestamped backup exists
    const settingsFiles = await readdir(join(ws, '.kiro', 'settings'));
    expect(settingsFiles.some((f) => f.startsWith('mcp.json.bak.'))).toBe(true);

    // Verify incremental merge preserved existing entries
    const merged = JSON.parse(await readFile(join(ws, '.kiro', 'settings', 'mcp.json'), 'utf8'));
    expect(merged.customTopKey).toBe('keep-me');
    expect(merged.mcpServers.fetch).toEqual({
      command: 'uvx',
      args: ['mcp-server-fetch'],
      disabled: false,
    });
    expect(merged.mcpServers.fast.command).toBe('node');
    expect(merged.mcpServers.fast.args[0]).toContain('mcp-server.mjs');
    expect(merged.mcpServers.fast.disabled).toBe(false);
    expect(merged.mcpServers.fast.autoApprove).toEqual(
      expect.arrayContaining([
        'batch_search',
        'quick_outline',
        'read_slices',
        'apply_edits',
        'run_checks',
      ]),
    );
    expect(merged.mcpServers.context.command).toBe('node');
    expect(merged.mcpServers.context.args[0]).toContain('server.js');
    expect(merged.mcpServers.context.disabled).toBe(false);
    expect(merged.mcpServers.context.autoApprove).toEqual(
      expect.arrayContaining(['ctx_execute', 'ctx_index', 'ctx_search']),
    );

    // Verify standalone steering created with high-priority routing, lazy-load guidance,
    // quantized routing thresholds and fallback escape hatch, while AGENTS.md + other steering remain untouched
    const steeringContent = await readFile(result.steeringPath!, 'utf8');
    expect(steeringContent).toContain('load_resource');
    expect(steeringContent).toContain('xlsx');
    expect(steeringContent).toContain('batch_search');
    expect(steeringContent).toContain('ctx_execute');
    expect(steeringContent).toContain('grep_search');
    expect(steeringContent).toContain('apply_edits');
    expect(steeringContent).toContain('str_replace');
    expect(steeringContent).toContain('最多重试 1 次');
    expect(steeringContent).toContain('8 KB');
    expect(steeringContent).toContain('避免原样全文打印触发截断后反复分页');
    expect(steeringContent).toContain('files_with_matches');
    expect(steeringContent).toContain('禁止连续窄条件试错');
    expect(await readFile(join(ws, 'AGENTS.md'), 'utf8')).toBe('# Original AGENTS.md\nDo not touch');
    expect(await readFile(join(ws, '.kiro', 'steering', 'custom.md'), 'utf8')).toBe('# Custom rule');

    // Verify hot refresh commands invoked
    expect(executeCommand).toHaveBeenCalledWith('kiroAgent.views.mcpServerStatus.refresh');
    expect(executeCommand).toHaveBeenCalledWith('kiroAgent.mcp.reconnectServer', {
      serverName: 'fast',
    });
    expect(executeCommand).toHaveBeenCalledWith('kiroAgent.mcp.reconnectServer', {
      serverName: 'context',
    });

    // Verify detect reflects configured workspace state
    const status = await adapter.detect([ws]);
    expect(status.pluginInstalled).toBe(true);
    expect(status.fast).toEqual({ name: 'fast', status: 'enabled', scope: 'workspace' });
    expect(status.context).toEqual({ name: 'context', status: 'enabled', scope: 'workspace' });
    expect(status.steeringInstalled).toBe(true);
  });

  it('refuses to overwrite invalid mcp.json after backing it up, and fails cleanly if plugin is missing', async () => {
    const root = await makeTempDir('kiro-mcp-invalid-');
    const ws = join(root, 'workspace');
    const pluginDir = await createFakePlugin(root);

    await mkdir(join(ws, '.kiro', 'settings'), { recursive: true });
    await writeFile(join(ws, '.kiro', 'settings', 'mcp.json'), '{ invalid json', 'utf8');

    const adapter = new KiroMcpConfigAdapter({ kiroHome: join(root, 'home'), pluginPath: pluginDir });
    const badJsonRes = await adapter.configureWorkspace(ws);
    expect(badJsonRes.ok).toBe(false);
    expect(badJsonRes.backupPath).toBeDefined();
    expect(await readFile(join(ws, '.kiro', 'settings', 'mcp.json'), 'utf8')).toBe('{ invalid json');

    const missingPluginAdapter = new KiroMcpConfigAdapter({
      kiroHome: join(root, 'home'),
      pluginPath: join(root, 'non-existent'),
    });
    const missingRes = await missingPluginAdapter.configureWorkspace(ws);
    expect(missingRes.ok).toBe(false);
    expect(missingRes.message).toContain('未检测到');
  });

  it('uses bundled MCP runtime out-of-the-box without agy-dart installed, syncs to stable managed dir, and writes v0.4.1 routing guidance', async () => {
    const root = await makeTempDir('kiro-mcp-bundled-');
    const kiroHome = join(root, 'kiro-home');
    const ws = join(root, 'workspace');
    const bundledDir = join(root, 'ext-dist-mcp');
    const managedDir = join(kiroHome, 'kiro-context-mcp');

    await mkdir(join(bundledDir, 'fast'), { recursive: true });
    await mkdir(join(bundledDir, 'context'), { recursive: true });
    await writeFile(join(bundledDir, 'fast', 'mcp-server.mjs'), '// bundled fast', 'utf8');
    await writeFile(join(bundledDir, 'context', 'server.js'), '// bundled context', 'utf8');
    await writeFile(
      join(bundledDir, 'package.json'),
      JSON.stringify({ name: 'kiro-context-mcp-runtime', version: '1.22.17', type: 'module' }),
      'utf8',
    );
    await writeFile(
      join(bundledDir, 'manifest.json'),
      JSON.stringify({
        bundleVersion: 'fast-0.4.1+context-1.22.17',
        fast: { version: '0.4.1', sha256: 'abc' },
        context: { version: '1.22.17' },
      }),
      'utf8',
    );

    const adapter = new KiroMcpConfigAdapter({
      kiroHome,
      bundledMcpPath: bundledDir,
      managedMcpPath: managedDir,
    });

    // Even before configuring workspace, detect reports bundled runtime ready
    const before = await adapter.detect([ws]);
    expect(before.pluginInstalled).toBe(true);
    expect(before.runtimeSource).toBe('bundled');
    expect(before.versions).toEqual({ fast: '0.4.1', context: '1.22.17' });
    expect(before.pluginPath).toBe(managedDir);

    const res = await adapter.configureWorkspace(ws);
    expect(res.ok).toBe(true);

    const merged = JSON.parse(await readFile(join(ws, '.kiro', 'settings', 'mcp.json'), 'utf8'));
    expect(merged.mcpServers.fast.args[0]).toBe(join(managedDir, 'fast', 'mcp-server.mjs'));
    expect(merged.mcpServers.context.args[0]).toBe(join(managedDir, 'context', 'server.js'));
    expect(merged.mcpServers.fast.autoApprove).toContain('quick_outline');

    const steering = await readFile(res.steeringPath!, 'utf8');
    expect(steering).toContain('quick_outline');
    expect(steering).toContain('skeleton');
    expect(steering).toContain('symbol');
    expect(steering).toContain('failFast');
    expect(steering).toContain('单文件编辑（含单文件多处编辑，且无需 inline `verify`）');

    // Custom server key pointing to bundled context/server.js should still be detected
    await writeFile(
      join(ws, '.kiro', 'settings', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          my_fast: { command: 'node', args: [join(managedDir, 'fast', 'mcp-server.mjs')], disabled: false },
          my_ctx: { command: 'node', args: [join(managedDir, 'context', 'server.js')], disabled: false },
        },
      }),
      'utf8',
    );
    const after = await adapter.detect([ws]);
    expect(after.fast).toEqual({ name: 'fast', status: 'enabled', scope: 'workspace' });
    expect(after.context).toEqual({ name: 'context', status: 'enabled', scope: 'workspace' });
  });
});
