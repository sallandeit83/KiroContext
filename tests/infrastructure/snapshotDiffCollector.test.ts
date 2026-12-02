import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SnapshotDiffCollector } from '../../src/infrastructure/kiro/SnapshotDiffCollector';

describe('SnapshotDiffCollector', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('collects deduplicated relative file paths from snapshots/<hash>/ excluding .hash marker', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'kiro-snap-'));
    tempDirs.push(sessionDir);

    const snap1 = join(sessionDir, 'snapshots', 'a1b2c3');
    const snap2 = join(sessionDir, 'snapshots', 'd4e5f6');
    mkdirSync(join(snap1, 'src', 'order'), { recursive: true });
    mkdirSync(join(snap2, 'src', 'order'), { recursive: true });

    writeFileSync(join(snap1, '.hash'), '1f0b74e92165958a');
    writeFileSync(join(snap1, 'src', 'order', 'OrderService.ts'), '// old');
    writeFileSync(join(snap2, '.hash'), '1f0b74e92165958a');
    writeFileSync(join(snap2, 'src', 'order', 'OrderService.ts'), '// older');
    writeFileSync(join(snap2, 'README.md'), '# readme');

    const collector = new SnapshotDiffCollector();
    const files = await collector.collectModifiedFiles(sessionDir);

    expect(files).toEqual(['README.md', 'src/order/OrderService.ts']);
  });
});
