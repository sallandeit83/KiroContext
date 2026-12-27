/** Behaviour of the whole host side, driven only through `activate()` and webview messages. */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { host, recorded, resetFakeVscode } from '../support/fakeVscode';

const NOW = Date.parse('2026-12-01T10:00:00.000Z');
const SEND = 'kiroAgent.sessions.sendPrompt';

let root: string;
let wsPath: string;
let kiroHome: string;
let subscriptions: { dispose(): void }[] = [];
let send: (msg: Record<string, unknown>) => void;
let holdNextMementoWrite: Promise<void> | null = null;

const iso = (offsetSec: number): string => new Date(NOW + offsetSec * 1000).toISOString();
const line = (offsetSec: number, payload: Record<string, unknown>): string =>
  `${JSON.stringify({ timestamp: iso(offsetSec), payload })}\n`;
const usage = (offsetSec: number, credit: number, pct: number): string =>
  line(offsetSec, { type: 'session_metadata', key: 'creditSplit', value: { main: credit } }) +
  line(offsetSec, { type: 'session_metadata', key: 'contextUsage', value: { usagePercentage: pct } });

function conversation(label: string, credit: number): string {
  return (
    line(-60, { type: 'turn_start', executionId: `${label}-1` }) +
    line(-59, { type: 'user', content: `${label} 需求说明` }) +
    line(-50, { type: 'assistant', operationType: 'Say', content: `${label} 结论` }) +
    line(-49, { type: 'tool_call', toolCallId: `${label}-t1`, toolName: 'fs_write', args: { path: `src/${label}.ts` } }) +
    line(-48, { type: 'tool_result', toolCallId: `${label}-t1`, content: 'ok' }) +
    usage(-45, credit, 10) +
    usage(-30, credit * 2, 12) +
    line(-29, { type: 'turn_end', stopReason: 'end_turn', executionId: `${label}-1` })
  );
}

const sessionDir = (id: string): string => join(kiroHome, 'sessions', 'hash1', id);
const messagesPath = (id: string): string => join(sessionDir(id), 'messages.jsonl');

function writeSessions(sessions: { id: string; modifiedSec: number }[]): void {
  const entries = sessions.map(({ id, modifiedSec }) => ({
    id,
    title: `会话 ${id}`,
    workspacePaths: [wsPath],
    status: 'active',
    createdAt: iso(-600),
    lastModifiedAt: iso(modifiedSec),
  }));
  mkdirSync(join(kiroHome, 'sessions', 'hash1', '.index'), { recursive: true });
  writeFileSync(join(kiroHome, 'sessions', 'hash1', '.index', 'index.json'), JSON.stringify({ entries }));
  for (const entry of entries) {
    mkdirSync(sessionDir(entry.id), { recursive: true });
    writeFileSync(
      join(sessionDir(entry.id), 'session.json'),
      JSON.stringify({ ...entry, modelId: 'claude-sonnet-5.5', effortLevel: 'high' }),
    );
  }
}

async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

const settle = (ms = 120): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const state = (): any => recorded.posted.filter((m) => m.type === 'state').at(-1)?.payload;
const toasts = (): string[] => recorded.posted.filter((m) => m.type === 'toast').map((m) => m.payload.text);
const sent = (): unknown[][] => recorded.executed.filter((args) => args[0] === SEND);

async function secondTick(atSec: number): Promise<void> {
  vi.setSystemTime(NOW + atSec * 1000);
  await vi.advanceTimersByTimeAsync(1000);
  await settle();
}

async function launch(): Promise<void> {
  const memento = new Map<string, unknown>();
  const context = {
    extensionPath: join(root, 'ext'),
    extensionUri: { fsPath: join(root, 'ext') },
    subscriptions,
    globalState: {
      get: (key: string) => structuredClone(memento.get(key)),
      update: async (key: string, value: unknown) => {
        const gate = holdNextMementoWrite;
        holdNextMementoWrite = null;
        await gate;
        memento.set(key, structuredClone(value));
      },
    },
  };
  const { activate } = await import('../../src/extension');
  activate(context as never);
  host.provider!.resolveWebviewView({
    webview: {
      options: {},
      html: '',
      cspSource: 'csp',
      asWebviewUri: (uri: { fsPath: string }) => uri.fsPath,
      onDidReceiveMessage: (listener: typeof send) => {
        send = listener;
      },
      postMessage: async (message: never) => {
        recorded.posted.push(structuredClone(message));
      },
    },
    onDidDispose: () => {},
    show: () => {},
  });
}

