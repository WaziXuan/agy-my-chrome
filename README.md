# `agy-my-chrome` (`my-chrome` v2.0.2)

**面向 Google Antigravity 的单进程真实 Chrome 多路复用 MCP 插件** — 基于 **Playwright MCP Bridge** 扩展直连你正在使用的 Chrome（完整保留登录态，无需重启浏览器或开启远程调试端口），内置 **`✦ <ShortName>` 蓝色标签组分桶路由**、**扩展掉勾自动自愈 (`browser_tabs(resync)`) 与隐藏标签自动激活**、**`browser_batch` 单回合多步流水线**、**`<10 KB` 无损 ARIA 结构压实与基线隔离增量 Diff**、**Closed Shadow DOM 严格 CSP 蓝色 `Antigravity` 光标**，以及 **Z3 SMT 形式化验证**的核心安全与状态不变量。

> **English Summary** — `agy-my-chrome` (`v2.0.2`) is a single-process live-Chrome MCP plugin for **Google Antigravity** on Windows. Powered by `@playwright/mcp` (`createConnection` + `InProcessTransport`) and the **Playwright MCP Bridge** Chrome extension (unmodified Chrome Web Store release), a single `node.exe` process multiplexes concurrent conversations into isolated blue **`✦ <ShortName>`** Chrome tab groups via `(tool, argsHash)` FIFO tickets—reusing your existing browser sessions with **0** resident `powershell.exe` wrappers or child worker processes. It auto-recovers dropped tab attachments (`resumeSession=true` + `browser_tabs(resync)`) and activates hidden tabs before rAF-sensitive clicks/screenshots, executes multi-step forms & batch downloads in `< 1 s` via `browser_batch`, compacts ARIA YAML trees losslessly below Antigravity's `10 KB` inline tool-output threshold (`~412 B` baseline-isolated incremental diffs), renders an in-process Closed Shadow DOM `Antigravity` cursor compatible with strict `default-src 'none'` CSP, extracts rotated tokens with LevelDB 56-bit sequence awareness into Windows DPAPI (`token.dpapi`), and ships with 12 Z3 formal checks (`tests/verify_z3_invariants.py`).

---

## 目录 / Contents

