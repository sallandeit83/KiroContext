import { describe, expect, it, vi } from 'vitest';
import { AutoSendChannel } from '../../src/application/AutoSendChannel';
import { KeepaliveCoordinator } from '../../src/application/KeepaliveCoordinator';
import type { TurnMetric } from '../../src/domain/models/TurnMetric';
import type {
  KeepaliveSendResult,
  KeepaliveTransportMode,
  KeepaliveTransportPort,
} from '../../src/domain/ports/KeepaliveTransportPort';
import { KeepalivePolicy } from '../../src/domain/services/KeepalivePolicy';

function createMockTransport(options: {
  mode: KeepaliveTransportMode;
  label: string;
  hint?: string;
  supportsAutoSend?: boolean;
  available?: boolean;
  sendResult?: KeepaliveSendResult;
  sendError?: Error;
}): KeepaliveTransportPort & {
  sendMock: ReturnType<typeof vi.fn>;
  isAvailableMock: ReturnType<typeof vi.fn>;
} {
  const isAvailableMock = vi.fn(async () => options.available ?? true);
  const sendMock = vi.fn(async () => {
    if (options.sendError) {
      throw options.sendError;
    }
    return (
      options.sendResult ?? {
        ok: true,
        mode: options.mode,
        message: `${options.label} sent`,
      }
    );
  });

  return {
    mode: options.mode,
    label: options.label,
    hint: options.hint ?? `${options.label} hint`,
    supportsAutoSend: options.supportsAutoSend ?? options.mode !== 'alert-fallback',
    isAvailable: isAvailableMock,
    send: sendMock,
    sendMock,
    isAvailableMock,
  };
}

