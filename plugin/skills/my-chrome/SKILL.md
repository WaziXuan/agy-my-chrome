---
name: my-chrome
description: >-
  Manage, initialize, and troubleshoot the my-chrome Playwright MCP Bridge
  integration in Antigravity (token.dpapi setup/rotation, per-topic "✦ <ShortName>"
  blue tab-group routing & orphan resumption, visible Antigravity cursor settings,
  Moodle/LearnUs layout-jitter mouse click workarounds, and cross-PC installation).
  Use when my-chrome fails to connect to Chrome, needs token setup, or when
  troubleshooting Playwright MCP browser tools.
---

# My Chrome (Playwright MCP Bridge) 运维与排障指南

本技能用于初始化、维护和排查 `my-chrome` 插件（通过 Chrome 里的 **Playwright MCP Bridge** 扩展 `mmlmfjhmonkocbjadbfplnigmagldckm` 操控用户真实 Chrome）。

## 1. 组件架构速查

- **底层共享运行时**：优先复用 `%LOCALAPPDATA%\hermes-mcp\playwright`（与 Hermes Agent 共用同一份 `@playwright/mcp@0.0.86` 和 DPAPI 加密的 `token.dpapi`，仅当前 Windows 账户可解密；无 Hermes 的机器回退至 `%LOCALAPPDATA%\agy-mcp\playwright`）。
- **多会话「✦ <短名>」分桶路由与灰组自动接管**：
  - `scripts/cursor-proxy.mjs` 暴露免弹窗的 `browser_set_group({ name })` 工具，并结合 `scripts/readonly_hook.py` 写入 `%TEMP%\agy-my-chrome-state\routing.json` 的会话状态（含 `课程号 > 具体项目目录名 > 会话标题核心词` 兜底提取），按 `✦ <短名>`（统一蓝色 `blue`）分桶管理 `@playwright/mcp` 子进程（闲置 30 分钟自动回收）。
  - `scripts/resume-session-preload.cjs` 通过 `--require` 为扩展 `connect.html` 注入 `resumeSession=true`：重连时若 Chrome 中已有变灰的同名 `✦ <短名>` 旧组，直接原地接管恢复为蓝色并复用组内已有标签页，不再堆叠重复灰组。
  - 新建组的初始 `about:blank` 握手页会在首次 `browser_tabs(action="new", url=...)` 时自动复用，不留空白废标签。
- **页面光标代理**：在点击/悬停/输入/拖拽前通过 Closed Shadow DOM（`aria-hidden="true"`, `pointer-events: none`）绘制蓝色 **`Antigravity`** 滑动指针与点击波纹，截图时自动隐藏，后台标签页（`document.hidden`）自动跳过动画等待防止 `requestAnimationFrame` 冻结卡死。
- **只读免弹窗钩子**：`hooks.json` -> `scripts/readonly_hook.py` 对 `browser_set_group`、无 `filename` 落盘的只读观察工具（`browser_snapshot`、`browser_find`、`browser_take_screenshot`、`browser_console_messages`、`browser_network_requests`、`browser_network_request`）及 `browser_tabs(action="list")` 自动附加当次 `permissionOverrides`，同时完整保留用户在 `config.json` 中显式设置的 `Ask` / `Deny`。

## 2. 首次授权或轮换扩展 Token（`token.dpapi`）

当 `browser_tabs` / `browser_navigate` 报未授权、连接超时或旋转过扩展 Token 时：

1. 确认用户的真实 Chrome 已安装 **Playwright Extension**（`mmlmfjhmonkocbjadbfplnigmagldckm`）。
2. 请用户在 Chrome 中点开一次扩展管理页 `chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/manage.html`。
3. 无需关闭 Chrome，直接运行插件自带的 Token 提取脚本（兼容 LevelDB `.log` 与前缀压缩 `.ldb`，绝不打印明文 Token）：
   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$HOME\.gemini\config\plugins\my-chrome\scripts\save-token.ps1"
   ```
   看到 `saved (profile=..., length=43, target=...)` 即成功。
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

## 3. 常见问题处理

### A. `browser_click` 在 Moodle / LearnUs 等动态页面卡住超时
- 先调用 `browser_snapshot` 读取目标元素的 `[box=x,y,width,height]`，取中心坐标 `(x + width/2, y + height/2)` 改调 `browser_mouse_click_xy` 执行真实鼠标坐标点击。

### B. 临时关闭蓝色 `Antigravity` 光标动画
- 在插件 `mcp_config.json` 的 `my-chrome` 条目中添加 `"env": { "AGY_CURSOR": "0" }` 并调用 `RefreshMcpServers` 热刷新。

### C. 多机 Windows 环境安装与更新
- 在多台 Windows 设备环境的 `agy-my-chrome` 仓库根目录（或云盘同步目录）执行：
  ```powershell
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\install.ps1"
  ```
