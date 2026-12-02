# KiroContext — Project Engineering & Agent Specification

## 1. Project Identity & Scope

**KiroContext** 是一个面向本地 **Kiro IDE**（VS Code Fork，实测基线 `v1.6.8`）的侧边栏扩展插件（TypeScript + VS Code Webview，打包为 `.vsix`），基于本机真实的 `~/.kiro/sessions/` 会话数据结构构建，同时复用本机已安装的 `agy-dart` MCP（`fast` + `context`）。

### 核心目标
1. **实时上下文与提示词缓存监控**：监听活跃会话 `messages.jsonl`，实时计算实证校准 TTL 倒计时、缓存命中率、估算节省/重填浪费积分、上下文 6 类构成堆叠条与近 15 轮颜色命中条。
2. **安全可控的缓存保活（Keepalive）**：默认关闭，按需开启；通过抽象传输层支持 ACP / IDE 命令探测，并在不可用时自动降级为「强提醒 + 一键复制续温短句」，配备次数上限与冷失效断路器。
3. **双模式手动 Handoff（一键复制）**：
   - 温热态高亮「当前会话交接」（短指令引导当前会话趁热输出精简交接摘要）；
   - 过期态高亮「新会话接续」（纯本地零积分解析 `session.json` + `messages.jsonl` + `snapshots/` 拼装紧凑接续提示词）。
4. **`agy-dart` MCP 联动**：只读检测 `fast` / `context` 启停状态、备份式安全增量合并 `.kiro/settings/mcp.json` 与 Steering 路由规则、汇总工具过滤节省的上下文体量（零侵入 `agy-dart` 源码）。

### 交互语言约定
- 对话、文档、UI 文案与业务注释默认使用 **中文**；
- 代码标识符（类名、方法名、变量名、事件名、文件名）使用 **英文**，遵循 TypeScript 社区规范。

---

## 2. Architecture & Directory Layout

采用 **Clean Architecture 四层解耦**，依赖方向严格单向向内（`Webview / Infrastructure → Application → Domain`）。

```text
d:\Work\KiroContext\
├── AGENTS.md                        # 本规范文件（Kiro 自动加载）
├── package.json                     # VS Code Extension Manifest & npm scripts
├── tsconfig.json                    # TypeScript strict: true
├── vitest.config.ts                 # 单元测试配置
├── scripts/
│   ├── build.mjs                    # esbuild 双入口打包（extension + webview）
│   └── calibrate-kiro-cache.mjs     # 只读实测脚本：扫描本机 ~/.kiro/sessions/ 校准斜率与 TTL
├── src/
│   ├── domain/                      # 【零外部依赖】严禁 import vscode / node:fs / node:path
│   │   ├── value-objects/           # SessionId, WorkspaceHash, ContextUsage, CreditAmount, TtlWindow
│   │   ├── models/                  # SessionSnapshot, TurnMetric, ContextComposition, HandoffDraft
│   │   ├── services/                # CacheEstimator, EmpiricalTtlCalibrator, ContextCompositionAnalyzer,
│   │   │                            # KeepalivePolicy, HandoffPromptBuilder
│   │   └── ports/                   # SessionSourcePort, CalibrationStorePort, KeepaliveTransportPort,
│   │                                # McpConfigPort, ClipboardPort
│   ├── application/                 # 用例编排（仅依赖 domain 抽象端口）
│   │   ├── MonitorActiveSessionUseCase.ts
│   │   ├── KeepaliveCoordinator.ts
│   │   ├── GenerateHandoffPromptUseCase.ts
│   │   └── ManageAgyDartMcpUseCase.ts
│   ├── infrastructure/              # 外部世界适配器（Node FS / VS Code API / Kiro CLI）
│   │   ├── kiro/
│   │   │   ├── KiroSessionLocator.ts        # 读取 .index/index.json 映射当前工作区会话
│   │   │   ├── KiroSessionWatcher.ts        # fs.watch + 防抖 + 字节偏移增量追踪
│   │   │   ├── MessagesJsonlParser.ts       # 流式容错解析 + 6类构成归类 + 变更文件提取
│   │   │   └── SnapshotDiffCollector.ts     # 扫描 snapshots/<hash>/ 补充变更文件清单
│   │   ├── keepalive/
│   │   │   ├── IdeCommandKeepaliveTransport.ts # 【首选】Kiro IDE 原生命令 kiroAgent.sessions.sendPrompt
│   │   │   ├── AcpKeepaliveTransport.ts     # 【次选】kiro-cli acp --agent-engine v3（带 .lease 冲突护栏）
│   │   │   └── AlertClipboardFallbackTransport.ts # 【兜底】强提醒 + 一键复制续温短句
│   │   ├── mcp/
│   │   │   ├── KiroMcpConfigAdapter.ts      # 状态检测 + 备份式增量合并 mcp.json + Steering
│   │   │   └── ToolSavingsAggregator.ts     # 解析 tool_call/tool_result 统计过滤节省体量
│   │   ├── storage/
│   │   │   └── VsCodeCalibrationStore.ts    # globalState 持久化按 modelId 的实证 TTL 样本
│   │   └── vscode/
│   │       ├── KiroContextViewProvider.ts   # Sidebar WebviewViewProvider + 严格 CSP
│   │       ├── StatusBarController.ts       # 底部状态栏缩略徽章
│   │       └── WebviewProtocol.ts           # Extension ↔ Webview 强类型 postMessage 契约
│   ├── webview/                     # 轻量原生 TypeScript + CSS（零重型框架）
│   │   ├── main.ts
│   │   ├── renderers/               # ttlCard, compositionBar, turnStrip, keepaliveBar, handoffBox, mcpBar
│   │   └── styles.css               # 复用 --vscode-* 主题变量
│   └── extension.ts                 # Composition Root（依赖注入装配与生命周期管理）
└── tests/                           # 与 src/ 镜像对应，按 TDD 先测后写
    ├── domain/
    ├── application/
    ├── infrastructure/
    └── fixtures/                    # 脱敏的真实 Kiro session.json / messages.jsonl 测试样本
```

