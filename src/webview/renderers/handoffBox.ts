import type { SidebarViewModel } from '../../infrastructure/vscode/WebviewProtocol';
import { escapeHtml } from '../utils/formatters';

export interface HandoffUiState {
  readonly warmOutputPath: string;
  readonly previewOpen: boolean;
  readonly previewPrompt: string;
  readonly previewCharCount: number;
}

export function renderHandoffBox(vm: SidebarViewModel, ui: HandoffUiState): string {
  const isWarmPrimary = vm.handoff.primaryMode === 'warm';
  const warmClass = isWarmPrimary ? 'kc-btn kc-btn-primary' : 'kc-btn kc-btn-secondary';
  const coldClass = !isWarmPrimary ? 'kc-btn kc-btn-primary' : 'kc-btn kc-btn-secondary';

  const previewSection = ui.previewOpen
    ? `<div class="kc-preview-box">
         <div class="kc-preview-meta">纯本地零积分预览 · ${ui.previewCharCount} / ${vm.handoff.coldMaxChars} 字</div>
         <pre class="kc-preview-pre">${escapeHtml(ui.previewPrompt || '正在生成预览…')}</pre>
       </div>`
    : '';

  return `
<section class="kc-card">
  <div class="kc-card-header">
    <span class="kc-title">手动 Handoff (一键复制)</span>
    <span class="kc-muted">${isWarmPrimary ? '温热态推荐交接' : '过期态推荐新会话接续'}</span>
  </div>

  <div class="kc-handoff-group">
    <button id="kc-copy-warm" class="${warmClass} kc-btn-full" type="button">
      ${isWarmPrimary ? '★ ' : ''}生成「当前会话」交接提示 <span class="kc-btn-hint">(~400字指令)</span>
    </button>
    <input
      id="kc-warm-path"
      class="kc-input"
      type="text"
      placeholder="可选输出路径，如 doc/handoff.md（留空则直接对话输出）"
      value="${escapeHtml(ui.warmOutputPath)}"
    />
  </div>

  <div class="kc-handoff-group">
    <button id="kc-copy-cold" class="${coldClass} kc-btn-full" type="button">
      ${!isWarmPrimary ? '★ ' : ''}生成「新会话」接续提示 <span class="kc-btn-hint">(纯本地 ≤${vm.handoff.coldMaxChars}字)</span>
    </button>
    <div class="kc-row kc-space-between kc-handoff-meta">
      <span class="kc-muted">
        变更文件(${vm.handoff.modifiedFileCount}) · 最近${vm.handoff.recentUserCount}条输入 · ${vm.handoff.hasAssistantConclusion ? '含末次结论' : '无末次结论'}
      </span>
      <button id="kc-toggle-preview" class="kc-link-btn" type="button">
        ${ui.previewOpen ? '收起预览 ▴' : '预览 ▾'}
      </button>
    </div>
    ${previewSection}
  </div>
</section>`;
}
