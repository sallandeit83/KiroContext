import type { ReleaseAsset } from '../ports/UpdatePort';

export interface Semver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: string | null;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function parseSemver(raw: string): Semver | null {
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

export function normalizeVersion(raw: string): string {
  const parsed = parseSemver(raw);
  if (!parsed) {
    return raw.trim().replace(/^v/i, '');
  }
  return parsed.prerelease
    ? `${parsed.major}.${parsed.minor}.${parsed.patch}-${parsed.prerelease}`
    : `${parsed.major}.${parsed.minor}.${parsed.patch}`;
}

export function compareSemver(a: string, b: string): number {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  if (!va || !vb) {
    return 0;
  }
  if (va.major !== vb.major) {
    return va.major > vb.major ? 1 : -1;
  }
  if (va.minor !== vb.minor) {
    return va.minor > vb.minor ? 1 : -1;
  }
  if (va.patch !== vb.patch) {
    return va.patch > vb.patch ? 1 : -1;
  }
  if (va.prerelease === vb.prerelease) {
    return 0;
  }
  if (va.prerelease === null) {
    return 1;
  }
  if (vb.prerelease === null) {
    return -1;
  }
  return va.prerelease > vb.prerelease ? 1 : -1;
}

export function isNewerVersion(latest: string, current: string): boolean {
  if (!parseSemver(latest) || !parseSemver(current)) {
    return false;
  }
  return compareSemver(latest, current) > 0;
}

export function selectVsixAsset(assets: readonly ReleaseAsset[]): ReleaseAsset | null {
  const vsixAssets = assets.filter((asset) => asset.name.toLowerCase().endsWith('.vsix'));
  if (vsixAssets.length === 0) {
    return null;
  }
  const preferred = vsixAssets.find((asset) => asset.name.toLowerCase().startsWith('kiro-context'));
  return preferred ?? vsixAssets[0] ?? null;
}

export function selectSha256Asset(
  assets: readonly ReleaseAsset[],
  vsixName: string,
): ReleaseAsset | null {
  const exact = `${vsixName}.sha256`.toLowerCase();
  const byExact = assets.find((asset) => asset.name.toLowerCase() === exact);
  if (byExact) {
    return byExact;
  }
  return (
    assets.find((asset) => {
      const lower = asset.name.toLowerCase();
      return lower.endsWith('.sha256') || lower === 'sha256sums.txt';
    }) ?? null
  );
}
