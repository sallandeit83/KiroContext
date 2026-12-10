import type { SidebarViewModel } from '../../infrastructure/vscode/WebviewProtocol';
import { escapeHtml } from '../utils/formatters';

const LEAD_OPTIONS = [30, 40, 60, 90];
const MAX_COUNT_OPTIONS = [1, 2, 3, 5, 8, 10];

export function renderKeepaliveBar(vm: SidebarViewModel): string {
  const ka = vm.keepalive;

  const leadOptionsHtml = LEAD_OPTIONS.map(
    (sec) =>
      `<option value="${sec}" ${ka.leadSec === sec ? 'selected' : ''}>提前 ${sec}s</option>`,
  ).join('');

  const maxOptionsHtml = MAX_COUNT_OPTIONS.map(
    (n) => `<option value="${n}" ${ka.maxCount === n ? 'selected' : ''}>上限 ${n} 次</option>`,
  ).join('');

  const circuitBanner = ka.circuitTripped
    ? `<div class="kc-alert">${escapeHtml(ka.tripReason ?? '断路器已熔断，请排查后手动重置')}</div>`
    : '';

  const autoDisabled =
    !ka.autoSendSupported || ka.circuitTripped || ka.triggeredCount >= ka.maxCount;
  const autoTitle = ka.autoSendSupported
    ? '到期前自动向当前会话发送极简短句以维持缓存热度（不超次数上限）'
    : '当前未检测到可用的自动发送通道；请使用下方「过期前提醒」或手动点击「复制短句」';

  const pricing = vm.kpi?.pricingBasis;
  const costHintHtml =
    pricing && !vm.kpi?.isEstimated && vm.contextPct > 0
      ? (() => {
          const singleKaCr = Math.max(0, pricing.wWarm * vm.contextPct);
          const singleColdCr = Math.max(0, pricing.wCold * vm.contextPct);
          const singleNetWasteCr = Math.max(0, singleColdCr - singleKaCr);
          const costTitle = `单次保活约 ~${singleKaCr.toFixed(2)} cr，缓存失效重填约 ~${singleColdCr.toFixed(2)} cr（净多花 ~${singleNetWasteCr.toFixed(2)} cr）；连续保活超过 2 次接近回本点。自动保活通过 Kiro 原生命令发送，且仅在会话空闲时触发。`;
          return `<div class="kc-subline kc-has-tooltip" title="${escapeHtml(costTitle)}">单次保活 ~${singleKaCr.toFixed(2)} cr · 失效重填 ~${singleColdCr.toFixed(2)} cr</div>`;
        })()
      : '';

  const transportBadgeHtml = ka.transportLabel.trim()
    ? `<span class="kc-badge kc-has-tooltip" title="${escapeHtml(ka.transportHint)}">${escapeHtml(ka.transportLabel)}</span>`
    : '';

  return `
<section class="kc-card">
  <div class="kc-card-header">
    <span class="kc-title">缓存保活与提醒</span>
    ${transportBadgeHtml}
  </div>
  ${circuitBanner}
  ${costHintHtml}
  <div class="kc-row kc-space-between">
    <label class="kc-switch-wrap ${!ka.autoSendSupported ? 'kc-switch-disabled' : ''}" title="${escapeHtml(autoTitle)}">
      <input type="checkbox" id="kc-ka-toggle" ${ka.enabled ? 'checked' : ''} ${autoDisabled ? 'disabled' : ''} />
      <span>自动保活 <strong>${ka.enabled ? 'ON' : 'OFF'}</strong></span>
    </label>
    <span class="kc-muted">${ka.autoSendSupported ? `已保活 ${ka.triggeredCount} / ${ka.maxCount}` : '自动发送暂不可用'}</span>
  </div>
  <div class="kc-row kc-space-between">
    <label class="kc-switch-wrap" title="缓存进入提前预警窗口时弹窗提醒，并提供一键复制短句（不会自动发消息）">
      <input type="checkbox" id="kc-alert-toggle" ${ka.expiryAlertEnabled ? 'checked' : ''} />
      <span>过期前提醒 <strong>${ka.expiryAlertEnabled ? 'ON' : 'OFF'}</strong></span>
    </label>
    <span class="kc-muted">提前 ${ka.leadSec}s 弹窗</span>
  </div>
  <div class="kc-row kc-controls-row">
    <select id="kc-ka-lead" class="kc-select" aria-label="提前触发秒数">${leadOptionsHtml}</select>
    <select id="kc-ka-max" class="kc-select" aria-label="最大保活次数" ${!ka.autoSendSupported ? 'disabled' : ''}>${maxOptionsHtml}</select>
    <button id="kc-ka-reset" class="kc-btn kc-btn-ghost" type="button" title="重置本会话计数、提醒状态与断路器">重置 ↺</button>
    <button id="kc-ka-copy" class="kc-btn kc-btn-ghost" type="button" title="立即复制续温短句到剪贴板">复制短句</button>
  </div>
</section>`;
}
