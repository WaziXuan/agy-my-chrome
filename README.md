# Antigravity `my-chrome` v2.0.0 (Single-Process Multiplexer + `browser_batch` + 30 KB Slim/Diff Snapshots)

将真实 Chrome 扩展自动化方案（Playwright MCP Bridge）与 Gruper 短标签组命名规范整合为 Google Antigravity 高性能原生插件，支持在多台 Windows 设备间一键同步安装。

## `v2.0.0` 核心特性

- **单 `node.exe` 内存多路复用架构**：
  - `install.ps1` 将本机 `node.exe` 直连写入安装后的 `mcp_config.json`，由单一 `cursor-proxy.mjs` 进程通过 `@playwright/mcp` 的 `createConnection` + `InProcessTransport` 在内存里维护所有 `✦ <短名>` 标签组会话（0 常驻 `powershell.exe`，0 子 `node.exe` worker，闲置 30 分钟自动回收）。
- **跨会话精确票据路由 + `✦ <短名>` 蓝色标签组管理**：
  - 免弹窗的 `browser_set_group({ name })` 按 Gruper 规范命名（课程代码如 `COMP3278` / `ECO1104`，或 1 词项目/事务名如 `Visa` / `API` / `HKPC`），钩子侧按「课程号 > 具体项目目录名 > 会话标题核心词」自动兜底。
  - `PreToolUse` 在 `%TEMP%\agy-my-chrome-state\routing.json`（配 `routing.lock`）记录 `(tool, argsHash)` FIFO 票据，多对话并发等待用户审批时绝不串组；支持 `resumeSession=true` 原地接管变灰同名旧组，并完整复用或自动清理初始 `about:blank` 占位页。
- **`browser_batch` 单回合多步批处理**：
  - 单次调用最多顺序执行 20 步操作（`browser_click`、`browser_type`、`browser_fill_form`、`browser_select_option` 等），中间步 `0ms` settle 且零中间快照，遇首个错误或模态弹窗自动停在 `failed_index` 并返回末尾快照，大幅减少大型表单交互回合数。
- **30 KB 快照瘦身、按需坐标与同页增量 Diff**：
  - `snapshot-slim.mjs` 默认关闭全局 `[box=...]`（`boxes: true` 按需开启）、折叠重复兄弟节点与长 `<option>` 列表、支持 `interactive: true` 仅提取交互控件与地标、同页 >=70% 未变自动输出增量 Diff，并强制 30 KB 上限，彻底消除 Antigravity `46,080` 字节截断引发的额外 `read_file` 回合。
- **进程内零等待蓝色 `Antigravity` 光标**：
  - `init-page-cursor.cjs` 直接在 Playwright `Page`/`Locator` 上驱动 Closed Shadow DOM 光标与点击波纹（单步 `<=180ms` / 批处理 `<=80ms` / 后台隐藏页 `0ms`，截图自动隐藏，`AGY_CURSOR=0` 可关闭），无额外 MCP 往返，不吞下载与控制台事件。
- **LevelDB 56-bit 序号感知 Token 提取 + 只读免弹窗**：
  - 优先与 Hermes 共享 `%LOCALAPPDATA%\hermes-mcp\playwright\token.dpapi`（`mtime` 变化自动热重读）；`save-token.ps1` 同时解析 LevelDB `.log` WriteBatch 与前缀压缩 `.ldb` SSTable `InternalKey` 的 56-bit 序列号与删除墓碑，轮换 Token 后始终提取最新记录。
  - `hooks.json` + `readonly_hook.py` 自动放行只读观察工具与 `browser_set_group`，同时保留用户显式配置的 `Ask` / `Deny`。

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