### 依赖红线
- `src/domain/` **严禁**引入 `vscode`、`node:fs`、`node:child_process` 或任何 I/O 库，所有逻辑必须可在毫秒级纯内存单测中运行。
- `src/webview/` **严禁**直接访问 Node/VS Code API，所有通信必须通过 `WebviewProtocol.ts` 定义的判别联合类型消息（Discriminated Union）。
- 永不修改 `C:\Users\admin\.gemini\config\plugins\agy-dart\` 目录下的任何源码文件。

---

## 3. Kiro Local Data Protocol (Verified on Kiro v1.6.8)

以下路径与字段已在本机真实 `~/.kiro/` 目录验证确认，解析层必须以此为事实基线并做好向后兼容容错：

### 3.1 目录与索引结构
| 路径 | 用途 | 已验证关键字段 |
| :--- | :--- | :--- |
| `~/.kiro/sessions/<wsHash>/.index/index.json` | 工作区会话快速索引 | `entries[].{ id, title, workspacePaths, rootPaths, createdAt, lastModifiedAt, status }` |
| `~/.kiro/sessions/<wsHash>/<sess_id>/session.json` | 单会话元数据 | `id`, `title`, `modelId`, `contextSnapshotModelDisplay.display`, `workspacePaths`, `rootPaths`, `status`, `createdAt`, `lastModifiedAt` |
| `~/.kiro/sessions/<wsHash>/<sess_id>/messages.jsonl` | 实时追加事件流 | 每行 JSON：`{ id: string, timestamp: string (ISO-8601), payload: Record<string, unknown> }` |
| `~/.kiro/sessions/<wsHash>/<sess_id>/snapshots/<shortHash>/` | 编辑前文件快照 | 镜像相对路径文件 + `.hash`（工作区哈希） |
| `~/.kiro/settings/mcp.json` / `<ws>/.kiro/settings/mcp.json` | MCP 服务配置 | `mcpServers.{ fast, context }` |

### 3.2 `messages.jsonl` 核心事件类型（`payload.type`）
- **`session_start`**：系统前缀与 Steering 注入；含 `content`、`steeringDocuments[].{ id, displayName, content, scope }`。
- **`session_metadata`**：
  - `key === "creditSplit"`：`value: { main: number, delegated: number, auxiliary: number }`（单调累计值，每次主模型调用更新）。
  - `key === "contextUsage"`：`value: { usagePercentage: number }`（当前上下文窗口占比，通常紧随 `creditSplit` `1~10ms` 内写入）。
- **`user`**：`{ content, documents, images }`。
- **`assistant`**：`{ content, operationType: "Reasoning" | "Say", executionId, turnId }`。
  - **关键规则**：Handoff 结论提取仅取 `operationType === "Say"`，严禁把 `Reasoning` 思考链混入交接正文。
- **`tool_call`**：`{ toolCallId, toolName, args, status, _meta.kiro.toolOrigin }`。
  - **已实证的文件变更工具名**：
    - `fs_write` → `args.path`
    - `str_replace` → `args.path`
    - `delete_file` → `args.targetFile`
  - **已实证的文件读取工具名**：`read_file`、`read_files`、`read_code`、`load_resource`。
- **`tool_result`**：`{ toolCallId, content, success, durationMs, status }`（通过 `toolCallId` 关联 `tool_call.toolName` 归类「文件读取」vs「工具输出」）。
- **`turn_start` / `turn_end` / `usage_summary` / `session_event`**：轮次边界与汇总事件。

### 3.3 流式增量读取与容错规范
1. `KiroSessionWatcher` 必须维护 `(filePath, byteOffset, fileInodeOrSize, pendingLineBuffer)`，仅增量读取新追加字节；当检测到文件被截断或替换（`size < byteOffset`）时自动归零全量重读。
2. `MessagesJsonlParser` 对半行截断（写入进行中）须暂存至 `pendingLineBuffer`；对无法解析的损坏行须记录告警并跳过，**绝不允许抛出未捕获异常中断监控**。
3. 验证外部 JSON 键名归属时一律使用 `Object.hasOwn(obj, key)`，不使用 `in` 操作符。

---

## 4. Core Domain Contracts

### 4.1 缓存判定、计费估算与实证 TTL 校准（`CacheEstimator` + `EmpiricalTtlCalibrator`）
- **实测驱动的分模型策略表（已由 T-01 实证校准）**：不同模型的冷热上下文单价与输出权重封装为按 `modelId` 映射的 `ModelPricingProfile` 策略表（禁止写死拍脑袋的 `0.1x` 系数）。基于本机 259 个真实会话、1,157 组步进的 OLS 回归（R² > 0.998），初始基线如下：

| `modelId` | 热命中斜率 `wWarm` (`cr / 1% ctx`) | 冷失效斜率 `wCold` (`cr / 1% ctx`) | 输出权重 `wOut` (`cr / 1k chars`) | 实测热/冷成本比 | 单次 HIT 节省率 | 实证默认 TTL |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `claude-opus-5.5` | `0.0351` | `0.1226` | `0.100` | `28.6%` (`1 : 3.50×`) | `~71.4%` | `300s` |
| `claude-sonnet-5.5` | `0.0220` | `0.0795` | `0.083` | `27.7%` (`1 : 3.61×`) | `~72.3%` | `300s` |
| 未知/新模型回退 | 运行期在线自校准 | 运行期在线自校准 | 通用默认 | `~28%` (Est.) | `~72%` (Est.) | `300s` |

- **独立于时间窗口的冷热判定公式**：
  - 不得仅用 `Δt < 300s` 粗暴判 `HIT`；必须先扣除本步输出（`Reasoning + Say + tool_call args`）与上下文增量成本，再计算归一化输入斜率：
    `adjSlope = (Δcredit - wOut * (outChars / 1000) - wDeltaPct * max(0, Δpct)) / prevCtx%`
  - 结合 `adjSlope` 相对 `[wWarm, wCold]` 区间的位置与上下文回落特征（`curPct < prevPct - 2%` 视为压缩/重置），判定每步为 `COLD`（首轮）/ `HIT` / `PARTIAL`（灰区）/ `MISS`。
  - **关键实证约束**：TTL 计时起点必须是「**上一次 LLM 主模型调用完成时刻**（`creditSplit`/`contextUsage` 时间戳）」，而非仅算用户发消息空闲时间——因为长耗时工具执行（如 `execute_pwsh` 超过 5 分钟）同样会导致后端缓存失效。
- **Kiro 实证 TTL 校准（对标 `agy-dart`）**：
  - 仅采纳置信度高（`prevCtx% >= 8%`、非压缩、输出占比非主导）的 `(stepGapSec, HIT/MISS)` 样本喂入 `EmpiricalTtlCalibrator`；
  - 按 `modelId` 跨会话持久化维护稳健下界 `L`（需多样本确认，剔除偶发离群点）与上界 `U`，在 `[L, U]` 间动态收敛实证 TTL，标注来源（`default` / `session` / `history` / `explicit`）与置信度（`low` / `medium` / `high`）；
  - 样本不足时回落默认 `300s`，UI 明确标注「默认」而非「实证校准」；支持用户显式覆盖。

### 4.2 上下文 6 类构成分析（`ContextCompositionAnalyzer`）
按真实事件归类为 **前缀（独立标注 `+前缀约 Yk`）** + **6 类对话主体**：
1. 思考链（`assistant.Reasoning`）
2. 文件读取（`tool_result` 关联 `read_file` / `read_files` / `read_code` / `load_resource`）
3. 工具输出（其余 `tool_result`）
4. 助手回复（`assistant.Say`）
5. 用户输入（`user`）
6. 工具调用（`tool_call`）

> 字符数按中英文混合 token 估算，并以最新 `contextUsage.usagePercentage` 对应的窗口总量作比例展示；标注占比最高的一项辅助用户决策是否压缩或 Handoff。

### 4.3 缓存保活（`KeepalivePolicy` + `KeepaliveTransportPort`）
- **硬性安全护栏（不可绕过）**：
  1. 开关默认 `OFF`，新建/切换会话或重启 IDE 不自动继承为 `ON`；
  2. 仅作用于当前活跃工作区的活跃会话；
  3. 当会话已判定过期（`cold` / `remainingSec <= 0`）时**严禁自动发送续温**（防止冷态白烧一次重填积分）；
  4. 单会话最大续温次数默认 `3` 次（可配 `1~10`），达上限自动停用并通知；
  5. 断路器：连续发送失败或「发送续温后观测到仍为冷失效」时立即熔断停用并告警。
- **三轨降级策略链（已由 T-02/T-03 实证排序）**：
  1. **首选 `IdeCommandKeepaliveTransport`**：运行期通过 `vscode.commands.getCommands(true)` 检测存在 `kiroAgent.sessions.sendPrompt` 时启用，直接调用 `vscode.commands.executeCommand('kiroAgent.sessions.sendPrompt', sessionId, promptText)`（原生共享 IDE 会话锁与 UI 视图，零外部进程开销）；
  2. **次选 `AcpKeepaliveTransport`**：仅当 IDE 命令不可用时尝试，必须显式以 `kiro-cli acp --agent-engine v3` 启动（实证默认 `v2` 引擎找不到 IDE `sess_*` 会话），并在发消息前校验 `~/.kiro/session-leases/<sess_id>.lease`，若存在存活 `kiro-ide` PID 租约则拒绝跨进程抢写以防冲突；
  3. **兜底 `AlertClipboardFallbackTransport`**：永远可用，弹出强提醒并提供一键复制极简续温词。
- **触发时机**：支持「跟随实证 TTL 自动提前（默认提前 `40s`）」或固定间隔（默认 `4m 20s`）。

### 4.4 双模式手动 Handoff（`HandoffPromptBuilder`）
两个按钮任何时候均允许手动点击，UI 按当前 TTL 温热/过期自动切换 Primary 高亮：

| 模式 | 复制给大模型的提示词预算 | 内容约束与防膨胀策略 |
| :--- | :--- | :--- |
| **当前会话交接（Warm）** | **~`350 ~ 500` 字符** | 极简结构化指令，引导当前模型趁热输出交接摘要（可填目标 Markdown 路径或直接对话输出）：目标与阶段结论、已改动文件清单、关键设计决策、未完成待办与下一步入口；**显式约束产出 `≤ 1,500` 字、不贴大段代码、禁止调用多余工具**。 |
| **新会话接续（Cold，纯本地零积分）** | **默认上限 `2,500` 字符**（可配 `1,500 ~ 5,000`） | 纯本地解析 `session.json` + `messages.jsonl` + `snapshots/`，按优先级预算裁剪：<br/>① 会话头（`session_id`/标题/工作区）+ 变更文件清单（`≤ 450` 字）<br/>② 最近 `5` 条用户输入（单条截断 `≤ 160` 字，共 `≤ 800` 字）<br/>③ 末次助手 `Say` 结论摘要（`≤ 950` 字）<br/>④ 衔接指令（`≤ 200` 字） |

### 4.5 `agy-dart` MCP 安全集成（`KiroMcpConfigAdapter`）
- 默认探测 `C:\Users\admin\.gemini\config\plugins\agy-dart\`（`fast/mcp-server.mjs` + `context/server.js`），支持通过设置项 `kiroContext.agyDartPath` 自定义；
- 一键写入 `.kiro/settings/mcp.json` 前**必须先生成带时间戳的备份文件（`mcp.json.bak.<ts>`）**，仅增量合并 `mcpServers.fast` 与 `mcpServers.context`，保留其他已有 MCP 与字段不动；
- Steering 路由规则独立写入 `.kiro/steering/context-care-routing.md`，严禁覆写用户已有的 `AGENTS.md` 或其他 steering 文件；
- 配置合并完成后，若检测到 `kiroAgent.views.mcpServerStatus.refresh` / `kiroAgent.mcp.reconnectServer` 命令可用，自动触发热刷新/重连，尽量免重启生效。

---

## 5. Sidebar UI & UX Specification

对标 `agy-dart` Sidecar 紧凑高信息密度风格，适配 `280px ~ 420px` 侧边栏宽度：

1. **顶栏**：会话标题、`session_id` 简写、模型徽章、`[刷新]`、`[切换会话▾]`（默认自动追踪当前工作区最新活跃会话，支持手动切到历史会话以生成冷态 Handoff）。
2. **① 提示词缓存 TTL 与核心 KPI 卡片**：
   - 标题栏：`提示词缓存 TTL（实证校准 / 默认）` + `预计 剩余 / 实证TTL` + `[续温 N×]` 徽章；
   - 进度条四色阶：安全（绿）/ 预警（黄，最后 90s~30s）/ 高危（红，最后 30s）/ 已过期（灰）；
   - 4 宫格 KPI：`缓存命中率`、`估算节省 (cr & %)`、`缓存失效 (次)`、`重填浪费 (cr)`（未完成校准前带 `Est.` 标识）。
3. **上下文 6 类构成堆叠条**：
   - 标题行：`上下文构成 · 占比最高: <类别>` + `对话约 Xk (+前缀约 Yk)`；
   - 6 色水平堆叠条 + 紧凑两列图例（类别 + 百分比 + 估算 token）。
4. **近 15 轮缓存命中色块条（替代冗长明细表）**：
   - 横向 15 个色块（左旧右新）：**绿（命中）· 蓝（部分/灰区）· 红（失效 MISS）· 灰（首轮 COLD）**；
   - 悬停 Tooltip 按需展示该轮 `轮次 # / Δt / Ctx% / ΔCredit / 判定依据`。
