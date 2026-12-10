import { access, copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { McpRuntimeVersions } from '../../domain/ports/McpConfigPort';

interface McpBundleManifest {
  readonly bundleVersion?: string;
  readonly fast?: {
    readonly version?: string;
    readonly sha256?: string;
  };
  readonly context?: {
    readonly version?: string;
  };
}

export interface BundledMcpSyncResult {
  readonly ok: boolean;
  readonly runtimeDir: string;
  readonly synced: boolean;
  readonly versions?: McpRuntimeVersions;
  readonly error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getOwn<T = unknown>(obj: Record<string, unknown>, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? (obj[key] as T) : undefined;
}

async function exists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function readManifest(dir: string): Promise<McpBundleManifest | null> {
  try {
    const raw = await readFile(join(dir, 'manifest.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return null;
    }
    const fastRaw = getOwn(parsed, 'fast');
    const ctxRaw = getOwn(parsed, 'context');
    return {
      bundleVersion: typeof getOwn(parsed, 'bundleVersion') === 'string'
        ? (getOwn(parsed, 'bundleVersion') as string)
        : undefined,
      fast: isRecord(fastRaw)
        ? {
            version: typeof getOwn(fastRaw, 'version') === 'string'
              ? (getOwn(fastRaw, 'version') as string)
              : undefined,
            sha256: typeof getOwn(fastRaw, 'sha256') === 'string'
              ? (getOwn(fastRaw, 'sha256') as string)
              : undefined,
          }
        : undefined,
      context: isRecord(ctxRaw)
        ? {
            version: typeof getOwn(ctxRaw, 'version') === 'string'
              ? (getOwn(ctxRaw, 'version') as string)
              : undefined,
          }
        : undefined,
    };
  } catch {
    return null;
  }
}

export async function readMcpManifestVersions(dir: string): Promise<McpRuntimeVersions | undefined> {
  const manifest = await readManifest(dir);
  if (!manifest) {
    return undefined;
  }
  const fast = manifest.fast?.version;
  const context = manifest.context?.version;
  if (!fast && !context) {
    return undefined;
  }
  return { fast, context };
}

function manifestMatches(source: McpBundleManifest | null, target: McpBundleManifest | null): boolean {
  if (!source || !target) {
    return false;
  }
  if (!source.bundleVersion || source.bundleVersion !== target.bundleVersion) {
    return false;
  }
  if (source.fast?.sha256 && source.fast.sha256 !== target.fast?.sha256) {
    return false;
  }
  return true;
}

async function copyDirectoryRecursive(
  srcDir: string,
  dstDir: string,
  skipRootFile?: string,
): Promise<void> {
  await mkdir(dstDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (skipRootFile && entry.name === skipRootFile) {
      continue;
    }
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirectoryRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      await copyFile(srcPath, dstPath);
    }
  }
}

export class BundledMcpRuntimeSyncer {
  async sync(bundledDir: string, managedDir: string): Promise<BundledMcpSyncResult> {
    const [fastOk, ctxOk] = await Promise.all([
      exists(join(bundledDir, 'fast', 'mcp-server.mjs')),
      exists(join(bundledDir, 'context', 'server.js')),
    ]);
    if (!fastOk || !ctxOk) {
      return {
        ok: false,
        runtimeDir: managedDir,
        synced: false,
        error: 'Bundled MCP runtime is missing fast/mcp-server.mjs or context/server.js',
      };
    }

    const srcManifest = await readManifest(bundledDir);
    const versions: McpRuntimeVersions | undefined =
      srcManifest?.fast?.version || srcManifest?.context?.version
        ? { fast: srcManifest.fast?.version, context: srcManifest.context?.version }
        : undefined;

    const [dstFastOk, dstCtxOk, dstPkgOk, dstManifest] = await Promise.all([
      exists(join(managedDir, 'fast', 'mcp-server.mjs')),
      exists(join(managedDir, 'context', 'server.js')),
      exists(join(managedDir, 'package.json')),
      readManifest(managedDir),
    ]);

    if (dstFastOk && dstCtxOk && dstPkgOk && manifestMatches(srcManifest, dstManifest)) {
      return {
        ok: true,
        runtimeDir: managedDir,
        synced: false,
        versions,
      };
    }

    try {
      // Copy all runtime files first, then commit manifest.json last so partial syncs auto-heal
      await copyDirectoryRecursive(bundledDir, managedDir, 'manifest.json');
      if (await exists(join(bundledDir, 'manifest.json'))) {
        const manifestRaw = await readFile(join(bundledDir, 'manifest.json'), 'utf8');
        await writeFile(join(managedDir, 'manifest.json'), manifestRaw, 'utf8');
      }
      return {
        ok: true,
        runtimeDir: managedDir,
        synced: true,
        versions,
      };
    } catch (err) {
      return {
        ok: false,
        runtimeDir: managedDir,
        synced: false,
        versions,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
