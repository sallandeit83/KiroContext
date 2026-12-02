import { describe, expect, it } from 'vitest';
import type { ParsedSessionEvent } from '../../src/domain/models/SessionSnapshot';
import { ToolSavingsAggregator } from '../../src/infrastructure/mcp/ToolSavingsAggregator';
import { MessagesJsonlParser } from '../../src/infrastructure/kiro/MessagesJsonlParser';

describe('ToolSavingsAggregator', () => {
  it('aggregates fast truncation savings and latest context keptOutBytes without double-counting repeated stats calls', () => {
    const parser = new MessagesJsonlParser();
    const lines = [
      JSON.stringify({
        id: '1',
        timestamp: '2026-12-02T10:00:00.000Z',
        payload: {
          type: 'tool_call',
          toolCallId: 'c1',
          toolName: 'mcp_fast_read_slices',
          args: { lineRanges: ['a.ts:1-50'] },
          _meta: { kiro: { serverName: 'fast', toolOrigin: 'client' } },
        },
      }),
      JSON.stringify({
        id: '2',
        timestamp: '2026-12-02T10:00:01.000Z',
        payload: {
          type: 'tool_result',
          toolCallId: 'c1',
          success: true,
          content: JSON.stringify({
            response: 'snippet...\n... [truncated: showed 1500 of 11500 bytes]\n',
            imageBase64Urls: [],
          }),
        },
      }),
      JSON.stringify({
        id: '3',
        timestamp: '2026-12-02T10:00:02.000Z',
        payload: {
          type: 'tool_call',
          toolCallId: 'c2',
          toolName: 'mcp_context_ctx_stats',
          args: {},
          _meta: { kiro: { serverName: 'context', toolOrigin: 'client' } },
        },
      }),
      JSON.stringify({
        id: '4',
        timestamp: '2026-12-02T10:00:03.000Z',
        payload: {
          type: 'tool_result',
          toolCallId: 'c2',
          success: true,
          content: JSON.stringify({
            response: JSON.stringify({
              calls: 3,
              totalRawBytes: 50000,
              totalReturnedBytes: 10000,
              keptOutBytes: 40000,
              tokensKeptOut: 10000,
              savingsPercent: 80,
            }),
          }),
        },
      }),
      // A later ctx_resume updates cumulative stats; should replace prior cumulative context stats rather than sum twice
      JSON.stringify({
        id: '5',
        timestamp: '2026-12-02T10:00:10.000Z',
        payload: {
          type: 'tool_call',
          toolCallId: 'c3',
          toolName: 'mcp_context_ctx_resume',
          args: {},
          _meta: { kiro: { serverName: 'context', toolOrigin: 'client' } },
        },
      }),
      JSON.stringify({
        id: '6',
        timestamp: '2026-12-02T10:00:11.000Z',
        payload: {
          type: 'tool_result',
          toolCallId: 'c3',
          success: true,
          content: JSON.stringify({
            response: JSON.stringify({
              stats: {
                calls: 5,
                savedBytes: '45.0 KB',
                savingsPercent: '62.5%',
                tokensSaved: 11520,
              },
            }),
          }),
        },
      }),
      // Unrelated MCP call should be ignored
      JSON.stringify({
        id: '7',
        timestamp: '2026-12-02T10:00:12.000Z',
        payload: {
          type: 'tool_call',
          toolCallId: 'c4',
          toolName: 'mcp_erp_skills_get_skill',
          args: {},
          _meta: { kiro: { serverName: 'erp-skills', toolOrigin: 'client' } },
        },
      }),
    ].join('\n');

    const events = [...parser.feedChunk(lines), ...parser.flush()];
    const aggregator = new ToolSavingsAggregator();
    const summary = aggregator.aggregate(events);

    expect(summary.fastCalls).toBe(1);
    expect(summary.contextCalls).toBe(2);
    expect(summary.totalCalls).toBe(3);
    expect(summary.truncatedCalls).toBe(1);
    // fast saved 10,000 bytes + latest context saved 45.0 KB (46,080 bytes) = 56,080 bytes
    expect(summary.savedBytes).toBe(10_000 + Math.round(45.0 * 1024));
    expect(summary.estimatedSavedTokens).toBeGreaterThan(13_000);
  });

  it('returns zeroed summary when no Context-Care MCP calls exist', () => {
    const events: ParsedSessionEvent[] = [
      {
        type: 'tool_call',
        timestampMs: 1000,
        toolCallId: 't1',
        toolName: 'read_file',
        argsChars: 20,
        argsCjkChars: 0,
      },
    ];
    const summary = new ToolSavingsAggregator().aggregate(events);
    expect(summary).toEqual({
      fastCalls: 0,
      contextCalls: 0,
      totalCalls: 0,
      truncatedCalls: 0,
      savedBytes: 0,
      estimatedSavedTokens: 0,
    });
  });
});
