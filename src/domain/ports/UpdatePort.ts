export interface ReleaseAsset {
  readonly name: string;
  readonly downloadUrl: string;
  readonly size: number;
}

export interface ReleaseInfo {
  readonly version: string;
  readonly tagName: string;
  readonly htmlUrl: string;
  readonly body: string;
  readonly publishedAt: string;
  readonly vsixAsset: ReleaseAsset | null;
  readonly sha256Asset: ReleaseAsset | null;
}

export interface ReleaseClientPort {
  fetchLatestRelease(): Promise<ReleaseInfo | null>;
  downloadAsset(
    url: string,
    destPath: string,
    onProgress?: (downloadedBytes: number, totalBytes: number) => void,
  ): Promise<void>;
  fetchText(url: string): Promise<string>;
}

export interface UpdateStateStorePort {
  getLastCheckedAtMs(): number;
  setLastCheckedAtMs(timestampMs: number): Promise<void>;
  getIgnoredVersion(): string | null;
  setIgnoredVersion(version: string | null): Promise<void>;
}

export interface ExtensionInstallerPort {
  installVsix(vsixPath: string): Promise<void>;
  verifySha256(filePath: string, expectedHex: string): Promise<boolean>;
  cleanupFile(filePath: string): Promise<void>;
}
