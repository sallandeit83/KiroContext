import { describe, expect, it, vi } from 'vitest';
import { AutoRetryCoordinator } from '../../src/application/AutoRetryCoordinator';
import { AutoSendChannel } from '../../src/application/AutoSendChannel';
import type {
  KeepaliveSendResult,
  KeepaliveTransportMode,
  KeepaliveTransportPort,
} from '../../src/domain/ports/KeepaliveTransportPort';
import { AutoRetryPolicy } from '../../src/domain/services/AutoRetryPolicy';
import type {
  DetectedInterruption,
  SessionInterruptionState,
} from '../../src/domain/services/InterruptionDetector';

function createMockTransport(options: {
  mode: KeepaliveTransportMode;
  available?: boolean;
  sendResult?: KeepaliveSendResult;
}): KeepaliveTransportPort & { sendMock: ReturnType<typeof vi.fn> } {
  const sendMock = vi.fn(
    async (): Promise<KeepaliveSendResult> =>
      options.sendResult ?? {
        ok: true,
        mode: options.mode,
        message: 'sent ok',
      },
  );
  return {
    mode: options.mode,
    label: options.mode,
    hint: 'mock',
    supportsAutoSend: true,
    isAvailable: vi.fn(async () => options.available ?? true),
    send: sendMock,
    sendMock,
  };
}

function makeInterruptionState(
  id: string,
  eventIndex: number,
  overrides: Partial<DetectedInterruption> = {},
): SessionInterruptionState {
  return {
    inTurn: false,
    hasPendingInteraction: false,
    latestTurnOutcome: 'interrupted',
    eventCount: eventIndex + 1,
    activeInterruption: {
      id,
      eventIndex,
      occurredAtMs: 10_000,
      stopReason: 'error',
      errorType: overrides.errorType ?? 'ConnectionResetError',
      retryErrorType: overrides.retryErrorType,
      message: overrides.message ?? 'Your connection was interrupted.',
      category: overrides.category ?? 'retryable_network',
      retryable: overrides.retryable ?? true,
      label: overrides.label ?? '网络连接中断',
    },
  };
}

