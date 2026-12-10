import type { HandoffDraft } from '../models/HandoffDraft';
import type { ParsedSessionEvent, SessionSummary } from '../models/SessionSnapshot';
import { filterModifiedCodeFiles } from './ModifiedFileFilter';

export interface WarmHandoffInput {
  readonly session: SessionSummary;
  readonly outputPath?: string;
}

export interface ColdHandoffInput {
  readonly session: SessionSummary;
  readonly events: readonly ParsedSessionEvent[];
  readonly modifiedFiles: readonly string[];
  readonly maxChars?: number;
}

function clampBudget(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return 2500;
  }
  return Math.min(5000, Math.max(1500, Math.round(raw)));
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function truncate(text: string, maxLen: number): string {
  if (maxLen <= 0) {
    return '';
  }
  if (text.length <= maxLen) {
    return text;
  }
  if (maxLen <= 3) {
    return text.slice(0, maxLen);
  }
  return `${text.slice(0, maxLen - 1)}…`;
}

export class HandoffPromptBuilder {
  buildWarm(input: WarmHandoffInput): HandoffDraft {
    const cleanPath = input.outputPath?.trim();
    const wsPath = input.session.workspacePaths[0] ?? '当前工作区';
    const targetLine = cleanPath
      ? `请将交接摘要写入 \`${cleanPath}\`（仅允许写该目标文件，禁止调用其他读取、搜索或终端工具）。`
      : '请在当前对话直接输出 Markdown 交接摘要（禁止调用任何读取、搜索、写文件或终端工具）。';

    const prompt = [
      `请趁当前会话（${input.session.title} / \`${input.session.id}\`，工作区 \`${wsPath}\`）上下文温热，立即生成一份紧凑的结构化交接摘要，供新会话零成本无缝续做。`,
      targetLine,
      '硬性约束：总字数严格控制在 1,500 字以内，禁止贴大段代码或冗长日志，只记录已验证事实，按以下 4 节输出：',
      '1. 任务目标、验收标准与当前阶段结论（2-4 条）',
      '2. 本轮已修改/新增的关键文件清单及核心改动点',
      '3. 已拍板的技术决策、环境实测事实与明确否决的做法',
      '4. 未完成待办、待验证假设/阻塞点与精确的下一步入口命令（要求接手者改代码前先复述计划确认范围）',
    ].join('\n');

    return {
      mode: 'warm',
      prompt,
      stats: {
        charCount: prompt.length,
        modifiedFileCount: 0,
        recentUserCount: 0,
        hasAssistantConclusion: false,
      },
    };
  }

  buildCold(input: ColdHandoffInput): HandoffDraft {
    const maxChars = clampBudget(input.maxChars);
    const ratio = maxChars / 2500;

    const headerBudget = Math.round(450 * ratio);
    const userBudget = Math.round(800 * ratio);
    const perUserCap = Math.max(60, Math.round(160 * ratio));
    const sayBudget = Math.round(950 * ratio);
    const closingBudget = Math.round(200 * ratio);

    // Extract recent 5 non-empty user inputs
    const allUserMessages = input.events
      .filter((e): e is Extract<ParsedSessionEvent, { type: 'user' }> => e.type === 'user')
      .map((e) => normalizeWhitespace(e.content))
      .filter(Boolean);
    const recentUsers = allUserMessages.slice(-5);

    // Extract latest assistant Say ONLY (never Reasoning)
    let latestSay = '';
    for (let i = input.events.length - 1; i >= 0; i--) {
      const evt = input.events[i];
      if (evt?.type === 'assistant' && evt.operationType === 'Say') {
        const cleaned = normalizeWhitespace(evt.content);
        if (cleaned) {
          latestSay = cleaned;
          break;
        }
      }
    }

    // Section 1: Header + modified files
    const codeModifiedFiles = filterModifiedCodeFiles(input.modifiedFiles);
    const wsPath = input.session.workspacePaths[0] ?? '未知工作区';
    const baseHeaderLines = [
      '## 上下文接续包',
      `- 会话：${input.session.title} (\`${input.session.id}\`)`,
      `- 工作区：${wsPath} | 模型：${input.session.modelDisplay}`,
    ];
    let headerSection = baseHeaderLines.join('\n');
    if (codeModifiedFiles.length > 0) {
      const filesPrefix = `\n- 变更文件(${codeModifiedFiles.length})：`;
      const remainingForFiles = headerBudget - headerSection.length - filesPrefix.length;
      if (remainingForFiles > 20) {
        const fileList = this.fitFileList(codeModifiedFiles, remainingForFiles);
        headerSection += `${filesPrefix}${fileList}`;
      }
    }
    headerSection = truncate(headerSection, headerBudget);

    // Section 2: Recent 5 user inputs
    let userSection = '### 最近用户输入';
    if (recentUsers.length === 0) {
      userSection += '\n（无历史用户输入）';
    } else {
      const lines: string[] = [];
      let used = userSection.length;
      for (let i = 0; i < recentUsers.length; i++) {
        const snippet = truncate(recentUsers[i]!.replace(/\n/g, ' '), perUserCap);
        const line = `\n${i + 1}. ${snippet}`;
        if (used + line.length > userBudget) {
          const left = userBudget - used;
          if (left > 12) {
            lines.push(truncate(line, left));
          }
          break;
        }
        lines.push(line);
        used += line.length;
      }
      userSection += lines.join('');
    }
    userSection = truncate(userSection, userBudget);

    // Section 3: Latest assistant Say conclusion
    const sayHeader = '### 末次助手结论\n';
    const sayBody = latestSay
      ? truncate(latestSay, Math.max(40, sayBudget - sayHeader.length))
      : '（无末次助手结论记录）';
    const saySection = truncate(sayHeader + sayBody, sayBudget);

    // Section 4: Closing instruction
    const closingSection = truncate(
      '### 接手指令\n请先基于以上上下文确认当前进度与变更文件，用 2-3 句话复述接手计划并确认范围后，再继续修改代码或执行验证。',
      closingBudget,
    );

    const combined = [headerSection, userSection, saySection, closingSection]
      .filter(Boolean)
      .join('\n\n');

    const prompt = truncate(combined, maxChars);

    return {
      mode: 'cold',
      prompt,
      stats: {
        charCount: prompt.length,
        modifiedFileCount: codeModifiedFiles.length,
        recentUserCount: recentUsers.length,
        hasAssistantConclusion: latestSay.length > 0,
      },
    };
  }

  private fitFileList(files: readonly string[], budget: number): string {
    const picked: string[] = [];
    let used = 0;
    for (let i = 0; i < files.length; i++) {
      const item = files[i]!;
      const sep = picked.length > 0 ? ', ' : '';
      const remainingCount = files.length - i;
      const suffixReserve = remainingCount > 1 ? ` 等共${files.length}个` : '';
      if (used + sep.length + item.length + suffixReserve.length > budget) {
        if (picked.length === 0) {
          return truncate(item, budget);
        }
        return `${picked.join(', ')} 等共${files.length}个`;
      }
      picked.push(item);
      used += sep.length + item.length;
    }
    return picked.join(', ');
  }
}
