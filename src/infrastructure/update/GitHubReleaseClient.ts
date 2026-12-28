import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isRecord } from '../../domain/jsonGuards';
import type { ReleaseAsset, ReleaseClientPort, ReleaseInfo } from '../../domain/ports/UpdatePort';
import {
  normalizeVersion,
  selectSha256Asset,
  selectVsixAsset,
} from '../../domain/services/VersionComparator';

export interface GitHubReleaseClientOptions {
  readonly owner: string;
  readonly repo: string;
  readonly userAgent: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

function readStringField(obj: Record<string, unknown>, key: string): string {
  if (!Object.hasOwn(obj, key)) {
    return '';
  }
  const value = obj[key];
  return typeof value === 'string' ? value : '';
}

function readNumberField(obj: Record<string, unknown>, key: string): number {
  if (!Object.hasOwn(obj, key)) {
    return 0;
  }
  const value = obj[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function parseAssets(raw: unknown): ReleaseAsset[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const assets: ReleaseAsset[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const name = readStringField(item, 'name');
    const downloadUrl = readStringField(item, 'browser_download_url');
    const size = readNumberField(item, 'size');
    if (name && downloadUrl) {
      assets.push({ name, downloadUrl, size });
    }
  }
  return assets;
}

export class GitHubReleaseClient implements ReleaseClientPort {
  private readonly apiUrl: string;
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitHubReleaseClientOptions) {
    this.apiUrl = `https://api.github.com/repos/${options.owner}/${options.repo}/releases/latest`;
    this.userAgent = options.userAgent;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async fetchLatestRelease(): Promise<ReleaseInfo | null> {
    const response = await this.fetchWithTimeout(this.apiUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': this.userAgent,
      },
    });

    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new Error(`查询 GitHub Release 失败（HTTP ${response.status}）`);
    }

    const raw: unknown = await response.json();
    if (!isRecord(raw)) {
      throw new Error('GitHub Release 响应格式异常');
    }

    const tagName = readStringField(raw, 'tag_name');
    if (!tagName) {
      return null;
    }

    const assets = parseAssets(Object.hasOwn(raw, 'assets') ? raw.assets : []);
    const vsixAsset = selectVsixAsset(assets);
    const sha256Asset = vsixAsset ? selectSha256Asset(assets, vsixAsset.name) : null;

    return {
      version: normalizeVersion(tagName),
      tagName,
      htmlUrl: readStringField(raw, 'html_url'),
      body: readStringField(raw, 'body'),
      publishedAt: readStringField(raw, 'published_at'),
      vsixAsset,
      sha256Asset,
    };
  }

  async fetchText(url: string): Promise<string> {
    const response = await this.fetchWithTimeout(url, {
      headers: { 'User-Agent': this.userAgent },
    });
    if (!response.ok) {
      throw new Error(`读取校验文件失败（HTTP ${response.status}）`);
    }
    return response.text();
  }

  async downloadAsset(
    url: string,
    destPath: string,
    onProgress?: (downloadedBytes: number, totalBytes: number) => void,
  ): Promise<void> {
    const response = await this.fetchWithTimeout(
      url,
      { headers: { 'User-Agent': this.userAgent, Accept: 'application/octet-stream' } },
      120_000,
    );
    if (!response.ok || !response.body) {
      throw new Error(`下载安装包失败（HTTP ${response.status}）`);
    }

    await mkdir(dirname(destPath), { recursive: true });
    const totalBytes = Number(response.headers.get('content-length') ?? '0') || 0;
    let downloadedBytes = 0;

    const writer = createWriteStream(destPath);
    const reader = response.body.getReader();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value && value.byteLength > 0) {
          downloadedBytes += value.byteLength;
          await new Promise<void>((resolve, reject) => {
            writer.write(value, (err) => (err ? reject(err) : resolve()));
          });
          onProgress?.(downloadedBytes, totalBytes);
        }
      }
      await new Promise<void>((resolve, reject) => {
        writer.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
    } catch (error) {
      writer.destroy();
      throw error;
    }
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number = this.timeoutMs,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.fetchImpl(url, {
        ...init,
        redirect: 'follow',
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error('连接 GitHub 超时，请检查网络或代理设置');
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
