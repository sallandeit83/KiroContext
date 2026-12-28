<div align="center">

<img src="./media/icon.svg" alt="KiroContext Logo" width="84" height="84" />

# KiroContext

**面向本地 Kiro IDE 的上下文与提示词缓存监控、安全保活、双模式交接与内置 Context-Care MCP 扩展**

[![Latest Release](https://img.shields.io/github/v/release/sallandeit83/KiroContext?style=flat-square&logo=github&label=Release)](https://github.com/sallandeit83/KiroContext/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/sallandeit83/KiroContext/ci.yml?style=flat-square&logo=githubactions&label=CI)](https://github.com/sallandeit83/KiroContext/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-2ea043?style=flat-square)](./LICENSE)
[![VS Code Engine](https://img.shields.io/badge/Kiro%20%2F%20VS%20Code-%5E1.95.0-007ACC?style=flat-square&logo=visualstudiocode)](https://github.com/sallandeit83/KiroContext/releases)

[快速安装](#-快速安装) · [核心能力](#-核心能力) · [实测收益](#-为什么需要-kirocontext) · [自动更新](#-自动检查与一键更新) · [详细文档](#-文档导航)

</div>

---

## 为什么需要 KiroContext？

在使用 Kiro IDE 进行长对话开发时，**提示词缓存（Prompt Cache）是否命中，直接决定了单轮交互的积分消耗**：

| 场景（相同长上下文） | 单轮积分消耗 | 对比 |
| :--- | :---: | :--- |
| **缓存命中（Warm）** | **1.42 Credits** | 复用已有上下文前缀，仅对新增内容计费 |
| **缓存冷失效（Cold Miss）** | **5.18 Credits** | 上下文全量重填，单轮成本暴涨 **~3.6×** |

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/images/08-cache-hit-benchmark.png" alt="缓存命中实测 1.42 Credits" />
      <br /><sub><b>缓存命中（Warm）：1.42 Credits</b></sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/images/09-cache-miss-benchmark.png" alt="缓存失效实测 5.18 Credits" />
      <br /><sub><b>缓存冷失效（Cold Miss）：5.18 Credits</b></sub>
    </td>
  </tr>
</table>

**KiroContext** 通过只读增量解析本地 `~/.kiro/sessions/` 会话日志，将不可见的缓存窗口、上下文构成、失效归因与工具噪音全部可视化，并提供**安全可控的自动续温、异常中断自动继续、双模式无损交接、开箱即用的 Context-Care MCP**，帮你把每一分额度都花在刀刃上。

---

## 界面总览

<div align="center">
  <img src="./docs/images/02-sidebar-overview.jpg" alt="KiroContext 侧边栏主界面" width="420" />
  <br /><br />
  <img src="./docs/images/03-statusbar-badge.png" alt="底部状态栏 TTL 与上下文徽章" />
  <br /><sub>侧边栏全量监控面板 &amp; 底部状态栏常驻 TTL / 上下文徽章</sub>
</div>

---

## 核心能力

### 1. 提示词缓存 TTL 监控与 7 类未命中归因
- **实证校准 TTL 倒计时**：基于「上一次主模型调用完成时刻」实时倒数；样本不足时回落默认 `300s` 并明确标注「默认 / 实证校准」。
- **核心 KPI 一览**：缓存命中率、估算节省积分、冷失效重填浪费积分、上下文占用百分比。
- **7 类上下文构成堆叠条**：拆分「固定提示词」与 6 类对话内容（用户消息、助手输出、思考链、工具调用、工具返回、多模态图片），一眼定位膨胀源头。
- **近 15 轮命中色块与 7 类归因**：自动识别 TTL 过期、上下文压缩、切换模型、思考强度变更、系统注入、多模态变化等未命中原因。

<div align="center">
  <img src="./docs/images/05-ttl-monitor.png" alt="TTL 倒计时与缓存命中监控" width="480" />
</div>

### 2. 安全可控的自动续温（Keepalive）与异常自动继续
- **默认关闭、按需开启**：新建/切换会话或重启 IDE 不自动继承为 `ON`，仅作用于当前活跃工作区的活跃会话。
- **三轨自动适配**：按 `IDE 命令 → ACP (v3) → 强提醒复制` 自动选择可用通道；ACP 发送前校验会话租约，杜绝跨进程抢写。
- **内置硬性护栏**：已过期会话严禁自动续温；内置单会话次数上限（默认 `2` 次，可配 `1~5`）与冷失效断路器，失败或失效即自动熔断。
- **异常中断自动继续**：检测到限流、网络抖动或工具异常中断时，支持倒计时自动发送 `continue`（限流自动指数退避，可随时一键取消）。

### 3. 双模式手动交接（Dual-Mode Handoff）
根据当前缓存冷热状态自动推荐最优交接策略：
- **温热态 → 当前会话交接（Warm Handoff）**：生成精简指令，趁缓存未过期让当前模型快速输出结构化交接摘要。
- **过期态 → 新会话接续（Cold Handoff）**：**纯本地零积分**解析 `messages.jsonl` 与 `snapshots/`，过滤思考链仅提取最终结论与变更文件清单，拼装紧凑的接续提示词（支持预览与字符上限调节）。

<div align="center">
  <img src="./docs/images/06-dual-handoff.png" alt="双模式交接面板" width="480" />
</div>

### 4. 开箱内置 Context-Care MCP（减少工具输出膨胀）
- 内置零第三方依赖的 **`fast`（`agy-fast v0.4.1`）** 与 **`context`（`agy-dart v1.22.17`）** 运行时，同步至 `~/.kiro/kiro-context-mcp/`，**无需额外安装 Antigravity 或其他插件**。
- 一键配置自动完成：时间戳备份 `.kiro/settings/mcp.json` → 增量合并 `fast`/`context` 配置 → 写入独立 Steering 规则 `.kiro/steering/context-care-routing.md`（不覆写已有 `AGENTS.md`）→ 热刷新重连。
- 实时统计工具过滤节省的上下文字符数与估算 Token 量。

<div align="center">
  <img src="./docs/images/07-context-care-mcp.png" alt="Context-Care MCP 状态与节省统计" width="480" />
</div>

---

## 快速安装

### 环境要求
- **Kiro IDE**（底层 VS Code `^1.95.0`）
- **Node.js**（仅使用内置 Context-Care MCP 时需要）：`fast` 需 Node.js `20+`，`context` 需 Node.js `22.16+` / `24+`

### 安装步骤
1. 前往 [**GitHub Releases**](https://github.com/sallandeit83/KiroContext/releases/latest) 下载最新的 `kiro-context-<version>.vsix`。
2. 在 Kiro IDE 中按 `Ctrl+Shift+X`（macOS：`Cmd+Shift+X`）打开扩展面板，点击右上角 `...` → **Install from VSIX...**，选中 `.vsix` 完成安装（或直接将 `.vsix` 拖入扩展列表）。
3. 也可通过命令行一键安装：
   ```powershell
   kiro --install-extension .\kiro-context-<version>.vsix --force
   ```

> 完整图文安装步骤与配置项说明见 [安装与使用说明](./docs/INSTALL_GUIDE.md)。

---

## 自动检查与一键更新

插件内置 **GitHub Releases 自动更新** 能力：
- **启动静默检查**：开启 `kiroContext.autoCheckUpdate`（默认 `true`）后，启动 IDE 8 秒后静默查询最新 Release（每 24 小时最多检查一次）。
- **弹窗一键升级**：发现新版本时，右下角弹窗与侧边栏顶部横幅同步提示，提供 **「立即更新」 / 「查看发布说明」 / 「忽略此版本」**。
- **自动校验与安装**：点击「立即更新」后，自动从 GitHub 下载 `.vsix`（附带 `.sha256` 时自动做完整性校验），调用 IDE 原生命令完成安装并提示一键重载窗口。
- **随时手动检查**：点击侧边栏顶部 **检查更新** 按钮，或在命令面板运行 `Kiro Context: 检查更新`。

---

## 安全与隐私承诺

- **纯本地运行、零遥测**：所有会话监控与交接构建均在本地只读读取 `~/.kiro/sessions/`，不上传任何代码、对话或日志。
- **仅在检查更新时访问 GitHub**：唯一外部网络请求为查询本仓库公开的 GitHub Releases API 及下载用户确认的 `.vsix` 资产，可随时在设置中关闭 `kiroContext.autoCheckUpdate`。
- **严格 CSP 与转义**：Webview 启用随机 `nonce` 内容安全策略，所有动态文本均经 HTML 转义渲染。
- **非破坏式配置修改**：修改 `.kiro/settings/mcp.json` 前强制生成时间戳备份，Steering 规则仅写入独立文件。

---

## 本地开发与发布

```powershell
# 安装依赖
npm install

# 严格类型检查
npm run typecheck

# 运行全量单元测试（Vitest）
npm test

# 双入口构建（extension + webview）
npm run build

# 打包生成 .vsix
npm run package
```

### 发布新版本（GitHub Actions 自动构建）
推送语义化版本标签（与 `package.json` 的 `version` 一致）即可触发自动测试、打包、生成 SHA-256 校验文件并发布 GitHub Release：

```powershell
git tag v0.1.8
git push origin v0.1.8
```

---

## 文档导航

- [安装与使用说明](./docs/INSTALL_GUIDE.md)
- [数据统计与计算原理说明](./docs/METRICS_GUIDE.md)
- [工程架构与约束（AGENTS.md）](./AGENTS.md)
- [第三方开源声明](./THIRD_PARTY_NOTICES.md)

## 致谢与许可

- 本项目内置的 Context-Care MCP 运行时集成自 [INK-Q/agy-fast](https://github.com/INK-Q/agy-fast)（`v0.4.1`）与 [zou172866/Antigravity-agy-dart](https://github.com/zou172866/Antigravity-agy-dart)（`v1.22.17`），详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
- 本项目基于 [MIT License](./LICENSE) 开源。