5. **② 缓存保活控制区**：`自动续温 [OFF/ON]`、当前传输模式标签（ACP / IDE / 强提醒降级）、触发时间选择、次数上限与 `[重置↺]`。
6. **③ 手动 Handoff 区**：双一键复制按钮（按温热/过期自动切主高亮）、Warm 模式可选输出文件路径框、Cold 模式可折叠预览与复制成功反馈。
7. **④ `agy-dart` MCP 状态条**：`fast` / `context` 状态灯、`[一键配置/修复]`、`[查看 Steering]` 与工具过滤节省字节汇总。
8. **底部 Status Bar 徽章**：常驻显示 `$(flame) TTL mm:ss | Ctx xx.x%`，点击聚焦侧边栏。
9. **安全与文案约束**：严格 Webview CSP（`script-src` 保持随机 `nonce`，严禁 `unsafe-inline` 脚本与外部 CDN；`style-src` 仅放行 `'unsafe-inline'` 以支持动态比例条），所有动态文本必须经 HTML 转义渲染（禁止拼接未转义 `innerHTML`）；面向用户的状态标签与提示禁止出现内部开发阶段术语（如 `Phase 1/2`、`降级`、`只读检测`）。

---

## 6. Engineering Standards (SOLID Spirit + Mandatory TDD)

