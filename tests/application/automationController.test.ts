import { describe, expect, it, vi } from 'vitest';
import { AutomationController } from '../../src/application/AutomationController';
import type { SessionMonitorState } from '../../src/application/MonitorActiveSessionUseCase';
import type { Notice } from '../../src/application/Notice';
import type { ParsedSessionEvent } from '../../src/domain/models/SessionSnapshot';
import type { CacheVerdict, TurnMetric } from '../../src/domain/models/TurnMetric';
import type { KeepaliveSendResult, KeepaliveTransportPort } from '../../src/domain/ports/KeepaliveTransportPort';

const settings = {
  keepaliveLeadSec: 40,
  keepaliveMaxCount: 3,
  keepalivePromptText: 'OK',
  autoRetryMaxCount: 3,
  autoRetryDelaySec: 5,
  autoRetryPromptText: 'continue',
};

const monitor = {
  cacheReport: { llmActivity: { phase: 'idle', lastActivityAtMs: null, effectiveLastLlmAtMs: 1000 } },
  ttlWindow: { remainingSecAt: () => 20 },
} as unknown as SessionMonitorState;

const interrupted = [
  { type: 'turn_start', executionId: 'x' },
  { type: 'turn_end', executionId: 'x', stopReason: 'error' },
] as unknown as ParsedSessionEvent[];

const turns = (...verdicts: CacheVerdict[]): TurnMetric[] =>
  verdicts.map((verdict) => ({ verdict }) as unknown as TurnMetric);

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A controller whose sends stay pending until `deliver` is called. */
async function setup() {
  const pending: (() => void)[] = [];
  const isAvailable = vi.fn(async () => true);
  const send = vi.fn(
    (_sessionId: string, _promptText: string) =>
      new Promise<KeepaliveSendResult>((resolve) =>
        pending.push(() => resolve({ ok: true, mode: 'ide-command', message: 'sent' })),
      ),
  );
  const transport: KeepaliveTransportPort = {
    mode: 'ide-command',
    label: 'IDE',
    hint: 'mock',
    supportsAutoSend: true,
    isAvailable,
    send,
  };
  const controller = new AutomationController(settings, { auto: [transport], alert: transport });
  await controller.probe();
  controller.onSessionAttached('A', 0);
  const notices: Notice[] = [];
  const tick = (sessionId = 'A') =>
    controller.tick(
      { sessionId, sessionStatus: 'active', monitor, nowMs: Date.now() + 60_000 },
      (notice) => notices.push(notice),
    );
  const deliver = async (): Promise<void> => {
    await flush();
    pending.shift()!();
    await flush();
  };
  return { controller, transport, send, isAvailable, notices, tick, deliver };
}

describe('AutomationController', () => {
  it('drops the result of a keepalive whose session was switched away while sending', async () => {
    const { controller, notices, tick, deliver } = await setup();
    controller.keepalive.setAutoEnabled(true);
    const running = tick();
    await flush();

    controller.onSessionAttached('B', 0);
    await deliver();
    await running;

    expect(controller.keepalive.getSnapshot()).toMatchObject({ triggeredCount: 0, awaitingVerification: false });
    expect(notices).toEqual([]);
  });

  it('drops the result of an auto-continue whose session was switched away while sending', async () => {
    const { controller, notices, tick, deliver } = await setup();
    controller.observe([], interrupted);
    const running = tick();
    await flush();

    controller.onSessionAttached('B', 0);
    await deliver();
    await running;

    expect(controller.autoRetry.getSnapshot().consecutiveRetries).toBe(0);
    expect(notices).toEqual([]);
  });

  it('never sends to the previous session from a tick that started before the switch', async () => {
    const { controller, send, tick, deliver } = await setup();
    controller.observe([], interrupted);
    const running = tick();
    await flush();

    controller.onSessionAttached('B', 0);
    controller.keepalive.setAutoEnabled(true);
    await deliver();
    await running;

    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps the send lock when settings change mid-send', async () => {
    const { controller, transport, send, tick, deliver } = await setup();
    controller.keepalive.setAutoEnabled(true);
    const first = tick();
    await flush();

    controller.reconfigure(settings, [transport]);
    await controller.probe();
    const second = tick();
    await flush();

    expect(send).toHaveBeenCalledTimes(1);
    await deliver();
    await Promise.all([first, second]);
  });

  it('judges the keepalive reply even when it is logged before the send resolves', async () => {
    const { controller, notices, tick, deliver } = await setup();
    controller.keepalive.setAutoEnabled(true);
    controller.observe(turns('HIT'), []);
    const running = tick();
    await flush();

    controller.observe(turns('HIT', 'MISS'), []);
    await deliver();
    await running;

    expect(controller.keepalive.getSnapshot().circuitTripped).toBe(true);
    expect(notices.map((n) => n.text).join()).toContain('续温后仍观测到冷失效');
  });

  it('does not blame the keepalive for a later turn once its reply has been judged', async () => {
    const { controller, tick, deliver } = await setup();
    controller.keepalive.setAutoEnabled(true);
    controller.observe(turns('HIT'), []);
    const running = tick();
    await flush();

    controller.observe(turns('HIT', 'HIT'), []);
    await deliver();
    await running;
    controller.observe(turns('HIT', 'HIT', 'MISS'), []);

    expect(controller.keepalive.getSnapshot().circuitTripped).toBe(false);
  });

  it('judges the next new turn after the log shrinks', async () => {
    const { controller, tick, deliver } = await setup();
    controller.keepalive.setAutoEnabled(true);
    controller.observe(turns('HIT', 'HIT', 'HIT', 'HIT'), []);
    const running = tick();
    await deliver();
    await running;

    controller.observe(turns('HIT'), []);
    controller.observe(turns('HIT', 'MISS'), []);

    expect(controller.keepalive.getSnapshot().circuitTripped).toBe(true);
  });

  it('probes one channel for both automations', async () => {
    const { isAvailable } = await setup();

    expect(isAvailable).toHaveBeenCalledTimes(1);
  });
});
