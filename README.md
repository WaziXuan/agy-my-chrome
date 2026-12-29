# Antigravity `my-chrome` Plugin (Playwright MCP Bridge + Cursor Proxy)

将 Hermes Agent 的真实 Chrome 扩展自动化方案（`@playwright/mcp --extension` + DPAPI 加密 Token + 页面内 Closed Shadow DOM 滑动光标 + 浏览器路由规则）完整打包为 Google Antigravity 原生插件，支持在多台 Windows 设备间一键同步安装。

## 目录结构

- `plugin/`：安装到 `~/.gemini/config/plugins/my-chrome/` 的完整插件包
  - `plugin.json`：插件清单
  - `mcp_config.json`：通过 `${PLUGIN_ROOT}/scripts/start-mcp.ps1` 启动 `my-chrome`
  - `hooks.json` + `scripts/readonly_hook.py`：只读浏览器观察工具当次免弹窗放行（保留用户显式 `Ask` / `Deny`）
  - `rules/AGENTS.md`：默认路由到真实 Chrome、蓝色 `Antigravity` 标签组收尾规则、真实鼠标点击与抖动回退约定
  - `skills/my-chrome/SKILL.md`：Token 初始化/轮换与常见问题排障手册
  - `scripts/cursor-proxy.mjs`：蓝色 `Antigravity` 滑动光标与点击波纹代理（截图自动隐藏、后台标签页跳过动画防 `rAF` 卡死、`AGY_CURSOR=0` 开关）
  - `scripts/save-token.ps1` / `ensure-runtime.ps1` / `start-mcp.ps1`：优先与 Hermes 共享 `%LOCALAPPDATA%\hermes-mcp\playwright`（无 Hermes 时回退 `%LOCALAPPDATA%\agy-mcp\playwright`）
- `install.ps1`：跨机幂等安装脚本（自动备份并清理旧版散装 `mcp_config.json` 中的重复 `my-chrome` 条目）
- `tests/`：只读权限钩子单元测试与光标代理端到端自动化测试

## 在任意机器上安装 / 更新

```powershell
git clone https://github.com/WaziXuan/agy-my-chrome.git
cd agy-my-chrome
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\install.ps1"
```

若该机器首次配置且 `save-token.ps1` 提示 `NOT FOUND`：
1. 在 Chrome 安装 **Playwright Extension**（`mmlmfjhmonkocbjadbfplnigmagldckm`）；
2. 在 Chrome 打开一次 `chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/manage.html`；
3. 重新运行 `.\install.ps1` 即可。
