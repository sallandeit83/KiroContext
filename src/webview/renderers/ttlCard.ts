import type { SidebarViewModel } from '../../infrastructure/vscode/WebviewProtocol';
import { escapeHtml, formatDurationSec } from '../utils/formatters';

function ttlSourceLabel(source: string): string {
  switch (source) {
    case 'session':
    case 'history':
      return '实证校准';
    case 'explicit':
      return '手动设定';
    default:
      return '默认';
  }
}

export function renderTtlCard(vm: SidebarViewModel, liveRemainingSec: number): string {
  const ttl = vm.ttl;
  const kpi = vm.kpi;
  if (!ttl || !kpi) {
    return `<section class="kc-card"><div class="kc-muted">暂无 LLM 步进数据，发送消息后将自动开始统计。</div></section>`;
  }

  const isStreaming = ttl.activityPhase === 'llm_streaming';
  const isToolRunning = ttl.activityPhase === 'tool_running';

  const health = isStreaming
    ? 'streaming'
    : liveRemainingSec <= 0
      ? 'expired'
      : liveRemainingSec <= 30
        ? 'danger'
        : liveRemainingSec <= 90
          ? 'warn'
          : 'safe';

  const ratioPct = isStreaming
    ? 100
    : ttl.ttlSec > 0
      ? Math.min(100, Math.max(0, (liveRemainingSec / ttl.ttlSec) * 100))
      : 0;

  const activityBadge = isToolRunning
    ? `<span class="kc-pill kc-pill-info">工具执行中</span>`
    : '';
  const kaBadge =
    vm.keepalive.triggeredCount > 0
      ? `<span class="kc-pill kc-pill-info">续温 ${vm.keepalive.triggeredCount}×</span>`
      : '';

  const estTag = kpi.isEstimated ? '<span class="kc-sub">(Est.)</span>' : '';
  const boundHint = isStreaming
    ? '模型正在生成回复，后端提示词缓存活跃中，本步完成后将重置倒计时'
    : ttl.lowerBoundSec !== undefined && ttl.upperBoundSec !== undefined
      ? `实证区间 [${ttl.lowerBoundSec}s, ${ttl.upperBoundSec}s]`
      : ttl.source === 'default'
        ? '样本积累中，暂按默认 5 分钟估算'
        : '';

  const timeDisplay = isStreaming
    ? '模型响应中 · 缓存活跃'
    : health === 'expired'
      ? `已过期 / ${formatDurationSec(ttl.ttlSec)}`
      : `预计 ${formatDurationSec(liveRemainingSec)} / ${formatDurationSec(ttl.ttlSec)}`;

  const pricing = kpi.pricingBasis;
  const isCalibrated = !kpi.isEstimated;
  const savingsTooltip = `相对无缓存估算 · 缓存命中与无缓存扣减比例 1:${pricing.coldToWarmMultiplier.toFixed(1)}`;
  const missTooltip = `总计 ${kpi.totalSteps} 次调用（命中 ${kpi.hitCount} · 部分 ${kpi.partialCount} · 失效 ${kpi.missCount} · 首轮 ${kpi.coldCount}）`;

  const kpiSectionHtml = isCalibrated
    ? `<div class="kc-kpi-grid">
    <div class="kc-kpi kc-has-tooltip" title="${escapeHtml(savingsTooltip)}">
      <div class="kc-kpi-label kc-dotted">缓存节省</div>
      <div class="kc-kpi-val kc-val-good">~${kpi.estimatedSavedCredits.toFixed(2)} cr</div>
      <div class="kc-kpi-sub">已省 ${kpi.estimatedSavingsPercent.toFixed(0)}% ${estTag}</div>
    </div>
    <div class="kc-kpi kc-has-tooltip" title="${escapeHtml(missTooltip)}">
      <div class="kc-kpi-label kc-dotted">缓存失效</div>
      <div class="kc-kpi-val ${kpi.missCount > 0 ? 'kc-val-bad' : ''}">${kpi.missCount} 次</div>
      <div class="kc-kpi-sub">共 ${kpi.totalSteps} 次调用</div>
    </div>
    <div class="kc-kpi">
      <div class="kc-kpi-label">重填浪费</div>
      <div class="kc-kpi-val ${kpi.refillWasteCredits > 0 ? 'kc-val-bad' : ''}">${kpi.refillWasteCredits.toFixed(2)} cr</div>
      <div class="kc-kpi-sub">总耗 ${kpi.totalMainCredits.toFixed(2)} cr</div>
    </div>
  </div>`
    : `<div class="kc-kpi-grid kc-kpi-grid-2">
    <div class="kc-kpi">
      <div class="kc-kpi-label">调用次数</div>
      <div class="kc-kpi-val">${kpi.totalSteps} 次</div>
      <div class="kc-kpi-sub">主模型步进统计</div>
    </div>
    <div class="kc-kpi">
      <div class="kc-kpi-label">主模型消耗</div>
      <div class="kc-kpi-val">${kpi.totalMainCredits.toFixed(2)} cr</div>
      <div class="kc-kpi-sub">Kiro 实际计费</div>
    </div>
  </div>
  <div class="kc-subline">仅 Sonnet 5.5 / Opus 5.5 支持精确缓存估算，当前模型已隐藏估算指标</div>`;

  return `
<section class="kc-card">
  <div class="kc-card-header">
    <span class="kc-title">提示词缓存 TTL <span class="kc-badge">${escapeHtml(ttlSourceLabel(ttl.source))}</span></span>
    <span class="kc-ttl-right">${escapeHtml(timeDisplay)} ${activityBadge} ${kaBadge}</span>
  </div>
  <div class="kc-progress-track" title="${escapeHtml(boundHint)}">
    <div class="kc-progress-fill kc-health-${health}" style="width: ${ratioPct.toFixed(1)}%"></div>
  </div>
  ${kpiSectionHtml}
</section>`;
}
