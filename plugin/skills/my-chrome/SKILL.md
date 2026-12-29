---
name: my-chrome
description: >-
  Manage, initialize, and troubleshoot the my-chrome Playwright MCP Bridge
  integration in Antigravity (token.dpapi setup/rotation, Chrome extension
  connectivity, visible Antigravity cursor settings, Moodle/LearnUs layout-jitter
  mouse click workarounds, and cross-PC installation). Use when my-chrome fails
  to connect to Chrome, needs first-time token setup, or when troubleshooting
  Playwright MCP browser tools.
---

# My Chrome (Playwright MCP Bridge) 运维与排障指南

本技能用于初始化、维护和排查 `my-chrome` 插件（通过 Chrome 里的 **Playwright MCP Bridge** 扩展 `mmlmfjhmonkocbjadbfplnigmagldckm` 操控用户真实 Chrome）。

## 1. 组件架构速查

- **底层共享运行时**：优先复用 `%LOCALAPPDATA%\hermes-mcp\playwright`（与 Hermes Agent 共用同一份 `@playwright/mcp@0.0.86` 和 DPAPI 加密的 `token.dpapi`，仅当前 Windows 账户可解密；若机器未安装 Hermes 则自动回退至 `%LOCALAPPDATA%\agy-mcp\playwright`）。
- **页面光标代理**：`scripts/cursor-proxy.mjs` 位于 Antigravity 与 `@playwright/mcp` 之间，在点击/悬停/输入/拖拽前通过 Closed Shadow DOM（`aria-hidden="true"`, `pointer-events: none`）绘制蓝色 **`Antigravity`** 滑动指针与点击波纹，截图时自动隐藏，后台标签页（`document.hidden`）自动跳过动画等待防止 `requestAnimationFrame` 冻结卡死。
- **只读免弹窗钩子**：`hooks.json` -> `scripts/readonly_hook.py` 对只读观察工具（无 `filename` 落盘的 `browser_snapshot`、`browser_find`、`browser_take_screenshot`、`browser_console_messages`、`browser_network_requests`、`browser_network_request` 以及 `browser_tabs(action="list")`）自动附加当次 `permissionOverrides`，同时完整保留用户在 `config.json` 中显式设置的 `Ask` / `Deny`。

## 2. 首次授权或轮换扩展 Token（`token.dpapi`）

当 `browser_tabs` / `browser_navigate` 报未授权、连接超时或旋转过扩展 Token 时：

1. 确认用户的真实 Chrome 已安装 **Playwright Extension (Playwright MCP Bridge)**：
   - 扩展 ID：`mmlmfjhmonkocbjadbfplnigmagldckm`
   - Chrome Web Store：`https://chromewebstore.google.com/detail/mmlmfjhmonkocbjadbfplnigmagldckm`
2. 请用户在 Chrome 中打开一次扩展管理页以使其写入本地 `auth-token`：
   `chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/manage.html`
3. 运行插件自带的 Token 提取脚本（只保存 DPAPI 密文，绝不打印明文 Token）：
   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$HOME\.gemini\config\plugins\my-chrome\scripts\save-token.ps1"
   ```
   看到输出 `saved (profile=..., length=..., target=...)` 即表示成功。
4. 让运行中的 Antigravity Language Server 热重载该 MCP 服务（无需重启整个桌面端）：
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
- **原因**：页面有持续布局重排，或 Chrome 窗口被完全遮挡/切到后台导致 `requestAnimationFrame` 被冻结，使 Playwright 的 actionability 稳定性检查一直等待。
- **处理**：
  1. 先调用 `browser_snapshot`（已默认开启 `--snapshot-boxes`，每个元素带 `[box=x,y,width,height]`）；
  2. 计算目标元素的中心坐标 `x = box.x + box.width / 2`、`y = box.y + box.height / 2`；
  3. 调用 `browser_mouse_click_xy` 执行真实鼠标坐标点击（既保留真实鼠标事件链，又绕开稳定性死等）。

### B. 临时关闭蓝色 `Antigravity` 光标动画
- 若某个极端页面不需要光标动画，可在插件 `mcp_config.json` 的 `my-chrome` 条目中添加 `"env": { "AGY_CURSOR": "0" }` 并调用上面的 `RefreshMcpServers` 热刷新。

### C. 多机 Windows 环境安装与更新
- 在多台 Windows 设备环境的插件仓库根目录（或同步目录）运行一次：
  ```powershell
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\install.ps1"
  ```
  脚本会自动部署到 `~/.gemini/config/plugins/my-chrome`、备份并清理旧版散装 `mcp_config.json` 中的重复 `my-chrome` 条目、校验 `@playwright/mcp` 运行时并尝试提取 `token.dpapi`。
