---
name: my-chrome
description: >-
  Manage, initialize, and troubleshoot the my-chrome v2.0.2 Playwright MCP Bridge
  integration in Antigravity (single-process "✦ <ShortName>" blue tab-group
  multiplexing & ticket-queued routing, automatic detach resync & browser_tabs(resync),
  hidden-tab auto-activation, token.dpapi setup/rotation, browser_batch
  form & multi-file download batching, lossless ARIA YAML compaction under 10 KB
  inline threshold with baseline-isolated incremental diffs, in-process Antigravity
  cursor settings, layout-jitter mouse click workarounds, and cross-PC installation).
  Use when my-chrome fails to connect to Chrome, needs token setup, or when
  troubleshooting Playwright MCP tools.
---

# My Chrome v2.0.2 (Playwright MCP Bridge) 运维与排障指南

本技能用于初始化、维护和排查 `my-chrome` `v2.0.2` 插件（通过 Chrome 里的 **Playwright MCP Bridge** 扩展 `mmlmfjhmonkocbjadbfplnigmagldckm` 操控用户真实 Chrome）。

## 1. `v2.0.2` 组件架构速查

- **底层共享运行时**：优先复用 `%LOCALAPPDATA%\hermes-mcp\playwright`（与 Hermes Agent 共用同一份 `@playwright/mcp@0.0.86` 和 DPAPI 加密的 `token.dpapi`，仅当前 Windows 账户可解密；无 Hermes 的机器自动回退至 `%LOCALAPPDATA%\agy-mcp\playwright`）。
- **单进程内存多路复用（1 个 `node.exe`，0 常驻 `powershell.exe` / 子 worker）**：
  - `install.ps1` 将本机 `node.exe` 直连写入安装后的 `mcp_config.json`，避免常驻 `powershell.exe` 包装进程。
  - `scripts/cursor-proxy.mjs` 在单一 `node.exe` 进程内通过 `@playwright/mcp` 的 `createConnection` + `InProcessTransport`，按蓝色的 `✦ <短名>` 分桶维护多个内存会话（闲置 30 分钟自动释放）。
  - 启动时通过一次性短进程（约 80 ms 即退出）解密 `token.dpapi`，并在检测到 `token.dpapi` 的 `mtime` 变化时自动热重读。
  - `scripts/resume-session-preload.cjs` 在进程内为扩展 `connect.html` 注入 `resumeSession=true`：重连时原地接管变灰的同名 `✦ <短名>` 旧组并恢复为蓝色，不再堆叠重复灰组。
- **跨会话精确票据路由（`routing.json` + `routing.lock`）与空白占位页生命周期**：
  - `scripts/readonly_hook.py` 在 `PreToolUse` 阶段通过文件锁 `%TEMP%\agy-my-chrome-state\routing.lock` 向 `routing.json` 写入 `(tool, argsHash)` FIFO 票据（及「课程号 > 具体项目目录名 > 会话标题核心词」兜底短名）；`cursor-proxy.mjs` 按精确票据消费绑定会话，即使多对话并发卡在用户审批弹窗数分钟也绝不串组。
  - 标签组内空白 `about:blank` 占位页会被持续接管清理：单空白页下首次 `browser_tabs(action="new", url=...)` 自动改写复用；无论何时组内存在真实标签页（含掉线重连后 `ensureTab()` 生成的残留空白页），未标题化的 `about:blank` 占位页都会被自动关闭（保留带标题页如 `Second Active Tab`）。
  - **扩展掉勾自愈（`resync`）与隐藏标签自动激活**：官方商店扩展 `0.7.0` 在 `Cancel`、`F12` 或多页提交跳转/打印预览时偶发单标签掉勾（`✓` 消失）或全组退化为 `about:blank`。`v2.0.2` 在代理侧内置带冷却（默认 `15s`）的自动重绑与显式免弹窗 **`browser_tabs({ action: "resync" })`**：断开旧会话清空僵尸记录后经 `resumeSession=true` 原地重领养同名组、清理多余空白页，并按「精确 URL > 同源父路径 > 同源」切回目标页；在执行点击/填表/截图等依赖 rAF 的工具前，若目标页处于 `document.hidden`，自动在同窗口切签激活以防 5s 超时。
- **`browser_batch` + 进程内零等待光标 + 无损 ARIA 结构压实/基线隔离 Diff**：
  - **`browser_batch`（多步表单与多文件批量下载）**：单回合串行执行最多 20 步动作（连续填写控件、**同页批量点击多个课件/附件下载链接**等），中间步 `0ms` settle 且免中间快照；遇到首个报错或 JS 模态弹窗（`Modal state`）立即停在 `failed_index` 并返回末尾快照。
  - **进程内光标驱动（`scripts/init-page-cursor.cjs`）**：直接在 Playwright `Page` / `Locator` 对象上驱动 Closed Shadow DOM 蓝色 **`Antigravity`** 滑动指针与点击波纹（单步 `<=180ms`、批处理 `<=80ms`、后台隐藏页 `0ms`，截图时自动隐藏），不经过额外 `browser_evaluate` MCP 往返，不吞下载与控制台事件。
  - **无损 ARIA 结构压实与基线隔离增量 Diff（`scripts/snapshot-slim.mjs`）**：
    - `compactAriaYamlLines` 默认无损压实 ARIA YAML：展开无标签空 `generic`/`rowgroup` 透传容器与单交互子项 `listitem` 包装壳、去重父控件无障碍名称已包含的冗余子节点回显、剥离 `[cursor=pointer]` / `- /url: "#"` / 独立 PUA 图标噪点，并将同源 `- /url:` 缩短为根相对路径，使典型 11–15 KB LMS/应用页面压入 Antigravity `10,240` 字节 `call_mcp_tool` 内联阈值以内（配合超长重复兄弟/`<option>` 折叠与 30 KB 硬上限，保留全部 `ref`、`[box=...]` 与未覆盖文本）。
    - `SnapshotDiffTracker` 隔离局部查询（`target` / `depth`）与模式（`full` vs `interactive`，按 `${url}::${mode}` 分桶）：调用局部 `browser_snapshot({ target, boxes: true })` 查坐标或 `interactive: true` 提取控件时绝不覆盖全页基线，后续同 URL 操作在 >=70% 行未变时仍稳定返回增量 Diff（`full: true` 可强制全量）。
