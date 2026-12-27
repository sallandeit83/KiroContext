/** Composition root: reads settings, wires adapters to the controllers and connects them to VS Code. */
import { basename, join } from 'node:path';
import * as vscode from 'vscode';
import {
  AutomationController,
  type AutomationSettings,
  type AutomationTransports,
} from './application/AutomationController';
import { GenerateHandoffPromptUseCase } from './application/GenerateHandoffPromptUseCase';
import { MonitorActiveSessionUseCase } from './application/MonitorActiveSessionUseCase';
import type { Notice } from './application/Notice';
import { SessionController, type SessionSources } from './application/SessionController';
import type { ColdHandoffInput } from './domain/services/HandoffPromptBuilder';
import { resolveLiveActivityPhase } from './domain/models/TurnMetric';
import { SessionId } from './domain/value-objects/SessionId';
import { AcpKeepaliveTransport } from './infrastructure/keepalive/AcpKeepaliveTransport';
import { AlertClipboardFallbackTransport } from './infrastructure/keepalive/AlertClipboardFallbackTransport';
import { IdeCommandKeepaliveTransport } from './infrastructure/keepalive/IdeCommandKeepaliveTransport';
import { KiroSessionLocator } from './infrastructure/kiro/KiroSessionLocator';
import { KiroSessionWatcher } from './infrastructure/kiro/KiroSessionWatcher';
import { ProjectFixedPromptCollector } from './infrastructure/kiro/ProjectFixedPromptCollector';
import { KiroMcpConfigAdapter } from './infrastructure/mcp/KiroMcpConfigAdapter';
import { VsCodeCalibrationStore } from './infrastructure/storage/VsCodeCalibrationStore';
import { VsCodeEffortHistoryStore } from './infrastructure/storage/VsCodeEffortHistoryStore';
import { buildSidebarViewModel } from './infrastructure/vscode/buildSidebarViewModel';
import { KiroContextViewProvider } from './infrastructure/vscode/KiroContextViewProvider';
import { StatusBarController } from './infrastructure/vscode/StatusBarController';
import { VsCodeClipboardAdapter } from './infrastructure/vscode/VsCodeClipboardAdapter';
import type { WebviewToHostMessage } from './infrastructure/vscode/WebviewProtocol';

interface ExtensionSettings extends AutomationSettings {
  readonly kiroHome: string;
  readonly contextCarePath: string;
  readonly coldHandoffMaxChars: number;
  readonly explicitTtlSec: number;
}

