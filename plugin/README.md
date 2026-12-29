# My Chrome (`my-chrome`) — Antigravity Plugin

通过 Chrome 扩展 **Playwright MCP Bridge**（`--extension`）让 Google Antigravity 直接在你的真实 Chrome 中工作：

- **保留全部登录态**：无需开启 `chrome://inspect/#remote-debugging`，无需每次点允许，也无需重启/关闭 Chrome。
- **蓝色 `Antigravity` 标签组 + 页面光标**：所有受控标签页自动归入蓝色 `Antigravity` 标签组（可与 Hermes Agent 并发运行互不抢占）；点击/悬停/输入前显示 Closed Shadow DOM 蓝色 `Antigravity` 光标与点击波纹，截图自动隐藏。
- **与 Hermes 共享底层 Token 与运行时**：优先共享 `%LOCALAPPDATA%\hermes-mcp\playwright\token.dpapi` 与 `@playwright/mcp@0.0.86`，一次保存两边通用；无 Hermes 的机器自动回退至 `%LOCALAPPDATA%\agy-mcp\playwright`。
- **只读工具免弹窗**：内置 `PreToolUse` 钩子自动放行快照、截图、控制台/网络日志及列标签页，同时尊重你在设置中显式配置的 `Ask` / `Deny`。
