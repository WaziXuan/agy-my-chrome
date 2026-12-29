# My Chrome (`my-chrome` v2.0.0) — Antigravity Plugin

通过 Chrome 扩展 **Playwright MCP Bridge**（`--extension`）让 Google Antigravity 以**单 `node.exe` 进程内存多路复用**方式直接在你的真实 Chrome 中高效工作：

- **单进程内存多路复用 + 精确票据「✦ <短名>」分桶**：仅运行 1 个 `node.exe`（0 常驻 `powershell.exe` / 子 worker），通过 `(tool, argsHash)` FIFO 票据队列将多对话精确路由到各自的蓝色 `✦ <短名>` 标签组（如 `✦ COMP3278`、`✦ Visa`、`✦ HKPC`），支持 `resumeSession=true` 原地接管变灰旧组并自动复用/清理初始 `about:blank` 占位页。
- **`browser_batch` 单回合多步流水线**：单次调用最多串行执行 20 步操作（中间步 `0ms` settle、免中间快照，遇错或弹窗即停在 `failed_index` 并返回末尾快照），告别复杂表单「一回合点一下」的慢速循环。
- **30 KB 快照智能瘦身与同页增量 Diff**：默认折叠重复节点与长下拉项，支持 `interactive: true` 表单精简模式与 `boxes: true` 按需坐标，同页 >=70% 未变自动输出增量 Diff，严格控制在 30 KB 内杜绝 `>46 KB` 落盘截断回合。
- **保留登录态 + 进程内零等待蓝色 `Antigravity` 光标**：直接在 Playwright `Page`/`Locator` 上驱动 Closed Shadow DOM 光标（单步 `<=180ms` / 批处理 `<=80ms` / 后台页 `0ms`，截图自动隐藏），不吞下载与控制台事件。
- **Hermes 共享 Token（LevelDB 56-bit 序号解析）+ 只读免弹窗**：共享 `%LOCALAPPDATA%\hermes-mcp\playwright\token.dpapi`（支持 `mtime` 热重读与扩展 Token 轮换最新序号提取），`PreToolUse` 钩子自动放行只读工具与 `browser_set_group` 并尊重显式 `Ask` / `Deny`。
