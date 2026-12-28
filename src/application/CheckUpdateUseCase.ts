import type {
  ExtensionInstallerPort,
  ReleaseClientPort,
  ReleaseInfo,
  UpdateStateStorePort,
} from '../domain/ports/UpdatePort';
import { isNewerVersion, normalizeVersion } from '../domain/services/VersionComparator';

export const DEFAULT_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type UpdateCheckResult =
  | { readonly status: 'throttled' }
  | { readonly status: 'up-to-date'; readonly currentVersion: string; readonly latestVersion: string }
  | { readonly status: 'ignored'; readonly currentVersion: string; readonly latestVersion: string }
  | { readonly status: 'available'; readonly currentVersion: string; readonly release: ReleaseInfo }
  | { readonly status: 'error'; readonly message: string };

export type UpdateInstallResult =
  | { readonly ok: true; readonly version: string }
  | { readonly ok: false; readonly message: string; readonly fallbackUrl: string };

function extractSha256Hex(raw: string, fileName: string): string | null {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of lines) {
    const match = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/.exec(line);
    if (!match || !match[1]) {
      continue;
    }
    const hash = match[1].toLowerCase();
    const target = match[2]?.trim();
    if (!target || target === fileName) {
      return hash;
    }
  }
  return null;
}

export class CheckUpdateUseCase {
  constructor(
    private readonly currentVersion: string,
    private readonly client: ReleaseClientPort,
    private readonly store: UpdateStateStorePort,
    private readonly installer: ExtensionInstallerPort,
    private readonly checkIntervalMs: number = DEFAULT_CHECK_INTERVAL_MS,
  ) {}

  async check(options: { readonly manual: boolean; readonly nowMs?: number }): Promise<UpdateCheckResult> {
    const nowMs = options.nowMs ?? Date.now();
    if (!options.manual) {
      const elapsed = nowMs - this.store.getLastCheckedAtMs();
      if (elapsed >= 0 && elapsed < this.checkIntervalMs) {
        return { status: 'throttled' };
      }
    }

    try {
      const release = await this.client.fetchLatestRelease();
      await this.store.setLastCheckedAtMs(nowMs);

      const normalizedCurrent = normalizeVersion(this.currentVersion);
      if (!release) {
        return {
          status: 'up-to-date',
          currentVersion: normalizedCurrent,
          latestVersion: normalizedCurrent,
        };
      }

      if (!isNewerVersion(release.version, normalizedCurrent)) {
        return {
          status: 'up-to-date',
          currentVersion: normalizedCurrent,
          latestVersion: release.version,
        };
      }

      if (!options.manual && this.store.getIgnoredVersion() === release.version) {
        return {
          status: 'ignored',
          currentVersion: normalizedCurrent,
          latestVersion: release.version,
        };
      }

      return {
        status: 'available',
        currentVersion: normalizedCurrent,
        release,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { status: 'error', message };
    }
  }

  async ignoreVersion(version: string): Promise<void> {
    await this.store.setIgnoredVersion(normalizeVersion(version));
  }

  async installRelease(
    release: ReleaseInfo,
    tempDir: string,
    onProgress?: (downloadedBytes: number, totalBytes: number) => void,
  ): Promise<UpdateInstallResult> {
    if (!release.vsixAsset) {
      return {
        ok: false,
        message: '该 GitHub Release 未附带 .vsix 安装包，请前往发布页手动下载',
        fallbackUrl: release.htmlUrl,
      };
    }

    const safeDir = tempDir.replace(/[\\/]+$/, '');
    const destPath = `${safeDir}/${release.vsixAsset.name}`;

    try {
      await this.client.downloadAsset(release.vsixAsset.downloadUrl, destPath, onProgress);

      if (release.sha256Asset) {
        const checksumText = await this.client.fetchText(release.sha256Asset.downloadUrl);
        const expectedHash = extractSha256Hex(checksumText, release.vsixAsset.name);
        if (!expectedHash) {
          return {
            ok: false,
            message: '校验文件格式异常，已中止安装以保护安全',
            fallbackUrl: release.htmlUrl,
          };
        }
        const valid = await this.installer.verifySha256(destPath, expectedHash);
        if (!valid) {
          return {
            ok: false,
            message: '安装包 SHA-256 校验未通过，文件可能已损坏，请手动从 GitHub 下载',
            fallbackUrl: release.htmlUrl,
          };
        }
      }

      await this.installer.installVsix(destPath);
      return { ok: true, version: release.version };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        message: `自动更新失败：${detail}`,
        fallbackUrl: release.htmlUrl,
      };
    } finally {
      await this.installer.cleanupFile(destPath).catch(() => undefined);
    }
  }
}
