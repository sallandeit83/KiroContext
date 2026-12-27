import { describe, expect, it, vi } from 'vitest';
import { AutoSendChannel } from '../../src/application/AutoSendChannel';
import type { KeepaliveTransportPort } from '../../src/domain/ports/KeepaliveTransportPort';

function transport(
  mode: KeepaliveTransportPort['mode'],
  behaviour: 'ok' | 'fail' | 'throw' | 'unavailable' | 'probe-throws',
  supportsAutoSend = true,
): KeepaliveTransportPort {
  return {
    mode,
    label: mode,
    hint: '',
    supportsAutoSend,
    isAvailable: vi.fn(async () => {
      if (behaviour === 'probe-throws') throw new Error('probe');
      return behaviour !== 'unavailable';
    }),
    send: vi.fn(async () => {
      if (behaviour === 'throw') throw new Error(`${mode} exploded`);
      return { ok: behaviour === 'ok', mode, message: `${mode} ${behaviour}` };
    }),
  };
}

describe('AutoSendChannel', () => {
  it('probes past unusable transports', async () => {
    const channel = new AutoSendChannel([
      transport('alert-fallback', 'ok', false),
      transport('ide-command', 'probe-throws'),
      transport('acp-v3', 'ok'),
    ]);

    await channel.probe();

    expect(channel.active?.mode).toBe('acp-v3');
  });

  it('falls back to the next transport when a send fails or throws', async () => {
    for (const behaviour of ['fail', 'throw'] as const) {
      const channel = new AutoSendChannel([transport('ide-command', behaviour), transport('acp-v3', 'ok')]);

      const result = await channel.send('s', 'p', 'none');

      expect(result).toMatchObject({ ok: true, mode: 'acp-v3' });
      expect(channel.active?.mode).toBe('acp-v3');
    }
  });

  it('reports the first failure when every transport fails', async () => {
    const channel = new AutoSendChannel([transport('ide-command', 'throw'), transport('acp-v3', 'fail')]);

    const result = await channel.send('s', 'p', 'none');

    expect(result).toEqual({ ok: false, mode: 'ide-command', message: 'ide-command exploded' });
  });

  it('reports the given message and forgets the transport when none is usable', async () => {
    const ide = transport('ide-command', 'ok');
    const channel = new AutoSendChannel([ide]);
    await channel.probe();
    vi.mocked(ide.isAvailable).mockResolvedValue(false);

    const result = await channel.send('s', 'p', 'nothing usable');

    expect(result).toEqual({ ok: false, mode: 'alert-fallback', message: 'nothing usable' });
    expect(channel.active).toBeNull();
    expect(ide.send).not.toHaveBeenCalled();
  });

  it('keeps reporting the working transport while probing again', async () => {
    const ide = transport('ide-command', 'ok');
    const channel = new AutoSendChannel([ide]);
    await channel.probe();

    const again = channel.probe();

    expect(channel.active).toBe(ide);
    await again;
  });
});
