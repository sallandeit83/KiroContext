import { resolveLiveActivityPhase } from '../domain/models/TurnMetric';
import { remainingTtlSec } from '../domain/value-objects/TtlWindow';
import type {
  HostToWebviewMessage,
  SidebarViewModel,
  WebviewToHostMessage,
} from '../infrastructure/vscode/WebviewProtocol';
import { renderCompositionBar } from './renderers/compositionBar';
import { renderHandoffBox, type HandoffUiState } from './renderers/handoffBox';
import { renderKeepaliveBar } from './renderers/keepaliveBar';
import { renderMcpBar } from './renderers/mcpBar';
import { renderTtlCard } from './renderers/ttlCard';
import { renderTurnStrip } from './renderers/turnStrip';
import { escapeHtml } from './utils/formatters';
import { captureScrollPositions, restoreScrollPositions } from './utils/scrollPreserver';

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewToHostMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscodeApi = acquireVsCodeApi();
const rootEl = document.getElementById('app')!;

let currentVm: SidebarViewModel | null = null;
let lastRenderedPrimaryMode: 'warm' | 'cold' | null = null;
let toastState: { level: 'info' | 'warn' | 'error'; text: string } | null = null;
let toastTimer: number | null = null;

const PRESERVED_SCROLL_SELECTORS = ['.kc-preview-pre'] as const;

let handoffUi: HandoffUiState = {
  warmOutputPath: '',
  previewOpen: false,
  previewPrompt: '',
  previewCharCount: 0,
};

