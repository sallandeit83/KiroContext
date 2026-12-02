import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProjectFixedPromptCollector } from '../../src/infrastructure/kiro/ProjectFixedPromptCollector';

describe('ProjectFixedPromptCollector', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('collects AGENTS.md, steering, skills frontmatter, and enabled MCP servers from workspace and user Kiro dirs', async () => {
    const kiroHome = mkdtempSync(join(tmpdir(), 'kiro-fixed-home-'));
    const wsDir = mkdtempSync(join(tmpdir(), 'kiro-fixed-ws-'));
    tempDirs.push(kiroHome, wsDir);

    writeFileSync(join(wsDir, 'AGENTS.md'), '# Project Rules\nFollow TDD.');
    mkdirSync(join(wsDir, '.kiro', 'steering'), { recursive: true });
    writeFileSync(join(wsDir, '.kiro', 'steering', 'lang.md'), 'Always reply in Chinese.');
    mkdirSync(join(wsDir, '.kiro', 'skills', 'code-review'), { recursive: true });
    writeFileSync(
      join(wsDir, '.kiro', 'skills', 'code-review', 'SKILL.md'),
      '---\nname: code-review\ndescription: Review code quality carefully\n---\n# Full body here',
    );
    mkdirSync(join(wsDir, '.kiro', 'settings'), { recursive: true });
    writeFileSync(
      join(wsDir, '.kiro', 'settings', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          fast: { command: 'node', args: ['fast.mjs'], disabled: false },
          disabledOne: { command: 'node', args: ['x.js'], disabled: true },
        },
      }),
    );

    const collector = new ProjectFixedPromptCollector(kiroHome, join(kiroHome, 'agents'));
    const snapshot = await collector.collect([wsDir]);

    expect(snapshot.agentsMdFiles).toEqual(['AGENTS.md']);
    expect(snapshot.agentsMdChars).toBeGreaterThan(10);
    expect(snapshot.steeringFiles).toEqual(['lang.md']);
    expect(snapshot.steeringChars).toBeGreaterThan(10);
    expect(snapshot.steeringFileDetails).toEqual([
      expect.objectContaining({ name: 'lang.md', chars: 'Always reply in Chinese.'.length }),
    ]);
    expect(snapshot.skillNames).toEqual(['code-review']);
    expect(snapshot.skillChars).toBeGreaterThan(10);
    expect(snapshot.mcpServerNames).toEqual(['fast']);
    expect(snapshot.mcpEstimatedTokens).toBe(15);
  });
});
