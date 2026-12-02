import { describe, expect, it } from 'vitest';
import { renderCompositionBar } from '../../src/webview/renderers/compositionBar';
import { renderKeepaliveBar } from '../../src/webview/renderers/keepaliveBar';
import { renderMcpBar } from '../../src/webview/renderers/mcpBar';
import { renderTtlCard } from '../../src/webview/renderers/ttlCard';
import { renderTurnStrip } from '../../src/webview/renderers/turnStrip';
import { renderHandoffBox } from '../../src/webview/renderers/handoffBox';
import type { SidebarViewModel } from '../../src/infrastructure/vscode/WebviewProtocol';

function makeVm(primaryMode: 'warm' | 'cold'): SidebarViewModel {
  return {
    hasSession: true,
    selectionMode: 'auto',
    sessions: [],
    activeSession: {
      id: 'sess_abc',
      shortId: 'sess_abc',
      title: '<img src=x onerror=alert(1)>',
      modelId: 'claude-opus-5.5',
      modelDisplay: 'Claude Opus 5.5',
      status: 'active',
    },
    ttl: {
      ttlSec: 300,
      remainingSec: primaryMode === 'warm' ? 180 : 0,
      lastLlmAtMs: 1_000_000,
      source: 'history',
      confidence: 'high',
      health: primaryMode === 'warm' ? 'safe' : 'expired',
      lowerBoundSec: 295,
      upperBoundSec: 325,
    },
    contextPct: 24.6,
    kpi: {
      totalSteps: 3,
      coldCount: 1,
      hitCount: 2,
      partialCount: 0,
      missCount: 0,
      hitRatePercent: 100,
      totalMainCredits: 4.5,
      estimatedSavedCredits: 3.2,
      estimatedSavingsPercent: 41.6,
      refillWasteCredits: 0,
      isEstimated: false,
      pricingBasis: {
        modelId: 'claude-opus-5.5',
        wWarm: 0.0351,
        wCold: 0.1226,
        warmToColdRatioPercent: 28.6,
        singleHitSavingsPercent: 71.4,
        coldToWarmMultiplier: 3.5,
      },
    },
    composition: {
      prefixChars: 1200,
      prefixEstimatedTokens: 1000,
      conversationChars: 3000,
      conversationEstimatedTokens: 3000,
      totalEstimatedTokens: 4000,
      highestCategory: 'fileRead',
      fixedPromptBreakdown: {
        agentsMd: { files: ['AGENTS.md'], chars: 600, estimatedTokens: 300 },
        steering: { files: ['rules.md'], chars: 400, estimatedTokens: 200 },
        skills: { names: ['solid'], chars: 200, estimatedTokens: 100 },
        mcp: { enabledServerCount: 2, serverNames: ['fast', 'context'], estimatedTokens: 300 },
        systemPrefix: { chars: 200, estimatedTokens: 100 },
      },
      categories: [
        { key: 'projectPrompts', label: '项目固定提示词', chars: 1200, estimatedTokens: 1000, percentage: 25 },
        { key: 'reasoning', label: '思考链', chars: 300, estimatedTokens: 300, percentage: 7.5 },
        { key: 'fileRead', label: '文件读取', chars: 1500, estimatedTokens: 1500, percentage: 37.5 },
        { key: 'toolOutput', label: '工具输出', chars: 600, estimatedTokens: 600, percentage: 15 },
        { key: 'assistantSay', label: '助手回复', chars: 300, estimatedTokens: 300, percentage: 7.5 },
        { key: 'userInput', label: '用户输入', chars: 150, estimatedTokens: 150, percentage: 3.7 },
        { key: 'toolCall', label: '工具调用', chars: 150, estimatedTokens: 150, percentage: 3.8 },
      ],
    },
    recentTurns: [
      {
        turnIndex: 1,
        timestampMs: 1000,
        stepGapSec: null,
        prevContextPct: 0,
        contextPct: 10,
        deltaCredit: 1.2,
        totalMainCredit: 1.2,
        outputChars: 200,
        adjustedSlope: null,
        verdict: 'COLD',
        reason: '首轮冷启动',
        estimatedSavedCredit: 0,
        refillWasteCredit: 0,
        isCalibrationCandidate: false,
      },
      {
        turnIndex: 2,
        timestampMs: 61000,
        stepGapSec: 60,
        prevContextPct: 10,
        contextPct: 15,
        deltaCredit: 0.4,
        totalMainCredit: 1.6,
        outputChars: 150,
        adjustedSlope: 0.035,
        verdict: 'HIT',
        reason: '热命中',
        estimatedSavedCredit: 0.87,
        refillWasteCredit: 0,
        isCalibrationCandidate: true,
      },
    ],
    keepalive: {
      enabled: false,
      expiryAlertEnabled: true,
      autoSendSupported: false,
      triggeredCount: 1,
      maxCount: 3,
      leadSec: 40,
      circuitTripped: false,
      tripReason: null,
      awaitingVerification: false,
      transportLabel: '仅弹窗提醒',
      transportHint: '当前仅支持到期前弹窗提醒与一键复制短句，暂不自动向对话发消息',
      promptText: '收到',
    },
    handoff: {
      primaryMode,
      modifiedFileCount: 3,
      recentUserCount: 5,
      hasAssistantConclusion: true,
      coldMaxChars: 2500,
    },
    mcpStatus: {
      pluginPath: 'C:/agy-dart',
      pluginInstalled: true,
      fast: { name: 'fast', status: 'enabled', scope: 'user' },
      context: { name: 'context', status: 'missing', scope: 'none' },
    },
    updatedAtMs: 1_120_000,
  };
}

