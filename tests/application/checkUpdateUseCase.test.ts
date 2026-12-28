import { describe, expect, it, vi } from 'vitest';
import {
  CheckUpdateUseCase,
  DEFAULT_CHECK_INTERVAL_MS,
} from '../../src/application/CheckUpdateUseCase';
import type {
  ExtensionInstallerPort,
  ReleaseClientPort,
  ReleaseInfo,
  UpdateStateStorePort,
} from '../../src/domain/ports/UpdatePort';

function makeRelease(version = '0.2.0', withVsix = true): ReleaseInfo {
  return {
    version,
    tagName: `v${version}`,
    htmlUrl: `https://github.com/sallandeit83/KiroContext/releases/tag/v${version}`,
    body: '新增自动更新与优化监控体验',
    publishedAt: '2026-12-28T00:00:00Z',
    vsixAsset: withVsix
      ? {
          name: `kiro-context-${version}.vsix`,
          downloadUrl: `https://github.com/sallandeit83/KiroContext/releases/download/v${version}/kiro-context-${version}.vsix`,
          size: 102400,
        }
      : null,
    sha256Asset: null,
  };
}

function makeMemoryStore(initial?: { lastCheckedAtMs?: number; ignoredVersion?: string | null }) {
  let lastCheckedAtMs = initial?.lastCheckedAtMs ?? 0;
  let ignoredVersion = initial?.ignoredVersion ?? null;
  const store: UpdateStateStorePort = {
    getLastCheckedAtMs: () => lastCheckedAtMs,
    setLastCheckedAtMs: async (ts) => {
      lastCheckedAtMs = ts;
    },
    getIgnoredVersion: () => ignoredVersion,
    setIgnoredVersion: async (ver) => {
      ignoredVersion = ver;
    },
  };
  return store;
}

