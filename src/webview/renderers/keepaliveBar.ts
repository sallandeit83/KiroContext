import type { SidebarViewModel } from '../../infrastructure/vscode/WebviewProtocol';
import { escapeHtml } from '../utils/formatters';

const LEAD_OPTIONS = [30, 40, 60, 90];
const MAX_COUNT_OPTIONS = [1, 2, 3, 4, 5];
const RETRY_MAX_OPTIONS = [1, 2, 3, 5, 8, 10];

export function renderKeepaliveBar(vm: SidebarViewModel, nowMs = Date.now()): string {
  const ka = vm.keepalive;
  const ar = vm.autoRetry;

  const leadOptionsHtml = LEAD_OPTIONS.map(
    (sec) =>
      `<option value="${sec}" ${ka.leadSec === sec ? 'selected' : ''}>提前 ${sec}s</option>`,
  ).join('');

  const maxOptionsHtml = MAX_COUNT_OPTIONS.map(
    (n) => `<option value="${n}" ${ka.maxCount === n ? 'selected' : ''}>上限 ${n} 次</option>`,
  ).join('');

  const circuitBanner = ka.circuitTripped
    ? `<div class="kc-alert">${escapeHtml(ka.tripReason ?? '断路器已熔断，重新开启即可重置')}</div>`
    : '';

  const autoDisabled = !ka.autoSendSupported;
  const autoTitle = ka.autoSendSupported
    ? '到期前自动向当前会话发送极简短句以维持缓存热度（不超次数上限；达到上限或熔断后重新勾选即可重置）'
    : '当前未检测到可用的自动发送通道；请使用下方「过期前提醒」';
  const kaCountTitle = ka.autoSendSupported
    ? `本会话已自动保活 ${ka.triggeredCount} / ${ka.maxCount} 次`
    : '当前未检测到可用的自动发送通道';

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

  // Auto-retry on abnormal interruption section
  const arMaxOptionsHtml = RETRY_MAX_OPTIONS.map(
    (n) => `<option value="${n}" ${ar.maxRetries === n ? 'selected' : ''}>重试 ${n} 次</option>`,
  ).join('');

  const arToggleDisabled = !ar.autoSendSupported;
  const arTitle = ar.autoSendSupported
    ? `默认开启：仅监听开启后的新异常中断（网络波动/TLS/代理/限流等），默认等待 ${ar.delaySec}s 自动发送 ${ar.promptText}；达上限或熔断后，同会话下次遇到新异常中断会自动重置。`
    : '当前未检测到可用的自动发送通道，暂无法自动发送继续指令';

  const arCountTitle = ar.autoSendSupported
    ? `连续失败已重试 ${ar.consecutiveRetries} / ${ar.maxRetries} 次（正常完成一轮或下次新中断时自动归零）；本会话累计自动重试 ${ar.totalSessionRetries} / ${ar.sessionHardLimit} 次`
    : '当前未检测到可用的自动发送通道';

  const arAlertBanner = ar.circuitTripped
    ? `<div class="kc-alert">${escapeHtml(ar.tripReason ?? '异常自动继续已熔断停用，下次遇到新中断将自动重置')}</div>`
    : ar.pauseReason
      ? `<div class="kc-retry-pause">${escapeHtml(ar.pauseReason)}</div>`
      : '';

  const arPendingBanner = ar.pendingRetry
    ? (() => {
        const remainSec = Math.max(0, Math.ceil((ar.pendingRetry.scheduledAtMs - nowMs) / 1000));
        return `<div class="kc-retry-banner" title="${escapeHtml(ar.pendingRetry.message)}">
          <span>检测到 ${escapeHtml(ar.pendingRetry.errorLabel)} · <strong id="kc-ar-countdown">${remainSec}s</strong> 后发送 ${escapeHtml(ar.promptText)}（第 ${ar.pendingRetry.attemptNumber}/${ar.maxRetries} 次）</span>
          <button id="kc-ar-cancel" class="kc-btn-inline" type="button" title="取消本次自动发送（保持开关开启以监听后续新中断）">取消本次</button>
        </div>`;
      })()
    : ar.activeInterruption
      ? `<div class="kc-subline kc-has-tooltip" title="${escapeHtml(ar.activeInterruption.message)}">最近中断：${escapeHtml(ar.activeInterruption.label)}（${escapeHtml(ar.activeInterruption.errorType)}）</div>`
      : '';

  return `
<section class="kc-card">
  <div class="kc-card-header">
    <span class="kc-title">缓存保活和异常中断继续</span>
    ${transportBadgeHtml}
  </div>
  ${circuitBanner}
  ${costHintHtml}
  <div class="kc-row kc-space-between kc-inline-control-row">
    <div class="kc-row-left">
      <label class="kc-switch-wrap ${!ka.autoSendSupported ? 'kc-switch-disabled' : ''}" title="${escapeHtml(autoTitle)}">
        <input type="checkbox" id="kc-ka-toggle" ${ka.enabled ? 'checked' : ''} ${autoDisabled ? 'disabled' : ''} />
        <span>自动保活 <strong>${ka.enabled ? 'ON' : 'OFF'}</strong></span>
      </label>
      <select id="kc-ka-max" class="kc-select kc-select-compact" aria-label="最大保活次数" ${!ka.autoSendSupported ? 'disabled' : ''}>${maxOptionsHtml}</select>
    </div>
    <span class="kc-muted kc-count-compact kc-has-tooltip" title="${escapeHtml(kaCountTitle)}">${ka.autoSendSupported ? `${ka.triggeredCount}/${ka.maxCount}` : '不可用'}</span>
  </div>
  <div class="kc-row kc-space-between kc-inline-control-row">
    <div class="kc-row-left">
      <label class="kc-switch-wrap" title="缓存进入提前预警窗口时弹窗提醒（不会自动发消息）">
        <input type="checkbox" id="kc-alert-toggle" ${ka.expiryAlertEnabled ? 'checked' : ''} />
        <span>过期前提醒 <strong>${ka.expiryAlertEnabled ? 'ON' : 'OFF'}</strong></span>
      </label>
      <select id="kc-ka-lead" class="kc-select kc-select-compact" aria-label="提前触发秒数">${leadOptionsHtml}</select>
    </div>
  </div>
  <div class="kc-row kc-space-between kc-inline-control-row">
    <div class="kc-row-left">
      <label class="kc-switch-wrap ${!ar.autoSendSupported ? 'kc-switch-disabled' : ''}" title="${escapeHtml(arTitle)}">
        <input type="checkbox" id="kc-ar-toggle" ${ar.enabled ? 'checked' : ''} ${arToggleDisabled ? 'disabled' : ''} />
        <span>异常中断继续 <strong>${ar.enabled ? 'ON' : 'OFF'}</strong></span>
      </label>
      <select id="kc-ar-max" class="kc-select kc-select-compact" aria-label="连续最大重试次数" ${!ar.autoSendSupported ? 'disabled' : ''}>${arMaxOptionsHtml}</select>
    </div>
    <span class="kc-muted kc-count-compact kc-has-tooltip" title="${escapeHtml(arCountTitle)}">${ar.autoSendSupported ? `${ar.consecutiveRetries}/${ar.maxRetries}` : '不可用'}</span>
  </div>
  ${arAlertBanner}
  ${arPendingBanner}
</section>`;
}
