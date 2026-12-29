# My Chrome (`my-chrome`) — Antigravity Plugin

通过 Chrome 扩展 **Playwright MCP Bridge**（`--extension`）让 Google Antigravity 直接在你的真实 Chrome 中工作：

- **「✦ <短名>」蓝色标签组分桶 + 灰组自动接管**：吸收 Gruper 短名规范（课程号如 `✦ COMP3278` / `✦ ECO1104`，或 1 词主题如 `✦ Visa` / `✦ API` / `✦ Sluice`）；不同主题并行隔离，同主题合并复用，重连时自动 `resumeSession=true` 原地接管变灰旧组，且首次打开网页自动复用初始 `about:blank` 占位页。
- **保留全部登录态 + 页面内蓝色 `Antigravity` 光标**：无需开启远程调试弹窗或关闭 Chrome；点击/悬停/输入前显示 Closed Shadow DOM 蓝色 `Antigravity` 光标与点击波纹，截图自动隐藏。
- **与 Hermes 共享底层 Token 与运行时**：优先共享 `%LOCALAPPDATA%\hermes-mcp\playwright\token.dpapi` 与 `@playwright/mcp@0.0.86`，一次保存两边通用。
- **只读与设组工具免弹窗**：内置 `PreToolUse` 钩子自动放行 `browser_set_group`、快照、截图、控制台/网络日志及列标签页，同时尊重你在设置中显式配置的 `Ask` / `Deny`。
