import { describe, expect, it } from 'vitest';
import { HandoffPromptBuilder } from '../../src/domain/services/HandoffPromptBuilder';
import type { ParsedSessionEvent, SessionSummary } from '../../src/domain/models/SessionSnapshot';

const SAMPLE_SESSION: SessionSummary = {
  id: 'sess_9696a7bd-d259-4876-b77d-cc8c021e4eda',
  workspaceHash: '1f0b74e92165958a',
  title: '订单模块重构与单测补齐',
  modelId: 'claude-opus-5.5',
  modelDisplay: 'Claude Opus 5.5',
  workspacePaths: ['d:\\Work\\KiroContext'],
  status: 'active',
  createdAt: '2026-12-01T10:00:00.000Z',
  lastModifiedAt: '2026-12-01T10:30:00.000Z',
  sessionDir: 'd:/tmp/sess',
};

describe('HandoffPromptBuilder', () => {
  it('builds a concise Warm handoff instruction (~350-500 chars) constraining output <=1500 chars and honoring optional outputPath', () => {
    const builder = new HandoffPromptBuilder();

    const directDraft = builder.buildWarm({ session: SAMPLE_SESSION });
    expect(directDraft.mode).toBe('warm');
    expect(directDraft.prompt.length).toBeGreaterThanOrEqual(220);
    expect(directDraft.prompt.length).toBeLessThanOrEqual(520);
    expect(directDraft.prompt).toContain('1,500');
    expect(directDraft.prompt).toContain('禁止');
    expect(directDraft.prompt).toContain('直接输出');

    const fileDraft = builder.buildWarm({
      session: SAMPLE_SESSION,
      outputPath: 'doc/handoff.md',
    });
    expect(fileDraft.prompt).toContain('doc/handoff.md');
    expect(fileDraft.prompt.length).toBeLessThanOrEqual(520);
  });

  it('builds a Cold local-assembled prompt strictly within maxChars, excluding Reasoning and keeping only last 5 user inputs and latest Say', () => {
    const events: ParsedSessionEvent[] = [
      { type: 'user', timestampMs: 1, content: '用户输入 1（较早应被挤出）', chars: 15, cjkChars: 13 },
      { type: 'user', timestampMs: 2, content: '用户输入 2：初始化项目', chars: 12, cjkChars: 11 },
      { type: 'user', timestampMs: 3, content: '用户输入 3：实现解析器', chars: 12, cjkChars: 11 },
      { type: 'user', timestampMs: 4, content: '用户输入 4：补齐单测', chars: 11, cjkChars: 10 },
      { type: 'user', timestampMs: 5, content: `用户输入 5：${'长文本描述'.repeat(60)}`, chars: 307, cjkChars: 306 },
      { type: 'user', timestampMs: 6, content: '用户输入 6：准备收尾发布', chars: 13, cjkChars: 12 },
      {
        type: 'assistant',
        timestampMs: 7,
        operationType: 'Reasoning',
        content: 'SECRET_REASONING_CHAIN_MUST_NEVER_APPEAR_IN_HANDOFF',
        chars: 51,
        cjkChars: 0,
      },
      {
        type: 'assistant',
        timestampMs: 8,
        operationType: 'Say',
        content: `最终结论：核心切片已完成，测试全绿。${'补充细节说明。'.repeat(200)}`,
        chars: 1418,
        cjkChars: 1418,
      },
    ];

    const builder = new HandoffPromptBuilder();
    const draft = builder.buildCold({
      session: SAMPLE_SESSION,
      events,
      modifiedFiles: [
        'src/domain/CacheEstimator.ts',
        'src/infrastructure/MessagesJsonlParser.ts',
      ],
      maxChars: 2500,
    });

    expect(draft.mode).toBe('cold');
    expect(draft.prompt.length).toBeLessThanOrEqual(2500);
    expect(draft.prompt).toContain('## 上下文接续包\n');
    expect(draft.prompt).not.toContain('（纯本地零积分生成）');
    expect(draft.prompt).toContain('### 末次助手结论\n');
    expect(draft.prompt).not.toContain('末次助手结论（Say）');
    expect(draft.prompt).toContain(SAMPLE_SESSION.id);
    expect(draft.prompt).toContain('src/domain/CacheEstimator.ts');
    expect(draft.prompt).not.toContain('用户输入 1');
    expect(draft.prompt).toContain('用户输入 2');
    expect(draft.prompt).toContain('用户输入 6');
    expect(draft.prompt).toContain('最终结论：核心切片已完成');
    expect(draft.prompt).not.toContain('SECRET_REASONING_CHAIN_MUST_NEVER_APPEAR_IN_HANDOFF');
    expect(draft.stats.recentUserCount).toBe(5);
    expect(draft.stats.modifiedFileCount).toBe(2);
  });

  it('strictly enforces lower configured maxChars budget (e.g. 1500 chars)', () => {
    const events: ParsedSessionEvent[] = [
      { type: 'user', timestampMs: 1, content: 'A'.repeat(400), chars: 400, cjkChars: 0 },
      { type: 'assistant', timestampMs: 2, operationType: 'Say', content: 'B'.repeat(3000), chars: 3000, cjkChars: 0 },
    ];
    const manyFiles = Array.from({ length: 40 }, (_, i) => `src/module/feature-${i}/ServiceFile${i}.ts`);

    const builder = new HandoffPromptBuilder();
    const draft = builder.buildCold({
      session: SAMPLE_SESSION,
      events,
      modifiedFiles: manyFiles,
      maxChars: 1500,
    });

    expect(draft.prompt.length).toBeLessThanOrEqual(1500);
  });

  it('filters out agent-generated temporary scripts (ps1, mjs, sql, etc.) and temp files from modifiedFiles', () => {
    const events: ParsedSessionEvent[] = [
      { type: 'user', timestampMs: 1, content: '修复订单状态同步', chars: 8, cjkChars: 8 },
      { type: 'assistant', timestampMs: 2, operationType: 'Say', content: '已完成核心修复。', chars: 8, cjkChars: 8 },
    ];

    const builder = new HandoffPromptBuilder();
    const draft = builder.buildCold({
      session: SAMPLE_SESSION,
      events,
      modifiedFiles: [
        'src/domain/OrderService.ts',
        'src/infrastructure/OrderRepo.cs',
        'scripts/verify-fix.ps1',
        'check-data.mjs',
        'query_orders.sql',
        'run_check.bat',
        'debug.sh',
        'scratch/probe.ts',
        'tmp_helper.js',
        'temp-output.log',
      ],
      maxChars: 2500,
    });

    expect(draft.prompt).toContain('变更文件(2)：src/domain/OrderService.ts, src/infrastructure/OrderRepo.cs');
    expect(draft.prompt).not.toContain('.ps1');
    expect(draft.prompt).not.toContain('.mjs');
    expect(draft.prompt).not.toContain('.sql');
    expect(draft.prompt).not.toContain('.bat');
    expect(draft.prompt).not.toContain('.sh');
    expect(draft.prompt).not.toContain('scratch/probe.ts');
    expect(draft.prompt).not.toContain('tmp_helper.js');
    expect(draft.prompt).not.toContain('temp-output.log');
    expect(draft.stats.modifiedFileCount).toBe(2);
  });
});
