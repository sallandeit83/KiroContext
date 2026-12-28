import type { SidebarViewModel } from '../../infrastructure/vscode/WebviewProtocol';
import { escapeHtml } from '../utils/formatters';

const LEAD_OPTIONS = [30, 40, 60, 90];
const MAX_COUNT_OPTIONS = [1, 2, 3, 4, 5];
const RETRY_MAX_OPTIONS = [1, 2, 3, 5, 8, 10];

function renderOptions(values: readonly number[], selected: number, label: (value: number) => string): string {
  return values
    .map((v) => `<option value="${v}" ${selected === v ? 'selected' : ''}>${label(v)}</option>`)
    .join('');
}

function renderSwitch(input: {
  readonly id: string;
  readonly label: string;
  readonly title: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
}): string {
  return `<label class="kc-switch-wrap ${input.disabled ? 'kc-switch-disabled' : ''}" title="${escapeHtml(input.title)}">
        <input type="checkbox" id="${input.id}" ${input.checked ? 'checked' : ''} ${input.disabled ? 'disabled' : ''} />
        <span>${input.label} <strong>${input.checked ? 'ON' : 'OFF'}</strong></span>
      </label>`;
}

export function renderKeepaliveBar(vm: SidebarViewModel, nowMs = Date.now()): string {
  const ka = vm.keepalive;
  const ar = vm.autoRetry;

  const leadOptionsHtml = renderOptions(LEAD_OPTIONS, ka.leadSec, (sec) => `提前 ${sec}s`);
  const maxOptionsHtml = renderOptions(MAX_COUNT_OPTIONS, ka.maxCount, (n) => `上限 ${n} 次`);

  const circuitBanner = ka.circuitTripped
    ? `<div class="kc-alert">${escapeHtml(ka.tripReason ?? '断路器已熔断，重新开启即可重置')}</div>`
    : '';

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
          const breakEvenCount =
            singleKaCr > 0 ? Math.max(1, Math.floor(singleNetWasteCr / singleKaCr)) : 2;
          const costTitle = `单次保活约 ~${singleKaCr.toFixed(2)} cr，缓存失效重填约 ~${singleColdCr.toFixed(2)} cr（净多花 ~${singleNetWasteCr.toFixed(2)} cr）；连续保活超过 ${breakEvenCount} 次接近回本点。自动保活通过 Kiro 原生命令发送，且仅在会话空闲时触发。`;
          return `<div class="kc-subline kc-has-tooltip" title="${escapeHtml(costTitle)}">单次保活 ~${singleKaCr.toFixed(2)} cr · 失效重填 ~${singleColdCr.toFixed(2)} cr</div>`;
        })()
      : '';

  const transportBadgeHtml = ka.transportLabel.trim()
    ? `<span class="kc-badge kc-has-tooltip" title="${escapeHtml(ka.transportHint)}">${escapeHtml(ka.transportLabel)}</span>`
    : '';

  // Auto-retry on abnormal interruption section
  const arMaxOptionsHtml = renderOptions(RETRY_MAX_OPTIONS, ar.maxRetries, (n) => `重试 ${n} 次`);

  const arTitle = ar.autoSendSupported
    ? `默认开启：仅监听开启后的新异常中断（网络波动/TLS/代理/限流等），默认等待 ${ar.delaySec}s 自动发送 ${ar.promptText}；达上限或熔断后，同会话下次遇到新异常中断会自动重置。`
    : '当前未检测到可用的自动发送通道，暂无法自动发送继续指令';

  const arCountTitle = ar.autoSendSupported
    ? `连续失败已重试 ${ar.consecutiveRetries} / ${ar.maxRetries} 次（正常完成一轮或下次新中断时自动归零）`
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
      ${renderSwitch({ id: 'kc-ka-toggle', label: '自动保活', title: autoTitle, checked: ka.enabled, disabled: !ka.autoSendSupported })}
      <select id="kc-ka-max" class="kc-select kc-select-compact" aria-label="最大保活次数" ${!ka.autoSendSupported ? 'disabled' : ''}>${maxOptionsHtml}</select>
    </div>
    <span class="kc-muted kc-count-compact kc-has-tooltip" title="${escapeHtml(kaCountTitle)}">${ka.autoSendSupported ? `${ka.triggeredCount}/${ka.maxCount}` : '不可用'}</span>
  </div>
  <div class="kc-row kc-space-between kc-inline-control-row">
    <div class="kc-row-left">
      ${renderSwitch({ id: 'kc-alert-toggle', label: '过期前提醒', title: '缓存进入提前预警窗口时弹窗提醒（不会自动发消息）', checked: ka.expiryAlertEnabled })}
      <select id="kc-ka-lead" class="kc-select kc-select-compact" aria-label="提前触发秒数">${leadOptionsHtml}</select>
    </div>
  </div>
  <div class="kc-row kc-space-between kc-inline-control-row">
    <div class="kc-row-left">
      ${renderSwitch({ id: 'kc-ar-toggle', label: '异常中断继续', title: arTitle, checked: ar.enabled, disabled: !ar.autoSendSupported })}
      <select id="kc-ar-max" class="kc-select kc-select-compact" aria-label="连续最大重试次数" ${!ar.autoSendSupported ? 'disabled' : ''}>${arMaxOptionsHtml}</select>
    </div>
    <span class="kc-muted kc-count-compact kc-has-tooltip" title="${escapeHtml(arCountTitle)}">${ar.autoSendSupported ? `${ar.consecutiveRetries}/${ar.maxRetries}` : '不可用'}</span>
  </div>
  ${arAlertBanner}
  ${arPendingBanner}
</section>`;
}