function renderTopBar(vm: SidebarViewModel): string {
  const optionsHtml = [
    `<option value="auto" ${vm.selectionMode === 'auto' ? 'selected' : ''}>自动追踪最新会话</option>`,
    ...vm.sessions.map((s) => {
      const selected = vm.selectionMode === 'manual' && vm.activeSession?.id === s.id;
      const label = `${s.title.slice(0, 22)} (${s.shortId})`;
      return `<option value="${escapeHtml(s.id)}" ${selected ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    }),
  ].join('');

  const sessionMeta = vm.activeSession
    ? `<div class="kc-session-meta">
         <span class="kc-session-title" title="${escapeHtml(vm.activeSession.title)}">${escapeHtml(vm.activeSession.title)}</span>
         <span class="kc-session-sub">
           <span class="kc-session-id-wrap">
             <span title="${escapeHtml(vm.activeSession.id)}">${escapeHtml(vm.activeSession.shortId)}</span>
             <button id="kc-copy-session-id" class="kc-btn-inline" type="button" title="复制完整 Session ID: ${escapeHtml(vm.activeSession.id)}">复制</button>
           </span>
           <span class="kc-model-tag">${escapeHtml(vm.activeSession.modelDisplay)}</span>
         </span>
       </div>`
    : `<div class="kc-session-meta kc-muted">当前工作区未检测到 Kiro 会话</div>`;

  const updateBannerHtml = vm.updateInfo
    ? `<div class="kc-update-banner">
         <span class="kc-update-text">发现新版本 v${escapeHtml(vm.updateInfo.latestVersion)}</span>
         <button id="kc-install-update" class="kc-btn kc-btn-primary kc-btn-xs" type="button" title="从 GitHub 下载并安装 v${escapeHtml(vm.updateInfo.latestVersion)}">立即更新</button>
       </div>`
    : '';

  return `
<header class="kc-header">
  <div class="kc-row kc-space-between">
    <span class="kc-brand">KIRO CONTEXT</span>
    <div class="kc-header-actions">
      <button id="kc-check-update" class="kc-btn kc-btn-ghost" type="button" title="检查 GitHub 新版本">检查更新</button>
      <button id="kc-refresh" class="kc-btn kc-btn-ghost" type="button" title="刷新会话数据">刷新</button>
    </div>
  </div>
  ${updateBannerHtml}
  <select id="kc-session-select" class="kc-select kc-select-full" aria-label="切换监控会话">${optionsHtml}</select>
  ${sessionMeta}
</header>`;
}

function buildEffectiveVm(vm: SidebarViewModel, nowMs: number): {
  effectiveVm: SidebarViewModel;
  liveRemainingSec: number;
  primaryMode: 'warm' | 'cold';
} {
  const liveRemainingSec = vm.ttl ? remainingTtlSec(vm.ttl.ttlSec, vm.ttl.lastLlmAtMs, nowMs) : 0;
  const liveActivityPhase = vm.ttl
    ? resolveLiveActivityPhase(vm.ttl.activityPhase, vm.ttl.lastActivityAtMs, nowMs)
    : 'idle';
  const primaryMode: 'warm' | 'cold' =
    liveActivityPhase === 'llm_streaming' || liveRemainingSec > 0 ? 'warm' : 'cold';

  const effectiveVm: SidebarViewModel = {
    ...vm,
    ttl: vm.ttl
      ? {
          ...vm.ttl,
          activityPhase: liveActivityPhase,
        }
      : undefined,
    handoff: {
      ...vm.handoff,
      primaryMode,
    },
  };

  return { effectiveVm, liveRemainingSec, primaryMode };
}

function render(): void {
  if (!currentVm) {
    return;
  }
  const vm = currentVm;
  const savedScroll = captureScrollPositions(rootEl, PRESERVED_SCROLL_SELECTORS);

  const toastHtml = toastState
    ? `<div class="kc-toast kc-toast-${toastState.level}">${escapeHtml(toastState.text)}</div>`
    : '';

  if (!vm.hasSession) {
    lastRenderedPrimaryMode = null;
    rootEl.innerHTML = [
      renderTopBar(vm),
      toastHtml,
      `<section class="kc-card kc-empty-card">
         <div>未找到当前工作区的 Kiro 会话记录。</div>
         <div class="kc-muted">在 Kiro IDE 中开启任意对话后，面板将自动接入监控。</div>
       </section>`,
      renderMcpBar(vm.mcpStatus),
    ].join('');
    return;
  }

  const { effectiveVm, liveRemainingSec, primaryMode } = buildEffectiveVm(vm, Date.now());
  lastRenderedPrimaryMode = primaryMode;

  const showCalibratedTurnStrip = !effectiveVm.kpi?.isEstimated;

  rootEl.innerHTML = [
    renderTopBar(effectiveVm),
    toastHtml,
    `<div id="kc-ttl-slot" style="display:contents">${renderTtlCard(effectiveVm, liveRemainingSec)}</div>`,
    renderCompositionBar(effectiveVm.composition, effectiveVm.contextPct),
    showCalibratedTurnStrip ? renderTurnStrip(effectiveVm.recentTurns, effectiveVm.missAttribution) : '',
    renderKeepaliveBar(effectiveVm),
    renderHandoffBox(effectiveVm, handoffUi),
    renderMcpBar(effectiveVm.mcpStatus),
  ].join('');

  restoreScrollPositions(rootEl, savedScroll);
}

/** Buttons and form controls by element id. Delegated from the root, so re-rendering needs no rebinding. */
const clickHandlers: Record<string, () => void> = {
  'kc-refresh': () => vscodeApi.postMessage({ type: 'refresh' }),
  'kc-copy-session-id': () => vscodeApi.postMessage({ type: 'copySessionId' }),
  'kc-ar-cancel': () => vscodeApi.postMessage({ type: 'cancelAutoRetryPending' }),
  'kc-copy-warm': () =>
    vscodeApi.postMessage({
      type: 'copyWarmHandoff',
      outputPath: handoffUi.warmOutputPath.trim() || undefined,
    }),
  'kc-copy-cold': () => vscodeApi.postMessage({ type: 'copyColdHandoff' }),
  'kc-toggle-preview': () => {
    const previewOpen = !handoffUi.previewOpen;
    handoffUi = { ...handoffUi, previewOpen };
    if (previewOpen) {
      vscodeApi.postMessage({ type: 'requestColdPreview' });
    }
    render();
  },
  'kc-mcp-configure': () => vscodeApi.postMessage({ type: 'configureMcp' }),
  'kc-mcp-steering': () => vscodeApi.postMessage({ type: 'openSteering' }),
  'kc-check-update': () => vscodeApi.postMessage({ type: 'checkForUpdates' }),
  'kc-install-update': () => vscodeApi.postMessage({ type: 'installUpdate' }),
};

const changeHandlers: Record<string, (control: HTMLInputElement) => void> = {
  'kc-session-select': ({ value }) => {
    handoffUi = { ...handoffUi, previewOpen: false, previewPrompt: '', previewCharCount: 0 };
    vscodeApi.postMessage({ type: 'selectSession', sessionId: value });
  },
  'kc-ka-toggle': ({ checked }) => vscodeApi.postMessage({ type: 'toggleKeepalive', enabled: checked }),
  'kc-alert-toggle': ({ checked }) => vscodeApi.postMessage({ type: 'toggleExpiryAlert', enabled: checked }),
  'kc-ka-lead': ({ value }) => vscodeApi.postMessage({ type: 'updateKeepaliveConfig', leadSec: Number(value) }),
  'kc-ka-max': ({ value }) => vscodeApi.postMessage({ type: 'updateKeepaliveConfig', maxCount: Number(value) }),
  'kc-ar-toggle': ({ checked }) => vscodeApi.postMessage({ type: 'toggleAutoRetry', enabled: checked }),
  'kc-ar-max': ({ value }) => vscodeApi.postMessage({ type: 'updateAutoRetryConfig', maxRetries: Number(value) }),
};

rootEl.addEventListener('click', (e) => {
  const button = (e.target as Element).closest('button');
  if (button) {
    clickHandlers[button.id]?.();
  }
});

rootEl.addEventListener('change', (e) => {
  const control = e.target as HTMLInputElement;
  changeHandlers[control.id]?.(control);
});

rootEl.addEventListener('input', (e) => {
  const input = e.target as HTMLInputElement;
  if (input.id === 'kc-warm-path') {
    handoffUi = { ...handoffUi, warmOutputPath: input.value };
  }
});

function showToast(level: 'info' | 'warn' | 'error', text: string): void {
  toastState = { level, text };
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
  }
  toastTimer = window.setTimeout(() => {
    toastState = null;
    render();
  }, 3500);
  render();
}

window.addEventListener('message', (event: MessageEvent<HostToWebviewMessage>) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') {
    return;
  }
  if (msg.type === 'state') {
    currentVm = msg.payload;
    render();
  } else if (msg.type === 'toast') {
    showToast(msg.payload.level, msg.payload.text);
  } else if (msg.type === 'handoffPreview') {
    handoffUi = {
      ...handoffUi,
      previewOpen: true,
      previewPrompt: msg.payload.prompt,
      previewCharCount: msg.payload.charCount,
    };
    render();
  }
});

// Smooth 1-second TTL & auto-retry countdown ticker: patch only lightweight slots
// so scrollable previews, text selections, and form controls are never disrupted.
window.setInterval(() => {
  if (!currentVm?.hasSession) {
    return;
  }
  const nowMs = Date.now();
  const pendingRetry = currentVm.autoRetry.pendingRetry;
  if (pendingRetry) {
    const countdownEl = document.getElementById('kc-ar-countdown');
    if (countdownEl) {
      const remainSec = Math.max(0, Math.ceil((pendingRetry.scheduledAtMs - nowMs) / 1000));
      countdownEl.textContent = `${remainSec}s`;
    }
  }
  if (!currentVm.ttl || currentVm.ttl.lastLlmAtMs === null) {
    return;
  }
  const { effectiveVm, liveRemainingSec, primaryMode } = buildEffectiveVm(currentVm, nowMs);
  const ttlSlot = document.getElementById('kc-ttl-slot');
  if (ttlSlot && primaryMode === lastRenderedPrimaryMode) {
    ttlSlot.innerHTML = renderTtlCard(effectiveVm, liveRemainingSec);
    return;
  }
  const activeEl = document.activeElement;
  if (activeEl && (activeEl.id === 'kc-warm-path' || activeEl.tagName === 'SELECT')) {
    return;
  }
  render();
}, 1000);

vscodeApi.postMessage({ type: 'ready' });