async function start(): Promise<void> {
  await launch();
  await until(() => state()?.mcpStatus.runtimeSource !== undefined, 'initial refresh');
  await settle();
}

/** Makes the next write to extension storage fail, which fails the refresh that triggers it. */
function failNextStorageWrite(): void {
  const failure = Promise.reject(new Error('storage busy'));
  failure.catch(() => {});
  holdNextMementoWrite = failure;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(NOW);
  resetFakeVscode();
  root = mkdtempSync(join(tmpdir(), 'kc-controller-'));
  wsPath = join(root, 'ws');
  kiroHome = join(root, 'kiro');
  mkdirSync(wsPath, { recursive: true });
  for (const [file, body] of [
    ['fast/mcp-server.mjs', '// stub'],
    ['context/server.js', '// stub'],
    ['manifest.json', JSON.stringify({ bundleVersion: '1', fast: { version: 'f1' }, context: { version: 'c1' } })],
    ['package.json', '{}'],
  ] as const) {
    const path = join(root, 'ext', 'dist', 'mcp', file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, body);
  }
  writeSessions([{ id: 'sess_alpha', modifiedSec: -29 }]);
  writeFileSync(messagesPath('sess_alpha'), conversation('alpha', 1));
  host.workspaceFolders = [{ uri: { fsPath: wsPath } }];
  host.settings = { kiroHome };
  subscriptions = [];
  holdNextMementoWrite = null;
});

