import { basename, join } from 'node:path';
import * as vscode from 'vscode';
import { AutoRetryCoordinator } from './application/AutoRetryCoordinator';
import { GenerateHandoffPromptUseCase } from './application/GenerateHandoffPromptUseCase';
import { KeepaliveCoordinator } from './application/KeepaliveCoordinator';
import { ManageAgyDartMcpUseCase } from './application/ManageAgyDartMcpUseCase';
import {
  MonitorActiveSessionUseCase,
  type SessionMonitorState,
} from './application/MonitorActiveSessionUseCase';
import type { ExternalFixedPromptStats } from './domain/models/ContextComposition';
import type { ParsedSessionEvent, SessionSummary } from './domain/models/SessionSnapshot';
import { resolveLiveActivityPhase } from './domain/models/TurnMetric';
import type { AgyDartStatusSnapshot, ToolSavingsSummary } from './domain/ports/McpConfigPort';
import { AutoRetryPolicy } from './domain/services/AutoRetryPolicy';
import { InterruptionDetector } from './domain/services/InterruptionDetector';
import { KeepalivePolicy } from './domain/services/KeepalivePolicy';
import { SessionId } from './domain/value-objects/SessionId';
import { AcpKeepaliveTransport } from './infrastructure/keepalive/AcpKeepaliveTransport';
import { AlertClipboardFallbackTransport } from './infrastructure/keepalive/AlertClipboardFallbackTransport';
import { IdeCommandKeepaliveTransport } from './infrastructure/keepalive/IdeCommandKeepaliveTransport';
import { KiroSessionLocator } from './infrastructure/kiro/KiroSessionLocator';
import { KiroSessionWatcher } from './infrastructure/kiro/KiroSessionWatcher';
import { ProjectFixedPromptCollector } from './infrastructure/kiro/ProjectFixedPromptCollector';
import { KiroMcpConfigAdapter } from './infrastructure/mcp/KiroMcpConfigAdapter';
import { ToolSavingsAggregator } from './infrastructure/mcp/ToolSavingsAggregator';
import { VsCodeCalibrationStore } from './infrastructure/storage/VsCodeCalibrationStore';
import {
  VsCodeEffortHistoryStore,
  computeEffortChangeTimestampMs,
  mergeEventsWithEffortChanges,
  type EffortChangeRecord,
} from './infrastructure/storage/VsCodeEffortHistoryStore';
import { KiroContextViewProvider } from './infrastructure/vscode/KiroContextViewProvider';
import { StatusBarController } from './infrastructure/vscode/StatusBarController';
import { VsCodeClipboardAdapter } from './infrastructure/vscode/VsCodeClipboardAdapter';
import type { SidebarViewModel, WebviewToHostMessage } from './infrastructure/vscode/WebviewProtocol';

interface ExtensionSettings {
  readonly kiroHome: string;
  readonly contextCarePath: string;
  readonly coldHandoffMaxChars: number;
  readonly keepaliveLeadSec: number;
  readonly keepaliveMaxCount: number;
  readonly explicitTtlSec: number;
  readonly keepalivePromptText: string;
  readonly autoRetryMaxCount: number;
  readonly autoRetryDelaySec: number;
  readonly autoRetryPromptText: string;
}

function readSettings(): ExtensionSettings {
  const cfg = vscode.workspace.getConfiguration('kiroContext');
  const contextCarePath =
    cfg.get<string>('contextCarePath', '').trim() || cfg.get<string>('agyDartPath', '').trim();
  return {
    kiroHome: cfg.get<string>('kiroHome', '').trim(),
    contextCarePath,
    coldHandoffMaxChars: cfg.get<number>('coldHandoffMaxChars', 2500),
    keepaliveLeadSec: cfg.get<number>('keepaliveLeadSec', 40),
    keepaliveMaxCount: cfg.get<number>('keepaliveMaxCount', 2),
    explicitTtlSec: cfg.get<number>('explicitTtlSec', 0),
    keepalivePromptText: cfg.get<string>(
      'keepalivePromptText',
      '仅回复 OK 以保持上下文缓存热度，请勿调用任何工具或修改任何内容。',
    ),
    autoRetryMaxCount: cfg.get<number>('autoRetryMaxCount', 3),
    autoRetryDelaySec: cfg.get<number>('autoRetryDelaySec', 5),
    autoRetryPromptText: cfg.get<string>('autoRetryPromptText', 'continue').trim() || 'continue',
  };
}

function getWorkspacePaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
}

