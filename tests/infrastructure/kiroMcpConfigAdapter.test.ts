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
    expect(merged.mcpServers.context.command).toBe('node');
    expect(merged.mcpServers.context.args[0]).toContain('server.js');
    expect(merged.mcpServers.context.disabled).toBe(false);

    // Verify standalone steering created and AGENTS.md + other steering untouched
    const steeringContent = await readFile(result.steeringPath!, 'utf8');
    expect(steeringContent).toContain('batch_search');
    expect(steeringContent).toContain('ctx_execute');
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
});
