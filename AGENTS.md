# KiroContext — Project Overview & Engineering Constraints

## 1. 项目简介

**KiroContext** 是面向本地 **Kiro IDE**（VS Code Fork）的侧边栏扩展插件（TypeScript + 原生 Webview，打包为 `.vsix`），基于 `~/.kiro/sessions/` 本地会话数据实现零侵入监控，并内置零第三方依赖的 `Context-Care MCP` 运行时（`fast` 来自 `INK-Q/agy-fast v0.4.1`，`context` 来自 `zou172866/Antigravity-agy-dart v1.22.17`，开箱即用且不依赖本机安装 `agy-dart`）。

### 核心功能
1. **上下文与提示词缓存监控**：增量解析活跃会话 `messages.jsonl`，展示实证校准 TTL 倒计时、缓存命中率、估算节省/重填浪费积分、上下文 7 类构成堆叠条（1 类固定提示词 + 6 类对话内容）、近 15 轮命中状态与 7 类未命中归因（TTL 过期 / 压缩 / 切模型 / 思考强度 / 系统注入 / 多模态 / 原因未定）。
2. **安全可控的缓存保活（Keepalive）**：默认关闭，按需开启；按 `IDE 命令 → ACP (v3) → 强提醒复制` 三轨自动适配，内置次数上限与冷失效断路器。
3. **双模式手动 Handoff**：温热态主推「当前会话交接」（精简指令引导当前模型趁热输出交接摘要）；过期态主推「新会话接续」（纯本地零积分解析会话与 `snapshots/` 拼装紧凑接续提示词）。
4. **Context-Care MCP 开箱内置与联动**：内置 `fast v0.4.1` 与 `context v1.22.17` 运行时（同步物化至 `~/.kiro/kiro-context-mcp/`，支持 `kiroContext.contextCarePath` 高级覆盖）、备份式增量合并 `.kiro/settings/mcp.json` 与独立 Steering 路由规则，并汇总工具过滤节省的上下文体量。

> 指标口径与安装使用说明见 [docs/METRICS_GUIDE.md](docs/METRICS_GUIDE.md) 与 [README.md](README.md)。

---

## 2. 架构与依赖红线

采用 **Clean Architecture 四层解耦**，依赖方向严格单向向内：`Webview / Infrastructure → Application → Domain`。

| 目录 | 职责 |
| :--- | :--- |
| `src/domain/` | 值对象、领域模型、核心服务（缓存估算、TTL 校准、未命中归因、上下文构成、保活策略、Handoff 构建）与端口接口 |
| `src/application/` | 用例编排（会话监控、保活协调、Handoff 生成、MCP 管理），仅依赖 `domain/` |
| `src/infrastructure/` | 外部适配器（Kiro 会话定位/监听/JSONL 解析、保活传输、MCP 配置与节省统计、VS Code Webview/StatusBar/存储） |
| `src/webview/` | 轻量原生 TypeScript + CSS 侧边栏视图（零重型前端框架，复用 `--vscode-*` 主题变量） |
| `src/extension.ts` | Composition Root，负责依赖注入装配与生命周期管理 |
| `tests/` | 与 `src/` 镜像对应的单元测试与脱敏真实会话夹具 |

### 硬性边界
- `src/domain/` **严禁**引入 `vscode`、`node:fs`、`node:child_process` 或任何 I/O 依赖，必须可在纯内存单测中毫秒级运行。
- `src/webview/` **严禁**直接访问 Node 或 VS Code API，通信一律通过 `WebviewProtocol.ts` 定义的判别联合类型消息。
- **严禁**修改本机 `agy-dart` 插件目录（默认 `C:\Users\admin\.gemini\config\plugins\agy-dart`）下的任何源码文件。

---

## 3. 核心业务与安全约束

### 3.1 本地会话数据解析
- 监听 `messages.jsonl` 必须采用字节偏移增量读取，文件截断/替换时归零重读；半行写入需暂存缓冲，损坏行记录告警并跳过，**不得抛出未捕获异常中断监控**。
- 校验外部 JSON 字段归属一律使用 `Object.hasOwn(obj, key)`，不使用 `in`。
- Handoff 结论提取仅取 `assistant` 的 `operationType === "Say"`，**严禁**将 `Reasoning` 思考链混入交接正文。

### 3.2 缓存判定与 TTL 校准
- 分模型冷热斜率与输出权重通过 `ModelPricingRegistry` 策略表维护，禁止写死全局倍率。
- 缓存冷热判定须扣除输出与上下文增量后再归类，不得仅按时间间隔粗暴判定；TTL 计时起点必须是「上一次主模型调用完成时刻（`creditSplit` / `contextUsage` 时间戳）」。
- 实证样本不足时回落默认 `300s`，UI 必须明确标注「默认」而非「实证校准」。

### 3.3 缓存保活护栏（不可绕过）
- 开关默认 `OFF`，新建/切换会话或重启 IDE 不自动继承为 `ON`；仅作用于当前活跃工作区的活跃会话。
- 会话已过期（`cold` / `remainingSec <= 0`）时**严禁**自动发送续温。
- 必须受单会话续温次数上限（默认 `2`，可配 `1~10`）与断路器（连续失败或续温后仍冷失效即熔断停用）保护。用户手动重新勾选开关视为确认，会清零计数与断路器后重新开启。
- `AcpKeepaliveTransport` 须使用 `kiro-cli acp --agent-engine v3`，发送前校验 `~/.kiro/session-leases/<sess_id>.lease`，存在存活 `kiro-ide` 租约时禁止跨进程抢写。

### 3.4 MCP 配置安全
- 写入 `.kiro/settings/mcp.json` 前**必须**先生成时间戳备份（`mcp.json.bak.<ts>`），仅增量合并 `mcpServers.fast` 与 `mcpServers.context`，保留其余配置不变。
- Steering 路由规则仅写入独立文件 `.kiro/steering/context-care-routing.md`，**严禁**覆写用户已有的 `AGENTS.md` 或其他 steering 文件。

### 3.5 Webview 安全与文案规范
- 保持严格 CSP：`script-src` 使用随机 `nonce`，禁止 `unsafe-inline` 脚本与外部 CDN；`style-src` 仅放行 `'unsafe-inline'` 以支持动态比例条。
- 所有动态文本必须经 HTML 转义后渲染，禁止拼接未转义 `innerHTML`。
- 面向用户的 UI 文案与状态提示禁止出现内部开发术语（如 `Phase 1/2`、`降级`、`只读检测`）。

---

## 4. 工程规范与常用命令

- **语言约定**：对话、文档、UI 文案与业务注释默认使用**中文**；代码标识符（类、方法、变量、事件、文件名）使用**英文**。
- **TDD（强制）**：`domain/`、`application/`、解析器与配置适配器改动遵循「红 → 绿 → 重构」，先写失败单测（AAA 结构、语义化场景名）再写实现。
- **务实 SOLID 与防御性编程**：按单一职责拆分模块、通过接口/策略表扩展、面向端口编程；优先卫语句早返回，显式处理 I/O 与 JSON 解析失败；不做形式化的行数/字段数教条限制。
- **Git 约定**：本仓库为本地 Git 版本管理，未经用户明确要求不配置或推送远端仓库。

```powershell
npm test                 # 运行 vitest 全量单测（开发期可用 npm run test:watch）
npm run typecheck        # tsc --noEmit 严格类型检查
npm run build            # esbuild 双入口构建（extension + webview）
npm run package          # 构建并打包生成 .vsix 安装包
```
