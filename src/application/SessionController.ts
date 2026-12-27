/**
 * Owns which session is monitored and everything known about it.
 * Session and log changes run one at a time through `enqueue`. Automatic sends run outside this queue.
 */
import type { ExternalFixedPromptStats } from '../domain/models/ContextComposition';
import type { ParsedSessionEvent, SessionSummary } from '../domain/models/SessionSnapshot';
import type { EffortChangeRecord, EffortHistoryPort } from '../domain/ports/EffortHistoryPort';
import type { FixedPromptSourcePort } from '../domain/ports/FixedPromptSourcePort';
import type { AgyDartStatusSnapshot, McpConfigPort, ToolSavingsSummary } from '../domain/ports/McpConfigPort';
import type { SessionLogDelta, SessionLogPort } from '../domain/ports/SessionLogPort';
import type { SessionSourcePort } from '../domain/ports/SessionSourcePort';
import { computeEffortChangeTimestampMs, mergeEventsWithEffortChanges } from '../domain/services/EffortChanges';
import { ToolSavingsAggregator } from '../domain/services/ToolSavingsAggregator';
import type { AutomationController } from './AutomationController';
import type { MonitorActiveSessionUseCase, SessionMonitorState } from './MonitorActiveSessionUseCase';
import type { Notice } from './Notice';

export interface ActiveSession {
  summary: SessionSummary;
  events: ParsedSessionEvent[];
  effortChanges: EffortChangeRecord[];
  snapshotFiles: string[];
  monitor: SessionMonitorState;
  toolSavings: ToolSavingsSummary | undefined;
}

/** Adapters that are rebuilt when the settings change. */
export interface SessionSources {
  readonly sessions: SessionSourcePort;
  readonly fixedPrompts: FixedPromptSourcePort;
  readonly mcp: McpConfigPort;
}

export interface SessionControllerDeps extends SessionSources {
  readonly log: SessionLogPort;
  readonly effortHistory: EffortHistoryPort;
  readonly monitorUseCase: MonitorActiveSessionUseCase;
  readonly automation: AutomationController;
  readonly workspacePaths: () => readonly string[];
  readonly explicitTtlSec: () => number;
  readonly onChange: () => void;
  readonly onNotice: (notice: Notice) => void;
}

type SessionInputs = Omit<ActiveSession, 'monitor' | 'toolSavings'>;

const UNKNOWN_MCP_STATUS: AgyDartStatusSnapshot = {
  pluginPath: '',
  pluginInstalled: false,
  fast: { name: 'fast', status: 'missing', scope: 'none' },
  context: { name: 'context', status: 'missing', scope: 'none' },
  steeringInstalled: false,
};

const listSignature = (sessions: readonly SessionSummary[]): string =>
  sessions
    .map((s) => `${s.id}:${s.title}:${s.modelId}:${s.modelDisplay}:${s.effortLevel ?? ''}:${s.status}`)
    .join('|');

const touchesFiles = (delta: SessionLogDelta): boolean =>
  delta.wasReset ||
  delta.events.some((e) => e.type === 'tool_call' || e.type === 'tool_result' || e.type === 'turn_end');

export class SessionController {
  private readonly savingsAggregator = new ToolSavingsAggregator();
  private deps: SessionControllerDeps;
  private sessionList: SessionSummary[] = [];
  private pinnedSessionId: string | null = null;
  private current: ActiveSession | null = null;
  private fixedPromptStats: ExternalFixedPromptStats | undefined;
  private mcp: AgyDartStatusSnapshot = UNKNOWN_MCP_STATUS;
  private tail: Promise<unknown> = Promise.resolve();
  private logReadQueued = false;
  private disposed = false;

  constructor(deps: SessionControllerDeps) {
    this.deps = deps;
  }

  get sessions(): readonly SessionSummary[] {
    return this.sessionList;
  }

  get selectionMode(): 'auto' | 'manual' {
    return this.pinnedSessionId === null ? 'auto' : 'manual';
  }

  get active(): Readonly<ActiveSession> | null {
    return this.current;
  }

