import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getOwn } from '../../domain/jsonGuards';
import type { ExternalFixedPromptStats } from '../../domain/models/ContextComposition';
import { countCjkChars } from '../../domain/services/TokenEstimator';
import { readMcpServers, readTextSafe } from '../fsSafe';

// Kiro v1.6.8 uses deferred MCP tool loading (tool_load): uninvoked enabled servers
// contribute tool catalog stubs (~50 tokens/server average across multi-tool servers).
const ESTIMATED_TOKENS_PER_DEFERRED_MCP_INDEX = 50;

function extractSkillFrontmatter(text: string): string {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (match?.[1]) {
    return match[1].trim();
  }
  return text.slice(0, 280).trim();
}

export class ProjectFixedPromptCollector {
  private readonly kiroHome: string;
  private readonly userAgentsHome: string;

  constructor(kiroHome?: string, userAgentsHome?: string) {
    this.kiroHome = kiroHome?.trim() ? kiroHome.trim() : join(homedir(), '.kiro');
    this.userAgentsHome = userAgentsHome?.trim()
      ? userAgentsHome.trim()
      : join(homedir(), '.agents');
  }

  async collect(workspacePaths: readonly string[]): Promise<ExternalFixedPromptStats> {
    const agentsMdFiles: string[] = [];
    let agentsMdChars = 0;
    let agentsMdCjkChars = 0;

    const steeringFileMap = new Map<string, { name: string; chars: number; cjkChars: number }>();

    const skillMap = new Map<string, { chars: number; cjkChars: number }>();

    // 1. AGENTS.md / CLAUDE.md in workspace roots
    for (const ws of workspacePaths) {
      for (const candidate of ['AGENTS.md', 'CLAUDE.md']) {
        const text = await readTextSafe(join(ws, candidate));
        if (text && text.trim()) {
          agentsMdFiles.push(candidate);
          agentsMdChars += text.length;
          agentsMdCjkChars += countCjkChars(text);
        }
      }
    }

    // 2. Steering markdown files (workspace + global)
    const steeringDirs = [
      join(this.kiroHome, 'steering'),
      ...workspacePaths.map((ws) => join(ws, '.kiro', 'steering')),
    ];
    for (const dir of steeringDirs) {
      await this.scanMarkdownDir(dir, (fileName, text) => {
        steeringFileMap.set(fileName.toLowerCase(), {
          name: fileName,
          chars: text.length,
          cjkChars: countCjkChars(text),
        });
      });
    }

    const steeringFileDetails = [...steeringFileMap.values()];
    const steeringFiles = steeringFileDetails.map((f) => f.name);
    const steeringChars = steeringFileDetails.reduce((sum, f) => sum + f.chars, 0);
    const steeringCjkChars = steeringFileDetails.reduce((sum, f) => sum + f.cjkChars, 0);

    // 3. Skills catalog metadata (global + workspace .kiro/skills & .agents/skills)
    const skillRoots = [
      join(this.kiroHome, 'skills'),
      join(this.userAgentsHome, 'skills'),
      ...workspacePaths.flatMap((ws) => [join(ws, '.kiro', 'skills'), join(ws, '.agents', 'skills')]),
    ];
    for (const root of skillRoots) {
      await this.scanSkillsRoot(root, skillMap);
    }

    let skillChars = 0;
    let skillCjkChars = 0;
    for (const stats of skillMap.values()) {
      skillChars += stats.chars;
      skillCjkChars += stats.cjkChars;
    }

    // 4. Enabled MCP servers (user + workspace merged; workspace overrides user)
    let mergedMcp = await readMcpServers(join(this.kiroHome, 'settings', 'mcp.json'));
    for (const ws of workspacePaths) {
      mergedMcp = { ...mergedMcp, ...(await readMcpServers(join(ws, '.kiro', 'settings', 'mcp.json'))) };
    }

    const mcpServerNames = Object.entries(mergedMcp)
      .filter(([, entry]) => getOwn(entry, 'disabled') !== true)
      .map(([name]) => name)
      .sort();

    return {
      agentsMdFiles: [...new Set(agentsMdFiles)],
      agentsMdChars,
      agentsMdCjkChars,
      steeringFiles: [...new Set(steeringFiles)],
      steeringChars,
      steeringCjkChars,
      steeringFileDetails,
      skillNames: [...skillMap.keys()].sort(),
      skillChars,
      skillCjkChars,
      mcpServerNames,
      mcpEstimatedTokens: mcpServerNames.length * ESTIMATED_TOKENS_PER_DEFERRED_MCP_INDEX,
    };
  }

  private async scanMarkdownDir(
    dir: string,
    onFile: (fileName: string, content: string) => void,
  ): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.name.toLowerCase().endsWith('.md')) {
        continue;
      }
      const content = await readTextSafe(join(dir, entry.name));
      if (content && content.trim()) {
        onFile(entry.name, content);
      }
    }
  }

  private async scanSkillsRoot(
    root: string,
    out: Map<string, { chars: number; cjkChars: number }>,
  ): Promise<void> {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const skillDir = join(root, entry.name);
      const text =
        (await readTextSafe(join(skillDir, 'SKILL.md'))) ??
        (await readTextSafe(join(skillDir, 'skill.md')));
      if (!text || !text.trim()) {
        continue;
      }
      const meta = extractSkillFrontmatter(text);
      if (meta) {
        out.set(entry.name, { chars: meta.length, cjkChars: countCjkChars(meta) });
      }
    }
  }
}