### 6.1 TDD 红-绿-重构（强制执行）
所有 `domain/`、`application/`、解析器与配置适配器开发必须严格遵守：
1. **RED**：先在 `tests/` 写一个描述具体行为的失败测试（`Arrange - Act - Assert` 结构，测试名使用具体输入输出场景，例如 `'when gap is 400s and credit slope spikes, classifies step as MISS'`）。
2. **GREEN**：编写刚好让测试通过的最简实现代码。
3. **REFACTOR**：测试全绿后消除重复（遵循 Rule of Three，出现第三次重复再抽象）、理顺命名与职责边界。

### 6.2 SOLID 核心精神（务实落地，拒绝机械教条）
- **SRP（单一职责）**：解析 JSONL、估算缓存、校准 TTL、拼接 Handoff、读写 `mcp.json` 各自独立成模块，不堆砌 God Service。
- **OCP（开闭原则）**：模型计费配置、Keepalive 传输器、Handoff 模板通过接口/策略表扩展，不散落巨型 `switch`。
- **DIP（依赖倒置）**：`application/` 与 `domain/` 只面向 `ports/` 接口编程，由 `extension.ts` 在入口处装配具体基础设施实现。
- **领域值对象（务实使用）**：对容易混淆或带不变量的核心领域概念（`SessionId`, `WorkspaceHash`, `ContextUsage`, `CreditAmount`, `TtlWindow`）使用不可变值对象或受控工厂；对纯数据传输 DTO / Webview ViewModel 保持简洁接口类型，**不强制套用“每类 ≤ 2 字段 / 每方法 ≤ 10 行”等形式化限制**。
- **防御性编程**：优先卫语句早返回，减少深层嵌套；所有文件 I/O 与 JSON 解析显式处理失败分支。

