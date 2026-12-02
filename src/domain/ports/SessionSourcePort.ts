import type { SessionSummary } from '../models/SessionSnapshot';

export interface SessionSourcePort {
  listWorkspaceSessions(workspacePaths: readonly string[]): Promise<SessionSummary[]>;
  readSessionMeta(sessionDir: string, fallback?: Partial<SessionSummary>): Promise<SessionSummary | null>;
  collectSnapshotModifiedFiles(sessionDir: string): Promise<string[]>;
}
