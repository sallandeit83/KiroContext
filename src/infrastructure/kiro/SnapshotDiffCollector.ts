import { readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';

async function walkFiles(baseDir: string, currentDir: string, out: Set<string>): Promise<void> {
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(baseDir, fullPath, out);
    } else if (entry.isFile() && entry.name !== '.hash') {
      const relPath = relative(baseDir, fullPath).replace(/\\/g, '/');
      if (relPath) {
        out.add(relPath);
      }
    }
  }
}

export class SnapshotDiffCollector {
  async collectModifiedFiles(sessionDir: string): Promise<string[]> {
    const snapshotsRoot = join(sessionDir, 'snapshots');
    let snapshotDirs;
    try {
      snapshotDirs = await readdir(snapshotsRoot, { withFileTypes: true });
    } catch {
      return [];
    }

    const uniquePaths = new Set<string>();
    for (const dirent of snapshotDirs) {
      if (!dirent.isDirectory()) {
        continue;
      }
      const snapDir = join(snapshotsRoot, dirent.name);
      await walkFiles(snapDir, snapDir, uniquePaths);
    }

    return [...uniquePaths].sort();
  }
}
