import type {
  CacheMissAttributionSummary,
  CacheMissCause,
  DriftReadState,
  TurnMetric,
} from '../../domain/models/TurnMetric';
import { escapeHtml, formatDurationSec } from '../utils/formatters';

const VERDICT_LABEL: Record<TurnMetric['verdict'], string> = {
  HIT: '命中',
  PARTIAL: '部分',
  MISS: '失效',
  COLD: '首轮',
};

const MISS_CAUSE_LABEL: Record<CacheMissCause, string> = {
  ttl_idle_expiry: 'TTL过期',
  compaction_or_truncation: '压缩',
  model_switch: '切模型',
  effort_change: '思考强度',
  system_injection: '系统注入',
  multimodal_media: '多模态',
  prefix_drift: '原因未定',
};

const DRIFT_STATE_LABEL: Record<DriftReadState, string> = {
  full_cold: '全冷',
  partial_hit: '部分命中',
  unreported: '未上报',
};

function formatTurnMissCause(turn: TurnMetric): string | null {
  if (turn.verdict !== 'MISS' || !turn.missCause) {
    return null;
  }
  const base = MISS_CAUSE_LABEL[turn.missCause];
  if (turn.missCause === 'prefix_drift' && turn.driftState) {
    return `${base}（${DRIFT_STATE_LABEL[turn.driftState]}）`;
  }
  return base;
}

function renderCauseSpan(label: string, count: number, title?: string): string {
  const cls = count > 0 ? 'kc-miss-cause-item kc-miss-cause-active' : 'kc-miss-cause-item';
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
  return `<span class="${cls}"${titleAttr}>${escapeHtml(label)} <strong>${count}</strong></span>`;
}

function renderMissAttribution(missAttribution?: CacheMissAttributionSummary): string {
  if (!missAttribution) {
    return '';
  }
  const c = missAttribution.byCause;
  const db = missAttribution.driftBreakdown;
  const driftCount = c.prefix_drift;
  const driftDetailText = `全冷 ${db.fullCold} / 部分命中 ${db.partialHit} / 未上报 ${db.unreported}`;
  const driftTip = `原因未定：${driftDetailText}（全冷=接近完整冷重填斜率，部分命中=高冷偏低区间，未上报=缺少配对采样）`;
  const driftInline =
    driftCount > 0
      ? `<span class="kc-miss-drift-detail">（${escapeHtml(driftDetailText)}）</span>`
      : '';
  const driftCls = driftCount > 0 ? 'kc-miss-cause-item kc-miss-cause-active' : 'kc-miss-cause-item';
  const driftSpan = `<span class="${driftCls} kc-has-tooltip" title="${escapeHtml(driftTip)}">原因未定 <strong>${driftCount}</strong>${driftInline}</span>`;

  const causesRow = `
  <div class="kc-miss-causes">
    <span class="kc-muted">失效归因：</span>
    ${renderCauseSpan('TTL过期', c.ttl_idle_expiry, '两轮间隔超过当前生效 TTL')}
    ${renderCauseSpan('压缩', c.compaction_or_truncation, '上下文显著回落或触发摘要压缩')}
    ${renderCauseSpan('切模型', c.model_switch, '会话中切换了推理模型')}
    ${renderCauseSpan('思考强度', c.effort_change, '会话中修改了思考强度（effortLevel），会导致提示词缓存失效')}
    ${renderCauseSpan('系统注入', c.system_injection, '会话中动态注入 Steering / Hook / 系统提示（多数末尾追加不会失效，仅作备选线索）')}
    ${renderCauseSpan('多模态', c.multimodal_media, '用户输入或工具结果携带图片等多模态媒体')}
    ${driftSpan}
  </div>`;

  const sg = missAttribution.shortGapCold;
  let bannerHtml = '';
  if (sg.count > 0) {
    const minGap = sg.minGapSec !== null ? Math.round(sg.minGapSec) : 0;
    const msg =
      sg.attribution === 'server_cliff_likely'
        ? `检测到 ${sg.count} 次短间隔（最短 ${minGap}s）全冷未命中；短间隔轮次仍有热命中，疑似服务端缓存悬崖/路由抖动`
        : `检测到 ${sg.count} 次短间隔（最短 ${minGap}s）全冷未命中（原因未定：可能是服务端抖动，也可能是本地开头前缀变化）`;
    bannerHtml = `<div class="kc-short-gap-banner">${escapeHtml(msg)}</div>`;
  }

  return `${causesRow}${bannerHtml}`;
}

export function renderTurnStrip(
  recentTurns: readonly TurnMetric[],
  missAttribution?: CacheMissAttributionSummary,
): string {
  const paddedSlots: (TurnMetric | null)[] = [];
  const missing = Math.max(0, 15 - recentTurns.length);
  for (let i = 0; i < missing; i++) {
    paddedSlots.push(null);
  }
  for (const turn of recentTurns) {
    paddedSlots.push(turn);
  }

  const cellsHtml = paddedSlots
    .map((turn) => {
      if (!turn) {
        return `<span class="kc-turn-cell kc-turn-empty" title="尚无记录"></span>`;
      }
      const gapText = turn.stepGapSec !== null ? formatDurationSec(turn.stepGapSec) : '首轮';
      const causeLabel = formatTurnMissCause(turn);
      const tooltipLines = [
        `第 #${turn.turnIndex} 次调用 · ${VERDICT_LABEL[turn.verdict]}`,
        `间隔 Δt: ${gapText}`,
        `上下文: ${turn.contextPct.toFixed(1)}%`,
        `积分 Δ: ${turn.deltaCredit.toFixed(3)} cr`,
      ];
      if (causeLabel) {
        tooltipLines.push(`归因: ${causeLabel}`);
      }
      const tooltip = tooltipLines.join('\n');

      return `<span class="kc-turn-cell kc-turn-${turn.verdict.toLowerCase()}" title="${escapeHtml(tooltip)}"></span>`;
    })
    .join('');

  return `
<section class="kc-card">
  <div class="kc-card-header">
    <span class="kc-title">近 15 次调用缓存命中</span>
    <span class="kc-turn-legend">
      <span class="kc-leg-hit">■</span>命中
      <span class="kc-leg-partial">■</span>部分
      <span class="kc-leg-miss">■</span>失效
      <span class="kc-leg-cold">■</span>首轮
    </span>
  </div>
  <div class="kc-turn-strip">${cellsHtml}</div>
  ${renderMissAttribution(missAttribution)}
</section>`;
}