### 6.3 常用验证命令（Phase 1.1 初始化后生效）
```powershell
npm test                 # 运行 vitest 全量单测（开发阶段可用 npx vitest --watch）
npm run typecheck        # tsc --noEmit 严格类型检查
npm run build            # esbuild 双入口构建（extension + webview）
npm run package          # @vscode/vsce package 生成 .vsix 安装包
```

---

## 7. Calibration & Open TODOs

| 编号 | 事项 | 状态 | 实测结论 / 备注 |
| :--- | :--- | :--- | :--- |
| **T-01** | **Kiro 缓存命中斜率、计费倍率与真实 TTL 实证校准** | `DONE` | 已扫描本机 259 会话 / 1,157 步进完成实测：`opus-5.5` (`0.0351` vs `0.1226 cr/%`, 比值 `28.6%`, `3.50×`)、`sonnet-5.5` (`0.0220` vs `0.0795 cr/%`, 比值 `27.7%`, `3.61×`)，实证 TTL 跳变点 `~300s`（且长耗时工具超 5 分钟同样失效），扣除输出后分类准确率 `99.5%~100%`。已回填第 4.1 节。 |
| **T-02** | **Kiro IDE 内部聊天发送命令探测** | `DONE` | 已实证 `kiro.kiro-agent` 注册 `kiroAgent.sessions.sendPrompt(sessionId: string, prompt: string)`，可直接向指定活跃会话发送续温消息；另发现 `kiroAgent.sessions.switch`、`kiroAgent.mcp.reconnectServer({ serverName })` 与 `kiroAgent.views.mcpServerStatus.refresh`。 |
| **T-03** | **Kiro CLI (`kiro-cli`) ACP 接管现有 IDE 会话验证** | `DONE` | 已实证本机 `kiro-cli 2.35.1` 默认 `v2` 引擎无法加载 IDE `sess_*`；必须传 `--agent-engine v3` 才支持 `session/load` 加载 IDE 会话。另实证 `~/.kiro/session-leases/<sess_id>.lease` 记录 `kiro-ide` 活跃 PID 心跳，故调整为 `IdeCommandKeepaliveTransport` 首选、`AcpKeepaliveTransport(v3)` 次选并带租约保护。 |
| **T-04** | **`agy-dart` MCP 在 Kiro `messages.jsonl` 中的调用采样** | `DONE` | 已实证 Kiro 客户端 MCP `tool_call` 携带 `_meta.kiro.{ toolOrigin: "client", serverName }` 且 `toolName` 为 `mcp_<server>_<tool>`，`tool_result.content` 封装为 `{"response": "<text>", "imageBase64Urls": []}`；`fast` 截断格式为 `showed <N> of <M> bytes/chars`，`context` 汇总格式为 `keptOutBytes` / `stats.savedBytes`。已落地 `MessagesJsonlParser` 与 `ToolSavingsAggregator`。 |
| **T-05** | **Kiro `v1.6.8` 兼容 `engines.vscode` 版本号确认** | `DONE` | 已实证 Kiro `v1.6.8` 底层 `vsCodeVersion` 为 `1.145.0`（内置 `kiro.kiro-agent` 为 `^1.106.0`）；本插件 `package.json` 锁定 `"engines": { "vscode": "^1.95.0" }`。 |

