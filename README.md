# Antigravity `my-chrome` Plugin (Playwright MCP Bridge + `✦ <ShortName>` Tab Groups + Cursor Proxy)

将 Hermes Agent 的真实 Chrome 扩展自动化方案与 Gruper 短标签组命名规则整合为 Google Antigravity 原生插件，支持在多台 Windows 设备间一键同步安装。

## 核心特性

- **按任务主题的 `✦ <短名>` 蓝色标签组**：
  - 暴露免弹窗的 `browser_set_group({ name })`，由 AGY 模型按 Gruper 短名规范（课程代码如 `COMP3278` / `ECO1104`，或 1 词项目/事务名如 `Visa` / `API` / `Sluice`）直接命名，钩子侧按「课程号 > 具体项目目录名 > 会话标题核心词」自动兜底。
  - 多对话按 `✦ <短名>` 分桶：不同主题各自独立蓝色组并行，同主题自动合并；通过 `resume-session-preload.cjs` 注入 `resumeSession=true` 自动原地接管变灰的同名旧组，并在首次打开新网页时自动复用握手产生的空白 `about:blank` 占位页。
- **蓝色 `Antigravity` 滑动光标代理**：Closed Shadow DOM + `aria-hidden="true"` + Web Animations（兼容严格 CSP 与 Trusted Types），截图自动隐藏，后台标签页自动跳过动画等待防 `rAF` 冻结，`AGY_CURSOR=0` 可关闭。
- **与 Hermes 共享底层 Token 与运行时**：优先复用 `%LOCALAPPDATA%\hermes-mcp\playwright`（兼容 LevelDB `.log` 与前缀压缩 `.ldb` 在线提取 `token.dpapi`）。
- **只读工具免弹窗**：`hooks.json` + `readonly_hook.py` 动态放行只读观察工具与 `browser_set_group`，同时完整保留用户显式配置的 `Ask` / `Deny`。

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
