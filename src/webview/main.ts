import { resolveLiveActivityPhase } from '../domain/models/TurnMetric';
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

function computeLiveRemainingSec(vm: SidebarViewModel): number {
  if (!vm.ttl || vm.ttl.lastLlmAtMs === null) {
    return 0;
  }
  const elapsedSec = Math.max(0, (Date.now() - vm.ttl.lastLlmAtMs) / 1000);
  return Math.max(0, Math.round(vm.ttl.ttlSec - elapsedSec));
}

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

  return `
<header class="kc-header">
  <div class="kc-row kc-space-between">
    <span class="kc-brand">KIRO CONTEXT</span>
    <div class="kc-header-actions">
      <button id="kc-refresh" class="kc-btn kc-btn-ghost" type="button" title="刷新会话数据">刷新</button>
    </div>
  </div>
  <select id="kc-session-select" class="kc-select kc-select-full" aria-label="切换监控会话">${optionsHtml}</select>
  ${sessionMeta}
</header>`;
}

function buildEffectiveVm(vm: SidebarViewModel, nowMs: number): {
  effectiveVm: SidebarViewModel;
  liveRemainingSec: number;
  primaryMode: 'warm' | 'cold';
} {
  const liveRemainingSec = computeLiveRemainingSec(vm);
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
    bindEvents();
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

  bindEvents();
  restoreScrollPositions(rootEl, savedScroll);
}

function bindEvents(): void {
  document.getElementById('kc-refresh')?.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'refresh' });
  });

  document.getElementById('kc-copy-session-id')?.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'copySessionId' });
  });

  document.getElementById('kc-session-select')?.addEventListener('change', (e) => {
    const select = e.currentTarget as HTMLSelectElement;
    handoffUi = { ...handoffUi, previewOpen: false, previewPrompt: '', previewCharCount: 0 };
    vscodeApi.postMessage({ type: 'selectSession', sessionId: select.value });
  });

  document.getElementById('kc-ka-toggle')?.addEventListener('change', (e) => {
    const checkbox = e.currentTarget as HTMLInputElement;
    vscodeApi.postMessage({ type: 'toggleKeepalive', enabled: checkbox.checked });
  });

  document.getElementById('kc-alert-toggle')?.addEventListener('change', (e) => {
    const checkbox = e.currentTarget as HTMLInputElement;
    vscodeApi.postMessage({ type: 'toggleExpiryAlert', enabled: checkbox.checked });
  });

  document.getElementById('kc-ka-lead')?.addEventListener('change', (e) => {
    const select = e.currentTarget as HTMLSelectElement;
    vscodeApi.postMessage({ type: 'updateKeepaliveConfig', leadSec: Number(select.value) });
  });

  document.getElementById('kc-ka-max')?.addEventListener('change', (e) => {
    const select = e.currentTarget as HTMLSelectElement;
    vscodeApi.postMessage({ type: 'updateKeepaliveConfig', maxCount: Number(select.value) });
  });

  document.getElementById('kc-ka-reset')?.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'resetKeepalive' });
  });

  document.getElementById('kc-ka-copy')?.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'copyKeepalivePrompt' });
  });

  document.getElementById('kc-ar-toggle')?.addEventListener('change', (e) => {
    const checkbox = e.currentTarget as HTMLInputElement;
    vscodeApi.postMessage({ type: 'toggleAutoRetry', enabled: checkbox.checked });
  });

  document.getElementById('kc-ar-delay')?.addEventListener('change', (e) => {
    const select = e.currentTarget as HTMLSelectElement;
    vscodeApi.postMessage({ type: 'updateAutoRetryConfig', delaySec: Number(select.value) });
  });

  document.getElementById('kc-ar-max')?.addEventListener('change', (e) => {
    const select = e.currentTarget as HTMLSelectElement;
    vscodeApi.postMessage({ type: 'updateAutoRetryConfig', maxRetries: Number(select.value) });
  });

  document.getElementById('kc-ar-cancel')?.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'cancelAutoRetryPending' });
  });

  document.getElementById('kc-ar-reset')?.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'resetAutoRetry' });
  });

  document.getElementById('kc-ar-now')?.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'sendContinueNow' });
  });

  document.getElementById('kc-warm-path')?.addEventListener('input', (e) => {
    const input = e.currentTarget as HTMLInputElement;
    handoffUi = { ...handoffUi, warmOutputPath: input.value };
  });

  document.getElementById('kc-copy-warm')?.addEventListener('click', () => {
    vscodeApi.postMessage({
      type: 'copyWarmHandoff',
      outputPath: handoffUi.warmOutputPath.trim() || undefined,
    });
  });

  document.getElementById('kc-copy-cold')?.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'copyColdHandoff' });
  });

  document.getElementById('kc-toggle-preview')?.addEventListener('click', () => {
    const nextOpen = !handoffUi.previewOpen;
    handoffUi = { ...handoffUi, previewOpen: nextOpen };
    if (nextOpen) {
      vscodeApi.postMessage({ type: 'requestColdPreview' });
    }
    render();
  });

  document.getElementById('kc-mcp-configure')?.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'configureMcp' });
  });

  document.getElementById('kc-mcp-steering')?.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'openSteering' });
  });
}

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
