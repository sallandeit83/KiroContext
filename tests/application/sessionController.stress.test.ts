/**
 * Random overlapping clicks, timers, appends and truncations against real files.
 * Whatever the interleaving, the monitored events must equal what is on disk for the selected session.
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutomationController } from '../../src/application/AutomationController';
import { MonitorActiveSessionUseCase } from '../../src/application/MonitorActiveSessionUseCase';
import { SessionController } from '../../src/application/SessionController';
import type { EffortHistoryPort } from '../../src/domain/ports/EffortHistoryPort';
import { MessagesJsonlParser } from '../../src/infrastructure/kiro/MessagesJsonlParser';
import { KiroSessionLocator } from '../../src/infrastructure/kiro/KiroSessionLocator';
import { KiroSessionWatcher } from '../../src/infrastructure/kiro/KiroSessionWatcher';

const IDS = ['sess_a', 'sess_b', 'sess_c'];
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});

function random(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => (state = (state * 48271) % 2147483647) % limit;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function setup(next: (limit: number) => number) {
  const root = mkdtempSync(join(tmpdir(), 'kc-stress-'));
  roots.push(root);
  const hashDir = join(root, 'sessions', 'h');
  const messages = (id: string): string => join(hashDir, id, 'messages.jsonl');
  let serial = 0;
  const line = (id: string): string =>
    `${JSON.stringify({ timestamp: '2026-12-01T10:00:00.000Z', payload: { type: 'user', content: `${id}#${serial++}` } })}\n`;
  const writeIndex = (): void => {
    mkdirSync(join(hashDir, '.index'), { recursive: true });
    const entries = IDS.map((id) => ({
      id,
      title: id,
      workspacePaths: ['w'],
      lastModifiedAt: new Date(1_800_000_000_000 + next(100_000)).toISOString(),
    }));
    writeFileSync(join(hashDir, '.index', 'index.json'), JSON.stringify({ entries }));
  };
  for (const id of IDS) {
    mkdirSync(join(hashDir, id), { recursive: true });
    writeFileSync(messages(id), line(id));
  }
  writeIndex();

  // Slow and uneven adapters widen the windows in which work could interleave
  const effortHistory: EffortHistoryPort = {
    recordEffortLevel: async () => {
      await pause(next(4));
      return [];
    },
  };
  const unavailable = {
    mode: 'alert-fallback' as const,
    label: '',
    hint: '',
    supportsAutoSend: false,
    isAvailable: async () => false,
    send: async () => ({ ok: false, mode: 'alert-fallback' as const, message: '' }),
  };
  const controller = new SessionController({
    sessions: new KiroSessionLocator(root),
    fixedPrompts: {
      collect: async () => {
        await pause(next(3));
        return undefined as never;
      },
    },
    mcp: {
      detect: async () => ({
        pluginPath: '',
        pluginInstalled: false,
        fast: { name: 'fast', status: 'missing', scope: 'none' },
        context: { name: 'context', status: 'missing', scope: 'none' },
      }),
      configureWorkspace: async () => ({
        ok: false,
        configPath: '',
        reconnectedServers: [],
        refreshedView: false,
        message: '',
      }),
      getSteeringFilePath: () => '',
    },
    log: new KiroSessionWatcher(),
    effortHistory,
    monitorUseCase: new MonitorActiveSessionUseCase({ load: async () => null, save: async () => {} }),
    automation: new AutomationController(
      {
        keepaliveLeadSec: 40,
        keepaliveMaxCount: 2,
        keepalivePromptText: 'ok',
        autoRetryMaxCount: 3,
        autoRetryDelaySec: 5,
        autoRetryPromptText: 'continue',
      },
      { auto: [], alert: unavailable },
    ),
    workspacePaths: () => ['w'],
    explicitTtlSec: () => 0,
    onChange: () => {},
    onNotice: () => {},
  });

  const onDisk = (id: string): string[] =>
    new MessagesJsonlParser()
      .feedChunk(readFileSync(messages(id), 'utf8'))
      .map((e) => (e.type === 'user' ? e.content : e.type));

  return { controller, messages, line, writeIndex, onDisk };
}

describe('SessionController under concurrent input', () => {
  it('does not keep the old session current when reading the new log fails', async () => {
    const { controller } = setup(random(3));
    await controller.select('sess_a');
    vi.spyOn(KiroSessionWatcher.prototype, 'readIncremental').mockRejectedValueOnce(new Error('EBUSY'));

    await expect(controller.select('sess_b')).rejects.toThrow('EBUSY');

    expect(controller.active).toBeNull();
    await controller.select('sess_c');
    expect(controller.active?.summary.id).toBe('sess_c');
    controller.dispose();
  });

  it.each([1, 7, 42, 99, 2024])('stays consistent with the log (seed %i)', async (seed) => {
    const next = random(seed);
    const { controller, messages, line, writeIndex, onDisk } = setup(next);
    const pending: Promise<void>[] = [controller.refresh()];
    let truncations = 0;

    for (let step = 0; step < 120; step++) {
      const id = controller.active?.summary.id ?? IDS[0]!;
      const other = IDS[next(IDS.length)]!;
      switch (next(8)) {
        case 0:
          pending.push(controller.select(next(3) === 0 ? 'auto' : other));
          break;
        case 1:
          pending.push(controller.refresh());
          break;
        case 2:
          pending.push(controller.discover());
          break;
        case 3:
          writeIndex();
          break;
        case 4: {
          // Truncation is only detectable when the file gets shorter than what has been read
          await controller.refresh();
          const current = controller.active!.summary.id;
          if (onDisk(current).length >= 3) {
            writeFileSync(messages(current), line(current));
            pending.push(controller.refresh());
            await pending.at(-1);
            truncations += 1;
          }
          break;
        }
        default: {
          const target = next(4) === 0 ? other : id;
          appendFileSync(messages(target), line(target));
        }
      }
      if (next(3) === 0) {
        await pause(next(6));
      }
      const seen = controller.active;
      if (seen) {
        const own = `${seen.summary.id}#`;
        expect(seen.events.filter((e) => e.type === 'user' && !e.content.startsWith(own))).toEqual([]);
      }
    }

    await Promise.all(pending);
    await controller.refresh();
    const active = controller.active!;
    const contents = active.events.map((e) => (e.type === 'user' ? e.content : e.type));
    expect(contents).toEqual(onDisk(active.summary.id));
    expect(truncations).toBeGreaterThan(0);
    controller.dispose();
  }, 30_000);
});
