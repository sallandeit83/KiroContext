import * as vscode from 'vscode';
import type { LlmActivityPhase } from '../../domain/models/TurnMetric';
import type { TtlHealthStatus } from '../../domain/value-objects/TtlWindow';

function formatMinSec(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export class StatusBarController implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 95);
    this.item.command = 'kiroContext.focus';
    this.setIdle();
    this.item.show();
  }

  setIdle(): void {
    this.item.text = '$(pulse) KiroContext: 待机';
    this.item.tooltip = '当前工作区未检测到活跃 Kiro 会话（点击打开 KiroContext 面板）';
    this.item.backgroundColor = undefined;
  }

  update(params: {
    readonly title: string;
    readonly remainingSec: number;
    readonly ttlSec: number;
    readonly health: TtlHealthStatus;
    readonly contextPct: number;
    readonly keepaliveEnabled: boolean;
    readonly activityPhase?: LlmActivityPhase;
    readonly autoRetryPendingSec?: number | null;
    readonly autoRetryErrorLabel?: string | null;
  }): void {
    const ctxText = `${params.contextPct.toFixed(1)}%`;
    const kaBadge = params.keepaliveEnabled ? ' · KA' : '';

    if (
      typeof params.autoRetryPendingSec === 'number' &&
      Number.isFinite(params.autoRetryPendingSec) &&
      params.autoRetryPendingSec >= 0
    ) {
      const waitSec = Math.max(0, Math.ceil(params.autoRetryPendingSec));
      const errNote = params.autoRetryErrorLabel ? `（${params.autoRetryErrorLabel}）` : '';
      this.item.text = `$(sync~spin) ${waitSec}s 后自动继续 | Ctx ${ctxText}`;
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
      this.item.tooltip = `KiroContext · ${params.title}\n检测到异常中断${errNote}，将在 ${waitSec}s 后自动发送 continue\n点击打开侧边栏可取消本次重试`;
      return;
    }

    if (params.activityPhase === 'llm_streaming') {
      this.item.text = `$(sync~spin) 响应中 · 缓存活跃 | Ctx ${ctxText}${kaBadge}`;
      this.item.backgroundColor = undefined;
      this.item.tooltip = `KiroContext · ${params.title}\n状态: 模型响应中（缓存已激活，完成后重新计倒计时）\n上下文占用: ${ctxText}\n点击打开侧边栏`;
      return;
    }

    if (params.health === 'expired') {
      this.item.text = `$(circle-slash) TTL 已过期 | Ctx ${ctxText}${kaBadge}`;
      this.item.backgroundColor = undefined;
    } else {
      const icon = params.health === 'danger' ? '$(warning)' : '$(flame)';
      this.item.text = `${icon} TTL ${formatMinSec(params.remainingSec)} | Ctx ${ctxText}${kaBadge}`;
      this.item.backgroundColor =
        params.health === 'danger'
          ? new vscode.ThemeColor('statusBarItem.warningBackground')
          : undefined;
    }

    this.item.tooltip = `KiroContext · ${params.title}\n剩余 TTL: ${formatMinSec(params.remainingSec)} / ${formatMinSec(params.ttlSec)}\n上下文占用: ${ctxText}\n点击打开侧边栏`;
  }

  dispose(): void {
    this.item.dispose();
  }
}
