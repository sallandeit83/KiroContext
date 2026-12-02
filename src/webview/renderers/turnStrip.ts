import type { TurnMetric } from '../../domain/models/TurnMetric';
import { escapeHtml, formatDurationSec } from '../utils/formatters';

const VERDICT_LABEL: Record<TurnMetric['verdict'], string> = {
  HIT: '命中',
  PARTIAL: '部分',
  MISS: '失效',
  COLD: '首轮',
};

export function renderTurnStrip(recentTurns: readonly TurnMetric[]): string {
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
      const tooltip = [
        `轮次 #${turn.turnIndex} · ${VERDICT_LABEL[turn.verdict]}`,
        `间隔 Δt: ${gapText}`,
        `上下文: ${turn.contextPct.toFixed(1)}%`,
        `积分 Δ: ${turn.deltaCredit.toFixed(3)} cr`,
      ].join('\n');

      return `<span class="kc-turn-cell kc-turn-${turn.verdict.toLowerCase()}" title="${escapeHtml(tooltip)}"></span>`;
    })
    .join('');

  return `
<section class="kc-card">
  <div class="kc-card-header">
    <span class="kc-title">近 15 轮缓存命中</span>
    <span class="kc-turn-legend">
      <span class="kc-leg-hit">■</span>命中
      <span class="kc-leg-partial">■</span>部分
      <span class="kc-leg-miss">■</span>失效
      <span class="kc-leg-cold">■</span>首轮
    </span>
  </div>
  <div class="kc-turn-strip">${cellsHtml}</div>
</section>`;
}
