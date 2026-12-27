import { describe, expect, it } from 'vitest';
import { SessionId } from '../../src/domain/value-objects/SessionId';
import { ContextUsage } from '../../src/domain/value-objects/ContextUsage';
import { TtlWindow } from '../../src/domain/value-objects/TtlWindow';

describe('Domain Value Objects', () => {
  it('creates SessionId and formats short display id', () => {
    const id = SessionId.create('sess_9696a7bd-d259-4876-b77d-cc8c021e4eda');
    expect(id.value).toBe('sess_9696a7bd-d259-4876-b77d-cc8c021e4eda');
    expect(id.short()).toBe('sess_9696...eda');
    expect(() => SessionId.create('   ')).toThrow();
  });

  it('clamps ContextUsage percentage into [0, 100]', () => {
    expect(ContextUsage.create(24.65).percentage).toBe(24.65);
    expect(ContextUsage.create(-5).percentage).toBe(0);
    expect(ContextUsage.create(120).percentage).toBe(100);
  });

  it('computes remaining seconds and four-tier TTL health status', () => {
    const ttl = TtlWindow.create({ ttlSec: 300, source: 'default', confidence: 'low' });
    const anchor = 1_000_000;

    expect(ttl.remainingSecAt(anchor, anchor + 60_000)).toBe(240);
    expect(ttl.statusAt(anchor, anchor + 60_000)).toBe('safe');

    // Warn band: last 90s to 31s
    expect(ttl.statusAt(anchor, anchor + 220_000)).toBe('warn');

    // Danger band: last 30s to 1s
    expect(ttl.statusAt(anchor, anchor + 280_000)).toBe('danger');

    // Expired: <= 0s
    expect(ttl.remainingSecAt(anchor, anchor + 310_000)).toBe(0);
    expect(ttl.statusAt(anchor, anchor + 310_000)).toBe('expired');
  });
});
