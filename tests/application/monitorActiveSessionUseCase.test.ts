import { describe, expect, it } from 'vitest';
import { MonitorActiveSessionUseCase } from '../../src/application/MonitorActiveSessionUseCase';
import type { CalibrationStorePort, ModelTtlCalibrationState } from '../../src/domain/ports/CalibrationStorePort';
import type { ParsedSessionEvent, SessionSummary } from '../../src/domain/models/SessionSnapshot';

class InMemoryCalibrationStore implements CalibrationStorePort {
  private readonly map = new Map<string, ModelTtlCalibrationState>();
  async load(modelId: string): Promise<ModelTtlCalibrationState | null> {
    return this.map.get(modelId) ?? null;
  }
  async save(modelId: string, state: ModelTtlCalibrationState): Promise<void> {
    this.map.set(modelId, state);
  }
}

describe('MonitorActiveSessionUseCase', () => {
  it('combines composition, cache KPIs, empirical TTL calibration, and modified files into a snapshot', async () => {
    const store = new InMemoryCalibrationStore();
    const useCase = new MonitorActiveSessionUseCase(store);
    const t0 = Date.parse('2026-12-01T10:00:00.000Z');

    const session: SessionSummary = {
      id: 'sess_1234567890abcdef',
      workspaceHash: 'ws1',
      title: '测试会话',
      modelId: 'claude-opus-5.5',
      modelDisplay: 'Claude Opus 5.5',
      workspacePaths: ['d:\\Work\\KiroContext'],
      status: 'active',
      createdAt: '2026-12-01T10:00:00.000Z',
      lastModifiedAt: '2026-12-01T10:06:00.000Z',
      sessionDir: 'd:/tmp/sess_1',
    };

    const events: ParsedSessionEvent[] = [
      { type: 'user', timestampMs: t0, content: '开始任务', chars: 4, cjkChars: 4 },
      { type: 'tool_call', timestampMs: t0 + 1000, toolCallId: 'tc1', toolName: 'fs_write', argsChars: 40, argsCjkChars: 0, editedFilePath: 'src/a.ts' },
      { type: 'tool_call', timestampMs: t0 + 1500, toolCallId: 'tc2', toolName: 'mcp_fast_apply_edits', argsChars: 120, argsCjkChars: 0, editedFilePaths: ['src\\c.ts', 'src/d.ts'] },
      { type: 'credit_split', timestampMs: t0 + 2000, main: 2.0, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 2005, usagePercentage: 16.0 },
      { type: 'credit_split', timestampMs: t0 + 292_000, main: 2.56, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 292_005, usagePercentage: 16.0 },
      { type: 'credit_split', timestampMs: t0 + 622_000, main: 4.52, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 622_005, usagePercentage: 16.0 },
    ];

    const state = await useCase.evaluate({
      session,
      events,
      snapshotModifiedFiles: ['src/b.ts'],
      nowMs: t0 + 682_005,
    });

    expect(state.modifiedFiles).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts']);
    expect(state.cacheReport.kpi.hitCount).toBe(1);
    expect(state.cacheReport.kpi.missCount).toBe(1);
    expect(state.ttlWindow.ttlSec).toBe(300);
    expect(state.ttlWindow.source).toBe('session');
    const anchorMs = state.cacheReport.llmActivity.effectiveLastLlmAtMs;
    expect(state.ttlWindow.remainingSecAt(anchorMs, t0 + 682_005)).toBe(240);
    expect(state.ttlWindow.statusAt(anchorMs, t0 + 682_005)).toBe('safe');

    const persisted = await store.load('claude-opus-5.5');
    expect(persisted?.observations).toHaveLength(2);
    expect(state.cacheReport.missAttribution.byCause.ttl_idle_expiry).toBe(1);
  });

  it('re-attributes cache misses using explicit or calibrated TTL window', async () => {
    const store = new InMemoryCalibrationStore();
    const useCase = new MonitorActiveSessionUseCase(store);
    const t0 = Date.parse('2026-12-01T10:00:00.000Z');
    const session: SessionSummary = {
      id: 'sess_ttl_reattrib',
      workspaceHash: 'ws1',
      title: '显式 TTL 归因测试',
      modelId: 'claude-opus-5.5',
      modelDisplay: 'Claude Opus 5.5',
      workspacePaths: ['d:\\Work\\KiroContext'],
      status: 'active',
      createdAt: '2026-12-01T10:00:00.000Z',
      lastModifiedAt: '2026-12-01T10:07:00.000Z',
      sessionDir: 'd:/tmp/sess_2',
    };

    // 320s gap MISS: under default 300s it would be ttl_idle_expiry, but under explicit 600s it becomes prefix_drift!
    const events: ParsedSessionEvent[] = [
      { type: 'credit_split', timestampMs: t0, main: 2.0, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 5, usagePercentage: 16.0 },
      { type: 'credit_split', timestampMs: t0 + 320_000, main: 4.0, delegated: 0, auxiliary: 0 },
      { type: 'context_usage', timestampMs: t0 + 320_005, usagePercentage: 16.0 },
    ];

    const state = await useCase.evaluate({
      session,
      events,
      snapshotModifiedFiles: [],
      explicitTtlSec: 600,
      nowMs: t0 + 350_000,
    });

    expect(state.cacheReport.missAttribution.byCause.ttl_idle_expiry).toBe(0);
    expect(state.cacheReport.missAttribution.byCause.prefix_drift).toBe(1);
    expect(state.cacheReport.turns[1]?.missCause).toBe('prefix_drift');
  });

  it('excludes agent temporary script files (ps1, mjs, sql, etc.) from aggregated modifiedFiles', async () => {
    const store = new InMemoryCalibrationStore();
    const useCase = new MonitorActiveSessionUseCase(store);
    const t0 = Date.parse('2026-12-01T10:00:00.000Z');
    const session: SessionSummary = {
      id: 'sess_filter_temp_scripts',
      workspaceHash: 'ws1',
      title: '临时脚本过滤测试',
      modelId: 'claude-opus-5.5',
      modelDisplay: 'Claude Opus 5.5',
      workspacePaths: ['d:\\Work\\KiroContext'],
      status: 'active',
      createdAt: '2026-12-01T10:00:00.000Z',
      lastModifiedAt: '2026-12-01T10:05:00.000Z',
      sessionDir: 'd:/tmp/sess_3',
    };

    const events: ParsedSessionEvent[] = [
      {
        type: 'tool_call',
        timestampMs: t0,
        toolCallId: 'tc1',
        toolName: 'fs_write',
        editedFilePath: 'src/app.ts',
        argsChars: 100,
        argsCjkChars: 0,
      },
      {
        type: 'tool_call',
        timestampMs: t0 + 100,
        toolCallId: 'tc2',
        toolName: 'fs_write',
        editedFilePaths: ['verify.ps1', 'inspect.mjs', 'check.sql', 'src/utils.ts'],
        argsChars: 100,
        argsCjkChars: 0,
      },
    ];

    const state = await useCase.evaluate({
      session,
      events,
      snapshotModifiedFiles: ['debug.ps1', 'scratch/test.ts', 'src/view.css'],
      nowMs: t0 + 10_000,
    });

    expect(state.modifiedFiles).toEqual(['src/app.ts', 'src/utils.ts', 'src/view.css']);
  });
});
