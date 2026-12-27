import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BundledMcpRuntimeSyncer } from '../../src/infrastructure/mcp/BundledMcpRuntimeSyncer';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createMockBundle(
  dir: string,
  bundleVersion: string,
  fastVersion: string,
  contextVersion: string,
): Promise<void> {
  await mkdir(join(dir, 'fast'), { recursive: true });
  await mkdir(join(dir, 'context', 'lib'), { recursive: true });
  await mkdir(join(dir, 'hooks'), { recursive: true });
  await writeFile(join(dir, 'fast', 'mcp-server.mjs'), `// fast ${fastVersion}`, 'utf8');
  await writeFile(join(dir, 'context', 'server.js'), `// context ${contextVersion}`, 'utf8');
  await writeFile(join(dir, 'context', 'lib', 'tools.js'), '// tools', 'utf8');
  await writeFile(join(dir, 'hooks', 'compile-cache.mjs'), '// compile cache', 'utf8');
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'kiro-context-mcp-runtime', version: contextVersion, type: 'module' }),
    'utf8',
  );
  await writeFile(
    join(dir, 'manifest.json'),
    JSON.stringify({
      bundleVersion,
      fast: { version: fastVersion, sha256: `sha-${fastVersion}` },
      context: { version: contextVersion },
    }),
    'utf8',
  );
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('BundledMcpRuntimeSyncer', () => {
  it('syncs bundled MCP runtime on first run, skips when manifest matches, and refreshes on version upgrade', async () => {
    const root = await makeTempDir('kc-mcp-sync-');
    const bundledDir = join(root, 'bundled');
    const managedDir = join(root, 'managed');

    await createMockBundle(bundledDir, 'fast-0.3.5+context-1.21.15', '0.3.5', '1.21.15');

    const syncer = new BundledMcpRuntimeSyncer();
    const first = await syncer.sync(bundledDir, managedDir);
    expect(first.ok).toBe(true);
    expect(first.synced).toBe(true);
    expect(first.runtimeDir).toBe(managedDir);
    expect(first.versions).toEqual({ fast: '0.3.5', context: '1.21.15' });
    expect(await readFile(join(managedDir, 'fast', 'mcp-server.mjs'), 'utf8')).toBe('// fast 0.3.5');
    expect(await readFile(join(managedDir, 'context', 'lib', 'tools.js'), 'utf8')).toBe('// tools');

    // Second run with same manifest should be a fast no-op
    const second = await syncer.sync(bundledDir, managedDir);
    expect(second.ok).toBe(true);
    expect(second.synced).toBe(false);
    expect(second.versions).toEqual({ fast: '0.3.5', context: '1.21.15' });

    // Upgrade bundled version -> should re-sync updated files into stable managedDir
    await createMockBundle(bundledDir, 'fast-0.4.1+context-1.22.17', '0.4.1', '1.22.17');
    const third = await syncer.sync(bundledDir, managedDir);
    expect(third.ok).toBe(true);
    expect(third.synced).toBe(true);
    expect(third.versions).toEqual({ fast: '0.4.1', context: '1.22.17' });
    expect(await readFile(join(managedDir, 'fast', 'mcp-server.mjs'), 'utf8')).toBe('// fast 0.4.1');
  });

  it('returns ok=false cleanly when bundled source is missing or incomplete', async () => {
    const root = await makeTempDir('kc-mcp-sync-missing-');
    const syncer = new BundledMcpRuntimeSyncer();

    const missing = await syncer.sync(join(root, 'nope'), join(root, 'managed'));
    expect(missing.ok).toBe(false);
    expect(missing.synced).toBe(false);
  });
});
