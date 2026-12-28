import { describe, expect, it, vi } from 'vitest';
import { GitHubReleaseClient } from '../../src/infrastructure/update/GitHubReleaseClient';

describe('GitHubReleaseClient', () => {
  it('parses latest release payload and selects vsix and sha256 assets', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v0.2.0',
        html_url: 'https://github.com/sallandeit83/KiroContext/releases/tag/v0.2.0',
        body: '发布说明内容',
        published_at: '2026-12-28T00:00:00Z',
        assets: [
          {
            name: 'kiro-context-0.2.0.vsix',
            browser_download_url:
              'https://github.com/sallandeit83/KiroContext/releases/download/v0.2.0/kiro-context-0.2.0.vsix',
            size: 123456,
          },
          {
            name: 'kiro-context-0.2.0.vsix.sha256',
            browser_download_url:
              'https://github.com/sallandeit83/KiroContext/releases/download/v0.2.0/kiro-context-0.2.0.vsix.sha256',
            size: 90,
          },
        ],
      }),
    });

    const client = new GitHubReleaseClient({
      owner: 'sallandeit83',
      repo: 'KiroContext',
      userAgent: 'KiroContext/0.1.7',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const release = await client.fetchLatestRelease();
    expect(release).not.toBeNull();
    expect(release?.version).toBe('0.2.0');
    expect(release?.tagName).toBe('v0.2.0');
    expect(release?.vsixAsset?.name).toBe('kiro-context-0.2.0.vsix');
    expect(release?.sha256Asset?.name).toBe('kiro-context-0.2.0.vsix.sha256');
  });

  it('returns null when repository has no releases yet (404)', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      statusText: 'Not Found',
    });

    const client = new GitHubReleaseClient({
      owner: 'sallandeit83',
      repo: 'KiroContext',
      userAgent: 'KiroContext/0.1.7',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(await client.fetchLatestRelease()).toBeNull();
  });
});