describe('CheckUpdateUseCase', () => {
  it('throttles automatic checks within 24 hours but allows manual checks', async () => {
    const now = 10_000_000_000;
    const store = makeMemoryStore({ lastCheckedAtMs: now - 1000 });
    const client: ReleaseClientPort = {
      fetchLatestRelease: vi.fn().mockResolvedValue(makeRelease('0.2.0')),
      downloadAsset: vi.fn(),
      fetchText: vi.fn(),
    };
    const installer: ExtensionInstallerPort = {
      installVsix: vi.fn(),
      verifySha256: vi.fn().mockResolvedValue(true),
      cleanupFile: vi.fn(),
    };

    const useCase = new CheckUpdateUseCase('0.1.7', client, store, installer);

    const autoRes = await useCase.check({ manual: false, nowMs: now });
    expect(autoRes.status).toBe('throttled');
    expect(client.fetchLatestRelease).not.toHaveBeenCalled();

    const manualRes = await useCase.check({ manual: true, nowMs: now });
    expect(manualRes.status).toBe('available');
    expect(client.fetchLatestRelease).toHaveBeenCalledTimes(1);
    expect(store.getLastCheckedAtMs()).toBe(now);
  });

  it('respects ignored version for auto checks and bypasses it for manual checks', async () => {
    const now = DEFAULT_CHECK_INTERVAL_MS * 2;
    const store = makeMemoryStore({ ignoredVersion: '0.2.0' });
    const client: ReleaseClientPort = {
      fetchLatestRelease: vi.fn().mockResolvedValue(makeRelease('0.2.0')),
      downloadAsset: vi.fn(),
      fetchText: vi.fn(),
    };
    const installer: ExtensionInstallerPort = {
      installVsix: vi.fn(),
      verifySha256: vi.fn().mockResolvedValue(true),
      cleanupFile: vi.fn(),
    };

    const useCase = new CheckUpdateUseCase('0.1.7', client, store, installer);

    expect((await useCase.check({ manual: false, nowMs: now })).status).toBe('ignored');
    expect((await useCase.check({ manual: true, nowMs: now })).status).toBe('available');
  });

  it('returns up-to-date when no release exists or current matches latest', async () => {
    const store = makeMemoryStore();
    const client: ReleaseClientPort = {
      fetchLatestRelease: vi.fn().mockResolvedValue(makeRelease('0.1.7')),
      downloadAsset: vi.fn(),
      fetchText: vi.fn(),
    };
    const installer: ExtensionInstallerPort = {
      installVsix: vi.fn(),
      verifySha256: vi.fn().mockResolvedValue(true),
      cleanupFile: vi.fn(),
    };

    const useCase = new CheckUpdateUseCase('0.1.7', client, store, installer);
    const res = await useCase.check({ manual: true, nowMs: 1_000_000 });
    expect(res).toEqual({
      status: 'up-to-date',
      currentVersion: '0.1.7',
      latestVersion: '0.1.7',
    });
  });

  it('downloads, verifies sha256 when present, installs vsix, and cleans up temp file', async () => {
    const release: ReleaseInfo = {
      ...makeRelease('0.2.0'),
      sha256Asset: {
        name: 'kiro-context-0.2.0.vsix.sha256',
        downloadUrl: 'https://example.com/kiro-context-0.2.0.vsix.sha256',
        size: 64,
      },
    };
    const store = makeMemoryStore();
    const client: ReleaseClientPort = {
      fetchLatestRelease: vi.fn(),
      downloadAsset: vi.fn().mockResolvedValue(undefined),
      fetchText: vi
        .fn()
        .mockResolvedValue('abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789  kiro-context-0.2.0.vsix\n'),
    };
    const installer: ExtensionInstallerPort = {
      installVsix: vi.fn().mockResolvedValue(undefined),
      verifySha256: vi.fn().mockResolvedValue(true),
      cleanupFile: vi.fn().mockResolvedValue(undefined),
    };

    const useCase = new CheckUpdateUseCase('0.1.7', client, store, installer);
    const result = await useCase.installRelease(release, '/tmp/kiro-update');

    expect(result).toEqual({ ok: true, version: '0.2.0' });
    expect(client.downloadAsset).toHaveBeenCalledWith(
      release.vsixAsset!.downloadUrl,
      '/tmp/kiro-update/kiro-context-0.2.0.vsix',
      undefined,
    );
    expect(installer.verifySha256).toHaveBeenCalledWith(
      '/tmp/kiro-update/kiro-context-0.2.0.vsix',
      'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    );
    expect(installer.installVsix).toHaveBeenCalledWith('/tmp/kiro-update/kiro-context-0.2.0.vsix');
    expect(installer.cleanupFile).toHaveBeenCalledWith('/tmp/kiro-update/kiro-context-0.2.0.vsix');
  });

  it('aborts installation and returns fallbackUrl when sha256 verification fails', async () => {
    const release: ReleaseInfo = {
      ...makeRelease('0.2.0'),
      sha256Asset: {
        name: 'kiro-context-0.2.0.vsix.sha256',
        downloadUrl: 'https://example.com/sha256',
        size: 64,
      },
    };
    const store = makeMemoryStore();
    const client: ReleaseClientPort = {
      fetchLatestRelease: vi.fn(),
      downloadAsset: vi.fn().mockResolvedValue(undefined),
      fetchText: vi
        .fn()
        .mockResolvedValue('0000000000000000000000000000000000000000000000000000000000000000'),
    };
    const installer: ExtensionInstallerPort = {
      installVsix: vi.fn(),
      verifySha256: vi.fn().mockResolvedValue(false),
      cleanupFile: vi.fn().mockResolvedValue(undefined),
    };

    const useCase = new CheckUpdateUseCase('0.1.7', client, store, installer);
    const result = await useCase.installRelease(release, '/tmp/kiro-update');

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.fallbackUrl).toBe(release.htmlUrl);
    }
    expect(installer.installVsix).not.toHaveBeenCalled();
    expect(installer.cleanupFile).toHaveBeenCalledTimes(1);
  });
});