- **只读免弹窗钩子**：`hooks.json` -> `scripts/readonly_hook.py` 对 `browser_set_group`、无 `filename` 落盘的只读观察工具（`browser_snapshot`、`browser_find`、`browser_take_screenshot`、`browser_console_messages`、`browser_network_requests`、`browser_network_request`）及 `browser_tabs(action="list"|"resync")` 自动附加当次 `permissionOverrides`，同时完整保留用户在 `config.json` 中显式设置的 `Ask` / `Deny`。
- **LevelDB 56-bit Sequence 感知的 `save-token.ps1` 与 Z3 形式化验证**：同时解析 Chrome Extension Local Settings 中 LevelDB `.log` WriteBatch 与前缀压缩 `.ldb` SSTable `InternalKey` 的 56-bit 序列号及删除墓碑（Deletion Tombstone），确保扩展轮换 Token 后永远提取序列号最新的有效记录；核心压实保真、基线隔离、UTF-8 截断、票据路由、序号解析与掉勾重绑生命周期不变量由 `tests/verify_z3_invariants.py` 提供 Z3 形式化证明（`12` 项校验：`6x SAT` + `6x UNSAT`）。

## 2. 首次授权或轮换扩展 Token（`token.dpapi`）

当 `browser_tabs` / `browser_navigate` 报未授权、连接超时或轮换过扩展 Token 时：

1. 确认用户的真实 Chrome 已安装 **Playwright Extension**（`mmlmfjhmonkocbjadbfplnigmagldckm`）。
2. 请用户在 Chrome 中点开一次扩展管理页 `chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/manage.html`。
3. 无需关闭 Chrome，直接运行插件自带的 Token 提取脚本（基于 LevelDB 56-bit 序列号提取最新记录，绝不打印明文 Token）：
   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$HOME\.gemini\config\plugins\my-chrome\scripts\save-token.ps1"
   ```
   看到 `saved (profile=..., length=43, target=...)` 即成功（`v2.0.2` 单进程服务检测到 `token.dpapi` 更新会自动热重读；若首次启动失败也可执行下方热刷新）。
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

### A. `browser_click` 在 Moodle / LearnUs / SAP 等动态页面卡住超时（及多文件批量下载）
- 调用局部 `browser_snapshot({ target: "<ref>", boxes: true })`（或全页 `boxes: true`）按需获取目标元素的 `[box=x,y,width,height]`（局部 `target` 查询不会覆盖全页增量 Diff 基线），取中心坐标 `(x + width/2, y + height/2)` 改调 `browser_mouse_click_xy` 执行真实鼠标坐标点击。
- 同页需要下载多个课件或附件时，拿齐各链接 `target`（或中心坐标）后直接合并进单次 `browser_batch` 批量点击触发下载，随后在本机下载目录核对落地文件。

### B. 环境变量参考（在安装后插件 `mcp_config.json` 的 `env` 中配置并调用 `RefreshMcpServers`）
- `AGY_CURSOR`：设为 `"0"` 可关闭页面内的蓝色 `Antigravity` 滑动光标（默认 `"1"`）。
- `AGY_CURSOR_MS`：单步操作光标滑动时长上限（毫秒，默认 `180`，上限 `1000`）。
- `AGY_CURSOR_BATCH_MS`：`browser_batch` 批处理单步光标滑动时长上限（毫秒，默认 `80`，上限 `400`）。
- `AGY_SETTLE_MS`：单步操作后的默认 DOM 稳定等待时长（毫秒，默认 `80`；`browser_batch` 中间步固定 `0ms`）。
- `AGY_GROUP_PREFIX`：受控 Chrome 标签组标题前缀（默认 `"✦ "`）。
- `AGY_WORKER_IDLE_MS`：单标签组内存会话闲置自动回收时长（毫秒，默认 `1800000`，即 30 分钟）。
- `AGY_RESYNC_COOLDOWN_MS`：扩展掉勾自动重绑冷却时长（毫秒，默认 `15000`）。
- `AGY_AUTO_ACTIVATE_TAB`：设为 `"0"` 可关闭点击/填表/截图前对后台隐藏标签页的自动同窗切签激活（默认 `"1"`）。

### C. 某个标签在蓝色组里但 Playwright 绿勾 `✓` 消失
1. 先调用免弹窗的 `browser_tabs({ action: "resync" })`（若满足条件代理会自动触发），会自动清理僵尸记录并切回目标页。
2. 操作时**不要点击** Chrome 顶部 `"Playwright Extension" started debugging this browser` 横幅的 **`Cancel`**，也不要在该标签打开 `F12`（会触发 `replaced_with_devtools` 导致官方扩展 `0.7.0` 断勾不自愈）。
3. 若重绑后仍只看到 `about:blank`（例如存在同名重复灰组），将该标签**拖出蓝色组再拖回一次**即可立即挂回 `✓`。

### D. 多机 Windows 环境安装与更新
- 在多台 Windows 设备环境（multi-PC Windows environments）的 `agy-my-chrome` 仓库根目录（或云盘同步目录）执行：
  ```powershell
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\install.ps1"
  ```
