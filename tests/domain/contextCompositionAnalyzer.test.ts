import { describe, expect, it } from 'vitest';
import { ContextCompositionAnalyzer } from '../../src/domain/services/ContextCompositionAnalyzer';
import type { ParsedSessionEvent } from '../../src/domain/models/SessionSnapshot';

describe('ContextCompositionAnalyzer', () => {
  it('analyzes only used context across 7 categories including projectPrompts (AGENTS.md, steering, skills, MCP) summing to 100%', () => {
    const events: ParsedSessionEvent[] = [
      {
        type: 'session_start',
        timestampMs: 1000,
        contentChars: 400,
        steeringDocs: [
          { id: 'file:///d%3A/Work/App/AGENTS.md', displayName: 'AGENTS.md', chars: 800 },
          { id: 'file:///d%3A/Work/App/.kiro/steering/rules.md', displayName: 'rules', chars: 400 },
        ],
      },
      {
        type: 'steering_inclusion',
        timestampMs: 1500,
        docs: [
          { id: 'file:///d%3A/Work/App/AGENTS.md', displayName: 'AGENTS.md', chars: 800 },
          { id: 'file:///d%3A/Work/App/.kiro/steering/extra.md', displayName: 'extra', chars: 200 },
        ],
      },
      { type: 'user', timestampMs: 2000, content: 'a'.repeat(100), chars: 100, cjkChars: 0 },
      {
        type: 'assistant',
        timestampMs: 3000,
        operationType: 'Reasoning',
        content: 'r'.repeat(200),
        chars: 200,
        cjkChars: 0,
      },
      {
        type: 'tool_call',
        timestampMs: 4000,
        toolCallId: 'tc-read',
        toolName: 'read_file',
        argsChars: 50,
        argsCjkChars: 0,
      },
      {
        type: 'tool_result',
        timestampMs: 4100,
        toolCallId: 'tc-read',
        chars: 2000,
        cjkChars: 0,
        success: true,
      },
      {
        type: 'tool_call',
        timestampMs: 5000,
        toolCallId: 'tc-shell',
        toolName: 'execute_pwsh',
        argsChars: 50,
        argsCjkChars: 0,
      },
      {
        type: 'tool_result',
        timestampMs: 5100,
        toolCallId: 'tc-shell',
        chars: 400,
        cjkChars: 0,
        success: true,
      },
      {
        type: 'assistant',
        timestampMs: 6000,
        operationType: 'Say',
        content: 's'.repeat(150),
        chars: 150,
        cjkChars: 0,
      },
    ];

    const analyzer = new ContextCompositionAnalyzer();
    const result = analyzer.analyze(events, {
      anchoredTotalTokens: 2000,
      externalFixedPrompts: {
        agentsMdFiles: [],
        agentsMdChars: 0,
        agentsMdCjkChars: 0,
        steeringFiles: [],
        steeringChars: 0,
        steeringCjkChars: 0,
        skillNames: ['solid', 'with-kiro'],
        skillChars: 400,
        skillCjkChars: 0,
        mcpServerNames: ['fast', 'context'],
        mcpEstimatedTokens: 300,
      },
    });

    expect(result.categories).toHaveLength(7);
    const byKey = Object.fromEntries(result.categories.map((c) => [c.key, c]));
    expect(byKey.projectPrompts?.label).toBe('项目固定提示词');
    expect(byKey.projectPrompts?.estimatedTokens).toBeGreaterThan(0);
    expect(result.fixedPromptBreakdown.agentsMd.files).toContain('AGENTS.md');
    expect(result.fixedPromptBreakdown.steering.files).toEqual(['rules', 'extra']);
    expect(result.fixedPromptBreakdown.skills.names).toEqual(['solid', 'with-kiro']);
    expect(result.fixedPromptBreakdown.mcp.serverNames).toEqual(['fast', 'context']);
    expect(result.fixedPromptBreakdown.mcp.estimatedTokens).toBe(300);

    // 7 categories must represent 100% of USED context (no unused slice)
    const pctSum = result.categories.reduce((acc, c) => acc + c.percentage, 0);
    expect(pctSum).toBeCloseTo(100, 0);
  });

  it('handles empty event list safely with zeroed 7 categories', () => {
    const analyzer = new ContextCompositionAnalyzer();
    const result = analyzer.analyze([]);

    expect(result.conversationChars).toBe(0);
    expect(result.prefixChars).toBe(0);
    expect(result.highestCategory).toBeNull();
    expect(result.categories).toHaveLength(7);
  });

  it('returns zeroed composition for an empty new session even when externalFixedPrompts are provided', () => {
    const analyzer = new ContextCompositionAnalyzer();
    const result = analyzer.analyze([], {
      externalFixedPrompts: {
        agentsMdFiles: ['AGENTS.md'],
        agentsMdChars: 8000,
        agentsMdCjkChars: 2000,
        steeringFiles: ['rules.md'],
        steeringChars: 12000,
        steeringCjkChars: 3000,
        skillNames: ['solid', 'ppt-master'],
        skillChars: 4000,
        skillCjkChars: 1000,
        mcpServerNames: ['fast', 'context'],
        mcpEstimatedTokens: 300,
      },
    });

    expect(result.totalEstimatedTokens).toBe(0);
    expect(result.prefixEstimatedTokens).toBe(0);
    expect(result.conversationEstimatedTokens).toBe(0);
    expect(result.highestCategory).toBeNull();
    expect(result.categories).toHaveLength(7);
    for (const cat of result.categories) {
      expect(cat.estimatedTokens).toBe(0);
      expect(cat.percentage).toBe(0);
    }
    expect(result.fixedPromptBreakdown.agentsMd.estimatedTokens).toBe(0);
    expect(result.fixedPromptBreakdown.steering.estimatedTokens).toBe(0);
    expect(result.fixedPromptBreakdown.skills.estimatedTokens).toBe(0);
    expect(result.fixedPromptBreakdown.mcp.estimatedTokens).toBe(0);
  });

  it('merges opening URI-only steering_inclusion docs with later conditional steering docs and uses deferred MCP weighting', () => {
    const events: ParsedSessionEvent[] = [
      // Opening always-included steering (URI strings -> chars: 0)
      {
        type: 'steering_inclusion',
        timestampMs: 1000,
        docs: [
          { id: 'file:///d%3A/Work/App/AGENTS.md', displayName: 'AGENTS.md', chars: 0 },
          { id: 'file:///d%3A/Work/App/.kiro/steering/language.md', displayName: 'language.md', chars: 0 },
          { id: 'file:///d%3A/Work/App/.kiro/steering/no-shell.md', displayName: 'no-shell.md', chars: 0 },
        ],
      },
      // Mid-session conditional steering (object with content)
      {
        type: 'steering_inclusion',
        timestampMs: 2000,
        docs: [
          { id: 'file:///d%3A/Work/App/.kiro/steering/wms-guide.md', displayName: 'wms-guide', chars: 800 },
        ],
      },
      // One actually invoked MCP server out of 34 configured (Kiro v1.6.8 uses toolOrigin: 'default')
      {
        type: 'tool_call',
        timestampMs: 2500,
        toolCallId: 'tc-mcp-1',
        toolName: 'mcp_fast_read_slices',
        argsChars: 40,
        argsCjkChars: 0,
        toolOrigin: 'default',
        serverName: 'fast',
      },
    ];

    const analyzer = new ContextCompositionAnalyzer();
    const result = analyzer.analyze(events, {
      externalFixedPrompts: {
        agentsMdFiles: ['AGENTS.md'],
        agentsMdChars: 1200,
        agentsMdCjkChars: 0,
        steeringFiles: ['language.md', 'no-shell.md', 'unused-manual.md'],
        steeringChars: 1500,
        steeringCjkChars: 0,
        steeringFileDetails: [
          { name: 'language.md', chars: 400, cjkChars: 0 },
          { name: 'no-shell.md', chars: 600, cjkChars: 0 },
          { name: 'unused-manual.md', chars: 500, cjkChars: 0 },
        ],
        skillNames: [],
        skillChars: 0,
        skillCjkChars: 0,
        mcpServerNames: Array.from({ length: 34 }, (_, i) => (i === 0 ? 'fast' : `srv-${i}`)),
        mcpEstimatedTokens: 34 * 15,
      },
    });

    // AGENTS.md hydrated from disk
    expect(result.fixedPromptBreakdown.agentsMd.files).toEqual(['AGENTS.md']);
    expect(result.fixedPromptBreakdown.agentsMd.chars).toBe(1200);
    // Steering includes opening 2 (hydrated from disk) + 1 conditional (800 chars), excluding unused-manual.md
    expect(result.fixedPromptBreakdown.steering.files).toHaveLength(3);
    expect(result.fixedPromptBreakdown.steering.files).toContain('language.md');
    expect(result.fixedPromptBreakdown.steering.files).toContain('no-shell.md');
    expect(result.fixedPromptBreakdown.steering.files).toContain('wms-guide');
    expect(result.fixedPromptBreakdown.steering.chars).toBe(400 + 600 + 800);
    // MCP reflects deferred loading: 34 enabled index + 1 actively loaded server (~15*34 + 150 = 660, far below 5100)
    expect(result.fixedPromptBreakdown.mcp.enabledServerCount).toBe(34);
    expect(result.fixedPromptBreakdown.mcp.loadedServerCount).toBe(1);
    expect(result.fixedPromptBreakdown.mcp.estimatedTokens).toBe(34 * 15 + 150);
  });

  it('infers Kiro built-in system prompts and tool definitions from firstStepContextTokens without inflating conversation share', () => {
    const events: ParsedSessionEvent[] = [
      { type: 'user', timestampMs: 1000, content: 'hello', chars: 5, cjkChars: 0 },
      { type: 'context_usage', timestampMs: 2000, usagePercentage: 2.7 },
      { type: 'assistant', timestampMs: 3000, operationType: 'Say', content: 'x'.repeat(4000), chars: 4000, cjkChars: 0 },
      { type: 'context_usage', timestampMs: 4000, usagePercentage: 3.0 },
    ];

    const analyzer = new ContextCompositionAnalyzer();
    const result = analyzer.analyze(events, {
      anchoredTotalTokens: 30_000,
      firstStepContextTokens: 27_000,
      externalFixedPrompts: {
        agentsMdFiles: ['AGENTS.md'],
        agentsMdChars: 4000,
        agentsMdCjkChars: 0,
        steeringFiles: [],
        steeringChars: 0,
        steeringCjkChars: 0,
        skillNames: [],
        skillChars: 0,
        skillCjkChars: 0,
        mcpServerNames: ['fast'],
        mcpEstimatedTokens: 50,
      },
    });

    // Visible fixed = 1000 + 50 = 1050; first step = 27000 => built-in inferred ~25949, clamped to 85% max fixed (25500)
    expect(result.fixedPromptBreakdown.kiroBuiltIn?.estimatedTokens).toBeGreaterThan(20_000);
    expect(result.prefixEstimatedTokens).toBeGreaterThan(20_000);
    expect(result.conversationEstimatedTokens).toBeLessThan(6_000);
  });
});
