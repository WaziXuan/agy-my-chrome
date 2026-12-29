# My Chrome (`my-chrome` v2.0.1) — Google Antigravity Plugin

通过 **Playwright MCP Bridge** 扩展让 Google Antigravity 以**单 `node.exe` 进程内存多路复用**方式直连你正在使用的真实 Chrome（复用现有登录态，无需重启 Chrome 或开启远程调试端口）。

> **Summary**: Single-process live-Chrome MCP plugin for Google Antigravity (`1` `node.exe`, `0` resident `powershell.exe`), featuring blue **`✦ <ShortName>`** tab-group multiplexing with FIFO ticket routing, `< 1 s` `browser_batch` pipelines, `< 10 KB` lossless ARIA YAML compaction & `~412 B` baseline-isolated incremental diffs, an in-process strict-CSP Closed Shadow DOM `Antigravity` cursor, LevelDB 56-bit sequence DPAPI token extraction, and Z3-verified invariants.

## 核心能力 (`v2.0.1`)

- **单进程内存多路复用 + `✦ <ShortName>` 蓝色标签组分桶**：
  仅运行 `1` 个 `node.exe` 进程（通过 `@playwright/mcp` `createConnection` + `InProcessTransport`），配合 `PreToolUse` `(tool, argsHash)` FIFO 票据队列将并发对话精确路由到各自的蓝色 `✦ <ShortName>` 标签组（如 `✦ COMP3278`、`✦ Visa`、`✦ API`）；支持 `resumeSession=true` 原地唤醒变灰旧组，并自动改写复用或清理初始 `about:blank` 占位页（闲置 30 分钟自动释放内存会话）。
- **`browser_batch` 单回合多步与批量下载（`< 1 s` 完成 5 步表单）**：
  单次调用最多顺序执行 20 步交互（多字段填表、下拉选择、同页多课件/附件批量点击下载），中间步 `0 ms` settle 且零中间快照，遇首个错误或 JS 模态框立即停在 `failed_index` 并返回末尾快照。
- **无损 ARIA 结构压实（`< 10 KB` 内联）与基线隔离增量 Diff（`~412 B`）**：
  `compactAriaYamlLines` 无损剥离空 `generic`/`rowgroup` 容器与单交互子项 `listitem` 包装壳、去重父级无障碍名称冗余回显、剔除 `[cursor=pointer]` / `- /url: "#"` / 独立 PUA 图标噪点并缩短同源 `/url:` 路径，使常规 11–15 KB 页面稳定落入 Antigravity `10,240 B` 内联阈值（硬上限 `30 KB`，100% 保留 `ref`、`[box=...]` 与未覆盖文本）；`SnapshotDiffTracker` 按 `${url}::${mode}` 隔离并跳过局部 `target`/`depth` 查询覆写，确保局部 `boxes: true` 查坐标绝不破坏全页增量 Diff。
- **严格 CSP 进程内蓝色 `Antigravity` 光标**：
  直接在 Playwright `Page` / `Locator` 上驱动 Closed Shadow DOM 光标与点击波纹（单步 `<= 180 ms` / 批处理 `<= 80 ms` / 后台页 `0 ms`，兼容 `default-src 'none'`，截图自动隐藏，`AGY_CURSOR=0` 可关闭）。
- **DPAPI 加密 Token、只读免弹窗与 Z3 形式化验证**：
  `save-token.ps1` 基于 LevelDB 56-bit 序列号与删除墓碑从 `.log` / `.ldb` 提取最新扩展密钥并以当前 Windows 账户 DPAPI 加密保存为 `token.dpapi`（支持 `mtime` 热重读）；`readonly_hook.py` 仅对无落盘只读工具与 `browser_set_group` 附加当次 `permissionOverrides` 并严格保留用户 `Deny` / `Ask` 配置；核心不变量经 `tests/verify_z3_invariants.py` Z3 形式化证明。

## 常用环境变量 (`mcp_config.json` -> `env`)

| 变量 | 默认值 | 作用 |
| :--- | :--- | :--- |
| `AGY_CURSOR` | `"1"` | 设为 `"0"` 关闭页面内蓝色 `Antigravity` 光标 |
| `AGY_CURSOR_MS` / `AGY_CURSOR_BATCH_MS` | `"180"` / `"80"` | 单步 / `browser_batch` 批处理每步光标滑动时长上限（ms） |
| `AGY_SETTLE_MS` | `"80"` | 单步操作后 DOM 稳定等待时长（ms；批处理中间步固定 `0`） |
| `AGY_GROUP_PREFIX` | `"✦ "` | 受控 Chrome 蓝色标签组标题前缀 |
| `AGY_WORKER_IDLE_MS` | `"1800000"` | 单标签组内存会话闲置回收超时（ms，默认 30 分钟） |
