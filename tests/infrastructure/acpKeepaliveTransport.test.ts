import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AcpKeepaliveTransport,
  type AcpPromptRunner,
} from '../../src/infrastructure/keepalive/AcpKeepaliveTransport';

const tempDirs: string[] = [];

async function makeTempKiroHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kiro-acp-test-'));
  tempDirs.push(dir);
  await mkdir(join(dir, 'session-leases'), { recursive: true });
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('AcpKeepaliveTransport', () => {
  it('refuses cross-process send when an active kiro-ide lease PID is alive', async () => {
    const kiroHome = await makeTempKiroHome();
    await writeFile(
      join(kiroHome, 'session-leases', 'sess_live.lease'),
      JSON.stringify({ v: 1, pid: 43210, clientName: 'kiro-ide' }),
      'utf8',
    );

    const runner: AcpPromptRunner = {
      isCliAvailable: vi.fn(async () => true),
      sendPromptV3: vi.fn(async () => ({ ok: true, message: 'sent' })),
    };

    const transport = new AcpKeepaliveTransport({
      kiroHome,
      cwd: kiroHome,
      isPidAlive: (pid) => pid === 43210,
      runner,
    });

    const result = await transport.send('sess_live', '仅回复 OK');
    expect(result.ok).toBe(false);
    expect(result.mode).toBe('acp-v3');
    expect(result.message).toContain('租约');
    expect(runner.sendPromptV3).not.toHaveBeenCalled();
  });

  it('allows send via v3 engine when lease file is stale (dead PID) or absent', async () => {
    const kiroHome = await makeTempKiroHome();
    await writeFile(
      join(kiroHome, 'session-leases', 'sess_stale.lease'),
      JSON.stringify({ v: 1, pid: 99999, clientName: 'kiro-ide' }),
      'utf8',
    );

    const runner: AcpPromptRunner = {
      isCliAvailable: vi.fn(async () => true),
      sendPromptV3: vi.fn(async () => ({ ok: true, message: 'ACP v3 已发送' })),
    };

    const transport = new AcpKeepaliveTransport({
      kiroHome,
      cwd: 'd:/Work/KiroContext',
      isPidAlive: () => false,
      runner,
    });

    const staleRes = await transport.send('sess_stale', '仅回复 OK');
    expect(staleRes.ok).toBe(true);
    expect(staleRes.mode).toBe('acp-v3');
    expect(runner.sendPromptV3).toHaveBeenCalledWith({
      sessionId: 'sess_stale',
      promptText: '仅回复 OK',
      cwd: 'd:/Work/KiroContext',
    });

    const noLeaseRes = await transport.send('sess_free', '仅回复 OK');
    expect(noLeaseRes.ok).toBe(true);
  });

  it('delegates availability check to CLI probe and propagates runner failures safely', async () => {
    const kiroHome = await makeTempKiroHome();
    const runner: AcpPromptRunner = {
      isCliAvailable: vi.fn(async () => false),
      sendPromptV3: vi.fn(async () => {
        throw new Error('acp timeout');
      }),
    };

    const transport = new AcpKeepaliveTransport({
      kiroHome,
      cwd: kiroHome,
      isPidAlive: () => false,
      runner,
    });

    expect(await transport.isAvailable()).toBe(false);
    const res = await transport.send('sess_err', '仅回复 OK');
    expect(res.ok).toBe(false);
    expect(res.message).toContain('acp timeout');
  });
});