  get mcpStatus(): AgyDartStatusSnapshot {
    return this.mcp;
  }

  reconfigure(sources: SessionSources): void {
    this.deps = { ...this.deps, ...sources };
  }

  /** 'auto' follows the newest session; an id pins that session. */
  select(sessionId: string): Promise<void> {
    this.pinnedSessionId = sessionId === 'auto' ? null : sessionId;
    return this.refresh();
  }

  /** Rescans everything: session list, MCP status, fixed prompts, send channels and the log. */
  refresh(): Promise<void> {
    return this.enqueue(async () => {
      const workspacePaths = this.deps.workspacePaths();
      const [sessions, mcp, fixedPrompts] = await Promise.all([
        this.deps.sessions.listWorkspaceSessions(workspacePaths),
        this.deps.mcp.detect(workspacePaths),
        this.deps.fixedPrompts.collect(workspacePaths),
        this.deps.automation.probe(),
      ]);
      this.sessionList = sessions;
      this.mcp = mcp;
      this.fixedPromptStats = fixedPrompts;

      const target = this.pickTarget();
      if (!target) {
        this.detach();
      } else if (this.current?.summary.id !== target.id) {
        await this.attach(target);
      } else {
        const active = this.current;
        active.snapshotFiles = await this.deps.sessions.collectSnapshotModifiedFiles(target.sessionDir);
        const delta = await this.deps.log.readIncremental();
        this.append(active, delta);
        await this.adopt(active, target, delta.events);
        await this.recompute(active);
      }
    });
  }

