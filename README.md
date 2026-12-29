# Antigravity `my-chrome` v2.0.1 (Single-Process Multiplexer + `browser_batch` + Lossless ARIA Compaction & Diff Snapshots)

将真实 Chrome 扩展自动化方案（Playwright MCP Bridge）与 Gruper 短标签组命名规范整合为 Google Antigravity 高性能原生插件，支持在多台 Windows 设备间一键同步安装。

## `v2.0.1` 核心特性

- **单 `node.exe` 内存多路复用架构**：
  - `install.ps1` 将本机 `node.exe` 直连写入安装后的 `mcp_config.json`，由单一 `cursor-proxy.mjs` 进程通过 `@playwright/mcp` 的 `createConnection` + `InProcessTransport` 在内存里维护所有 `✦ <短名>` 标签组会话（0 常驻 `powershell.exe`，0 子 `node.exe` worker，闲置 30 分钟自动回收）。
- **跨会话精确票据路由 + `✦ <短名>` 蓝色标签组管理**：
  - 免弹窗的 `browser_set_group({ name })` 按 Gruper 规范命名（课程代码如 `COMP3278` / `ECO1104`，或 1 词项目/事务名如 `Visa` / `API` / `HKPC`），钩子侧按「课程号 > 具体项目目录名 > 会话标题核心词」自动兜底。
  - `PreToolUse` 在 `%TEMP%\agy-my-chrome-state\routing.json`（配 `routing.lock`）记录 `(tool, argsHash)` FIFO 票据，多对话并发等待用户审批时绝不串组；支持 `resumeSession=true` 原地接管变灰同名旧组，并完整复用或自动清理初始 `about:blank` 占位页。
- **`browser_batch` 单回合多步与多文件下载批处理**：
  - 单次调用最多顺序执行 20 步操作（连续填表 `browser_click` / `browser_type` / `browser_fill_form` / `browser_select_option`，以及**同页多课件/附件批量点击下载**），中间步 `0ms` settle 且零中间快照，遇首个错误或模态弹窗自动停在 `failed_index` 并返回末尾快照，大幅减少大型表单与批量下载回合数。
- **无损 ARIA 结构压实（`<10 KB` 内联）、按需坐标与基线隔离增量 Diff**：
  - `snapshot-slim.mjs` 内置 `compactAriaYamlLines` 无损结构压实：剥离空 `generic`/`rowgroup` 透传容器与单交互子项 `listitem` 包装壳、去重父级无障碍名称已包含的冗余子节点回显、剔除 `[cursor=pointer]` / `- /url: "#"` / 独立 PUA 图标字体噪点，并将同源 `/url:` 缩短为根相对路径，使常规 11–15 KB 页面稳定压入 Antigravity `10,240` 字节 `call_mcp_tool` 内联阈值以内（同时保留全部 `ref`、`[box=...]` 与未覆盖文本，配合重复兄弟/`<option>` 折叠与 30 KB 硬上限）。
  - `SnapshotDiffTracker` 对局部查询（`target` / `depth`）与模式（`full` vs `interactive`）实施基线隔离：调用局部 `browser_snapshot({ target, boxes: true })` 按需查坐标或 `interactive: true` 筛选时，绝不覆盖全页基线，后续同 URL 操作依然正常输出增量 Diff（>=70% 未变自动触发）。
- **进程内零等待蓝色 `Antigravity` 光标**：
  - `init-page-cursor.cjs` 直接在 Playwright `Page`/`Locator` 上驱动 Closed Shadow DOM 光标与点击波纹（单步 `<=180ms` / 批处理 `<=80ms` / 后台隐藏页 `0ms`，截图自动隐藏，`AGY_CURSOR=0` 可关闭），无额外 MCP 往返，不吞下载与控制台事件。
- **LevelDB 56-bit 序号感知 Token 提取、只读免弹窗与 Z3 形式化验证**：
  - 优先与 Hermes 共享 `%LOCALAPPDATA%\hermes-mcp\playwright\token.dpapi`（`mtime` 变化自动热重读）；`save-token.ps1` 同时解析 LevelDB `.log` WriteBatch 与前缀压缩 `.ldb` SSTable `InternalKey` 的 56-bit 序列号与删除墓碑，轮换 Token 后始终提取最新记录。
  - `hooks.json` + `readonly_hook.py` 自动放行只读观察工具与 `browser_set_group`，同时保留用户显式配置的 `Ask` / `Deny`。
  - 核心状态机与数据不变量（无损 ARIA 压实、增量 Diff 基线隔离、UTF-8 截断边界、FIFO 票据路由与 LevelDB 序号序关系）均通过 Z3 形式化证明（`tests/verify_z3_invariants.py`）与端到端回归测试验证。

## 在任意机器上安装 / 更新

```powershell
git clone https://github.com/WaziXuan/agy-my-chrome.git
cd agy-my-chrome
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\install.ps1"
```

若该机器首次配置且 `save-token.ps1` 提示 `NOT FOUND`：
1. 在 Chrome 安装 **Playwright Extension**（`mmlmfjhmonkocbjadbfplnigmagldckm`）；
2. 在 Chrome 点开一次 `chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/manage.html`；
3. 重新运行 `.\install.ps1`（无需关闭 Chrome）。
