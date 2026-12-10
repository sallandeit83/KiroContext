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

  it('recognizes Kiro lazy-loaded proxy tool_call events with args.tool_id and tool_result serverName without double counting', () => {
    const parser = new MessagesJsonlParser();
    const lines = [
      // Kiro lazy-loaded MCP call: toolName is generic "tool_call", real server/tool is in args.tool_id
      JSON.stringify({
        id: '10',
        timestamp: '2026-12-03T08:40:00.000Z',
        payload: {
          type: 'tool_call',
          toolCallId: 'toolu_fast_1',
          toolName: 'tool_call',
          args: {
            tool_id: 'tool::fast::batch_search',
            arguments: { cwd: 'd:\\Work\\SCM-M2', queries: [] },
          },
          _meta: { kiro: { agentMode: 'vibe', toolOrigin: 'default' } },
        },
      }),
      JSON.stringify({
        id: '11',
        timestamp: '2026-12-03T08:40:01.000Z',
        payload: {
          type: 'tool_result',
          toolCallId: 'toolu_fast_1',
          success: true,
          content: '## Query 1 [text] foo\n... [truncated: showed 500 of 4500 bytes]\n',
          _meta: { kiro: { agentMode: 'vibe', serverName: 'fast', toolOrigin: 'default' } },
          title: '@fast/batch_search',
          actionType: 'mcp_fast_batch_search',
        },
      }),
      // In-flight proxy call (tool_result not written yet) should already count
      JSON.stringify({
        id: '12',
        timestamp: '2026-12-03T08:40:02.000Z',
        payload: {
          type: 'tool_call',
          toolCallId: 'toolu_ctx_1',
          toolName: 'tool_call',
          args: {
            tool_id: 'tool::context::ctx_execute',
            arguments: { language: 'node', code: 'console.log(1)' },
          },
          _meta: { kiro: { agentMode: 'vibe', toolOrigin: 'default' } },
        },
      }),
      // Unrelated lazy-loaded MCP server should be ignored
      JSON.stringify({
        id: '13',
        timestamp: '2026-12-03T08:40:03.000Z',
        payload: {
          type: 'tool_call',
          toolCallId: 'toolu_dbms_1',
          toolName: 'tool_call',
          args: {
            tool_id: 'tool::dbms::batch_query',
            arguments: {},
          },
          _meta: { kiro: { agentMode: 'vibe', toolOrigin: 'default' } },
        },
      }),
      JSON.stringify({
        id: '14',
        timestamp: '2026-12-03T08:40:04.000Z',
        payload: {
          type: 'tool_result',
          toolCallId: 'toolu_dbms_1',
          success: true,
          content: 'ok',
          _meta: { kiro: { agentMode: 'vibe', serverName: 'dbms', toolOrigin: 'default' } },
          actionType: 'mcp_dbms_batch_query',
        },
      }),
      // Fallback: tool_result carries serverName/actionType even if prior tool_call lacked tool_id
      JSON.stringify({
        id: '15',
        timestamp: '2026-12-03T08:40:05.000Z',
        payload: {
          type: 'tool_result',
          toolCallId: 'toolu_fast_orphan',
          success: true,
          content: 'result ok',
          _meta: { kiro: { agentMode: 'vibe', serverName: 'fast', toolOrigin: 'default' } },
          actionType: 'mcp_fast_read_slices',
        },
      }),
    ].join('\n');

    const events = [...parser.feedChunk(lines), ...parser.flush()];
    const firstCall = events.find((e) => e.type === 'tool_call' && e.toolCallId === 'toolu_fast_1');
    expect(firstCall?.type).toBe('tool_call');
    if (firstCall?.type === 'tool_call') {
      expect(firstCall.serverName).toBe('fast');
      expect(firstCall.toolName).toBe('mcp_fast_batch_search');
    }

    const summary = new ToolSavingsAggregator().aggregate(events);
    expect(summary.fastCalls).toBe(2);
    expect(summary.contextCalls).toBe(1);
    expect(summary.totalCalls).toBe(3);
    expect(summary.truncatedCalls).toBe(1);
    expect(summary.savedBytes).toBe(4000);
  });

  it('accumulates per-call ctx_execute rawBytes minus returnedBytes even on large (>8KB) single-line JSON without double-counting later ctx_stats', () => {
    const parser = new MessagesJsonlParser();
    const longOutput = 'x'.repeat(8000);
    const lines = [
      JSON.stringify({
        id: '20',
        timestamp: '2026-12-09T06:40:00.000Z',
        payload: {
          type: 'tool_call',
          toolCallId: 'exec_1',
          toolName: 'tool_call',
          args: { tool_id: 'tool::context::ctx_execute', arguments: { language: 'javascript' } },
        },
      }),
      JSON.stringify({
        id: '21',
        timestamp: '2026-12-09T06:40:01.000Z',
        payload: {
          type: 'tool_result',
          toolCallId: 'exec_1',
          success: true,
          actionType: 'mcp_context_ctx_execute',
          content: JSON.stringify({
            ok: true,
            rawBytes: 14946,
            capturedBytes: 14946,
            captureTruncated: false,
            returnedBytes: 7945,
            output: longOutput,
          }),
        },
      }),
      JSON.stringify({
        id: '22',
        timestamp: '2026-12-09T06:40:02.000Z',
        payload: {
          type: 'tool_call',
          toolCallId: 'exec_2',
          toolName: 'tool_call',
          args: { tool_id: 'tool::context::ctx_execute', arguments: { language: 'javascript' } },
        },
      }),
      JSON.stringify({
        id: '23',
        timestamp: '2026-12-09T06:40:03.000Z',
        payload: {
          type: 'tool_result',
          toolCallId: 'exec_2',
          success: true,
          actionType: 'mcp_context_ctx_execute',
          content: JSON.stringify({
            ok: true,
            rawBytes: 12000,
            returnedBytes: 6000,
            output: 'y'.repeat(6000),
          }),
        },
      }),
    ].join('\n');

    const events = [...parser.feedChunk(lines), ...parser.flush()];
    const aggregator = new ToolSavingsAggregator();
    const summaryBeforeStats = aggregator.aggregate(events);

    // 7001 + 6000 = 13001 bytes saved across two ctx_execute calls
    expect(summaryBeforeStats.contextCalls).toBe(2);
    expect(summaryBeforeStats.truncatedCalls).toBe(2);
    expect(summaryBeforeStats.savedBytes).toBe(13001);
    expect(summaryBeforeStats.estimatedSavedTokens).toBe(Math.round(13001 / 4));

    // If a later ctx_stats reports cumulative keptOutBytes = 15000, take max without double-counting
    const withStats = [
      ...events,
      ...parser.feedChunk(
        JSON.stringify({
          id: '24',
          timestamp: '2026-12-09T06:40:05.000Z',
          payload: {
            type: 'tool_result',
            toolCallId: 'stats_1',
            success: true,
            actionType: 'mcp_context_ctx_stats',
            content: JSON.stringify({
              keptOutBytes: 15000,
              tokensKeptOut: 3750,
            }),
          },
        }),
      ),
      ...parser.flush(),
    ];
    const summaryAfterStats = aggregator.aggregate(withStats);
    expect(summaryAfterStats.savedBytes).toBe(15000);
    expect(summaryAfterStats.estimatedSavedTokens).toBe(3750);
  });

  it('recognizes agy-fast v0.3.5 quick_outline, folded truncation markers, and nested context v1.21.15 ctx_stats stats.keptOutBytes', () => {
    const parser = new MessagesJsonlParser();
    const lines = [
      JSON.stringify({
        id: '30',
        timestamp: '2026-12-10T03:00:00.000Z',
        payload: {
          type: 'tool_call',
          toolCallId: 'fast_qo_1',
          toolName: 'tool_call',
          args: {
            tool_id: 'tool::fast::quick_outline',
            arguments: { cwd: 'd:\\Work\\KiroContext', paths: ['src/extension.ts'], mode: 'skeleton' },
          },
        },
      }),
      JSON.stringify({
        id: '31',
        timestamp: '2026-12-10T03:00:01.000Z',
        payload: {
          type: 'tool_result',
          toolCallId: 'fast_qo_1',
          success: true,
          actionType: 'mcp_fast_quick_outline',
          content:
            '## Skeleton: src/extension.ts\n... [truncated: folded 4200 middle bytes; total 8400 bytes] ...\n',
        },
      }),
      JSON.stringify({
        id: '32',
        timestamp: '2026-12-10T03:00:02.000Z',
        payload: {
          type: 'tool_call',
          toolCallId: 'ctx_stats_v12115',
          toolName: 'tool_call',
          args: { tool_id: 'tool::context::ctx_stats', arguments: {} },
        },
      }),
      JSON.stringify({
        id: '33',
        timestamp: '2026-12-10T03:00:03.000Z',
        payload: {
          type: 'tool_result',
          toolCallId: 'ctx_stats_v12115',
          success: true,
          actionType: 'mcp_context_ctx_stats',
          content: JSON.stringify({
            stats: {
              sessionId: 'sess-1',
              calls: 4,
              totalRawBytes: 60000,
              totalReturnedBytes: 12000,
              keptOutBytes: 48000,
              tokensKeptOut: 12000,
            },
          }),
        },
      }),
    ].join('\n');

    const events = [...parser.feedChunk(lines), ...parser.flush()];
    const summary = new ToolSavingsAggregator().aggregate(events);

    expect(summary.fastCalls).toBe(1);
    expect(summary.contextCalls).toBe(1);
    expect(summary.totalCalls).toBe(2);
    expect(summary.truncatedCalls).toBe(1);
    expect(summary.savedBytes).toBe(4200 + 48000);
    expect(summary.estimatedSavedTokens).toBe(Math.round(4200 / 4) + 12000);
  });
});
