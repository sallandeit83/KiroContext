import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getOwn, getString, isRecord } from '../../domain/jsonGuards';
import type { SessionSummary } from '../../domain/models/SessionSnapshot';
import type { SessionSourcePort } from '../../domain/ports/SessionSourcePort';
import { readJsonRecord } from '../fsSafe';
import { SnapshotDiffCollector } from './SnapshotDiffCollector';

function normalizePath(rawPath: string): string {
  const unified = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return unified.toLowerCase();
}

function normalizeModelId(raw: string): string {
  return raw.trim().toLowerCase().replace(/^qdev::/, '');
}

function toStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

export class KiroSessionLocator implements SessionSourcePort {
  private readonly kiroHome: string;
  private readonly snapshotCollector: SnapshotDiffCollector;

  constructor(kiroHome?: string, snapshotCollector?: SnapshotDiffCollector) {
    this.kiroHome = kiroHome?.trim() ? kiroHome.trim() : join(homedir(), '.kiro');
    this.snapshotCollector = snapshotCollector ?? new SnapshotDiffCollector();
  }

  async listWorkspaceSessions(workspacePaths: readonly string[]): Promise<SessionSummary[]> {
    const sessionsRoot = join(this.kiroHome, 'sessions');
    const targetPaths = new Set(workspacePaths.map(normalizePath).filter(Boolean));

    let wsHashEntries;
    try {
      wsHashEntries = await readdir(sessionsRoot, { withFileTypes: true });
    } catch {
      return [];
    }

    const matched: SessionSummary[] = [];

    for (const dirent of wsHashEntries) {
      if (!dirent.isDirectory()) {
        continue;
      }
      const wsHash = dirent.name;
      const wsDir = join(sessionsRoot, wsHash);
      const indexJson = await readJsonRecord(join(wsDir, '.index', 'index.json'));
      const rawEntries = indexJson ? getOwn(indexJson, 'entries') : undefined;
      if (!Array.isArray(rawEntries)) {
        continue;
      }

      for (const rawEntry of rawEntries) {
        if (!isRecord(rawEntry)) {
          continue;
        }
        const id = getString(rawEntry, 'id');
        if (!id?.trim()) {
          continue;
        }

        const entryWsPaths = toStringArray(getOwn(rawEntry, 'workspacePaths'));
        const entryRootPaths = toStringArray(getOwn(rawEntry, 'rootPaths'));
        const allPaths = [...entryWsPaths, ...entryRootPaths];

        if (targetPaths.size > 0) {
          const matchesWorkspace = allPaths.some((p) => targetPaths.has(normalizePath(p)));
          if (!matchesWorkspace) {
            continue;
          }
        }

        const sessionDir = join(wsDir, id);
        const fallback: Partial<SessionSummary> = {
          id,
          workspaceHash: wsHash,
          title: getString(rawEntry, 'title') ?? id,
          workspacePaths: entryWsPaths.length > 0 ? entryWsPaths : entryRootPaths,
          status: getString(rawEntry, 'status') ?? 'unknown',
          createdAt: getString(rawEntry, 'createdAt') ?? '',
          lastModifiedAt: getString(rawEntry, 'lastModifiedAt') ?? '',
          sessionDir,
        };

        const detailed = await this.readSessionMeta(sessionDir, fallback);
        if (detailed) {
          matched.push(detailed);
        }
      }
    }

    matched.sort((a, b) => {
      const timeB = Date.parse(b.lastModifiedAt) || 0;
      const timeA = Date.parse(a.lastModifiedAt) || 0;
      return timeB - timeA;
    });

    return matched;
  }

  async readSessionMeta(
    sessionDir: string,
    fallback?: Partial<SessionSummary>,
  ): Promise<SessionSummary | null> {
    const json = await readJsonRecord(join(sessionDir, 'session.json'));
    if (!json && !fallback?.id) {
      return null;
    }
    const field = (key: string): string | undefined => (json ? getString(json, key) : undefined);

    const id = field('id') ?? fallback?.id ?? '';
    if (!id) {
      return null;
    }

    const modelId = field('modelId') ?? fallback?.modelId ?? 'unknown';

    let modelDisplay = fallback?.modelDisplay ?? modelId;
    if (json) {
      const displayObj = getOwn(json, 'contextSnapshotModelDisplay');
      const displayText = isRecord(displayObj) ? getString(displayObj, 'display') : undefined;
      const displayModelId = isRecord(displayObj) ? getString(displayObj, 'modelId') : undefined;
      const isDisplayConsistent =
        !displayModelId?.trim() || normalizeModelId(displayModelId) === normalizeModelId(modelId);
      modelDisplay = displayText?.trim() && isDisplayConsistent ? displayText : modelId;
    }

    const workspacePaths = json
      ? toStringArray(getOwn(json, 'workspacePaths'))
      : [...(fallback?.workspacePaths ?? [])];

    const effortLevel = field('effortLevel')?.trim().toLowerCase() || fallback?.effortLevel;

    return {
      id,
      workspaceHash: fallback?.workspaceHash ?? '',
      title: field('title') ?? fallback?.title ?? id,
      modelId,
      modelDisplay,
      ...(effortLevel ? { effortLevel } : {}),
      workspacePaths: workspacePaths.length > 0 ? workspacePaths : [...(fallback?.workspacePaths ?? [])],
      status: field('status') ?? fallback?.status ?? 'unknown',
      createdAt: field('createdAt') ?? fallback?.createdAt ?? '',
      lastModifiedAt: field('lastModifiedAt') ?? fallback?.lastModifiedAt ?? '',
      sessionDir,
    };
  }

  async collectSnapshotModifiedFiles(sessionDir: string): Promise<string[]> {
    return this.snapshotCollector.collectModifiedFiles(sessionDir);
  }
}