describe('Webview renderers', () => {
  it('renders empirical TTL card with 缓存节省 tooltip, 7-category used-only composition with fixed prompt tooltip, 15 turn slots, and handoff highlight', () => {
    const warmVm = makeVm('warm');
    const ttlHtml = renderTtlCard(warmVm, 180);
    expect(ttlHtml).toContain('实证校准');
    expect(ttlHtml).toContain('续温 1×');
    expect(ttlHtml).toContain('kc-health-safe');
    expect(ttlHtml).toContain('缓存节省');
    expect(ttlHtml).not.toContain('估算节省');
    expect(ttlHtml).not.toContain('缓存命中率');
    expect(ttlHtml).toContain('缓存命中与无缓存扣减比例 1:3.5');
    expect(ttlHtml).toContain('共 3 轮');
    expect(ttlHtml).toContain('总计 3 轮（命中 2 · 部分 0 · 失效 0 · 首轮 1）');

    const compHtml = renderCompositionBar(warmVm.composition, warmVm.contextPct);
    expect(compHtml).toContain('项目固定提示词');
    expect(compHtml).toContain('AGENTS.md');
    expect(compHtml).toContain('Steering');
    expect(compHtml).toContain('Skills');
    expect(compHtml).toContain('MCP');
    expect(compHtml).toContain('width: 25%');

    const stripHtml = renderTurnStrip(warmVm.recentTurns);
    const cellCount = (stripHtml.match(/class="kc-turn-cell /g) ?? []).length;
    expect(cellCount).toBe(15);
    expect(stripHtml).not.toContain('依据:');

    const warmHandoffHtml = renderHandoffBox(warmVm, {
      warmOutputPath: 'doc/handoff.md',
      previewOpen: true,
      previewPrompt: '<script>bad()</script>',
      previewCharCount: 22,
    });
    expect(warmHandoffHtml).toContain('id="kc-copy-warm" class="kc-btn kc-btn-primary');
    expect(warmHandoffHtml).toContain('&lt;script&gt;bad()&lt;/script&gt;');
    expect(warmHandoffHtml).not.toContain('<script>bad()');

    const coldHandoffHtml = renderHandoffBox(makeVm('cold'), {
      warmOutputPath: '',
      previewOpen: false,
      previewPrompt: '',
      previewCharCount: 0,
    });
    expect(coldHandoffHtml).toContain('id="kc-copy-cold" class="kc-btn kc-btn-primary');

    const kaHtml = renderKeepaliveBar(warmVm);
    expect(kaHtml).toContain('id="kc-ka-toggle"');
    expect(kaHtml).toContain('id="kc-alert-toggle"');
    expect(kaHtml).toContain('自动保活');
    expect(kaHtml).toContain('过期前提醒');
    expect(kaHtml).toContain('仅弹窗提醒');
    expect(kaHtml).not.toContain('Phase 1');
    expect(kaHtml).not.toContain('强提醒降级');
  });

  it('renders Context-Care MCP card without 只读检测 jargon, with action buttons, savings stats, and active auto-keepalive controls', () => {
    const vm = makeVm('warm');
    const activeVm: SidebarViewModel = {
      ...vm,
      keepalive: {
        ...vm.keepalive,
        autoSendSupported: true,
        transportLabel: 'IDE 原生续温',
        transportHint: '通过 Kiro IDE 原生会话通道静默发送续温短句',
      },
      mcpStatus: {
        pluginPath: 'C:/agy-dart',
        pluginInstalled: true,
        fast: { name: 'fast', status: 'enabled', scope: 'workspace' },
        context: { name: 'context', status: 'enabled', scope: 'workspace' },
        steeringInstalled: true,
        steeringPath: 'd:/Work/KiroContext/.kiro/steering/context-care-routing.md',
        savings: {
          fastCalls: 4,
          contextCalls: 2,
          totalCalls: 6,
          truncatedCalls: 3,
          savedBytes: 45_056,
          estimatedSavedTokens: 11_264,
        },
      },
    };

    const kaHtml = renderKeepaliveBar(activeVm);
    expect(kaHtml).toContain('IDE 原生续温');
    expect(kaHtml).toContain('已保活 1 / 3');
    expect(kaHtml).not.toContain('id="kc-ka-toggle"  disabled');

    const mcpHtml = renderMcpBar(activeVm.mcpStatus);
    expect(mcpHtml).toContain('Context-Care MCP');
    expect(mcpHtml).not.toContain('agy-dart MCP');
    expect(mcpHtml).not.toContain('只读检测');
    expect(mcpHtml).not.toContain('Phase 1');
    expect(mcpHtml).not.toContain('Phase 2');
    expect(mcpHtml).toContain('id="kc-mcp-configure"');
    expect(mcpHtml).toContain('id="kc-mcp-steering"');
    expect(mcpHtml).toContain('44.0 KB');
    expect(mcpHtml).toContain('11.3k');
  });

  it('renders 6-cause miss attribution row, drift breakdown, MISS tooltip attribution, and short-gap cold banner in turnStrip', () => {
    const turns = [
      {
        turnIndex: 1,
        timestampMs: 1000,
        stepGapSec: null,
        prevContextPct: 0,
        contextPct: 20,
        deltaCredit: 2.4,
        totalMainCredit: 2.4,
        outputChars: 200,
        adjustedSlope: null,
        verdict: 'COLD' as const,
        reason: '首轮冷启动',
        estimatedSavedCredit: 0,
        refillWasteCredit: 0,
        isCalibrationCandidate: false,
      },
      {
        turnIndex: 2,
        timestampMs: 38_000,
        stepGapSec: 37,
        prevContextPct: 20,
        contextPct: 21,
        deltaCredit: 2.5,
        totalMainCredit: 4.9,
        outputChars: 100,
        adjustedSlope: 0.122,
        slopePosition: 0.99,
        verdict: 'MISS' as const,
        reason: '冷重填斜率',
        missCause: 'prefix_drift' as const,
        driftState: 'full_cold' as const,
        estimatedSavedCredit: 0,
        refillWasteCredit: 1.75,
        isCalibrationCandidate: true,
      },
    ];

    const html = renderTurnStrip(turns, {
      totalMisses: 2,
      byCause: {
        ttl_idle_expiry: 0,
        compaction_or_truncation: 1,
        model_switch: 0,
        system_injection: 0,
        multimodal_media: 0,
        prefix_drift: 1,
      },
      driftBreakdown: {
        fullCold: 1,
        partialHit: 0,
        unreported: 0,
      },
      shortGapCold: {
        count: 1,
        under60sCount: 1,
        minGapSec: 37,
        maxGapSec: 37,
        shortGapHotCount: 2,
        attribution: 'server_cliff_likely',
      },
    });

    expect(html).toContain('失效归因：');
    expect(html).toContain('TTL过期');
    expect(html).toContain('压缩');
    expect(html).toContain('切模型');
    expect(html).toContain('系统注入');
    expect(html).toContain('多模态');
    expect(html).toContain('原因未定');
    expect(html).toContain('全冷 1 / 部分命中 0 / 未上报 0');
    expect(html).toContain('归因: 原因未定（全冷）');
    expect(html).not.toContain('依据:');
    expect(html).toContain('检测到 1 次短间隔（最短 37s）全冷未命中；短间隔轮次仍有热命中，疑似服务端缓存悬崖/路由抖动');
  });
});
