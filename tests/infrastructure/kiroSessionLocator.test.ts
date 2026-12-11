import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KiroSessionLocator } from '../../src/infrastructure/kiro/KiroSessionLocator';

describe('KiroSessionLocator', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('locates workspace sessions from .index/index.json matching Windows case-insensitive paths and sorts newest first', async () => {
    const kiroHome = mkdtempSync(join(tmpdir(), 'kiro-locator-'));
    tempDirs.push(kiroHome);

    const wsDir = join(kiroHome, 'sessions', 'abc123');
    mkdirSync(join(wsDir, '.index'), { recursive: true });
    mkdirSync(join(wsDir, 'sess_old'), { recursive: true });
    mkdirSync(join(wsDir, 'sess_new'), { recursive: true });

    writeFileSync(
      join(wsDir, '.index', 'index.json'),
      JSON.stringify({
        entries: [
          {
            id: 'sess_old',
            title: 'Older Session',
            workspacePaths: ['d:\\Work\\DemoApp'],
            rootPaths: ['d:\\Work\\DemoApp'],
            createdAt: '2026-12-01T08:00:00.000Z',
            lastModifiedAt: '2026-12-01T09:00:00.000Z',
            status: 'idle',
          },
          {
            id: 'sess_new',
            title: 'Newest Session',
            workspacePaths: ['d:\\Work\\DemoApp'],
            rootPaths: ['d:\\Work\\DemoApp'],
            createdAt: '2026-12-01T10:00:00.000Z',
            lastModifiedAt: '2026-12-01T11:30:00.000Z',
            status: 'active',
          },
        ],
      }),
    );

    writeFileSync(
      join(wsDir, 'sess_new', 'session.json'),
      JSON.stringify({
        id: 'sess_new',
        title: 'Newest Session',
        modelId: 'claude-opus-5.5',
        effortLevel: 'High',
        contextSnapshotModelDisplay: { display: 'Claude Opus 5.5' },
        workspacePaths: ['d:\\Work\\DemoApp'],
        status: 'active',
        createdAt: '2026-12-01T10:00:00.000Z',
        lastModifiedAt: '2026-12-01T11:30:00.000Z',
      }),
    );

    const locator = new KiroSessionLocator(kiroHome);
    const sessions = await locator.listWorkspaceSessions(['D:/Work/DemoApp/']);

    expect(sessions).toHaveLength(2);
    expect(sessions[0]?.id).toBe('sess_new');
    expect(sessions[0]?.modelId).toBe('claude-opus-5.5');
    expect(sessions[0]?.modelDisplay).toBe('Claude Opus 5.5');
    expect(sessions[0]?.effortLevel).toBe('high');
    expect(sessions[1]?.id).toBe('sess_old');
  });

  it('ignores stale contextSnapshotModelDisplay when its modelId lags behind session modelId', async () => {
    const kiroHome = mkdtempSync(join(tmpdir(), 'kiro-locator-model-'));
    tempDirs.push(kiroHome);

    const sessionDir = join(kiroHome, 'sessions', 'abc123', 'sess_switched');
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, 'session.json'),
      JSON.stringify({
        id: 'sess_switched',
        title: 'Switched Model Session',
        modelId: 'claude-sonnet-5.5',
        contextSnapshotModelDisplay: {
          modelId: 'claude-opus-5.5',
          display: 'Claude Opus 5.5',
        },
        workspacePaths: ['d:\\Work\\DemoApp'],
        status: 'in_progress',
      }),
    );

    const locator = new KiroSessionLocator(kiroHome);
    const meta = await locator.readSessionMeta(sessionDir);

    expect(meta?.modelId).toBe('claude-sonnet-5.5');
    expect(meta?.modelDisplay).toBe('claude-sonnet-5.5');

    // When contextSnapshotModelDisplay catches up (even with qdev:: prefix), display is used again
    writeFileSync(
      join(sessionDir, 'session.json'),
      JSON.stringify({
        id: 'sess_switched',
        title: 'Switched Model Session',
        modelId: 'claude-sonnet-5.5',
        contextSnapshotModelDisplay: {
          modelId: 'qdev::claude-sonnet-5.5',
          display: 'Claude Sonnet 5.5',
        },
        workspacePaths: ['d:\\Work\\DemoApp'],
        status: 'in_progress',
      }),
    );

    const updated = await locator.readSessionMeta(sessionDir);
    expect(updated?.modelDisplay).toBe('Claude Sonnet 5.5');
  });
});
