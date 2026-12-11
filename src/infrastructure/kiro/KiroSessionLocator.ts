import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SessionSummary } from '../../domain/models/SessionSnapshot';
import type { SessionSourcePort } from '../../domain/ports/SessionSourcePort';
import { SnapshotDiffCollector } from './SnapshotDiffCollector';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getOwn<T = unknown>(obj: Record<string, unknown>, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? (obj[key] as T) : undefined;
}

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

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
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
      const indexJson = await readJsonSafe(join(wsDir, '.index', 'index.json'));
      const rawEntries = indexJson ? getOwn(indexJson, 'entries') : undefined;
      if (!Array.isArray(rawEntries)) {
        continue;
      }

      for (const rawEntry of rawEntries) {
        if (!isRecord(rawEntry)) {
          continue;
        }
        const id = getOwn<string>(rawEntry, 'id');
        if (typeof id !== 'string' || !id.trim()) {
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
          title: typeof getOwn(rawEntry, 'title') === 'string' ? (getOwn<string>(rawEntry, 'title') ?? id) : id,
          workspacePaths: entryWsPaths.length > 0 ? entryWsPaths : entryRootPaths,
          status: typeof getOwn(rawEntry, 'status') === 'string' ? (getOwn<string>(rawEntry, 'status') ?? 'unknown') : 'unknown',
          createdAt: typeof getOwn(rawEntry, 'createdAt') === 'string' ? (getOwn<string>(rawEntry, 'createdAt') ?? '') : '',
          lastModifiedAt:
            typeof getOwn(rawEntry, 'lastModifiedAt') === 'string'
              ? (getOwn<string>(rawEntry, 'lastModifiedAt') ?? '')
              : '',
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
    const json = await readJsonSafe(join(sessionDir, 'session.json'));
    if (!json && !fallback?.id) {
      return null;
    }

    const id = (json && typeof getOwn(json, 'id') === 'string' ? getOwn<string>(json, 'id') : undefined) ?? fallback?.id ?? '';
    if (!id) {
      return null;
    }

    const modelId =
      (json && typeof getOwn(json, 'modelId') === 'string' ? getOwn<string>(json, 'modelId') : undefined) ??
      fallback?.modelId ??
      'unknown';

    let modelDisplay = fallback?.modelDisplay ?? modelId;
    if (json) {
      const displayObj = getOwn(json, 'contextSnapshotModelDisplay');
      const displayText = isRecord(displayObj) ? getOwn(displayObj, 'display') : undefined;
      const displayModelId = isRecord(displayObj) ? getOwn(displayObj, 'modelId') : undefined;
      const isDisplayConsistent =
        typeof displayModelId !== 'string' ||
        !displayModelId.trim() ||
        normalizeModelId(displayModelId) === normalizeModelId(modelId);
      if (typeof displayText === 'string' && displayText.trim() && isDisplayConsistent) {
        modelDisplay = displayText;
      } else {
        modelDisplay = modelId;
      }
    }

    const workspacePaths = json
      ? toStringArray(getOwn(json, 'workspacePaths'))
      : [...(fallback?.workspacePaths ?? [])];

    const rawEffortLevel = json ? getOwn(json, 'effortLevel') : undefined;
    const effortLevel =
      typeof rawEffortLevel === 'string' && rawEffortLevel.trim()
        ? rawEffortLevel.trim().toLowerCase()
        : fallback?.effortLevel;

    return {
      id,
      workspaceHash: fallback?.workspaceHash ?? '',
      title:
        (json && typeof getOwn(json, 'title') === 'string' ? getOwn<string>(json, 'title') : undefined) ??
        fallback?.title ??
        id,
      modelId,
      modelDisplay,
      ...(effortLevel ? { effortLevel } : {}),
      workspacePaths: workspacePaths.length > 0 ? workspacePaths : [...(fallback?.workspacePaths ?? [])],
      status:
        (json && typeof getOwn(json, 'status') === 'string' ? getOwn<string>(json, 'status') : undefined) ??
        fallback?.status ??
        'unknown',
      createdAt:
        (json && typeof getOwn(json, 'createdAt') === 'string' ? getOwn<string>(json, 'createdAt') : undefined) ??
        fallback?.createdAt ??
        '',
      lastModifiedAt:
        (json && typeof getOwn(json, 'lastModifiedAt') === 'string'
          ? getOwn<string>(json, 'lastModifiedAt')
          : undefined) ??
        fallback?.lastModifiedAt ??
        '',
      sessionDir,
    };
  }

  async collectSnapshotModifiedFiles(sessionDir: string): Promise<string[]> {
    return this.snapshotCollector.collectModifiedFiles(sessionDir);
  }
}
