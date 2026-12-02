import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ReadOnlyAgyDartStatusDetector } from '../../src/infrastructure/mcp/ReadOnlyAgyDartStatusDetector';

describe('ReadOnlyAgyDartStatusDetector', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('detects fast and context MCP status from user and workspace mcp.json without modifying files', async () => {
    const kiroHome = mkdtempSync(join(tmpdir(), 'kiro-mcp-home-'));
    const wsDir = mkdtempSync(join(tmpdir(), 'kiro-mcp-ws-'));
    const pluginDir = mkdtempSync(join(tmpdir(), 'kiro-mcp-plugin-'));
    tempDirs.push(kiroHome, wsDir, pluginDir);

    mkdirSync(join(kiroHome, 'settings'), { recursive: true });
    mkdirSync(join(wsDir, '.kiro', 'settings'), { recursive: true });
    mkdirSync(join(pluginDir, 'fast'), { recursive: true });
    mkdirSync(join(pluginDir, 'context'), { recursive: true });
    writeFileSync(join(pluginDir, 'fast', 'mcp-server.mjs'), '// mock');
    writeFileSync(join(pluginDir, 'context', 'server.js'), '// mock');

    writeFileSync(
      join(kiroHome, 'settings', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          fast: { command: 'node', args: ['fast/mcp-server.mjs'], disabled: false },
          context: { command: 'node', args: ['context/server.js'], disabled: true },
        },
      }),
    );

    writeFileSync(
      join(wsDir, '.kiro', 'settings', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          context: { command: 'node', args: ['context/server.js'], disabled: false },
        },
      }),
    );

    const detector = new ReadOnlyAgyDartStatusDetector(kiroHome, pluginDir);
    const status = await detector.detect([wsDir]);

    expect(status.pluginInstalled).toBe(true);
    expect(status.fast.status).toBe('enabled');
    expect(status.fast.scope).toBe('user');
    expect(status.context.status).toBe('enabled');
    expect(status.context.scope).toBe('workspace');
  });
});