function readSettings(): ExtensionSettings {
  const cfg = vscode.workspace.getConfiguration('kiroContext');
  return {
    kiroHome: cfg.get<string>('kiroHome', '').trim(),
    contextCarePath:
      cfg.get<string>('contextCarePath', '').trim() || cfg.get<string>('agyDartPath', '').trim(),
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

/** Everything that depends on the settings and is rebuilt when they change. */
function createAdapters(
  extensionPath: string,
  settings: ExtensionSettings,
): { sources: SessionSources; transports: AutomationTransports } {
  const kiroHome = settings.kiroHome || undefined;
  return {
    sources: {
      sessions: new KiroSessionLocator(kiroHome),
      fixedPrompts: new ProjectFixedPromptCollector(kiroHome),
      mcp: new KiroMcpConfigAdapter({
        kiroHome,
        pluginPath: settings.contextCarePath || undefined,
        bundledMcpPath: join(extensionPath, 'dist', 'mcp'),
        commands: vscode.commands,
      }),
    },
    transports: {
      auto: [
        new IdeCommandKeepaliveTransport(vscode.commands),
        new AcpKeepaliveTransport({ kiroHome, cwdProvider: () => getWorkspacePaths()[0] ?? process.cwd() }),
      ],
      alert: new AlertClipboardFallbackTransport(),
    },
  };
}

class KiroContextHost implements vscode.Disposable {
  private settings = readSettings();
  private sources: SessionSources;
  private readonly automation: AutomationController;
  private readonly sessions: SessionController;
  private readonly clipboard = new VsCodeClipboardAdapter();
  private readonly handoff = new GenerateHandoffPromptUseCase(this.clipboard);
  private readonly statusBar = new StatusBarController();
  private timers: NodeJS.Timeout[] = [];
  public readonly viewProvider: KiroContextViewProvider;

  constructor(private readonly context: vscode.ExtensionContext) {
    const { sources, transports } = createAdapters(context.extensionPath, this.settings);
    this.sources = sources;
    this.automation = new AutomationController(this.settings, transports);
    this.sessions = new SessionController({
      ...sources,
      log: new KiroSessionWatcher(),
      effortHistory: new VsCodeEffortHistoryStore(context.globalState),
      monitorUseCase: new MonitorActiveSessionUseCase(new VsCodeCalibrationStore(context.globalState)),
      automation: this.automation,
      workspacePaths: getWorkspacePaths,
      explicitTtlSec: () => this.settings.explicitTtlSec,
      onChange: () => this.publish(),
      onNotice: (notice) => this.notify(notice),
    });
    this.viewProvider = new KiroContextViewProvider(context.extensionUri, (msg) => {
      void this.handleWebviewMessage(msg).catch((error: unknown) => {
        this.toast('error', `操作失败：${error instanceof Error ? error.message : String(error)}`);
      });
    });
  }

  async start(): Promise<void> {
    // A failed first refresh is retried by the periodic scan, so monitoring starts either way
    await this.sessions.refresh().catch(() => undefined);
    this.timers = [
      setInterval(() => void this.onSecondTick(), 1000),
      setInterval(() => void this.sessions.discover(), 10_000),
    ];
  }

  async refresh(): Promise<void> {
    await this.sessions.refresh();
  }

  onConfigurationChanged(): void {
    this.settings = readSettings();
    const { sources, transports } = createAdapters(this.context.extensionPath, this.settings);
    this.sources = sources;
    this.automation.reconfigure(this.settings, transports.auto);
    this.sessions.reconfigure(sources);
    void this.sessions.refresh();
  }

  async configureMcpWorkspace(): Promise<void> {
    const wsPath = getWorkspacePaths()[0];
    if (!wsPath) {
      this.toast('warn', '请先打开一个工作区文件夹后再执行一键配置');
      return;
    }
    const result = await this.sources.mcp.configureWorkspace(wsPath);
    if (!result.ok) {
      this.toast('error', result.message);
      return;
    }
    await this.sessions.refresh();
    const backupNote = result.backupPath ? `（已备份 ${basename(result.backupPath)}）` : '';
    this.toast('info', `${result.message}${backupNote}`);
  }

  async openSteeringFile(): Promise<void> {
    const wsPath = getWorkspacePaths()[0];
    const targetPath =
      this.sessions.mcpStatus.steeringPath ??
      (wsPath ? this.sources.mcp.getSteeringFilePath(wsPath) : undefined);

    if (!targetPath) {
      this.toast('warn', '当前未打开工作区，无法定位 Steering 规则文件');
      return;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(targetPath));
      await vscode.window.showTextDocument(doc, { preview: false });
    } catch {
      this.toast('warn', '未找到独立 Steering 路由文件，请先点击「一键配置」生成');
    }
  }

  async copyWarmHandoff(outputPath?: string): Promise<void> {
    const active = this.sessions.active;
    if (!active) {
      this.toast('warn', '当前无活跃 Kiro 会话');
      return;
    }
    const draft = await this.handoff.copyWarm({ session: active.summary, outputPath });
    this.toast('info', `已复制「当前会话交接」提示词（${draft.stats.charCount} 字）`);
  }

  async copyColdHandoff(): Promise<void> {
    const input = this.coldHandoffInput();
    if (!input) {
      this.toast('warn', '当前无活跃 Kiro 会话');
      return;
    }
    const draft = await this.handoff.copyCold(input);
    this.toast('info', `已复制「新会话接续」提示词（${draft.stats.charCount} 字，纯本地零积分）`);
  }

  private coldHandoffInput(): ColdHandoffInput | null {
    const active = this.sessions.active;
    return active
      ? {
          session: active.summary,
          events: active.events,
          modifiedFiles: active.monitor.modifiedFiles,
          maxChars: this.settings.coldHandoffMaxChars,
        }
      : null;
  }

  private async onSecondTick(): Promise<void> {
    const active = this.sessions.active;
    if (!active) {
      return;
    }
    const nowMs = Date.now();
    this.updateStatusBar(nowMs);
    const acted = await this.automation.tick(
      {
        sessionId: active.summary.id,
        sessionStatus: active.summary.status,
        monitor: active.monitor,
        nowMs,
      },
      (notice) => this.notify(notice),
    );
    if (acted) {
      this.publish();
    }
  }

  private updateStatusBar(nowMs: number): void {
    const active = this.sessions.active;
    if (!active) {
      this.statusBar.setIdle();
      return;
    }
    const { cacheReport, ttlWindow } = active.monitor;
    const activity = cacheReport.llmActivity;
    const anchorMs = activity.effectiveLastLlmAtMs;
    const pending = this.automation.autoRetry.getSnapshot().pendingRetry;

    this.statusBar.update({
      title: active.summary.title,
      remainingSec: ttlWindow.remainingSecAt(anchorMs, nowMs),
      ttlSec: ttlWindow.ttlSec,
      health: ttlWindow.statusAt(anchorMs, nowMs),
      contextPct: cacheReport.latestContextPct,
      keepaliveEnabled: this.automation.keepalive.getSnapshot().enabled,
      activityPhase: resolveLiveActivityPhase(activity.phase, activity.lastActivityAtMs, nowMs),
      autoRetryPendingSec: pending ? Math.max(0, (pending.scheduledAtMs - nowMs) / 1000) : null,
      autoRetryErrorLabel: pending?.errorLabel ?? null,
    });
  }

  private publish(): void {
    const nowMs = Date.now();
    this.updateStatusBar(nowMs);
    const coldInput = this.coldHandoffInput();
    this.viewProvider.postMessage({
      type: 'state',
      payload: buildSidebarViewModel({
        sessions: this.sessions.sessions,
        selectionMode: this.sessions.selectionMode,
        active: this.sessions.active,
        coldStats: coldInput ? this.handoff.previewCold(coldInput).stats : null,
        coldMaxChars: this.settings.coldHandoffMaxChars,
        keepalive: this.automation.keepalive.getSnapshot(),
        autoRetry: this.automation.autoRetry.getSnapshot(),
        prompts: this.automation.prompts,
        mcpStatus: this.sessions.mcpStatus,
        nowMs,
      }),
    });
  }

  private toast(level: Notice['level'], text: string): void {
    this.viewProvider.postMessage({ type: 'toast', payload: { level, text } });
  }

  private notify(notice: Notice): void {
    this.toast(notice.level, notice.text);
    if (notice.popup?.kind === 'warning') {
      void vscode.window.showWarningMessage(notice.popup.text);
    } else if (notice.popup) {
      void vscode.window.showInformationMessage(notice.popup.text);
    }
  }

  private async handleWebviewMessage(msg: WebviewToHostMessage): Promise<void> {
    const { keepalive, autoRetry } = this.automation;
    switch (msg.type) {
      case 'ready':
        this.publish();
        return;
      case 'refresh':
        await this.sessions.refresh();
        this.toast('info', '已刷新会话状态');
        return;
      case 'copySessionId': {
        const id = this.sessions.active?.summary.id;
        if (!id) {
          this.toast('warn', '当前无活跃 Kiro 会话');
          return;
        }
        await this.clipboard.writeText(id);
        this.toast('info', `已复制完整会话 ID（${SessionId.create(id).short()}）`);
        return;
      }
      case 'selectSession':
        await this.sessions.select(msg.sessionId);
        return;
      case 'toggleKeepalive': {
        const res = keepalive.setAutoEnabled(msg.enabled);
        if (!res.ok && res.reason) {
          this.toast('warn', res.reason);
        }
        this.publish();
        return;
      }
      case 'toggleExpiryAlert':
        keepalive.setExpiryAlertEnabled(msg.enabled);
        this.publish();
        return;
      case 'updateKeepaliveConfig':
        keepalive.updateConfig({ leadSec: msg.leadSec, maxCount: msg.maxCount });
        this.publish();
        return;
      case 'toggleAutoRetry': {
        const res = autoRetry.setEnabled(msg.enabled, this.sessions.active?.events.length ?? 0);
        if (!res.ok && res.reason) {
          this.toast('warn', res.reason);
        }
        this.publish();
        return;
      }
      case 'updateAutoRetryConfig':
        autoRetry.updateConfig({ maxRetries: msg.maxRetries, delaySec: msg.delaySec });
        this.publish();
        return;
      case 'cancelAutoRetryPending':
        if (autoRetry.cancelPending()) {
          this.toast('info', '已取消本次自动继续（仍保持监听后续新中断）');
        }
        this.publish();
        return;
      case 'copyWarmHandoff':
        await this.copyWarmHandoff(msg.outputPath);
        return;
      case 'copyColdHandoff':
        await this.copyColdHandoff();
        return;
      case 'requestColdPreview': {
        const input = this.coldHandoffInput();
        if (input) {
          const { prompt, stats } = this.handoff.previewCold(input);
          this.viewProvider.postMessage({
            type: 'handoffPreview',
            payload: { prompt, charCount: stats.charCount },
          });
        }
        return;
      }
      case 'configureMcp':
        await this.configureMcpWorkspace();
        return;
      case 'openSteering':
        await this.openSteeringFile();
        return;
    }
  }

  dispose(): void {
    this.timers.forEach(clearInterval);
    this.timers = [];
    this.sessions.dispose();
    this.statusBar.dispose();
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const host = new KiroContextHost(context);
  // VS Code reports a rejected command itself
  const command = (name: string, run: () => unknown) =>
    vscode.commands.registerCommand(`kiroContext.${name}`, run);

  context.subscriptions.push(
    host,
    vscode.window.registerWebviewViewProvider(KiroContextViewProvider.viewType, host.viewProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    command('focus', () => host.viewProvider.reveal()),
    command('refresh', () => host.refresh()),
    command('copyWarmHandoff', () => host.copyWarmHandoff()),
    command('copyColdHandoff', () => host.copyColdHandoff()),
    command('configureMcp', () => host.configureMcpWorkspace()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('kiroContext')) {
        host.onConfigurationChanged();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void host.refresh().catch(() => undefined)),
  );

  void host.start();
}

export function deactivate(): void {
  // All disposables are cleaned up via context.subscriptions
}
