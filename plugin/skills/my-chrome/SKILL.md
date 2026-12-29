---
name: my-chrome
description: >-
  Manage, initialize, and troubleshoot the my-chrome v2.0 Playwright MCP Bridge
  integration in Antigravity (single-process "✦ <ShortName>" blue tab-group
  multiplexing & ticket-queued routing, token.dpapi setup/rotation, browser_batch,
  30 KB slimmed/diffed snapshots, in-process Antigravity cursor settings, layout-jitter
  mouse click workarounds, and cross-PC installation). Use when my-chrome fails to
  connect to Chrome, needs token setup, or when troubleshooting Playwright MCP tools.
---

# My Chrome v2.0 (Playwright MCP Bridge) 运维与排障指南

本技能用于初始化、维护和排查 `my-chrome` `v2.0.0` 插件（通过 Chrome 里的 **Playwright MCP Bridge** 扩展 `mmlmfjhmonkocbjadbfplnigmagldckm` 操控用户真实 Chrome）。

## 1. `v2.0.0` 组件架构速查

- **底层共享运行时**：优先复用 `%LOCALAPPDATA%\hermes-mcp\playwright`（与 Hermes Agent 共用同一份 `@playwright/mcp@0.0.86` 和 DPAPI 加密的 `token.dpapi`，仅当前 Windows 账户可解密；无 Hermes 的机器自动回退至 `%LOCALAPPDATA%\agy-mcp\playwright`）。
- **单进程内存多路复用（1 个 `node.exe`，0 常驻 `powershell.exe` / 子 worker）**：
  - `install.ps1` 将本机 `node.exe` 直连写入安装后的 `mcp_config.json`，避免常驻 `powershell.exe` 包装进程。
  - `scripts/cursor-proxy.mjs` 在单一 `node.exe` 进程内通过 `@playwright/mcp` 的 `createConnection` + `InProcessTransport`，按蓝色的 `✦ <短名>` 分桶维护多个内存会话（闲置 30 分钟自动释放）。
  - 启动时通过一次性短进程（约 80 ms 即退出）解密 `token.dpapi`，并在检测到 `token.dpapi` 的 `mtime` 变化时自动热重读。
  - `scripts/resume-session-preload.cjs` 在进程内为扩展 `connect.html` 注入 `resumeSession=true`：重连时原地接管变灰的同名 `✦ <短名>` 旧组并恢复为蓝色，不再堆叠重复灰组。
- **跨会话精确票据路由（`routing.json` + `routing.lock`）与空白占位页生命周期**：
  - `scripts/readonly_hook.py` 在 `PreToolUse` 阶段通过文件锁 `%TEMP%\agy-my-chrome-state\routing.lock` 向 `routing.json` 写入 `(tool, argsHash)` FIFO 票据（及「课程号 > 具体项目目录名 > 会话标题核心词」兜底短名）；`cursor-proxy.mjs` 按精确票据消费绑定会话，即使多对话并发卡在用户审批弹窗数分钟也绝不串组。
  - 新建组的初始 `about:blank` 占位页会被完整接管：单空白页下首次 `browser_tabs(action="new", url=...)` 自动改写复用；若组内已有其他标签页（如用户手动拖入标签页），残留的空白 `tab 0` 会被自动关闭。
- **`browser_batch` + 进程内零等待光标 + 30 KB 快照瘦身/增量 Diff**：
  - **`browser_batch`**：单回合串行执行最多 20 步动作，中间步 `0ms` settle 且免中间快照；遇到首个报错或 JS 模态弹窗（`Modal state`）立即停在 `failed_index` 并返回末尾快照。
  - **进程内光标驱动（`scripts/init-page-cursor.cjs`）**：直接在 Playwright `Page` / `Locator` 对象上驱动 Closed Shadow DOM 蓝色 **`Antigravity`** 滑动指针与点击波纹（单步 `<=180ms`、批处理 `<=80ms`、后台隐藏页 `0ms`，截图时自动隐藏），不经过额外 `browser_evaluate` MCP 往返，不吞下载与控制台事件。
  - **30 KB 快照瘦身与同页增量 Diff（`scripts/snapshot-slim.mjs`）**：默认关闭全局 `[box=...]`（支持 `browser_snapshot({ boxes: true })` 按需输出坐标），自动折叠超长重复兄弟节点与 `<option>` 列表，支持 `interactive: true` 仅提取交互控件与结构地标，同页 >=70% 行未变时自动返回增量 Diff（`full: true` 可强制全量），并施加 30 KB（`30,720` B）硬上限，彻底避免触发 Antigravity `46,080` 字节落盘截断与额外 `read_file` 回合。