  /** Cheap periodic check for new or changed sessions. */
  discover(): Promise<void> {
    return this.enqueue(async () => {
      const before = listSignature(this.sessionList);
      this.sessionList = await this.deps.sessions.listWorkspaceSessions(this.deps.workspacePaths());

      const newest = this.sessionList[0];
      if (this.pinnedSessionId === null && newest && newest.id !== this.current?.summary.id) {
        await this.attach(newest);
        return;
      }
      const latest = this.sessionList.find((s) => s.id === this.current?.summary.id);
      if (latest && (await this.applyMeta(latest))) {
        return;
      }
      if (listSignature(this.sessionList) !== before) {
        this.deps.onChange();
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.deps.log.dispose();
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const run = this.tail.then(async () => {
      if (!this.disposed) {
        await job();
      }
    });
    // Logged here because timers and file events do not await the result
    this.tail = run.catch((error: unknown) => console.warn('[KiroContext] 会话刷新失败', error));
    return run;
  }

  private pickTarget(): SessionSummary | undefined {
    // An empty list may be momentary (index being rewritten), so the pin survives it
    if (this.sessionList.length === 0) {
      return undefined;
    }
    const pinned = this.sessionList.find((s) => s.id === this.pinnedSessionId);
    if (pinned) {
      return pinned;
    }
    this.pinnedSessionId = null;
    return this.sessionList[0];
  }

  private detach(): void {
    this.deps.log.dispose();
    this.current = null;
    this.deps.automation.onSessionAttached(null);
    this.deps.onChange();
  }

  /** Builds the complete state first and swaps it in at once. */
  private async attach(summary: SessionSummary): Promise<void> {
    const effortChanges = await this.deps.effortHistory.recordEffortLevel(
      summary.id,
      summary.effortLevel,
      Date.parse(summary.lastModifiedAt) || Date.now(),
    );
    const snapshotFiles = await this.deps.sessions.collectSnapshotModifiedFiles(summary.sessionDir);
    this.deps.log.attachSession(summary.sessionDir);
    let inputs: SessionInputs;
    let monitor: SessionMonitorState;
    try {
      const initial = await this.deps.log.readIncremental();
      inputs = { summary, events: [...initial.events], effortChanges, snapshotFiles };
      monitor = await this.evaluate(inputs);
    } catch (error) {
      // The log already points at the new session, so the previous one must not stay current
      this.detach();
      throw error;
    }
    if (this.disposed) {
      return;
    }

    this.current = { ...inputs, monitor, toolSavings: undefined };
    this.deps.automation.onSessionAttached(summary.id, inputs.events.length);
    this.publish(this.current);
    this.deps.log.startWatching(
      () => this.onLogChanged(),
      undefined,
      undefined,
      () => void this.onMetaChanged(),
    );
  }

  private onLogChanged(): void {
    if (this.logReadQueued) {
      return;
    }
    this.logReadQueued = true;
    void this.enqueue(async () => {
      this.logReadQueued = false;
      const delta = await this.deps.log.readIncremental();
      const active = this.current;
      if (!active || (!delta.wasReset && delta.events.length === 0)) {
        return;
      }
      this.append(active, delta);
      const meta = await this.deps.sessions.readSessionMeta(active.summary.sessionDir, active.summary);
      if (meta && meta.id === active.summary.id) {
        await this.adopt(active, meta, delta.events);
      }
      if (touchesFiles(delta)) {
        active.snapshotFiles = await this.deps.sessions.collectSnapshotModifiedFiles(active.summary.sessionDir);
      }
      await this.recompute(active);
    });
  }

  private onMetaChanged(): Promise<void> {
    return this.enqueue(async () => {
      const active = this.current;
      if (!active) {
        return;
      }
      const latest = await this.deps.sessions.readSessionMeta(active.summary.sessionDir, active.summary);
      if (latest) {
        await this.applyMeta(latest);
      }
    });
  }

  /** Reacts to a changed session.json or index entry. Returns false when nothing visible changed. */
  private async applyMeta(latest: SessionSummary): Promise<boolean> {
    const active = this.current;
    if (!active || latest.id !== active.summary.id) {
      return false;
    }
    const prev = active.summary;
    const needsRecompute =
      prev.modelId !== latest.modelId ||
      (Boolean(latest.effortLevel) && prev.effortLevel !== latest.effortLevel);
    if (
      !needsRecompute &&
      prev.modelDisplay === latest.modelDisplay &&
      prev.title === latest.title &&
      prev.status === latest.status &&
      prev.lastModifiedAt === latest.lastModifiedAt
    ) {
      return false;
    }

    await this.adopt(active, latest, []);
    if (needsRecompute) {
      await this.recompute(active);
    } else {
      this.deps.onChange();
    }
    return true;
  }

  private append(active: ActiveSession, delta: SessionLogDelta): void {
    if (delta.wasReset) {
      active.events = [...delta.events];
    } else {
      for (const event of delta.events) {
        active.events.push(event);
      }
    }
  }

  /** Takes over newer metadata and remembers a thinking-effort change, which the log does not record. */
  private async adopt(
    active: ActiveSession,
    summary: SessionSummary,
    newEvents: readonly ParsedSessionEvent[],
  ): Promise<void> {
    const previousEffort = active.summary.effortLevel;
    active.summary = summary;
    this.sessionList = this.sessionList.map((s) => (s.id === summary.id ? summary : s));
    if (summary.effortLevel && summary.effortLevel !== previousEffort) {
      active.effortChanges = await this.deps.effortHistory.recordEffortLevel(
        summary.id,
        summary.effortLevel,
        computeEffortChangeTimestampMs(Date.now(), newEvents),
      );
    }
  }

  private evaluate(inputs: SessionInputs): Promise<SessionMonitorState> {
    const explicitTtlSec = this.deps.explicitTtlSec();
    return this.deps.monitorUseCase.evaluate({
      session: inputs.summary,
      events: mergeEventsWithEffortChanges(inputs.events, inputs.effortChanges),
      snapshotModifiedFiles: inputs.snapshotFiles,
      externalFixedPrompts: this.fixedPromptStats,
      explicitTtlSec: explicitTtlSec > 0 ? explicitTtlSec : undefined,
    });
  }

  private async recompute(active: ActiveSession): Promise<void> {
    active.monitor = await this.evaluate(active);
    this.publish(active);
  }

  private publish(active: ActiveSession): void {
    active.toolSavings = this.savingsAggregator.aggregate(active.events);
    for (const notice of this.deps.automation.observe(active.monitor.cacheReport.turns, active.events)) {
      this.deps.onNotice(notice);
    }
    this.deps.onChange();
  }
}
