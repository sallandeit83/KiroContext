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
});