- **只读免弹窗钩子**：`hooks.json` -> `scripts/readonly_hook.py` 对 `browser_set_group`、无 `filename` 落盘的只读观察工具（`browser_snapshot`、`browser_find`、`browser_take_screenshot`、`browser_console_messages`、`browser_network_requests`、`browser_network_request`）及 `browser_tabs(action="list")` 自动附加当次 `permissionOverrides`，同时完整保留用户在 `config.json` 中显式设置的 `Ask` / `Deny`。
- **LevelDB 56-bit Sequence 感知的 `save-token.ps1`**：同时解析 Chrome Extension Local Settings 中 LevelDB `.log` WriteBatch 与前缀压缩 `.ldb` SSTable `InternalKey` 的 56-bit 序列号及删除墓碑（Deletion Tombstone），确保扩展轮换 Token 后永远提取序列号最新的有效记录。

## 2. 首次授权或轮换扩展 Token（`token.dpapi`）

当 `browser_tabs` / `browser_navigate` 报未授权、连接超时或轮换过扩展 Token 时：

1. 确认用户的真实 Chrome 已安装 **Playwright Extension**（`mmlmfjhmonkocbjadbfplnigmagldckm`）。
2. 请用户在 Chrome 中点开一次扩展管理页 `chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/manage.html`。
3. 无需关闭 Chrome，直接运行插件自带的 Token 提取脚本（基于 LevelDB 56-bit 序列号提取最新记录，绝不打印明文 Token）：
   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$HOME\.gemini\config\plugins\my-chrome\scripts\save-token.ps1"
   ```
   看到 `saved (profile=..., length=43, target=...)` 即成功（`v2.0` 单进程服务检测到 `token.dpapi` 更新会自动热重读；若首次启动失败也可执行下方热刷新）。
4. 热刷新运行中的 Antigravity MCP 服务：
   ```powershell
   $addr = if ($env:ANTIGRAVITY_LS_ADDRESS) { $env:ANTIGRAVITY_LS_ADDRESS } else { 'localhost:5387' }
   $headers = @{}
   if ($env:ANTIGRAVITY_CSRF_TOKEN) { $headers['x-codeium-csrf-token'] = $env:ANTIGRAVITY_CSRF_TOKEN }
   Invoke-RestMethod -Method Post `
     -Uri "http://$addr/exa.language_server_pb.LanguageServerService/RefreshMcpServers" `
     -ContentType 'application/json' -Headers $headers `
     -Body '{"serverName":"my-chrome_my-chrome"}'
   ```

## 3. 常见问题与环境变量调优

### A. `browser_click` 在 Moodle / LearnUs / SAP 等动态页面卡住超时
- 调用 `browser_snapshot({ boxes: true })` 按需获取目标元素的 `[box=x,y,width,height]`，取中心坐标 `(x + width/2, y + height/2)` 改调 `browser_mouse_click_xy` 执行真实鼠标坐标点击。

### B. 环境变量参考（在安装后插件 `mcp_config.json` 的 `env` 中配置并调用 `RefreshMcpServers`）
- `AGY_CURSOR`：设为 `"0"` 可关闭页面内的蓝色 `Antigravity` 滑动光标（默认 `"1"`）。
- `AGY_CURSOR_MS`：单步操作光标滑动时长上限（毫秒，默认 `180`；批处理步由 `AGY_CURSOR_BATCH_MS` 控制，默认 `80`）。
- `AGY_SETTLE_MS`：单步操作后的默认 DOM 稳定等待时长（毫秒，默认 `80`；`browser_batch` 中间步固定 `0ms`）。

### C. 多机 Windows 环境安装与更新
- 在多台 Windows 设备环境的 `agy-my-chrome` 仓库根目录（或云盘同步目录）执行：
  ```powershell
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\install.ps1"
  ```
