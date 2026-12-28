# KiroContext 安装与使用说明

本文档说明如何在 **Kiro IDE** 中安装、验证、配置以及升级/卸载 **Kiro Context**（`kiro-context`）侧边栏扩展。

---

## 一、环境要求与安装包获取

- **Kiro IDE**：底层 VS Code 版本需满足 `^1.95.0`（已在 Kiro `v1.6.8` 实测通过）。
- **Node.js 运行时**（用于 Context-Care MCP）：`fast` 需 Node.js `20+`，`context` 需 Node.js `22.16+` / `24+`（内置 `node:sqlite`，**无需预先安装 Antigravity 或 `agy-dart`**）。
- **安装包（`.vsix`）**：
  - **推荐：从 GitHub Releases 下载**：前往 [Releases 页面](https://github.com/sallandeit83/KiroContext/releases/latest) 下载最新的 `kiro-context-<version>.vsix`。
  - **自行从源码打包**（可选，需 Node.js 20+）：
    ```powershell
    npm install
    npm run package
    ```
    执行完成后会在项目根目录生成 `kiro-context-<version>.vsix`。

---

## 二、在 Kiro IDE 中安装（三种方式任选其一）

### 方式一：通过扩展面板图形化安装（推荐）

1. 打开 **Kiro IDE**。
2. 点击左侧活动栏（Activity Bar）的 **Extensions（扩展）** 图标，或按快捷键 `Ctrl+Shift+X`（macOS 为 `Cmd+Shift+X`）。
3. 点击扩展面板右上角的 **`...`**（视图和更多操作 / *Views and More Actions*）。
4. 在下拉菜单中选择 **Install from VSIX...（从 VSIX 安装...）**。
5. 在弹出的文件选择窗口中，定位并选中 `kiro-context-0.1.3.vsix`，点击 **Install（安装）**。
6. 等待右下角弹出「已完成安装」通知即可；若左侧活动栏未立即出现图标，按 `Ctrl+Shift+P` 执行 `Developer: Reload Window` 重载窗口。

![从 VSIX 安装扩展入口](./images/01-install-from-vsix.png)

### 方式二：直接拖拽 `.vsix` 文件安装

1. 在 Kiro IDE 中打开 **Extensions（扩展）** 侧边栏（`Ctrl+Shift+X`）。
2. 在系统文件资源管理器中找到 `kiro-context-0.1.3.vsix`，直接将其**拖入 Kiro 的扩展列表区域**并松开鼠标。
3. 等待右下角提示安装完成即可。

### 方式三：通过命令行一键安装

如果系统 `PATH` 中已配置 `kiro` 命令，可直接在项目根目录打开终端执行：

```powershell
kiro --install-extension .\kiro-context-0.1.3.vsix
```

如果之前已安装过同版本并希望覆盖重装，追加 `--force` 参数：

```powershell
kiro --install-extension .\kiro-context-0.1.3.vsix --force
```

---

## 三、验证安装与首次打开

安装成功后，可通过以下任意一种方式确认插件已正常运行：

1. **左侧活动栏图标**：左侧活动栏会出现 **Kiro Context** 图标，点击即可展开监控侧边栏，查看：
   - 提示词缓存 TTL 倒计时与核心 KPI（命中率、估算节省、缓存失效与重填浪费）；
   - 上下文 7 类构成堆叠条与近 15 轮缓存命中色块条；
   - 自动续温（Keepalive）控制区（默认关闭）；
   - 双模式手动 Handoff（当前会话交接 / 新会话接续）一键复制区；
   - Context-Care MCP（`fast` / `context`）状态条。
2. **命令面板打开**：按 `Ctrl+Shift+P`（macOS 为 `Cmd+Shift+P`），输入并执行 `Kiro Context: 打开监控侧边栏`。
3. **底部状态栏徽章**：窗口左下/右下状态栏会出现常驻缩略徽章（如 `TTL 04:32 | Ctx 28.5%`），点击可直接聚焦到侧边栏。

![Kiro Context 侧边栏主界面](./images/02-sidebar-overview.jpg)

![底部状态栏 TTL 与上下文徽章](./images/03-statusbar-badge.png)

> **提示**：插件启动后会自动追踪当前工作区中最新活跃的 Kiro 会话。如果当前工作区还没有过对话记录，先在 Kiro 聊天面板发起一轮对话，侧边栏即会自动刷新数据。

---

## 四、常用配置项（可选）

按 `Ctrl+,`（macOS 为 `Cmd+,`）打开 Kiro 设置，搜索 **`Kiro Context`** 即可按需调整以下参数：

| 设置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `kiroContext.kiroHome` | 留空（自动读取 `~/.kiro`） | 自定义 Kiro 本地数据目录路径 |
| `kiroContext.keepaliveLeadSec` | `40`（秒） | 自动续温相对当前有效 TTL 的提前触发秒数（`15 ~ 180`） |
| `kiroContext.keepaliveMaxCount` | `2`（次） | 单会话最大自动续温次数上限（`1 ~ 10`，贴近回本点） |
| `kiroContext.keepalivePromptText` | 极简续温短句 | 自动保活与一键复制使用的续温文案 |
| `kiroContext.coldHandoffMaxChars` | `2500`（字符） | 冷态「新会话接续」本地拼装提示词字符上限（`1500 ~ 5000`） |
| `kiroContext.explicitTtlSec` | `0`（秒） | 手动覆盖缓存 TTL；保持 `0` 表示使用实证校准/默认基线 |
| `kiroContext.contextCarePath` | 留空（默认使用插件内置版本） | 可选：覆盖插件内置的 Context-Care MCP（`fast` / `context`）服务端根目录路径 |

![Kiro Context 设置页面](./images/04-settings.png)

### 可选：一键配置 Context-Care MCP（开箱即用）

插件已内置零第三方依赖的 **fast MCP（`agy-fast v0.4.1`）** 与 **context MCP（`agy-dart v1.22.17`）**，**新用户无需提前安装 Antigravity 或 `agy-dart`**。在侧边栏底部的 MCP 状态条点击 **一键配置/修复**（或通过命令面板运行 `Kiro Context: 一键配置 Context-Care MCP`），插件会自动完成以下 4 项安全操作：

1. **自动同步稳定运行目录**：将插件内置的 MCP 运行时同步至 `~/.kiro/kiro-context-mcp/`（跨扩展升级自动热更新，避免升级后旧版本号目录失效）；
2. **备份并增量合并配置**：先自动备份原有 `.kiro/settings/mcp.json`（生成 `mcp.json.bak.<时间戳>`），再仅增量合并 `fast` 与 `context` 服务（含 `quick_outline` 等常用工具的 `autoApprove` 白名单与 `AGY_DART_WORKSPACE` 工作区路径），不会覆盖你已有的其他 MCP 配置；
3. **写入独立路由规则**：在工作区生成 `.kiro/steering/context-care-routing.md`（引导模型在 >16 KB 大输出时走 `ctx_execute`、探索大文件走 `quick_outline` 骨架模式、多搜索合并走 `batch_search`），不覆写已有的 `AGENTS.md` 或其他 Steering 文件；
4. **热刷新与重连**：自动触发 Kiro MCP 面板刷新并尝试重连 `fast` / `context` 服务，无需重启即可生效；升级插件后点击一次 **修复 / 刷新** 即可同步最新 Steering 路由规则。

---

## 五、升级与卸载

### 方式一：插件内一键自动更新（推荐）
1. 插件默认开启 `kiroContext.autoCheckUpdate`，启动后每天自动检查一次 GitHub 新版本；也可随时点击侧边栏顶部的 **检查更新** 按钮，或在命令面板运行 `Kiro Context: 检查更新`。
2. 发现新版本后，在弹窗或侧边栏提示条中点击 **立即更新**，插件会自动下载并校验 `.vsix` 安装包并完成安装。
3. 安装完成后点击提示中的 **立即重载** 即可生效。

### 方式二：手动安装新版本 `.vsix`
1. 从 GitHub Releases 下载新版本 `.vsix` 文件（或拉取最新代码后运行 `npm run package` 重新打包）。
2. 直接重复「方式一（从 VSIX 安装）」或执行命令行覆盖安装：
   ```powershell
   kiro --install-extension .\kiro-context-<新版本>.vsix --force
   ```
3. 执行 `Developer: Reload Window` 重载窗口使新版本生效（若希望同步新版本附带的 Steering 路由规则，可在目标工作区重新点击侧边栏的 **一键配置/修复**）。

### 卸载插件
- **图形界面**：打开 **Extensions（扩展）** 面板，搜索 `Kiro Context`，点击 **Uninstall（卸载）** 并重载窗口。
- **命令行**：
  ```powershell
  kiro --uninstall-extension sallandeit83.kiro-context
  ```

---

## 六、常见问题排查（FAQ）

1. **安装后左侧活动栏看不到 Kiro Context 图标？**
   - 右键点击左侧活动栏空白处，确认 **Kiro Context** 已被勾选；
   - 如仍未出现，按 `Ctrl+Shift+P` 执行 `Developer: Reload Window` 重载窗口。
2. **侧边栏显示暂无活跃会话，或数据没有更新？**
   - 确认当前在 Kiro 中打开了具体工作区文件夹，且在该工作区至少完成过一轮对话；
   - 点击侧边栏顶部的 **刷新** 按钮，或点击 **切换会话** 手动选择历史会话；
   - 若你将 Kiro 数据目录改到了非默认路径，请在设置中填写 `kiroContext.kiroHome`。
3. **命令行执行 `kiro --install-extension` 提示找不到命令？**
   - 说明 Kiro 的 `bin` 目录未加入系统环境变量 `PATH`，可改用「方式一：从 VSIX 安装」或「方式二：拖拽安装」。
4. **想了解界面上命中率、节省积分与 5 分钟 TTL 是如何计算的？**
   - 请参阅 [数据统计与计算原理说明](./METRICS_GUIDE.md)。