1. [架构总览 / Architecture](#1-架构总览--architecture)
2. [`v2.0.2` 核心特性与基准指标 / Highlights & Benchmarks](#2-v202-核心特性与基准指标--highlights--benchmarks)
3. [环境要求与 3 步快速安装 / Prerequisites & Quick Start](#3-环境要求与-3-步快速安装--prerequisites--quick-start)
4. [配置项参考 / Configuration](#4-配置项参考--configuration)
5. [安全与权限模型 / Security & Permission Model](#5-安全与权限模型--security--permission-model)
6. [测试套件与 Z3 形式化验证 / Running Tests & Z3 Formal Proofs](#6-测试套件与-z3-形式化验证--running-tests--z3-formal-proofs)
7. [目录结构与开源协议 / Repository Layout & License](#7-目录结构与开源协议--repository-layout--license)

---

## 1. 架构总览 / Architecture

```mermaid
flowchart LR
    AGY["Google Antigravity<br/>(Concurrent Conversations)"]
    HOOK["PreToolUse Hook<br/>readonly_hook.py<br/>+ FIFO routing.json Tickets<br/>+ Scoped Read-Only Overrides"]
    MUX["Single node.exe Process<br/>cursor-proxy.mjs<br/>+ @playwright/mcp createConnection<br/>+ InProcessTransport Multiplexer<br/>+ snapshot-slim.mjs<br/>+ init-page-cursor.cjs<br/>+ resume-session-preload.cjs"]
    EXT["Live Google Chrome<br/>Playwright MCP Bridge Extension<br/>Blue '✦ ShortName' Tab Groups<br/>(✦ COMP3278 / ✦ Visa / ✦ API)"]

    AGY -->|"PreToolUse event"| HOOK
    HOOK -->|"routing.lock -> (convId, tool, argsHash)"| MUX
    AGY -->|"MCP stdio JSON-RPC"| MUX
    MUX <-->|"Extension Bridge + DPAPI token.dpapi"| EXT
```

- **零包装单进程（1 `node.exe` / 0 `powershell.exe`）**：`install.ps1` 将本机 `node.exe` 直连写入安装后的 `mcp_config.json`。单一 `cursor-proxy.mjs` 进程通过 `@playwright/mcp` 的 `createConnection` + `InProcessTransport` 在内存中按 `✦ <ShortName>` 维护多路隔离会话，闲置 30 分钟自动回收。
- **跨会话精确 FIFO 票据路由**：`PreToolUse` 钩子（`readonly_hook.py`）在每次工具调用前持 `routing.lock` 向 `%TEMP%\agy-my-chrome-state\routing.json` 写入 `(convId, tool, canonical_args_sha256, ts)` 票据及自动推导的 Gruper 风格兜底短名（`课程代码 > 具体项目目录名 > 对话标题核心词`）。即使多个对话同时停在用户审批弹窗，`cursor-proxy.mjs` 也能按票据精确路由到各自标签组，绝不串组。
- **灰组原地接管、掉勾自愈与 `about:blank` 生命周期闭环**：`resume-session-preload.cjs` 为扩展连接自动注入 `resumeSession=true`，重连时原地唤醒变灰的同名旧标签组并恢复为蓝色；检测到活动页意外掉勾（`✓` 消失）或全组退化为 `about:blank` 时，`cursor-proxy.mjs` 自动按冷却重绑并恢复目标页（也提供免弹窗 `browser_tabs({ action: "resync" })`），并持续清理任何残留的未标题化 `about:blank` 占位页。

---

## 2. `v2.0.2` 核心特性与基准指标 / Highlights & Benchmarks

| 模块 / Capability | `v2.0.2` 设计与实测指标 / Benchmark & Behavior | 解决的核心痛点 / Benefit |
| :--- | :--- | :--- |
| **单进程内存多路复用**<br/>`cursor-proxy.mjs` | **`1` 个 `node.exe` 进程**，`0` 个常驻 `powershell.exe` 或子 `node.exe` worker（多标签组并行亦然） | 消除每会话派生多进程的内存/句柄开销与启动延迟 |
| **掉勾自愈 & 隐藏页自动激活**<br/>`resync` + `bringToFront` | 官方商店扩展 `0.7.0` 零修改通用：掉勾自动重绑（默认 `15s` 冷却）+ 免弹窗 `browser_tabs(resync)`，按「精确 URL > 同源父路径 > 同源」切回目标页，并自动激活 `document.hidden` 标签页 | 解决多页提交跳转/打印预览/`Cancel`/`F12` 导致的断勾失联、残留 `about:blank` 与后台页 rAF `5s` 超时 |
| **`browser_batch` 批处理流水线**<br/>Forms & Multi-File Downloads | **5 步多字段表单填报 `< 1 s`**（单回合最多 20 步，中间步 `0 ms` settle + 零中间快照，遇首个错误或 JS 模态框即停在 `failed_index`） | 告别「一回合点一下/填一格/下单个课件」的高延迟多轮往返 |
| **无损 ARIA 结构压实**<br/>`compactAriaYamlLines` | 典型 LMS/Web 应用快照体积 **`-47.5%`**，常规 11–15 KB 页面稳定压入 **`< 10 KB`（`10,240 B`）** MCP 内联阈值（硬上限 `30 KB` UTF-8） | 100% 保留 `ref`、`[box=...]` 与未覆盖文本，避免快照落盘后再耗一回合 `read_file` |
| **基线隔离增量 Diff**<br/>`SnapshotDiffTracker` | 同页后续操作仅输出 **`~412 B`** 增量 Diff（`>= 70%` 行未变时触发）；按 `${url}::${mode}` 隔离并跳过局部 `target`/`depth` 查询覆写 | 局部 `browser_snapshot({ target, boxes: true })` 查坐标或 `interactive: true` 筛选绝不破坏全页增量 Diff 基线 |
| **严格 CSP 蓝色滑动光标**<br/>`init-page-cursor.cjs` | Closed Shadow DOM 蓝色 `Antigravity` 指针（单步 `<= 180 ms` / 批处理 `<= 80 ms` / 后台页 `0 ms`），支持 `default-src 'none'`，截图自动隐藏 | 在银行/政企/高校等严格 CSP 页面零报错渲染可视化操作轨迹，且不吞下载/控制台事件 |
| **LevelDB 56-bit 序号 Token 提取**<br/>`save-token.ps1` | 同时解析 `.log` WriteBatch 与前缀压缩 `.ldb` SSTable `InternalKey` 的 56-bit 序列号及删除墓碑；Windows DPAPI 加密存储（`token.dpapi`）并支持 `mtime` 热重读 | 无需关闭 Chrome，扩展轮换 Token 后始终精准提取最新有效密钥，兼容多机 Windows 环境独立加密 |
| **Z3 SMT 形式化验证**<br/>`verify_z3_invariants.py` | **12 项 Z3 校验全通过**（`6x SAT` 历史缺陷反例合成 + `6x UNSAT` `v2.0.2` 不变量证明） | 从数学上证明压实无损性、Diff 基线隔离、UTF-8 边界截断、FIFO 票据路由、LevelDB 序号全序与掉勾重绑/冷却/空白清理正确性 |

---

## 3. 环境要求与 3 步快速安装 / Prerequisites & Quick Start

### 环境要求 / Prerequisites

- **操作系统**：Windows 10 / 11（支持多机 Windows 环境独立部署；内置 Windows PowerShell 5.1 或 PowerShell 7+ 均可）
- **Google Chrome**：已安装官方 [**Playwright MCP Bridge**](https://chromewebstore.google.com/detail/playwright-mcp-bridge/mmlmfjhmonkocbjadbfplnigmagldckm) 扩展（Extension ID：`mmlmfjhmonkocbjadbfplnigmagldckm`）
- **Node.js**：`>= 20`（在 `PATH` 中可用，或位于 `%LOCALAPPDATA%\hermes\tools\node-*`）
- **Python**：`>= 3.10`（供 `PreToolUse` 钩子 `readonly_hook.py` 使用，仅依赖标准库）
- **Google Antigravity**：桌面端 IDE / Agent 环境

### 3 步快速开始 / 3-Step Quick Start

**Step 1 — 克隆仓库 / Clone**

```powershell
git clone https://github.com/WaziXuan/agy-my-chrome.git
cd agy-my-chrome
```

**Step 2 — 运行幂等安装脚本 / Run Installer**

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\install.ps1"
```

> `install.ps1` 会自动完成：校验并同步插件至 `~/.gemini/config/plugins/my-chrome`、安全迁移旧版独立 `mcp_config.json` 条目（完整兼容 UTF-8 BOM 与 JSONC 注释/尾逗号）、准备 `@playwright/mcp@0.0.86` 运行时、写入 `node.exe` 单进程直连配置、尝试提取 DPAPI `token.dpapi`，并在检测到本地运行中的 Antigravity Language Server 时触发热刷新。

**Step 3 — 首次授权扩展管理页（仅首次需要）/ Initialize Extension Token Once**

若该机器首次配置且终端提示 `token: NOT FOUND`：
1. 在你正在使用的 Chrome 地址栏打开一次扩展管理页（**无需关闭 Chrome**）：
   ```text
   chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/manage.html
   ```
2. 重新执行一次安装（或单独运行 `save-token.ps1`）：
   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\install.ps1"
   ```
   看到 `token: saved (profile=..., length=43, target=...)` 即配置完成（运行中的 `cursor-proxy.mjs` 检测到 `token.dpapi` 更新会自动热加载）。

---

## 4. 配置项参考 / Configuration

可在安装后的 `~/.gemini/config/plugins/my-chrome/mcp_config.json` 的 `mcpServers["my-chrome"].env` 字段中按需设置以下环境变量（修改后重启会话或调用 `RefreshMcpServers` 生效）：

| 环境变量 / Variable | 默认值 / Default | 说明 / Description |
| :--- | :--- | :--- |
| `AGY_CURSOR` | `"1"` | 设为 `"0"`、`false` 或 `off` 可关闭页面内的蓝色 `Antigravity` 滑动光标与点击波纹 |
| `AGY_CURSOR_MS` | `"180"` | 单步操作的光标滑动动画时长上限（毫秒，上限 `1000`；后台隐藏标签页自动降为 `0`） |
| `AGY_CURSOR_BATCH_MS` | `"80"` | `browser_batch` 批处理每步的光标滑动时长上限（毫秒，上限 `400`） |
| `AGY_SETTLE_MS` | `"80"` | 单步交互后的 DOM 稳定等待时长（毫秒，上限 `2000`；`browser_batch` 中间步固定 `0`） |
| `AGY_GROUP_PREFIX` | `"✦ "` | 受控 Chrome 标签组标题前缀（自动拼接为 `✦ <ShortName>`，如 `✦ COMP3278`、`✦ Visa`） |
| `AGY_WORKER_IDLE_MS` | `"1800000"` | 单个 `✦ <ShortName>` 内存会话的闲置自动回收超时（毫秒，默认 30 分钟） |
| `AGY_GROUP_COLOR` | `"blue"` | 受控 Chrome 标签组颜色 |
| `AGY_CURSOR_LABEL` | `"Antigravity"` | 页面内滑动光标徽标文本 |
| `AGY_CURSOR_COLOR` | `"#1a73e8"` | 页面内滑动光标与波纹主题色 |
| `AGY_REUSE_INITIAL_BLANK` | `"1"` | 是否自动改写复用或持续清理未标题化的 `about:blank` 占位页（设为 `"0"` 关闭） |
| `AGY_RESYNC_COOLDOWN_MS` | `"15000"` | 扩展掉勾自动重绑冷却时长（毫秒，防用户真实关闭标签页后重复重连） |
| `AGY_AUTO_ACTIVATE_TAB` | `"1"` | 设为 `"0"` 可关闭点击/填表/截图前对后台隐藏标签页（`document.hidden`）的自动同窗切签激活 |

示例 `mcp_config.json` 片段：

```json
{
  "mcpServers": {
    "my-chrome": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["${PLUGIN_ROOT}/scripts/cursor-proxy.mjs"],
      "env": {
        "AGY_CURSOR": "1",
        "AGY_CURSOR_MS": "180",
        "AGY_CURSOR_BATCH_MS": "80",
        "AGY_SETTLE_MS": "80",
        "AGY_GROUP_PREFIX": "✦ ",
        "AGY_WORKER_IDLE_MS": "1800000"
      }
    }
  }
}
```

---

## 5. 安全与权限模型 / Security & Permission Model

- **本机账户绑定的 DPAPI 密钥存储**：扩展桥接密钥经 Windows `ProtectedData`（`CurrentUser` 作用域 DPAPI）加密保存于 `%LOCALAPPDATA%\hermes-mcp\playwright\token.dpapi`（或回退目录 `%LOCALAPPDATA%\agy-mcp\playwright\token.dpapi`），仅当前 Windows 登录账户可解密；`save-token.ps1` 与 `install.ps1` 全程**绝不向终端或日志输出明文 Token**。
- **最小范围只读自动放行（Transient `permissionOverrides`）**：`readonly_hook.py` 仅对无落盘副作用（未传 `filename`）的只读观察调用（`browser_snapshot`、`browser_find`、`browser_take_screenshot`、`browser_console_messages`、`browser_network_requests`、`browser_network_request`）、`browser_tabs(action="list"|"resync")`、`browser_set_group` 以及纯只读子步骤组成的 `browser_batch` 返回当次 `permissionOverrides`，**绝不改写用户的 `config.json`**。
- **严格尊重用户 `Deny` / `Ask` 策略**：钩子按文件隔离解析全局 `~/.gemini/config/config.json` 与匹配工作区的 `projects/*.json`，采用 `deny` 优先求值——任何被用户显式设为 `deny` 或 `ask` 的 MCP 规则均原样保留。
- **写入、脚本执行与不可逆提交保护**：页面点击、输入、导航、带 `filename` 的落盘导出、`browser_run_code_unsafe` 等变更类工具均遵循 Antigravity 原生审批流；插件规则（`plugin/rules/AGENTS.md`）明确禁止将最终不可逆提交（Submit / Delete / 支付 / 发信）混入准备阶段的 `browser_batch`。
- **禁止静默降级**：当任务涉及已登录站点而 `my-chrome` 未就绪时，明确报告连接状态与修复步骤，绝不静默回退到无登录态的内置浏览器。

---

## 6. 测试套件与 Z3 形式化验证 / Running Tests & Z3 Formal Proofs

本仓库包含 4 套完全离线/隔离的自动化测试与形式化证明套件（端到端测试启动一次性隔离无头 Chrome 实例与本地临时目录，**绝不触碰你正在使用的真实 Chrome 会话或个人配置**）：

```powershell
# 1. Python PreToolUse 钩子单元测试（FIFO 票据哈希一致性、Gruper 短名提取、Deny/Ask 策略隔离）
python -m unittest discover -s tests -p "test_*.py" -v

# 2. PowerShell LevelDB 56-bit 序号/墓碑解析与 JSONC 幂等安装器回归测试
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\tests\test_save_token.ps1"

# 3. Node.js 单进程多路复用、ARIA 无损压实、Diff 基线隔离、严格 CSP 光标与 browser_batch E2E 基准测试
node tests/test_cursor_proxy.mjs

# 4. Z3 SMT 形式化不变量证明（6x SAT 历史缺陷反例 + 6x UNSAT v2.0.2 安全证明；需 pip install z3-solver）
python tests/verify_z3_invariants.py
```

---

## 7. 目录结构与开源协议 / Repository Layout & License

```text
agy-my-chrome/
├── install.ps1                              # 跨机幂等安装、旧配置 JSONC 安全迁移与热刷新脚本
├── LICENSE                                  # MIT License
├── README.md                                # 仓库主文档
├── plugin/
│   ├── plugin.json                          # Antigravity 插件清单 (v2.0.2)
│   ├── mcp_config.json                      # MCP 启动配置模板（安装时自动改写为 node.exe 直连）
│   ├── hooks.json                           # PreToolUse 钩子注册配置
│   ├── README.md                            # Antigravity 插件面板内嵌说明文档
│   ├── assets/logo.svg                      # 插件图标
│   ├── rules/AGENTS.md                      # 真实 Chrome 路由、✦ <ShortName> 命名与批量操作规范
│   ├── skills/my-chrome/SKILL.md            # Token 初始化、轮换与排障运维技能
│   └── scripts/
│       ├── cursor-proxy.mjs                 # 单进程内存多路复用、FIFO 票据消费与 browser_batch 核心引擎
│       ├── snapshot-slim.mjs                # 无损 ARIA 结构压实 (<10 KB) + 基线隔离增量 Diff + 30 KB 截断
│       ├── init-page-cursor.cjs             # 进程内 Closed Shadow DOM 严格 CSP 蓝色 Antigravity 光标
│       ├── resume-session-preload.cjs       # 扩展 connect.html resumeSession=true 灰组原地唤醒注入
│       ├── readonly_hook.py                 # PreToolUse FIFO 票据写入、Gruper 短名推导与只读免弹窗钩子
│       ├── run-readonly-hook.cmd            # Windows Python 零硬编码快速启动包装脚本
│       ├── save-token.ps1                   # LevelDB .log/.ldb 56-bit 序号感知 DPAPI Token 提取器
│       ├── ensure-runtime.ps1               # @playwright/mcp@0.0.86 本地共享运行时初始化脚本
│       └── start-mcp.ps1                    # node.exe 动态解析备用启动脚本
└── tests/
    ├── test_readonly_hook.py                # Python 钩子与路由票据测试
    ├── test_save_token.ps1                  # LevelDB SSTable/WriteBatch 与安装器测试
    ├── test_cursor_proxy.mjs                # 无头 Chrome 隔离 E2E 与性能基准测试
    └── verify_z3_invariants.py              # Z3 SMT 形式化不变量证明套件
```

本项目基于 [MIT License](LICENSE) 开源（Copyright (c) 2026 WaziXuan）。