class KiroContextController implements vscode.Disposable {
  private settings: ExtensionSettings;
  private locator: KiroSessionLocator;
  private fixedPromptCollector: ProjectFixedPromptCollector;
  private mcpUseCase: ManageAgyDartMcpUseCase;
  private keepaliveCoordinator: KeepaliveCoordinator;
  private autoRetryCoordinator: AutoRetryCoordinator;
  private readonly keepalivePolicy: KeepalivePolicy;
  private readonly autoRetryPolicy: AutoRetryPolicy;
  private readonly interruptionDetector: InterruptionDetector;
  private readonly alertTransport: AlertClipboardFallbackTransport;
  private readonly toolSavingsAggregator: ToolSavingsAggregator;
  private readonly watcher: KiroSessionWatcher;
  private readonly effortHistoryStore: VsCodeEffortHistoryStore;
  private readonly monitorUseCase: MonitorActiveSessionUseCase;
  private readonly handoffUseCase: GenerateHandoffPromptUseCase;
  private readonly clipboard: VsCodeClipboardAdapter;
  private readonly statusBar: StatusBarController;
  public readonly viewProvider: KiroContextViewProvider;

  private sessions: SessionSummary[] = [];
  private selectionMode: 'auto' | 'manual' = 'auto';
  private selectedSessionId: string | null = null;
  private activeSession: SessionSummary | null = null;
  private accumulatedEvents: ParsedSessionEvent[] = [];
  private activeEffortChanges: EffortChangeRecord[] = [];
  private snapshotModifiedFiles: string[] = [];
  private externalFixedPrompts: ExternalFixedPromptStats | undefined;
  private toolSavings: ToolSavingsSummary | undefined;
  private lastTurnCount = 0;
  private latestState: SessionMonitorState | null = null;
  private mcpStatus: AgyDartStatusSnapshot;

  private tickTimer: NodeJS.Timeout | null = null;
  private discoveryTimer: NodeJS.Timeout | null = null;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.settings = readSettings();
    this.locator = new KiroSessionLocator(this.settings.kiroHome || undefined);
    this.fixedPromptCollector = new ProjectFixedPromptCollector(this.settings.kiroHome || undefined);
    this.mcpUseCase = this.createMcpUseCase();
    this.toolSavingsAggregator = new ToolSavingsAggregator();
    this.watcher = new KiroSessionWatcher();
    this.effortHistoryStore = new VsCodeEffortHistoryStore(context.globalState);
    const calibrationStore = new VsCodeCalibrationStore(context.globalState);
    this.monitorUseCase = new MonitorActiveSessionUseCase(calibrationStore);
    this.clipboard = new VsCodeClipboardAdapter();
    this.handoffUseCase = new GenerateHandoffPromptUseCase(this.clipboard);
    this.keepalivePolicy = new KeepalivePolicy({
      maxCount: this.settings.keepaliveMaxCount,
      leadSec: this.settings.keepaliveLeadSec,
    });
    this.autoRetryPolicy = new AutoRetryPolicy({
      maxRetries: this.settings.autoRetryMaxCount,
      delaySec: this.settings.autoRetryDelaySec,
      defaultEnabled: true,
    });
    this.interruptionDetector = new InterruptionDetector();
    this.alertTransport = new AlertClipboardFallbackTransport();
    const transports = this.createAutoTransports();
    this.keepaliveCoordinator = new KeepaliveCoordinator(
      this.keepalivePolicy,
      transports,
      this.alertTransport,
    );
    this.autoRetryCoordinator = new AutoRetryCoordinator(this.autoRetryPolicy, transports);
    this.statusBar = new StatusBarController();
    this.mcpStatus = {
      pluginPath: this.settings.contextCarePath,
      pluginInstalled: false,
      fast: { name: 'fast', status: 'missing', scope: 'none' },
      context: { name: 'context', status: 'missing', scope: 'none' },
      steeringInstalled: false,
    };