---

## 8. Phased Task Roadmap

### Phase 0：规范落地与实测校准
- [x] **P0.1** 生成并确认本 `AGENTS.md` 规范文档
- [x] **P0.2** 执行 **T-01** 实测校准脚本，输出本机 Kiro 计费斜率与 TTL 实证数据并回填第 4.1 / 7 节
- [x] **P0.3** 执行 **T-02 / T-03 / T-05** 环境探测，锁定 `engines.vscode` 与保活传输可行性

### Phase 1：MVP 扩展闭环（垂直切片，强制 TDD）
- [x] **P1.1** 初始化工程脚手架（`package.json`、`tsconfig.json`、`vitest`、`esbuild`、`vsce`）
- [x] **P1.2** 切片 1：Kiro 会话发现、增量 JSONL 解析与上下文 6 类构成分析（含脱敏真实夹具单测）
- [x] **P1.3** 切片 2：积分斜率缓存判定、`EmpiricalTtlCalibrator` 与近 15 轮摘要（含 `CalibrationStore` 单测）
- [x] **P1.4** 切片 3：双模式 Handoff 生成器（Warm ~400 字指令 + Cold ≤2,500 字纯本地拼装与裁剪单测）
- [x] **P1.5** 切片 4：侧边栏 Webview（对标 `agy-dart` 视觉规范）+ Status Bar + Keepalive 开关与强提醒降级
- [x] **P1.6** `vitest` + `typecheck` + `vsce package` 全绿并在本机 Kiro IDE 安装 `.vsix` 真机验收

