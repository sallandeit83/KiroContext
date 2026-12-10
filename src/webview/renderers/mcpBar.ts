import type { AgyDartStatusSnapshot, McpServerStatus } from '../../domain/ports/McpConfigPort';
import { escapeHtml, formatBytesCompact, formatTokensCompact } from '../utils/formatters';

function renderServerPill(server: McpServerStatus): string {
  const statusMap = {
    enabled: { cls: 'kc-dot-ok', text: `已启用(${server.scope === 'workspace' ? '工作区' : '全局'})` },
    disabled: { cls: 'kc-dot-warn', text: '已禁用' },
    missing: { cls: 'kc-dot-off', text: '未配置' },
  } as const;
  const info = statusMap[server.status];
  return `<span class="kc-mcp-pill"><span class="kc-status-dot ${info.cls}"></span><strong>${escapeHtml(server.name)}</strong> ${escapeHtml(info.text)}</span>`;
}

export function renderMcpBar(mcp: AgyDartStatusSnapshot): string {
  const allConfigured =
    mcp.fast.status === 'enabled' &&
    mcp.context.status === 'enabled' &&
    mcp.steeringInstalled === true;

  const configBtnText = allConfigured ? '修复 / 刷新' : '一键配置';
  const configBtnTitle = mcp.pluginInstalled
    ? '先自动备份现有 mcp.json，再安全增量合并 fast / context 并生成独立 Steering 路由规则'
    : '未检测到 Context-Care MCP 服务端脚本，请在设置中配置 kiroContext.contextCarePath';

  const steeringTitle = mcp.steeringInstalled
    ? `打开独立路由规则文件：${mcp.steeringPath ?? '.kiro/steering/context-care-routing.md'}`
    : '尚未生成独立 Steering 路由规则，请先点击「一键配置」';

  let noteHtml: string;
  const savings = mcp.savings;
  if (savings && savings.totalCalls > 0) {
    const savedPart =
      savings.savedBytes > 0
        ? ` · 过滤节省 <strong>${escapeHtml(formatBytesCompact(savings.savedBytes))}</strong> (~${escapeHtml(formatTokensCompact(savings.estimatedSavedTokens))} tok)`
        : savings.truncatedCalls > 0
          ? ` · 已触发 ${savings.truncatedCalls} 次精简截断`
          : '';
    noteHtml = `<div class="kc-muted kc-mcp-savings">本会话调用 ${savings.totalCalls} 次（fast ${savings.fastCalls} · context ${savings.contextCalls}）${savedPart}</div>`;
  } else if (mcp.fast.status === 'enabled' && mcp.context.status === 'enabled') {
    noteHtml = `<div class="kc-muted kc-mcp-note">服务已启用；本会话暂未触发 fast / context 工具调用。</div>`;
  } else {
    noteHtml = `<div class="kc-muted kc-mcp-note">点击「一键配置」自动备份后增量写入工作区 mcp.json 与独立 Steering 规则。</div>`;
  }

  const versionLabel =
    mcp.versions?.fast || mcp.versions?.context
      ? `fast ${mcp.versions.fast ?? '?'} · ctx ${mcp.versions.context ?? '?'}`
      : '';
  const badgeText = !mcp.pluginInstalled
    ? '未检测到服务端'
    : mcp.runtimeSource === 'bundled'
      ? versionLabel
        ? `内置就绪 · ${versionLabel}`
        : '内置就绪'
      : '服务就绪';

  return `
<section class="kc-card kc-mcp-card">
  <div class="kc-card-header">
    <span class="kc-title">Context-Care MCP</span>
    <span class="kc-badge">${escapeHtml(badgeText)}</span>
  </div>
  <div class="kc-row kc-mcp-row">
    ${renderServerPill(mcp.fast)}
    ${renderServerPill(mcp.context)}
  </div>
  <div class="kc-row kc-controls-row kc-mcp-actions">
    <button id="kc-mcp-configure" class="kc-btn ${allConfigured ? 'kc-btn-ghost' : 'kc-btn-secondary'}" type="button" ${!mcp.pluginInstalled ? 'disabled' : ''} title="${escapeHtml(configBtnTitle)}">${configBtnText}</button>
    <button id="kc-mcp-steering" class="kc-btn kc-btn-ghost" type="button" ${!mcp.steeringInstalled ? 'disabled' : ''} title="${escapeHtml(steeringTitle)}">查看 Steering</button>
  </div>
  ${noteHtml}
</section>`;
}