    this.viewProvider = new KiroContextViewProvider(context.extensionUri, (msg) => {
      void this.handleWebviewMessage(msg);
    });
  }

  private createMcpUseCase(): ManageAgyDartMcpUseCase {
    return new ManageAgyDartMcpUseCase(
      new KiroMcpConfigAdapter({
        kiroHome: this.settings.kiroHome || undefined,
        pluginPath: this.settings.contextCarePath || undefined,
        bundledMcpPath: join(this.context.extensionPath, 'dist', 'mcp'),
        commands: vscode.commands,
      }),
    );
  }

  private createAutoTransports(): [IdeCommandKeepaliveTransport, AcpKeepaliveTransport] {
    const ideTransport = new IdeCommandKeepaliveTransport(vscode.commands);
    const acpTransport = new AcpKeepaliveTransport({
      kiroHome: this.settings.kiroHome || undefined,
      cwdProvider: () => getWorkspacePaths()[0] ?? process.cwd(),
    });
    return [ideTransport, acpTransport];
  }

  async start(): Promise<void> {
    await Promise.all([
      this.keepaliveCoordinator.probeTransport(),
      this.autoRetryCoordinator.probeTransport(),
    ]);
    await this.refreshAll();

    this.tickTimer = setInterval(() => {
      void this.onSecondTick();
    }, 1000);

    this.discoveryTimer = setInterval(() => {
      void this.discoverSessionsAndMaybeSwitch();
    }, 10_000);
  }

  onConfigurationChanged(): void {
    this.settings = readSettings();
    this.locator = new KiroSessionLocator(this.settings.kiroHome || undefined);
    this.fixedPromptCollector = new ProjectFixedPromptCollector(this.settings.kiroHome || undefined);
    this.mcpUseCase = this.createMcpUseCase();
    const transports = this.createAutoTransports();
    this.keepaliveCoordinator = new KeepaliveCoordinator(
      this.keepalivePolicy,
      transports,
      this.alertTransport,
    );
    this.autoRetryCoordinator = new AutoRetryCoordinator(this.autoRetryPolicy, transports);
    this.keepaliveCoordinator.updateConfig({
      leadSec: this.settings.keepaliveLeadSec,
      maxCount: this.settings.keepaliveMaxCount,
    });
    this.autoRetryCoordinator.updateConfig({
      maxRetries: this.settings.autoRetryMaxCount,
      delaySec: this.settings.autoRetryDelaySec,
    });
    void Promise.all([
      this.keepaliveCoordinator.probeTransport(),
      this.autoRetryCoordinator.probeTransport(),
    ]).then(() => this.refreshAll());
  }

  async refreshAll(): Promise<void> {
    const wsPaths = getWorkspacePaths();
    const [sessions, mcpStatus, fixedPrompts] = await Promise.all([
      this.locator.listWorkspaceSessions(wsPaths),
      this.mcpUseCase.getStatus(wsPaths),
      this.fixedPromptCollector.collect(wsPaths),
      this.keepaliveCoordinator.probeTransport(),
      this.autoRetryCoordinator.probeTransport(),
    ]);
    this.sessions = sessions;
    this.mcpStatus = mcpStatus;
    this.externalFixedPrompts = fixedPrompts;

    const target = this.pickTargetSession(sessions);
    if (!target) {
      this.detachSession();
      this.pushViewState();
      return;
    }

    if (this.activeSession?.id !== target.id) {
      await this.attachSession(target);
    } else {
      const prevEffort = this.activeSession.effortLevel;
      this.activeSession = target;
      this.snapshotModifiedFiles = await this.locator.collectSnapshotModifiedFiles(target.sessionDir);
      const delta = await this.watcher.readIncremental();
      this.applyEventDelta(delta.events, delta.wasReset);
      if (target.effortLevel && target.effortLevel !== prevEffort) {
        const changeTs = computeEffortChangeTimestampMs(Date.now(), delta.events);
        this.activeEffortChanges = await this.effortHistoryStore.recordEffortLevel(
          target.id,
          target.effortLevel,
          changeTs,
        );
      }
      await this.recomputeAndPublish();
    }
  }

  async configureMcpWorkspace(): Promise<void> {
    const wsPath = getWorkspacePaths()[0];
    if (!wsPath) {
      this.postToast('warn', '请先打开一个工作区文件夹后再执行一键配置');
      return;
    }
    const result = await this.mcpUseCase.configureWorkspace(wsPath);
    if (!result.ok) {
      this.postToast('error', result.message);
      return;
    }
    await this.refreshAll();
    const backupNote = result.backupPath ? `（已备份 ${basename(result.backupPath)}）` : '';
    this.postToast('info', `${result.message}${backupNote}`);
  }

  async openSteeringFile(): Promise<void> {
    const wsPath = getWorkspacePaths()[0];
    const targetPath =
      this.mcpStatus.steeringPath ??
      (wsPath ? this.mcpUseCase.getSteeringFilePath(wsPath) : undefined);

    if (!targetPath) {
      this.postToast('warn', '当前未打开工作区，无法定位 Steering 规则文件');
      return;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(targetPath));
      await vscode.window.showTextDocument(doc, { preview: false });
    } catch {
      this.postToast('warn', '未找到独立 Steering 路由文件，请先点击「一键配置」生成');
    }
  }

  async copyWarmHandoff(outputPath?: string): Promise<void> {
    if (!this.activeSession) {
      this.postToast('warn', '当前无活跃 Kiro 会话');
      return;
    }
    const draft = await this.handoffUseCase.copyWarm({
      session: this.activeSession,
      outputPath,
    });
    this.postToast('info', `已复制「当前会话交接」提示词（${draft.stats.charCount} 字）`);
  }

  async copyColdHandoff(): Promise<void> {
    if (!this.activeSession || !this.latestState) {
      this.postToast('warn', '当前无活跃 Kiro 会话');
      return;
    }
    const draft = await this.handoffUseCase.copyCold({
      session: this.activeSession,
      events: this.accumulatedEvents,
      modifiedFiles: this.latestState.modifiedFiles,
      maxChars: this.settings.coldHandoffMaxChars,
    });
    this.postToast('info', `已复制「新会话接续」提示词（${draft.stats.charCount} 字，纯本地零积分）`);
  }

  private async discoverSessionsAndMaybeSwitch(): Promise<void> {
    const wsPaths = getWorkspacePaths();
    const prevListSignature = this.sessions
      .map((s) => `${s.id}:${s.title}:${s.modelId}:${s.modelDisplay}:${s.effortLevel ?? ''}:${s.status}`)
      .join('|');
    this.sessions = await this.locator.listWorkspaceSessions(wsPaths);
    const nextListSignature = this.sessions
      .map((s) => `${s.id}:${s.title}:${s.modelId}:${s.modelDisplay}:${s.effortLevel ?? ''}:${s.status}`)
      .join('|');

    if (this.selectionMode === 'auto') {
      const newest = this.sessions[0] ?? null;
      if (newest && newest.id !== this.activeSession?.id) {
        await this.attachSession(newest);
        return;
      }
    }

    if (this.activeSession) {
      const latest = this.sessions.find((s) => s.id === this.activeSession?.id);
      if (latest) {
        const applied = await this.applyUpdatedSessionMeta(latest);
        if (applied) {
          return;
        }
      }
    }

    if (nextListSignature !== prevListSignature) {
      this.pushViewState();
    }
  }

  private pickTargetSession(sessions: readonly SessionSummary[]): SessionSummary | null {
    if (sessions.length === 0) {
      return null;
    }
    if (this.selectionMode === 'manual' && this.selectedSessionId) {
      const exact = sessions.find((s) => s.id === this.selectedSessionId);
      if (exact) {
        return exact;
      }
      this.selectionMode = 'auto';
      this.selectedSessionId = null;
    }
    return sessions[0] ?? null;
  }

  private detachSession(): void {
    this.watcher.dispose();
    this.activeSession = null;
    this.accumulatedEvents = [];
    this.activeEffortChanges = [];
    this.snapshotModifiedFiles = [];
    this.toolSavings = undefined;
    this.lastTurnCount = 0;
    this.latestState = null;
    this.keepaliveCoordinator.onSessionChanged(null);
    this.autoRetryCoordinator.onSessionAttached(null, 0);
    this.statusBar.setIdle();
  }

  private async attachSession(session: SessionSummary): Promise<void> {
    this.activeSession = session;
    this.accumulatedEvents = [];
    this.activeEffortChanges = await this.effortHistoryStore.recordEffortLevel(
      session.id,
      session.effortLevel,
      Date.parse(session.lastModifiedAt) || Date.now(),
    );
    this.toolSavings = undefined;
    this.lastTurnCount = 0;
    this.keepaliveCoordinator.onSessionChanged(session.id);

    this.snapshotModifiedFiles = await this.locator.collectSnapshotModifiedFiles(session.sessionDir);

    const messagesPath = join(session.sessionDir, 'messages.jsonl');
    const metaPath = join(session.sessionDir, 'session.json');
    this.watcher.attach(messagesPath, metaPath);
    const initial = await this.watcher.readIncremental();
    this.applyEventDelta(initial.events, true);
    // Arm watermark AFTER loading historical events so old errors never auto-trigger continue
    this.autoRetryCoordinator.onSessionAttached(session.id, this.accumulatedEvents.length);

    await this.recomputeAndPublish();

    this.watcher.startWatching(
      (delta) => {
        this.applyEventDelta(delta.events, delta.wasReset);
        const shouldScanSnapshots =
          delta.wasReset ||
          delta.events.some(
            (e) => e.type === 'tool_call' || e.type === 'tool_result' || e.type === 'turn_end',
          );
        void this.onIncrementalEvents(shouldScanSnapshots, delta.events);
      },
      150,
      1000,
      () => {
        void this.syncActiveSessionMeta();
      },
    );
  }

  private replaceSessionInList(updated: SessionSummary): void {
    const idx = this.sessions.findIndex((s) => s.id === updated.id);
    if (idx >= 0) {
      this.sessions[idx] = updated;
    }
  }

  private async applyUpdatedSessionMeta(latest: SessionSummary): Promise<boolean> {
    if (!this.activeSession || latest.id !== this.activeSession.id) {
      return false;
    }
    const prev = this.activeSession;
    const modelChanged = prev.modelId !== latest.modelId;
    const effortChanged =
      Boolean(latest.effortLevel) && prev.effortLevel !== latest.effortLevel;
    const metaChanged =
      modelChanged ||
      effortChanged ||
      prev.modelDisplay !== latest.modelDisplay ||
      prev.title !== latest.title ||
      prev.status !== latest.status ||
      prev.lastModifiedAt !== latest.lastModifiedAt;

    if (!metaChanged) {
      return false;
    }

    this.activeSession = latest;
    this.replaceSessionInList(latest);
    if (effortChanged) {
      this.activeEffortChanges = await this.effortHistoryStore.recordEffortLevel(
        latest.id,
        latest.effortLevel,
        Date.now(),
      );
    }
    if (modelChanged || effortChanged) {
      await this.recomputeAndPublish();
    } else {
      this.updateStatusBar(Date.now());
      this.pushViewState();
    }
    return true;
  }

  private async syncActiveSessionMeta(): Promise<void> {
    if (!this.activeSession) {
      return;
    }
    const latest = await this.locator.readSessionMeta(
      this.activeSession.sessionDir,
      this.activeSession,
    );
    if (!latest) {
      return;
    }
    await this.applyUpdatedSessionMeta(latest);
  }

  private applyEventDelta(events: readonly ParsedSessionEvent[], wasReset: boolean): void {
    if (wasReset) {
      this.accumulatedEvents = [...events];
    } else if (events.length > 0) {
      this.accumulatedEvents.push(...events);
    }
  }

  private async onIncrementalEvents(
    shouldScanSnapshots: boolean,
    deltaEvents: readonly ParsedSessionEvent[] = [],
  ): Promise<void> {
    if (!this.activeSession) {
      return;
    }
    const prevEffortLevel = this.activeSession.effortLevel;
    const latestMeta = await this.locator.readSessionMeta(
      this.activeSession.sessionDir,
      this.activeSession,
    );
    if (latestMeta && latestMeta.id === this.activeSession.id) {
      this.activeSession = latestMeta;
      this.replaceSessionInList(latestMeta);
      if (latestMeta.effortLevel && latestMeta.effortLevel !== prevEffortLevel) {
        const changeTs = computeEffortChangeTimestampMs(Date.now(), deltaEvents);
        this.activeEffortChanges = await this.effortHistoryStore.recordEffortLevel(
          latestMeta.id,
          latestMeta.effortLevel,
          changeTs,
        );
      }
    }
    if (shouldScanSnapshots) {
      this.snapshotModifiedFiles = await this.locator.collectSnapshotModifiedFiles(
        this.activeSession.sessionDir,
      );
    }
    await this.recomputeAndPublish();
  }

  private async recomputeAndPublish(): Promise<void> {
    if (!this.activeSession) {
      this.statusBar.setIdle();
      this.pushViewState();
      return;
    }

    const evaluatedEvents = mergeEventsWithEffortChanges(
      this.accumulatedEvents,
      this.activeEffortChanges,
    );
    const state = await this.monitorUseCase.evaluate({
      session: this.activeSession,
      events: evaluatedEvents,
      snapshotModifiedFiles: this.snapshotModifiedFiles,
      externalFixedPrompts: this.externalFixedPrompts,
      explicitTtlSec: this.settings.explicitTtlSec > 0 ? this.settings.explicitTtlSec : undefined,
    });

    this.toolSavings = this.toolSavingsAggregator.aggregate(this.accumulatedEvents);

    // If a new LLM step completed after a keepalive, feed its verdict to the circuit breaker
    const currentTurns = state.cacheReport.turns;
    if (currentTurns.length > this.lastTurnCount && currentTurns.length > 0) {
      const latestTurn = currentTurns[currentTurns.length - 1]!;
      const outcome = this.keepaliveCoordinator.observeTurnVerdict(latestTurn.verdict);
      this.lastTurnCount = currentTurns.length;
      if (outcome.circuitJustTripped) {
        const msg = outcome.tripReason ?? '续温后仍观测到冷失效，断路器已熔断停用';
        this.postToast('error', msg);
        void vscode.window.showWarningMessage(`KiroContext：${msg}`);
      }
    }

    // Observe session interruption state for auto-continue
    const interruptionState = this.interruptionDetector.detect(this.accumulatedEvents);
    const retryObs = this.autoRetryCoordinator.observeState(interruptionState, Date.now());
    if (retryObs.circuitJustTripped) {
      const msg = retryObs.tripReason ?? '检测到不可重试错误，异常自动继续已熔断停用';
      this.postToast('error', msg);
      void vscode.window.showWarningMessage(`KiroContext：${msg}`);
    } else if (retryObs.limitReachedNow) {
      const msg = retryObs.pauseReason ?? '连续重试已达上限，已自动暂停';
      this.postToast('warn', msg);
      void vscode.window.showWarningMessage(`KiroContext：${msg}`);
    } else if (retryObs.scheduledNow) {
      const pending = this.autoRetryCoordinator.getSnapshot().pendingRetry;
      if (pending) {
        this.postToast(
          'warn',
          `检测到 ${pending.errorLabel}，将在 ${pending.delaySec}s 后自动发送 ${this.settings.autoRetryPromptText}`,
        );
      }
    }

    this.latestState = state;
    this.updateStatusBar(Date.now());
    this.pushViewState();
  }

  private async onSecondTick(): Promise<void> {
    if (!this.activeSession || !this.latestState) {
      return;
    }

    const nowMs = Date.now();
    this.updateStatusBar(nowMs);

    const activity = this.latestState.cacheReport.llmActivity;
    const livePhase = resolveLiveActivityPhase(activity.phase, activity.lastActivityAtMs, nowMs);
    // While the agent is actively streaming or executing a tool, never interrupt with keepalive/retry
    if (livePhase !== 'idle') {
      return;
    }

    // 1. Auto-continue on interruption takes priority over cache keepalive
    const retryTick = await this.autoRetryCoordinator.tick({
      sessionId: this.activeSession.id,
      promptText: this.settings.autoRetryPromptText,
      nowMs,
      livePhase,
      sessionStatus: this.activeSession.status,
    });

    if (retryTick.triggered && retryTick.sendResult) {
      const arSnap = this.autoRetryCoordinator.getSnapshot();
      if (retryTick.sendResult.ok) {
        if (retryTick.hardLimitTripped) {
          const msg = arSnap.tripReason ?? '本会话累计自动重试已达安全上限，已熔断停用';
          this.postToast('warn', msg);
          void vscode.window.showWarningMessage(`KiroContext：${msg}`);
        } else {
          this.postToast(
            'info',
            `已自动发送 ${this.settings.autoRetryPromptText}（连续第 ${retryTick.attemptNumber ?? arSnap.consecutiveRetries}/${arSnap.maxRetries} 次）`,
          );
        }
      } else if (retryTick.circuitJustTripped) {
        const msg = arSnap.tripReason ?? '异常自动继续通道连续失败，已熔断停用';
        this.postToast('error', msg);
        void vscode.window.showWarningMessage(`KiroContext：${msg}`);
      } else {
        this.postToast('warn', retryTick.sendResult.message);
      }
      this.updateStatusBar(Date.now());
      this.pushViewState();
      return;
    }

    // Mutual exclusion: never send keepalive "OK" while session is failed or awaiting auto-retry
    const arSnapNow = this.autoRetryCoordinator.getSnapshot();
    if (
      arSnapNow.pendingRetry !== null ||
      arSnapNow.activeInterruption !== null ||
      this.activeSession.status === 'failed' ||
      this.autoRetryCoordinator.isSending
    ) {
      return;
    }

    const anchorMs = activity.effectiveLastLlmAtMs;
    if (anchorMs === null) {
      return;
    }
    const remainingSec = this.latestState.ttlWindow.remainingSecAt(anchorMs, nowMs);

    const tickRes = await this.keepaliveCoordinator.tick({
      sessionId: this.activeSession.id,
      remainingTtlSec: remainingSec,
      lastLlmAtMs: anchorMs,
      promptText: this.settings.keepalivePromptText,
    });

    if (tickRes.alertTriggered && tickRes.alertResult) {
      this.postToast(
        tickRes.alertResult.ok ? 'info' : 'error',
        tickRes.alertResult.ok
          ? tickRes.alertResult.message
          : `过期提醒失败：${tickRes.alertResult.message}`,
      );
    }

    if (tickRes.autoTriggered && tickRes.autoResult) {
      if (tickRes.autoResult.ok) {
        if (tickRes.maxReachedNow) {
          this.postToast('warn', '已自动发送续温短句；本会话已达续温次数上限，已自动暂停');
          void vscode.window.showInformationMessage(
            'KiroContext：已达到本会话最大续温次数上限，自动保活已自动停用。',
          );
        } else {
          this.postToast('info', tickRes.autoResult.message);
        }
      } else if (tickRes.circuitJustTripped) {
        const tripMsg =
          this.keepaliveCoordinator.getSnapshot().tripReason ?? '连续续温失败，断路器已熔断停用';
        this.postToast('error', tripMsg);
        void vscode.window.showWarningMessage(`KiroContext：${tripMsg}`);
      } else {
        this.postToast('warn', tickRes.autoResult.message);
      }
    }

    if (tickRes.alertTriggered || tickRes.autoTriggered) {
      this.updateStatusBar(Date.now());
      this.pushViewState();
    }
  }

  private updateStatusBar(nowMs: number): void {
    if (!this.activeSession || !this.latestState) {
      this.statusBar.setIdle();
      return;
    }
    const activity = this.latestState.cacheReport.llmActivity;
    const livePhase = resolveLiveActivityPhase(activity.phase, activity.lastActivityAtMs, nowMs);
    const anchorMs = activity.effectiveLastLlmAtMs;
    const remainingSec = this.latestState.ttlWindow.remainingSecAt(anchorMs, nowMs);
    const health = this.latestState.ttlWindow.statusAt(anchorMs, nowMs);

    const arSnap = this.autoRetryCoordinator.getSnapshot();
    const autoRetryPendingSec = arSnap.pendingRetry
      ? Math.max(0, (arSnap.pendingRetry.scheduledAtMs - nowMs) / 1000)
      : null;

    this.statusBar.update({
      title: this.activeSession.title,
      remainingSec,
      ttlSec: this.latestState.ttlWindow.ttlSec,
      health,
      contextPct: this.latestState.cacheReport.latestContextPct,
      keepaliveEnabled: this.keepaliveCoordinator.getSnapshot().enabled,
      activityPhase: livePhase,
      autoRetryPendingSec,
      autoRetryErrorLabel: arSnap.pendingRetry?.errorLabel ?? null,
    });
  }

  private buildViewModel(): SidebarViewModel {
    const nowMs = Date.now();
    const sessionItems = this.sessions.map((s) => ({
      id: s.id,
      shortId: SessionId.create(s.id).short(),
      title: s.title,
      modelDisplay: s.modelDisplay,
      lastModifiedAt: s.lastModifiedAt,
    }));

    const kaSnap = this.keepaliveCoordinator.getSnapshot();
    const arSnap = this.autoRetryCoordinator.getSnapshot();
    const mcpWithSavings: AgyDartStatusSnapshot = {
      ...this.mcpStatus,
      savings: this.toolSavings,
    };

    if (!this.activeSession || !this.latestState) {
      return {
        hasSession: false,
        selectionMode: this.selectionMode,
        sessions: sessionItems,
        contextPct: 0,
        recentTurns: [],
        keepalive: {
          ...kaSnap,
          promptText: this.settings.keepalivePromptText,
        },
        autoRetry: {
          ...arSnap,
          promptText: this.settings.autoRetryPromptText,
        },
        handoff: {
          primaryMode: 'cold',
          modifiedFileCount: 0,
          recentUserCount: 0,
          hasAssistantConclusion: false,
          coldMaxChars: this.settings.coldHandoffMaxChars,
        },
        mcpStatus: mcpWithSavings,
        updatedAtMs: nowMs,
      };
    }

    const state = this.latestState;
    const activity = state.cacheReport.llmActivity;
    const livePhase = resolveLiveActivityPhase(activity.phase, activity.lastActivityAtMs, nowMs);
    const anchorMs = activity.effectiveLastLlmAtMs;
    const remainingSec = state.ttlWindow.remainingSecAt(anchorMs, nowMs);
    const health = state.ttlWindow.statusAt(anchorMs, nowMs);
    const coldPreview = this.handoffUseCase.previewCold({
      session: this.activeSession,
      events: this.accumulatedEvents,
      modifiedFiles: state.modifiedFiles,
      maxChars: this.settings.coldHandoffMaxChars,
    });

    return {
      hasSession: true,
      selectionMode: this.selectionMode,
      sessions: sessionItems,
      activeSession: {
        id: this.activeSession.id,
        shortId: SessionId.create(this.activeSession.id).short(),
        title: this.activeSession.title,
        modelId: this.activeSession.modelId,
        modelDisplay: this.activeSession.modelDisplay,
        status: this.activeSession.status,
      },
      ttl: {
        ttlSec: state.ttlWindow.ttlSec,
        remainingSec,
        lastLlmAtMs: anchorMs,
        source: state.ttlWindow.source,
        confidence: state.ttlWindow.confidence,
        health,
        lowerBoundSec: state.ttlWindow.lowerBoundSec,
        upperBoundSec: state.ttlWindow.upperBoundSec,
        activityPhase: livePhase,
        lastActivityAtMs: activity.lastActivityAtMs,
      },
      contextPct: state.cacheReport.latestContextPct,
      kpi: state.cacheReport.kpi,
      composition: state.composition,
      recentTurns: state.cacheReport.recentTurns,
      missAttribution: state.cacheReport.missAttribution,
      keepalive: {
        ...kaSnap,
        promptText: this.settings.keepalivePromptText,
      },
      autoRetry: {
        ...arSnap,
        promptText: this.settings.autoRetryPromptText,
      },
      handoff: {
        primaryMode: livePhase === 'llm_streaming' || remainingSec > 0 ? 'warm' : 'cold',
        modifiedFileCount: coldPreview.stats.modifiedFileCount,
        recentUserCount: coldPreview.stats.recentUserCount,
        hasAssistantConclusion: coldPreview.stats.hasAssistantConclusion,
        coldMaxChars: this.settings.coldHandoffMaxChars,
      },
      mcpStatus: mcpWithSavings,
      updatedAtMs: nowMs,
    };
  }

  private pushViewState(): void {
    this.viewProvider.postMessage({ type: 'state', payload: this.buildViewModel() });
  }

  private postToast(level: 'info' | 'warn' | 'error', text: string): void {
    this.viewProvider.postMessage({ type: 'toast', payload: { level, text } });
  }

  private async handleWebviewMessage(msg: WebviewToHostMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.pushViewState();
        return;
      case 'refresh':
        await this.refreshAll();
        this.postToast('info', '已刷新会话状态');
        return;
      case 'copySessionId':
        if (!this.activeSession) {
          this.postToast('warn', '当前无活跃 Kiro 会话');
          return;
        }
        await this.clipboard.writeText(this.activeSession.id);
        this.postToast('info', `已复制完整会话 ID（${SessionId.create(this.activeSession.id).short()}）`);
        return;
      case 'selectSession':
        if (msg.sessionId === 'auto') {
          this.selectionMode = 'auto';
          this.selectedSessionId = null;
        } else {
          this.selectionMode = 'manual';
          this.selectedSessionId = msg.sessionId;
        }
        await this.refreshAll();
        return;
      case 'toggleKeepalive': {
        const res = this.keepaliveCoordinator.setAutoEnabled(msg.enabled);
        if (!res.ok && res.reason) {
          this.postToast('warn', res.reason);
        }
        this.updateStatusBar(Date.now());
        this.pushViewState();
        return;
      }
      case 'toggleExpiryAlert':
        this.keepaliveCoordinator.setExpiryAlertEnabled(msg.enabled);
        this.updateStatusBar(Date.now());
        this.pushViewState();
        return;
      case 'updateKeepaliveConfig':
        this.keepaliveCoordinator.updateConfig({
          leadSec: msg.leadSec,
          maxCount: msg.maxCount,
        });
        this.pushViewState();
        return;
      case 'resetKeepalive':
        this.keepaliveCoordinator.reset();
        this.pushViewState();
        this.postToast('info', '已重置续温计数与断路器');
        return;
      case 'copyKeepalivePrompt':
        await this.clipboard.writeText(this.settings.keepalivePromptText);
        this.postToast('info', '已复制续温短句到剪贴板');
        return;
      case 'toggleAutoRetry': {
        const res = this.autoRetryCoordinator.setEnabled(msg.enabled, this.accumulatedEvents.length);
        if (!res.ok && res.reason) {
          this.postToast('warn', res.reason);
        }
        this.updateStatusBar(Date.now());
        this.pushViewState();
        return;
      }
      case 'updateAutoRetryConfig':
        this.autoRetryCoordinator.updateConfig({
          maxRetries: msg.maxRetries,
          delaySec: msg.delaySec,
        });
        this.pushViewState();
        return;
      case 'cancelAutoRetryPending':
        if (this.autoRetryCoordinator.cancelPending()) {
          this.postToast('info', '已取消本次自动继续（仍保持监听后续新中断）');
        }
        this.updateStatusBar(Date.now());
        this.pushViewState();
        return;
      case 'resetAutoRetry':
        this.autoRetryCoordinator.reset(this.accumulatedEvents.length);
        this.updateStatusBar(Date.now());
        this.pushViewState();
        this.postToast('info', '已重置异常中断重试计数与断路器');
        return;
      case 'sendContinueNow': {
        if (!this.activeSession) {
          this.postToast('warn', '当前无活跃 Kiro 会话');
          return;
        }
        const sendRes = await this.autoRetryCoordinator.sendContinueNow(
          this.activeSession.id,
          this.settings.autoRetryPromptText,
        );
        this.postToast(
          sendRes.ok ? 'info' : 'error',
          sendRes.ok
            ? `已立即向当前会话发送 ${this.settings.autoRetryPromptText}`
            : sendRes.message,
        );
        this.updateStatusBar(Date.now());
        this.pushViewState();
        return;
      }
      case 'copyWarmHandoff':
        await this.copyWarmHandoff(msg.outputPath);
        return;
      case 'copyColdHandoff':
        await this.copyColdHandoff();
        return;
      case 'requestColdPreview':
        if (!this.activeSession || !this.latestState) {
          return;
        }
        {
          const draft = this.handoffUseCase.previewCold({
            session: this.activeSession,
            events: this.accumulatedEvents,
            modifiedFiles: this.latestState.modifiedFiles,
            maxChars: this.settings.coldHandoffMaxChars,
          });
          this.viewProvider.postMessage({
            type: 'handoffPreview',
            payload: {
              mode: 'cold',
              prompt: draft.prompt,
              charCount: draft.stats.charCount,
            },
          });
        }
        return;
      case 'configureMcp':
        await this.configureMcpWorkspace();
        return;
      case 'openSteering':
        await this.openSteeringFile();
        return;
    }
  }

  dispose(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.discoveryTimer) {
      clearInterval(this.discoveryTimer);
      this.discoveryTimer = null;
    }
    this.watcher.dispose();
    this.statusBar.dispose();
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const controller = new KiroContextController(context);

  context.subscriptions.push(
    controller,
    vscode.window.registerWebviewViewProvider(
      KiroContextViewProvider.viewType,
      controller.viewProvider,
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
    vscode.commands.registerCommand('kiroContext.focus', () => {
      controller.viewProvider.reveal();
    }),
    vscode.commands.registerCommand('kiroContext.refresh', () => {
      void controller.refreshAll();
    }),
    vscode.commands.registerCommand('kiroContext.copyWarmHandoff', () => {
      void controller.copyWarmHandoff();
    }),
    vscode.commands.registerCommand('kiroContext.copyColdHandoff', () => {
      void controller.copyColdHandoff();
    }),
    vscode.commands.registerCommand('kiroContext.configureMcp', () => {
      void controller.configureMcpWorkspace();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('kiroContext')) {
        controller.onConfigurationChanged();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void controller.refreshAll();
    }),
  );

  void controller.start();
}

export function deactivate(): void {
  // All disposables are cleaned up via context.subscriptions
}