afterEach(() => {
  subscriptions.forEach((s) => s?.dispose?.());
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe('extension host behaviour', () => {
  it('publishes the newest session on startup', async () => {
    await start();

    expect(state().hasSession).toBe(true);
    expect(state().activeSession.title).toBe('会话 sess_alpha');
    expect(state().recentTurns).toHaveLength(2);
    expect(state().contextPct).toBe(12);
    expect(state().keepalive.autoSendSupported).toBe(true);
    expect(state().keepalive.enabled).toBe(false);
    expect(state().autoRetry.enabled).toBe(true);
    expect(state().handoff.modifiedFileCount).toBe(1);
    expect(state().mcpStatus.versions).toEqual({ fast: 'f1', context: 'c1' });
    expect(recorded.statusTexts.at(-1)).toContain('TTL');
  });

  it('picks up appended log lines', async () => {
    await start();
    appendFileSync(messagesPath('sess_alpha'), usage(-5, 3, 14));
    await vi.advanceTimersByTimeAsync(1000);
    await until(() => state().recentTurns.length === 3, 'third turn');

    expect(state().contextPct).toBe(14);
  });

  it('follows newer sessions in auto mode and stays put after a manual pick', async () => {
    await start();
    writeSessions([
      { id: 'sess_alpha', modifiedSec: -29 },
      { id: 'sess_beta', modifiedSec: -1 },
    ]);
    writeFileSync(messagesPath('sess_beta'), conversation('beta', 5));
    await vi.advanceTimersByTimeAsync(10_000);
    await until(() => state().activeSession?.id === 'sess_beta', 'auto switch');

    send({ type: 'selectSession', sessionId: 'sess_alpha' });
    await until(() => state().activeSession.id === 'sess_alpha', 'manual pick');
    await vi.advanceTimersByTimeAsync(10_000);
    await settle(250);
    expect(state().activeSession.id).toBe('sess_alpha');
    expect(state().selectionMode).toBe('manual');

    send({ type: 'selectSession', sessionId: 'auto' });
    await until(() => state().activeSession.id === 'sess_beta', 'back to auto');
  });

  it('sends one keepalive inside the lead window once switched on', async () => {
    await start();
    send({ type: 'toggleKeepalive', enabled: true });
    await secondTick(100);
    expect(sent()).toHaveLength(0);

    await secondTick(235);
    await secondTick(237);

    expect(sent()).toHaveLength(1);
    expect(sent()[0]?.[1]).toBe('sess_alpha');
    expect(String(sent()[0]?.[2])).toContain('仅回复 OK');
    expect(state().keepalive.triggeredCount).toBe(1);
    expect(toasts()).toContain('已通过 IDE 原生通道发送续温短句');
  });

  it('raises the expiry popup without blocking the keepalive send', async () => {
    host.popupChoice = () => new Promise(() => {});
    await start();
    send({ type: 'toggleKeepalive', enabled: true });
    send({ type: 'toggleExpiryAlert', enabled: true });
    await secondTick(235);

    expect(recorded.popups).toHaveLength(1);
    expect(sent()).toHaveLength(1);
  });

  it('auto-continues an interrupted turn and holds keepalive back meanwhile', async () => {
    await start();
    send({ type: 'toggleKeepalive', enabled: true });
    appendFileSync(
      messagesPath('sess_alpha'),
      line(-4, { type: 'turn_start', executionId: 'x2' }) +
        line(-3, {
          type: 'session_metadata',
          key: 'displayError',
          executionId: 'x2',
          value: { message: 'connection was interrupted', errorType: 'ConnectionResetError' },
        }) +
        line(-2, { type: 'turn_end', stopReason: 'error', executionId: 'x2' }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    await until(() => state().autoRetry.pendingRetry !== null, 'retry scheduled');
    expect(toasts().at(-1)).toContain('将在 5s 后自动发送 continue');

    await secondTick(20);
    expect(sent()).toEqual([[SEND, 'sess_alpha', 'continue']]);
    expect(state().autoRetry.consecutiveRetries).toBe(1);

    await secondTick(235);
    expect(sent()).toHaveLength(1);
  });

  it('never auto-continues an error that happened before the session was opened', async () => {
    appendFileSync(
      messagesPath('sess_alpha'),
      line(-4, { type: 'turn_start', executionId: 'old' }) +
        line(-2, { type: 'turn_end', stopReason: 'error', executionId: 'old' }),
    );
    await start();
    await secondTick(60);

    expect(state().autoRetry.pendingRetry).toBeNull();
    expect(sent()).toHaveLength(0);
  });

  it('lets the user cancel a pending auto-continue', async () => {
    await start();
    appendFileSync(
      messagesPath('sess_alpha'),
      line(-4, { type: 'turn_start', executionId: 'x3' }) +
        line(-2, { type: 'turn_end', stopReason: 'error', executionId: 'x3' }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    await until(() => state().autoRetry.pendingRetry !== null, 'retry scheduled');
    send({ type: 'cancelAutoRetryPending' });
    await secondTick(60);

    expect(sent()).toHaveLength(0);
    expect(state().autoRetry.pendingRetry).toBeNull();
    expect(state().autoRetry.enabled).toBe(true);
  });

  it('copies both handoff prompts, the preview and the session id', async () => {
    await start();
    send({ type: 'copyWarmHandoff', outputPath: 'doc/h.md' });
    await until(() => recorded.clipboard.length === 1, 'warm');
    send({ type: 'copyColdHandoff' });
    await until(() => recorded.clipboard.length === 2, 'cold');
    send({ type: 'copySessionId' });
    await until(() => recorded.clipboard.length === 3, 'id');
    send({ type: 'requestColdPreview' });
    await until(() => recorded.posted.some((m) => m.type === 'handoffPreview'), 'preview');

    expect(recorded.clipboard[0]).toContain('doc/h.md');
    expect(recorded.clipboard[1]).toContain('alpha 需求说明');
    expect(recorded.clipboard[2]).toBe('sess_alpha');
    const preview = recorded.posted.find((m) => m.type === 'handoffPreview')!.payload;
    expect(preview.prompt).toBe(recorded.clipboard[1]);
  });

  it('configures MCP and opens the steering file', async () => {
    await start();
    send({ type: 'configureMcp' });
    await until(() => toasts().some((t) => t.includes('增量配置')), 'configured');
    send({ type: 'openSteering' });
    await until(() => recorded.openedDocuments.length === 1, 'opened');

    const config = JSON.parse(readFileSync(join(wsPath, '.kiro', 'settings', 'mcp.json'), 'utf8'));
    expect(Object.keys(config.mcpServers).sort()).toEqual(['context', 'fast']);
    expect(state().mcpStatus.fast.status).toBe('enabled');
    expect(recorded.openedDocuments[0]).toContain('context-care-routing.md');
  });

  it('shows the empty view once a refresh finds no sessions', async () => {
    await start();
    writeSessions([]);
    send({ type: 'refresh' });
    await until(() => state().hasSession === false, 'detached');

    expect(state().contextPct).toBe(0);
    expect(recorded.statusTexts.at(-1)).toContain('待机');
    expect(toasts()).toContain('已刷新会话状态');
  });

  it('remembers a manual pick while the session list is momentarily empty', async () => {
    writeSessions([
      { id: 'sess_alpha', modifiedSec: -29 },
      { id: 'sess_beta', modifiedSec: -1 },
    ]);
    writeFileSync(messagesPath('sess_beta'), conversation('beta', 5));
    await start();
    send({ type: 'selectSession', sessionId: 'sess_alpha' });
    await until(() => state().activeSession.id === 'sess_alpha', 'manual pick');

    writeSessions([]);
    send({ type: 'refresh' });
    await until(() => state().hasSession === false, 'detached');
    writeSessions([
      { id: 'sess_alpha', modifiedSec: -29 },
      { id: 'sess_beta', modifiedSec: -1 },
    ]);
    send({ type: 'refresh' });
    await until(() => state().hasSession === true, 'attached again');

    expect(state().activeSession.id).toBe('sess_alpha');
    expect(state().selectionMode).toBe('manual');
  });

  it('applies changed settings', async () => {
    await start();
    host.settings = { kiroHome, keepaliveMaxCount: 4 };
    host.configListeners.forEach((l) => l({ affectsConfiguration: () => true }));
    await until(() => state().keepalive.maxCount === 4, 'new max');
    await settle();
    expect(state().keepalive.autoSendSupported).toBe(true);
  });

  it('never mixes two sessions when switches overlap', async () => {
    writeSessions([
      { id: 'sess_alpha', modifiedSec: -29 },
      { id: 'sess_beta', modifiedSec: -20 },
      { id: 'sess_gamma', modifiedSec: -1 },
    ]);
    writeFileSync(messagesPath('sess_beta'), conversation('beta', 5));
    writeFileSync(messagesPath('sess_gamma'), conversation('gamma', 9));
    await start();

    let release!: () => void;
    holdNextMementoWrite = new Promise<void>((resolve) => (release = resolve));
    send({ type: 'selectSession', sessionId: 'sess_alpha' });
    await until(() => holdNextMementoWrite === null, 'first switch in flight');
    send({ type: 'selectSession', sessionId: 'sess_beta' });
    await settle(250);
    release();
    await settle(400);
    send({ type: 'copyColdHandoff' });
    await until(() => recorded.clipboard.length === 1, 'handoff');

    expect(state().activeSession.id).toBe('sess_beta');
    expect(recorded.clipboard[0]).toContain('beta 需求说明');
    expect(recorded.clipboard[0]).not.toContain('alpha 需求说明');
    appendFileSync(messagesPath('sess_beta'), usage(-5, 30, 14));
    await vi.advanceTimersByTimeAsync(1000);
    await until(() => state().contextPct === 14, 'beta keeps being watched');
  });

  it('keeps monitoring when the very first refresh fails', async () => {
    failNextStorageWrite();
    await launch();
    await settle(250);

    await vi.advanceTimersByTimeAsync(10_000);
    await until(() => state()?.hasSession === true, 'attached by the periodic scan');
  });

  it('reports a failed refresh requested from the sidebar', async () => {
    await start();
    writeSessions([{ id: 'sess_beta', modifiedSec: -1 }]);
    writeFileSync(messagesPath('sess_beta'), conversation('beta', 5));
    failNextStorageWrite();

    send({ type: 'refresh' });
    await until(() => toasts().some((t) => t.includes('操作失败')), 'error shown');

    expect(toasts()).not.toContain('已刷新会话状态');
  });
});
