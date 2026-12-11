import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MessagesJsonlParser } from '../../src/infrastructure/kiro/MessagesJsonlParser';

describe('MessagesJsonlParser', () => {
  it('parses realistic Kiro messages.jsonl fixture including file edits and metadata', () => {
    const fixture = readFileSync(
      resolve(process.cwd(), 'tests/fixtures/sample-session.jsonl'),
      'utf8',
    );
    const parser = new MessagesJsonlParser();
    const events = parser.feedChunk(fixture);

    expect(parser.corruptLineCount).toBe(0);
    expect(events).toHaveLength(14);

    const editPaths = events
      .filter((e) => e.type === 'tool_call' && e.editedFilePath)
      .map((e) => (e.type === 'tool_call' ? e.editedFilePath : ''));
    expect(editPaths).toEqual([
      'src/order/OrderService.ts',
      'tests/order/OrderService.test.ts',
      'src/order/LegacyOrder.ts',
    ]);

    const creditEvt = events.find((e) => e.type === 'credit_split');
    expect(creditEvt).toMatchObject({ type: 'credit_split', main: 1.42 });

    const usageEvt = events.find((e) => e.type === 'context_usage');
    expect(usageEvt).toMatchObject({ type: 'context_usage', usagePercentage: 12.5 });
  });

  it('buffers partial trailing lines across chunks and skips corrupt JSON lines without throwing', () => {
    const line1 = JSON.stringify({
      id: '1',
      timestamp: '2026-12-01T10:00:00.000Z',
      payload: { type: 'user', content: 'hello world', documents: [] },
    });
    const corrupt = '{"id":"2", broken json';
    const line3 = JSON.stringify({
      id: '3',
      timestamp: '2026-12-01T10:00:05.000Z',
      payload: { type: 'assistant', operationType: 'Say', content: 'done' },
    });

    const parser = new MessagesJsonlParser();
    const splitAt = Math.floor(line1.length / 2);

    const chunk1Events = parser.feedChunk(line1.slice(0, splitAt));
    expect(chunk1Events).toHaveLength(0);

    const chunk2Events = parser.feedChunk(`${line1.slice(splitAt)}\n${corrupt}\n${line3.slice(0, 15)}`);
    expect(chunk2Events).toHaveLength(1);
    expect(chunk2Events[0]?.type).toBe('user');
    expect(parser.corruptLineCount).toBe(1);

    const chunk3Events = parser.feedChunk(`${line3.slice(15)}\n`);
    expect(chunk3Events).toHaveLength(1);
    expect(chunk3Events[0]).toMatchObject({ type: 'assistant', operationType: 'Say', content: 'done' });
  });

  it('parses URI-string steering_inclusion documents including URL-encoded Chinese filenames', () => {
    const line = JSON.stringify({
      id: 'si-1',
      timestamp: '2026-12-02T06:00:00.000Z',
      payload: {
        type: 'steering_inclusion',
        documents: [
          'file:///d%3A/Work/SCM-M2/AGENTS.md',
          'file:///d%3A/Work/SCM-M2/.kiro/steering/language.md',
          'file:///d%3A/Work/SCM-M2/.kiro/steering/S3%E9%A1%B9%E7%9B%AE%E8%A7%84%E5%88%99.md',
        ],
      },
    });

    const parser = new MessagesJsonlParser();
    const events = [...parser.feedChunk(line), ...parser.flush()];
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('steering_inclusion');
    if (events[0]?.type === 'steering_inclusion') {
      expect(events[0].docs.map((d) => d.displayName)).toEqual([
        'AGENTS.md',
        'language.md',
        'S3项目规则.md',
      ]);
      expect(events[0].docs.every((d) => d.chars === 0)).toBe(true);
    }
  });

  it('parses cache miss attribution signals: reasoningModelId, user/tool images, tombstone compaction, agent_note, and ContextualHookInvoked', () => {
    const lines = [
      JSON.stringify({
        id: 'u-img',
        timestamp: '2026-12-02T07:00:00.000Z',
        payload: { type: 'user', content: 'look at screenshot', images: [{ url: 'data:image/png;base64,abc' }] },
      }),
      JSON.stringify({
        id: 'a-model',
        timestamp: '2026-12-02T07:00:05.000Z',
        payload: { type: 'assistant', operationType: 'Reasoning', content: 'thinking', reasoningModelId: 'qdev::claude-sonnet-5.5' },
      }),
      JSON.stringify({
        id: 'tr-img',
        timestamp: '2026-12-02T07:00:08.000Z',
        payload: {
          type: 'tool_result',
          toolCallId: 'tc-1',
          content: JSON.stringify({ response: 'screenshot ok', imageBase64Urls: ['data:image/png;base64,xyz'] }),
          success: true,
        },
      }),
      JSON.stringify({
        id: 'tomb-1',
        timestamp: '2026-12-02T07:00:10.000Z',
        payload: {
          type: 'tombstone',
          kind: 'summarization',
          metadata: { truncatedMessageCount: 42 },
        },
      }),
      JSON.stringify({
        id: 'note-model',
        timestamp: '2026-12-02T07:00:12.000Z',
        payload: {
          type: 'agent_note',
          content: '<session_context>\nThe current model is Claude Opus 5.5.\n</session_context>',
        },
      }),
      JSON.stringify({
        id: 'note-revert',
        timestamp: '2026-12-02T07:00:14.000Z',
        payload: {
          type: 'agent_note',
          content: 'The user reverted 1 file change I made earlier.',
        },
      }),
      JSON.stringify({
        id: 'hook-1',
        timestamp: '2026-12-02T07:00:16.000Z',
        payload: {
          type: 'ContextualHookInvoked',
          name: '方案生成置信度提醒',
        },
      }),
    ].join('\n');

    const parser = new MessagesJsonlParser();
    const events = [...parser.feedChunk(lines), ...parser.flush()];

    expect(events[0]).toMatchObject({ type: 'user', hasImages: true });
    expect(events[1]).toMatchObject({ type: 'assistant', reasoningModelId: 'claude-sonnet-5.5' });
    expect(events[2]).toMatchObject({ type: 'tool_result', hasImages: true });
    expect(events[3]).toMatchObject({ type: 'compaction', kind: 'summarization', truncatedMessageCount: 42 });
    expect(events[4]).toMatchObject({ type: 'agent_note', modelName: 'Claude Opus 5.5', isSystemInjection: false });
    expect(events[5]).toMatchObject({ type: 'agent_note', isSystemInjection: true });
    expect(events[6]).toMatchObject({ type: 'hook_invoked', hookName: '方案生成置信度提醒' });
  });

  it('parses turn_start, turn_end, and session_event lifecycle events', () => {
    const lines = [
      JSON.stringify({
        id: 'ts-1',
        timestamp: '2026-12-03T05:56:10.225Z',
        payload: { type: 'turn_start', executionId: 'exec-1', turnId: 'turn-1' },
      }),
      JSON.stringify({
        id: 'se-1',
        timestamp: '2026-12-03T06:00:27.803Z',
        payload: { type: 'session_event', category: 'session_pause' },
      }),
      JSON.stringify({
        id: 'te-1',
        timestamp: '2026-12-03T06:00:27.755Z',
        payload: { type: 'turn_end', stopReason: 'end_turn', executionId: 'exec-1' },
      }),
    ].join('\n');

    const parser = new MessagesJsonlParser();
    const events = [...parser.feedChunk(lines), ...parser.flush()];

    expect(events[0]).toMatchObject({ type: 'turn_start' });
    expect(events[1]).toMatchObject({ type: 'session_event', category: 'session_pause' });
    expect(events[2]).toMatchObject({ type: 'turn_end', stopReason: 'end_turn' });
  });

  it('extracts editedFilePaths from fast apply_edits (both direct and proxy calls) while ignoring dryRun', () => {
    const lines = [
      JSON.stringify({
        id: 'ae-proxy',
        timestamp: '2026-12-04T06:00:00.000Z',
        payload: {
          type: 'tool_call',
          toolCallId: 'tc-ae-1',
          toolName: 'tool_call',
          args: {
            tool_id: 'tool::fast::apply_edits',
            arguments: {
              cwd: 'd:\\Work\\KiroContext',
              edits: [
                { path: 'src/a.ts', hunks: [{ target: 'a', replacement: 'b' }] },
                { path: 'src\\b.ts', create: 'export const x = 1;' },
              ],
            },
          },
        },
      }),
      JSON.stringify({
        id: 'ae-direct-dryrun',
        timestamp: '2026-12-04T06:00:05.000Z',
        payload: {
          type: 'tool_call',
          toolCallId: 'tc-ae-2',
          toolName: 'mcp_fast_apply_edits',
          args: {
            dryRun: true,
            edits: [{ path: 'src/should-not-count.ts', hunks: [{ target: 'x', replacement: 'y' }] }],
          },
        },
      }),
    ].join('\n');

    const parser = new MessagesJsonlParser();
    const events = [...parser.feedChunk(lines), ...parser.flush()];

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: 'tool_call',
      toolName: 'mcp_fast_apply_edits',
      editedFilePaths: ['src/a.ts', 'src\\b.ts'],
    });
    expect(events[1]).toMatchObject({
      type: 'tool_call',
      toolName: 'mcp_fast_apply_edits',
    });
    if (events[1]?.type === 'tool_call') {
      expect(events[1].editedFilePaths).toBeUndefined();
    }
  });

  it('parses effortLevel from session_metadata and assistant payload when present', () => {
    const lines = [
      JSON.stringify({
        id: 'eff-1',
        timestamp: '2026-12-10T08:48:10.000Z',
        payload: {
          type: 'session_metadata',
          key: 'effortLevel',
          value: 'Medium',
        },
      }),
      JSON.stringify({
        id: 'eff-2',
        timestamp: '2026-12-10T08:48:20.000Z',
        payload: {
          type: 'assistant',
          operationType: 'Say',
          content: 'OK',
          effortLevel: 'low',
        },
      }),
    ].join('\n');

    const parser = new MessagesJsonlParser();
    const events = [...parser.feedChunk(lines), ...parser.flush()];

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: 'effort_level_change',
      effortLevel: 'medium',
    });
    expect(events[1]).toMatchObject({
      type: 'assistant',
      operationType: 'Say',
      effortLevel: 'low',
    });
  });

  it('parses displayError metadata, pending_interaction/interaction_resolved, executionId, and session_event status', () => {
    const lines = [
      JSON.stringify({
        id: 'ts-err',
        timestamp: '2026-12-10T03:57:00.000Z',
        payload: { type: 'turn_start', executionId: 'exec-err-1', turnId: 'exec-err-1' },
      }),
      JSON.stringify({
        id: 'pi-1',
        timestamp: '2026-12-10T03:57:10.000Z',
        payload: {
          type: 'pending_interaction',
          interactionType: 'tool_approval',
          toolCallId: 'tc-approve-1',
        },
      }),
      JSON.stringify({
        id: 'ir-1',
        timestamp: '2026-12-10T03:57:15.000Z',
        payload: {
          type: 'interaction_resolved',
          toolCallId: 'tc-approve-1',
        },
      }),
      JSON.stringify({
        id: 'de-1',
        timestamp: '2026-12-10T03:57:44.764Z',
        payload: {
          type: 'session_metadata',
          key: 'displayError',
          executionId: 'exec-err-1',
          value: {
            message: 'Claude Opus 5.5 is experiencing high traffic. Try again, or select another model.',
            errorType: 'ModelThrottleError',
            retryErrorType: 'THROTTLING',
          },
        },
      }),
      JSON.stringify({
        id: 'se-fail',
        timestamp: '2026-12-10T03:57:44.772Z',
        payload: {
          type: 'session_event',
          category: 'session_pause',
          context: {
            executionId: 'exec-err-1',
            turnId: 'exec-err-1',
            status: 'failed',
          },
        },
      }),
      JSON.stringify({
        id: 'te-fail',
        timestamp: '2026-12-10T03:57:44.764Z',
        payload: {
          type: 'turn_end',
          stopReason: 'error',
          executionId: 'exec-err-1',
          turnId: 'exec-err-1',
          boundarySource: 'observed',
        },
      }),
    ].join('\n');

    const parser = new MessagesJsonlParser();
    const events = [...parser.feedChunk(lines), ...parser.flush()];

    expect(events).toHaveLength(6);
    expect(events[0]).toMatchObject({ type: 'turn_start', executionId: 'exec-err-1' });
    expect(events[1]).toMatchObject({
      type: 'pending_interaction',
      interactionType: 'tool_approval',
      toolCallId: 'tc-approve-1',
    });
    expect(events[2]).toMatchObject({
      type: 'interaction_resolved',
      toolCallId: 'tc-approve-1',
    });
    expect(events[3]).toMatchObject({
      type: 'display_error',
      executionId: 'exec-err-1',
      errorType: 'ModelThrottleError',
      retryErrorType: 'THROTTLING',
      message: 'Claude Opus 5.5 is experiencing high traffic. Try again, or select another model.',
    });
    expect(events[4]).toMatchObject({
      type: 'session_event',
      category: 'session_pause',
      executionId: 'exec-err-1',
      status: 'failed',
    });
    expect(events[5]).toMatchObject({
      type: 'turn_end',
      stopReason: 'error',
      executionId: 'exec-err-1',
    });
  });
});
