# My Chrome (`my-chrome` v2.0.1) — Antigravity Plugin

通过 Chrome 扩展 **Playwright MCP Bridge**（`--extension`）让 Google Antigravity 以**单 `node.exe` 进程内存多路复用**方式直接在你的真实 Chrome 中高效工作：

- **单进程内存多路复用 + 精确票据「✦ <短名>」分桶**：仅运行 1 个 `node.exe`（0 常驻 `powershell.exe` / 子 worker），通过 `(tool, argsHash)` FIFO 票据队列将多对话精确路由到各自的蓝色 `✦ <短名>` 标签组（如 `✦ COMP3278`、`✦ Visa`、`✦ HKPC`），支持 `resumeSession=true` 原地接管变灰旧组并自动复用/清理初始 `about:blank` 占位页。
- **`browser_batch` 单回合多步与批量下载流水线**：单次调用最多串行执行 20 步操作（复杂表单连续填写、**同页多课件/附件批量点击下载**等，中间步 `0ms` settle、免中间快照，遇错或弹窗即停在 `failed_index` 并返回末尾快照），告别「一回合点一下/下单个文件」的慢速循环。
- **无损 ARIA 结构压实（`<10 KB` 内联）与基线隔离增量 Diff**：`compactAriaYamlLines` 无损剥离空 `generic`/`rowgroup` 与单交互子项 `listitem` 外壳、去重父标签冗余回显、剔除 `[cursor=pointer]`/PUA 图标噪点并缩短同源 `/url:` 路径，使常规 11–15 KB 页面稳定落入 Antigravity `10,240` 字节 `call_mcp_tool` 内联阈值（硬上限 30 KB）；`SnapshotDiffTracker` 隔离局部查询（`target`/`depth`）与模式（`full` vs `interactive`）基线，确保局部 `boxes: true` 查坐标绝不破坏后续同 URL 增量 Diff。
- **保留登录态 + 进程内零等待蓝色 `Antigravity` 光标**：直接在 Playwright `Page`/`Locator` 上驱动 Closed Shadow DOM 光标（单步 `<=180ms` / 批处理 `<=80ms` / 后台页 `0ms`，截图自动隐藏），不吞下载与控制台事件。
- **Hermes 共享 Token（LevelDB 56-bit 序号解析）、只读免弹窗与 Z3 形式化验证**：共享 `%LOCALAPPDATA%\hermes-mcp\playwright\token.dpapi`（支持 `mtime` 热重读与扩展 Token 轮换最新序号提取），`PreToolUse` 钩子自动放行只读工具与 `browser_set_group` 并尊重显式 `Ask` / `Deny`，核心压实/Diff/路由不变量经 `tests/verify_z3_invariants.py` Z3 形式化验证。