describe('KeepaliveCoordinator', () => {
  it('selects highest-priority available auto transport (IDE > ACP > alert fallback)', async () => {
    const ide = createMockTransport({ mode: 'ide-command', label: 'IDE 原生续温', available: false });
    const acp = createMockTransport({ mode: 'acp-v3', label: 'ACP v3 续温', available: true });
    const alert = createMockTransport({
      mode: 'alert-fallback',
      label: '仅弹窗提醒',
      supportsAutoSend: false,
    });

    const channel = new AutoSendChannel([ide, acp]);
    const coordinator = new KeepaliveCoordinator(
      new KeepalivePolicy({ maxCount: 3, leadSec: 40 }),
      channel,
      alert,
    );

    await channel.probe();
    const probed = coordinator.getTransportInfo();
    expect(probed.mode).toBe('acp-v3');
    expect(probed.autoSendSupported).toBe(true);
    expect(coordinator.getSnapshot().transportLabel).toBe('ACP v3 续温');
  });

  it('blocks enabling auto keepalive when no auto-send transport is available', async () => {
    const ide = createMockTransport({ mode: 'ide-command', label: 'IDE 原生续温', available: false });
    const acp = createMockTransport({ mode: 'acp-v3', label: 'ACP v3 续温', available: false });
    const alert = createMockTransport({
      mode: 'alert-fallback',
      label: '仅弹窗提醒',
      supportsAutoSend: false,
    });

    const channel = new AutoSendChannel([ide, acp]);
    const coordinator = new KeepaliveCoordinator(
      new KeepalivePolicy({ maxCount: 3, leadSec: 40 }),
      channel,
      alert,
    );

    await channel.probe();
    expect(coordinator.getSnapshot().autoSendSupported).toBe(false);

    const enableRes = coordinator.setAutoEnabled(true);
    expect(enableRes.ok).toBe(false);
    expect(coordinator.getSnapshot().enabled).toBe(false);
  });

  it('triggers auto keepalive within lead window, respects maxCount, and keeps expiryAlert independent', async () => {
    const ide = createMockTransport({ mode: 'ide-command', label: 'IDE 原生续温', available: true });
    const alert = createMockTransport({
      mode: 'alert-fallback',
      label: '仅弹窗提醒',
      supportsAutoSend: false,
    });

    const channel = new AutoSendChannel([ide]);
    const coordinator = new KeepaliveCoordinator(
      new KeepalivePolicy({ maxCount: 1, leadSec: 40 }),
      channel,
      alert,
    );
    await channel.probe();
    coordinator.onSessionChanged('sess_1');
    coordinator.setExpiryAlertEnabled(true);
    expect(coordinator.setAutoEnabled(true).ok).toBe(true);

    // Expired TTL: neither alert nor auto keepalive should trigger
    const expiredRes = await coordinator.tick({
      sessionId: 'sess_1',
      remainingTtlSec: 0,
      lastLlmAtMs: 1000,
      promptText: 'OK',
    });
    expect(expiredRes.autoTriggered).toBe(false);
    expect(expiredRes.alertTriggered).toBe(false);
    expect(ide.sendMock).not.toHaveBeenCalled();

    // Inside lead window: both independent alert and auto keepalive trigger once
    const triggeredRes = await coordinator.tick({
      sessionId: 'sess_1',
      remainingTtlSec: 30,
      lastLlmAtMs: 1000,
      promptText: 'OK',
    });
    expect(triggeredRes.alertTriggered).toBe(true);
    expect(triggeredRes.autoTriggered).toBe(true);
    expect(triggeredRes.autoResult?.ok).toBe(true);
    expect(triggeredRes.maxReachedNow).toBe(true);
    expect(ide.sendMock).toHaveBeenCalledWith('sess_1', 'OK');
    expect(alert.sendMock).toHaveBeenCalledWith('sess_1', 'OK');
    expect(coordinator.getSnapshot().triggeredCount).toBe(1);
    expect(coordinator.getSnapshot().enabled).toBe(false);
  });

  it('falls back across auto transports on failure and trips circuit breaker after 2 consecutive failures', async () => {
    const ide = createMockTransport({
      mode: 'ide-command',
      label: 'IDE 原生续温',
      available: true,
      sendResult: { ok: false, mode: 'ide-command', message: 'IDE 命令执行失败' },
    });
    const acp = createMockTransport({
      mode: 'acp-v3',
      label: 'ACP v3 续温',
      available: true,
      sendResult: { ok: false, mode: 'acp-v3', message: '租约冲突' },
    });
    const alert = createMockTransport({
      mode: 'alert-fallback',
      label: '仅弹窗提醒',
      supportsAutoSend: false,
    });

    const channel = new AutoSendChannel([ide, acp]);
    const coordinator = new KeepaliveCoordinator(
      new KeepalivePolicy({ maxCount: 3, leadSec: 40 }),
      channel,
      alert,
    );
    await channel.probe();
    coordinator.onSessionChanged('sess_2');
    coordinator.setAutoEnabled(true);

    const first = await coordinator.tick({
      sessionId: 'sess_2',
      remainingTtlSec: 25,
      lastLlmAtMs: 1000,
      promptText: 'OK',
    });
    expect(first.autoTriggered).toBe(true);
    expect(first.autoResult?.ok).toBe(false);
    expect(first.circuitJustTripped).toBe(false);
    expect(coordinator.getSnapshot().circuitTripped).toBe(false);

    // Second step fails again -> trips circuit breaker
    const second = await coordinator.tick({
      sessionId: 'sess_2',
      remainingTtlSec: 20,
      lastLlmAtMs: 2000,
      promptText: 'OK',
    });
    expect(second.autoTriggered).toBe(true);
    expect(second.circuitJustTripped).toBe(true);
    expect(coordinator.getSnapshot().circuitTripped).toBe(true);
    expect(coordinator.getSnapshot().enabled).toBe(false);
  });

  it('trips circuit breaker when post-keepalive turn verdict is MISS and resets on session switch', async () => {
    const ide = createMockTransport({ mode: 'ide-command', label: 'IDE 原生续温', available: true });
    const alert = createMockTransport({
      mode: 'alert-fallback',
      label: '仅弹窗提醒',
      supportsAutoSend: false,
    });

    const channel = new AutoSendChannel([ide]);
    const coordinator = new KeepaliveCoordinator(
      new KeepalivePolicy({ maxCount: 3, leadSec: 40 }),
      channel,
      alert,
    );
    await channel.probe();
    coordinator.onSessionChanged('sess_3');
    coordinator.setAutoEnabled(true);

    await coordinator.tick({
      sessionId: 'sess_3',
      remainingTtlSec: 20,
      lastLlmAtMs: 1000,
      promptText: 'OK',
    });

    const outcome = coordinator.observeTurns([{ verdict: 'MISS' } as unknown as TurnMetric]);
    expect(outcome.circuitJustTripped).toBe(true);
    expect(coordinator.getSnapshot().circuitTripped).toBe(true);
    expect(coordinator.getSnapshot().enabled).toBe(false);

    // Session switch clears state and never inherits ON
    coordinator.onSessionChanged('sess_4');
    const afterSwitch = coordinator.getSnapshot();
    expect(afterSwitch.enabled).toBe(false);
    expect(afterSwitch.expiryAlertEnabled).toBe(false);
    expect(afterSwitch.circuitTripped).toBe(false);
    expect(afterSwitch.triggeredCount).toBe(0);
  });

  it('allows re-checking the switch after the max count pauses keepalive, restarting the count', async () => {
    const ide = createMockTransport({ mode: 'ide-command', label: 'IDE', available: true });
    const alert = createMockTransport({ mode: 'alert-fallback', label: '弹窗', supportsAutoSend: false });
    const channel = new AutoSendChannel([ide]);
    const coordinator = new KeepaliveCoordinator(
      new KeepalivePolicy({ maxCount: 1, leadSec: 40 }),
      channel,
      alert,
    );
    await channel.probe();
    coordinator.onSessionChanged('sess_re');
    coordinator.setAutoEnabled(true);
    await coordinator.tick({ sessionId: 'sess_re', remainingTtlSec: 30, lastLlmAtMs: 1000, promptText: 'OK' });
    expect(coordinator.getSnapshot().enabled).toBe(false);

    const res = coordinator.setAutoEnabled(true);

    expect(res.ok).toBe(true);
    expect(coordinator.getSnapshot().enabled).toBe(true);
    expect(coordinator.getSnapshot().triggeredCount).toBe(0);
  });

  it('keeps sending auto keepalive while the expiry alert popup is still unanswered', async () => {
    const ide = createMockTransport({ mode: 'ide-command', label: 'IDE', available: true });
    const alert = createMockTransport({ mode: 'alert-fallback', label: '弹窗', supportsAutoSend: false });
    alert.sendMock.mockImplementation(() => new Promise(() => {}));
    const channel = new AutoSendChannel([ide]);
    const coordinator = new KeepaliveCoordinator(
      new KeepalivePolicy({ maxCount: 3, leadSec: 40 }),
      channel,
      alert,
    );
    await channel.probe();
    coordinator.onSessionChanged('sess_popup');
    coordinator.setAutoEnabled(true);
    coordinator.setExpiryAlertEnabled(true);

    for (const anchor of [1000, 1000, 2000]) {
      void coordinator.tick({ sessionId: 'sess_popup', remainingTtlSec: 30, lastLlmAtMs: anchor, promptText: 'OK' });
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(ide.sendMock).toHaveBeenCalledTimes(2);
    expect(alert.sendMock).toHaveBeenCalledTimes(2);
  });});