describe('AutoRetryCoordinator', () => {
  it('defaults to enabled ON when transport is available and sends continue after backoff delay', async () => {
    const ide = createMockTransport({ mode: 'ide-command', available: true });
    const channel = new AutoSendChannel([ide]);
    const coordinator = new AutoRetryCoordinator(
      new AutoRetryPolicy({ maxRetries: 3, delaySec: 5 }),
      channel,
    );

    await channel.probe();
    coordinator.onSessionAttached('sess_1', 2);
    expect(coordinator.getSnapshot().enabled).toBe(true);
    expect(coordinator.getSnapshot().autoSendSupported).toBe(true);

    // Observe new interruption after watermark (eventIndex 4 >= 2)
    const obs = coordinator.observeState(makeInterruptionState('exec-1', 4), 10_000);
    expect(obs.scheduledNow).toBe(true);
    expect(coordinator.getSnapshot().pendingRetry?.scheduledAtMs).toBe(15_000);

    // Before delay expires: does not send
    const early = await coordinator.tick({
      sessionId: 'sess_1',
      promptText: 'continue',
      nowMs: 14_000,
      livePhase: 'idle',
      sessionStatus: 'failed',
    });
    expect(early.triggered).toBe(false);
    expect(ide.sendMock).not.toHaveBeenCalled();

    // Waiting on user approval: must NOT send even when due
    const blocked = await coordinator.tick({
      sessionId: 'sess_1',
      promptText: 'continue',
      nowMs: 16_000,
      livePhase: 'idle',
      sessionStatus: 'waiting_on_user',
    });
    expect(blocked.triggered).toBe(false);
    expect(ide.sendMock).not.toHaveBeenCalled();

    // Due and idle: sends continue
    const due = await coordinator.tick({
      sessionId: 'sess_1',
      promptText: 'continue',
      nowMs: 16_000,
      livePhase: 'idle',
      sessionStatus: 'failed',
    });
    expect(due.triggered).toBe(true);
    expect(due.sendResult?.ok).toBe(true);
    expect(due.attemptNumber).toBe(1);
    expect(ide.sendMock).toHaveBeenCalledWith('sess_1', 'continue');
    expect(coordinator.getSnapshot().consecutiveRetries).toBe(1);
    expect(coordinator.getSnapshot().pendingRetry).toBeNull();
  });

  it('reports enabled=false and rejects enabling when no auto transport is available', async () => {
    const ide = createMockTransport({ mode: 'ide-command', available: false });
    const channel = new AutoSendChannel([ide]);
    const coordinator = new AutoRetryCoordinator(
      new AutoRetryPolicy({ maxRetries: 3, delaySec: 5 }),
      channel,
    );

    await channel.probe();
    coordinator.onSessionAttached('sess_no_tx', 0);

    expect(coordinator.getSnapshot().autoSendSupported).toBe(false);
    expect(coordinator.getSnapshot().enabled).toBe(false);
    const res = coordinator.setEnabled(true, 0);
    expect(res.ok).toBe(false);
  });

  it('trips circuit after 2 consecutive transport send failures', async () => {
    const ide = createMockTransport({
      mode: 'ide-command',
      available: true,
      sendResult: { ok: false, mode: 'ide-command', message: 'IDE 命令失败' },
    });
    const channel = new AutoSendChannel([ide]);
    const coordinator = new AutoRetryCoordinator(
      new AutoRetryPolicy({ maxRetries: 3, delaySec: 3 }),
      channel,
    );

    await channel.probe();
    coordinator.onSessionAttached('sess_fail', 0);

    coordinator.observeState(makeInterruptionState('e1', 1), 1000);
    const r1 = await coordinator.tick({
      sessionId: 'sess_fail',
      promptText: 'continue',
      nowMs: 5000,
      livePhase: 'idle',
      sessionStatus: 'failed',
    });
    expect(r1.triggered).toBe(true);
    expect(r1.sendResult?.ok).toBe(false);
    expect(r1.circuitJustTripped).toBe(false);

    coordinator.observeState(makeInterruptionState('e2', 3), 6000);
    const r2 = await coordinator.tick({
      sessionId: 'sess_fail',
      promptText: 'continue',
      nowMs: 12_000,
      livePhase: 'idle',
      sessionStatus: 'failed',
    });
    expect(r2.triggered).toBe(true);
    expect(r2.circuitJustTripped).toBe(true);
    expect(coordinator.getSnapshot().circuitTripped).toBe(true);
    expect(coordinator.getSnapshot().enabled).toBe(false);
  });

  it('allows re-checking the switch after the consecutive limit pauses auto continue', async () => {
    const ide = createMockTransport({ mode: 'ide-command', available: true });
    const channel = new AutoSendChannel([ide]);
    const coordinator = new AutoRetryCoordinator(
      new AutoRetryPolicy({ maxRetries: 1, delaySec: 3 }),
      channel,
    );
    await channel.probe();
    coordinator.onSessionAttached('sess_re', 0);
    coordinator.observeState(makeInterruptionState('e1', 1), 0);
    await coordinator.tick({
      sessionId: 'sess_re',
      promptText: 'continue',
      nowMs: 60_000,
      livePhase: 'idle',
      sessionStatus: 'failed',
    });
    coordinator.observeState(makeInterruptionState('e2', 3), 61_000);
    expect(coordinator.getSnapshot().enabled).toBe(false);

    const res = coordinator.setEnabled(true, 4);

    expect(res.ok).toBe(true);
    expect(coordinator.getSnapshot().enabled).toBe(true);
    expect(coordinator.getSnapshot().consecutiveRetries).toBe(0);
  });});
