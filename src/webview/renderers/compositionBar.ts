import type {
  CompositionCategorySlice,
  ContextComposition,
  FixedPromptBreakdown,
} from '../../domain/models/ContextComposition';
import { escapeHtml, formatTokensCompact } from '../utils/formatters';

function buildFixedPromptTooltip(
  slice: CompositionCategorySlice,
  b: FixedPromptBreakdown,
): string {
  const lines: string[] = [
    `项目固定提示词：${slice.percentage.toFixed(1)}% (~${formatTokensCompact(slice.estimatedTokens)} tok)`,
    '构成说明（由以下固定注入内容组成）：',
  ];

  const agentsDesc =
    b.agentsMd.files.length > 0 ? b.agentsMd.files.join(', ') : '未检测到';
  lines.push(
    `• AGENTS.md：~${formatTokensCompact(b.agentsMd.estimatedTokens)} tok (${agentsDesc})`,
  );

  const steeringDesc =
    b.steering.files.length > 0 ? `${b.steering.files.length} 个规则文件` : '未检测到';
  lines.push(
    `• Steering：~${formatTokensCompact(b.steering.estimatedTokens)} tok (${steeringDesc})`,
  );

  const skillsDesc =
    b.skills.names.length > 0 ? `${b.skills.names.length} 个技能索引` : '未检测到';
  lines.push(
    `• Skills：~${formatTokensCompact(b.skills.estimatedTokens)} tok (${skillsDesc})`,
  );

  const loadedCount = b.mcp.loadedServerCount ?? 0;
  const mcpDesc =
    b.mcp.enabledServerCount > 0
      ? loadedCount > 0
        ? `${b.mcp.enabledServerCount} 个已启用 / 本会话已调用 ${loadedCount} 个（延迟加载估算）`
        : `${b.mcp.enabledServerCount} 个已启用服务，延迟加载索引估算`
      : '无已启用服务';
  lines.push(`• MCP：~${formatTokensCompact(b.mcp.estimatedTokens)} tok (${mcpDesc})`);

  if (b.systemPrefix.estimatedTokens > 0) {
    lines.push(
      `• 系统前缀（session_start）：~${formatTokensCompact(b.systemPrefix.estimatedTokens)} tok`,
    );
  }

  if (b.kiroBuiltIn && b.kiroBuiltIn.estimatedTokens > 0) {
    lines.push(
      `• Kiro 内置提示词与工具（推算）：~${formatTokensCompact(b.kiroBuiltIn.estimatedTokens)} tok`,
    );
  }

  return lines.join('\n');
}

function buildCategoryTooltip(
  slice: CompositionCategorySlice,
  composition: ContextComposition,
): string {
  if (slice.key === 'projectPrompts') {
    return buildFixedPromptTooltip(slice, composition.fixedPromptBreakdown);
  }
  if (slice.key === 'reasoning') {
    return `${slice.label}：占已用上下文 ${slice.percentage.toFixed(1)}% (~${formatTokensCompact(slice.estimatedTokens)} tok，按日志记录文本估算，若仅存摘要则实际占比可能更高)`;
  }
  return `${slice.label}：占已用上下文 ${slice.percentage.toFixed(1)}% (~${formatTokensCompact(slice.estimatedTokens)} tok)`;
}

export function renderCompositionBar(
  composition: ContextComposition | undefined,
  contextPct: number,
): string {
  if (!composition) {
    return '';
  }

  const highest = composition.categories.find((c) => c.key === composition.highestCategory);
  const highestText = highest ? `占比最高: ${highest.label}` : '等待对话事件';

  const segmentsHtml = composition.categories
    .filter((c) => c.percentage > 0)
    .map((c) => {
      const tooltip = buildCategoryTooltip(c, composition);
      return `<div class="kc-stack-seg kc-cat-${c.key}" style="width: ${c.percentage}%" title="${escapeHtml(tooltip)}"></div>`;
    })
    .join('');

  const legendHtml = composition.categories
    .map((c) => {
      const tooltip = buildCategoryTooltip(c, composition);
      const isFixed = c.key === 'projectPrompts';
      return `<div class="kc-legend-item ${isFixed ? 'kc-has-tooltip' : ''}" title="${escapeHtml(tooltip)}">
          <span class="kc-dot kc-cat-${c.key}"></span>
          <span class="kc-legend-name ${isFixed ? 'kc-dotted' : ''}">${escapeHtml(c.label)}</span>
          <span class="kc-legend-val">${c.percentage.toFixed(1)}% <span class="kc-muted">(${formatTokensCompact(c.estimatedTokens)})</span></span>
        </div>`;
    })
    .join('');

  return `
<section class="kc-card">
  <div class="kc-card-header">
    <span class="kc-title">已用上下文构成 · <span class="kc-accent">${escapeHtml(highestText)}</span></span>
    <span class="kc-muted" title="当前对话已占用模型总上下文窗口的比例">窗口 ${contextPct.toFixed(1)}%</span>
  </div>
  <div class="kc-subline">
    仅分析已用上下文：约 ${formatTokensCompact(composition.totalEstimatedTokens)} tok（对话 ${formatTokensCompact(composition.conversationEstimatedTokens)} + 固定提示词 ${formatTokensCompact(composition.prefixEstimatedTokens)}）
  </div>
  <div class="kc-stack-bar">${segmentsHtml || '<div class="kc-stack-empty"></div>'}</div>
  <div class="kc-legend-grid">${legendHtml}</div>
</section>`;
}