### Phase 2：自动续温传输、`Context-Care MCP` 深度联动、缓存未命中归因与本地 Git 版本管理
- [x] **P2.1** 自动续温传输层（`KeepaliveCoordinator` 状态机 + 断路器 + 首选 `IdeCommandKeepaliveTransport` / 次选 `AcpKeepaliveTransport(v3 + .lease 保护)` / 兜底弹窗提醒，并启用 UI 中独立的「自动保活」开关）
- [x] **P2.2** `Context-Care MCP` 联动升级：UI 展示名由 `agy-dart MCP` 改名为 **`Context-Care MCP`**（底层继续复用本机 `agy-dart` 插件目录，零侵入源码）；移除 Phase 1 临时文案 **`（只读检测）`** 与只读提示；实现备份式安全增量合并 `.kiro/settings/mcp.json`、生成独立 `.kiro/steering/context-care-routing.md`、MCP 热刷新/重连以及 `ToolSavingsAggregator` 工具过滤节省体量汇总（先完成 **T-04** 采样）
- [x] **P2.3** 本地 Git 版本管理：初始化本地 `git` 仓库管理项目代码版本（**不设置远端仓库 remote**），在 Phase 2 全部功能开发、测试与真机验收完成后执行本地 `git commit` 提交
- [x] **P2.4** 缓存未命中归因（对标 `agy-dart` 6 类归因 + 短间隔全冷未命中观察）：解析 Kiro 真实信号（`assistant.reasoningModelId` / `agent_note` 切模型、`tombstone` 摘要压缩、`user.images` / `tool_result.imageBase64Urls` 多模态、会话中 `steering_inclusion` / `session_start` / `ContextualHookInvoked` / 通知类 `agent_note` 系统注入），实现 `CacheMissAttributor` 6 类归因（`TTL过期` / `压缩` / `切模型` / `系统注入` / `多模态` / `原因未定` 含 `全冷 / 部分命中 / 未上报` 细分）及短间隔全冷未命中诊断提示条，并集成至「近 15 轮缓存命中」卡片
