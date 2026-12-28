import { describe, expect, it } from 'vitest';
import {
  compareSemver,
  isNewerVersion,
  parseSemver,
  selectSha256Asset,
  selectVsixAsset,
} from '../../src/domain/services/VersionComparator';

describe('VersionComparator', () => {
  it('parses standard and v-prefixed semantic versions', () => {
    expect(parseSemver('0.1.7')).toEqual({ major: 0, minor: 1, patch: 7, prerelease: null });
    expect(parseSemver('v1.2.3')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: null });
    expect(parseSemver('v2.0.0-beta.1')).toEqual({
      major: 2,
      minor: 0,
      patch: 0,
      prerelease: 'beta.1',
    });
    expect(parseSemver('invalid')).toBeNull();
  });

  it('compares major, minor, patch, and prerelease versions accurately', () => {
    expect(compareSemver('0.1.8', '0.1.7')).toBe(1);
    expect(compareSemver('0.2.0', '0.1.9')).toBe(1);
    expect(compareSemver('1.0.0', '0.9.9')).toBe(1);
    expect(compareSemver('v0.1.7', '0.1.7')).toBe(0);
    expect(compareSemver('0.1.7', '0.1.8')).toBe(-1);
    expect(compareSemver('0.2.0', '0.2.0-beta.1')).toBe(1);
    expect(compareSemver('0.2.0-beta.1', '0.2.0')).toBe(-1);
  });

  it('reports isNewerVersion only when latest is strictly greater than current', () => {
    expect(isNewerVersion('v0.2.0', '0.1.7')).toBe(true);
    expect(isNewerVersion('0.1.7', '0.1.7')).toBe(false);
    expect(isNewerVersion('0.1.6', '0.1.7')).toBe(false);
    expect(isNewerVersion('not-a-version', '0.1.7')).toBe(false);
  });

  it('selects kiro-context vsix asset and matching sha256 asset', () => {
    const assets = [
      { name: 'notes.txt', downloadUrl: 'https://example.com/notes.txt', size: 120 },
      { name: 'other.vsix', downloadUrl: 'https://example.com/other.vsix', size: 1000 },
      {
        name: 'kiro-context-0.2.0.vsix',
        downloadUrl: 'https://example.com/kiro-context-0.2.0.vsix',
        size: 500000,
      },
      {
        name: 'kiro-context-0.2.0.vsix.sha256',
        downloadUrl: 'https://example.com/kiro-context-0.2.0.vsix.sha256',
        size: 64,
      },
    ];

    const vsix = selectVsixAsset(assets);
    expect(vsix?.name).toBe('kiro-context-0.2.0.vsix');

    const sha = selectSha256Asset(assets, vsix!.name);
    expect(sha?.name).toBe('kiro-context-0.2.0.vsix.sha256');
  });

  it('falls back to any .vsix asset when prefix does not match', () => {
    const assets = [
      { name: 'custom-build.vsix', downloadUrl: 'https://example.com/custom.vsix', size: 2048 },
    ];
    expect(selectVsixAsset(assets)?.name).toBe('custom-build.vsix');
  });
});
