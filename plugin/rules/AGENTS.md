# 真实 Chrome 浏览器自动化约定（`my-chrome` Playwright 插件）

启用本插件期间，`my-chrome`（插件命名空间下为 `my-chrome_my-chrome`）MCP 服务通过 **Playwright MCP Bridge** 扩展直接连接用户正在使用的真实 Chrome 窗口，复用现有登录态，无需开启远程调试确认弹窗，也无需关闭 Chrome。

## 1. 浏览器路由优先级（覆盖默认内置 `browser` 子代理）

- **默认走用户的真实 Chrome（`my-chrome` MCP）**：凡是常规网页浏览、Web 应用交互、涉及用户已登录账号的站点（如 Moodle / LearnUs、HKU Portal、GitHub、Gmail、Google、各类后台/网盘/商城），或用户提到 `Chrome`、`我的浏览器`、`在浏览器里`、`my-chrome`、`usemychrome`，一律调用本插件的 `browser_*` MCP 工具，**不要**委托给无登录态的内置 `browser` 子代理。
- **内置 `browser` 子代理仅限两类例外**：
  1. 本地开发服务器（`localhost` / `127.0.0.1`）的前端 UI 预览与自测，且无需任何外部账号登录态；
  2. 用户明确要求在隔离/内置无状态浏览器中打开。
- **严禁静默回退**：若 `my-chrome` 连接失败或超时（例如 Chrome 未启动、扩展尚未生成 `token.dpapi` 或等待确认），直接如实告知原因，并按 `my-chrome` skill 排查处理；**绝不能**在需要用户账号登录态的任务中静默改用未登录的内置浏览器。

## 2. 「✦ <短名>」蓝色标签组命名与生命周期管理（Gruper 短名规范）

本服务按具体任务主题将受控标签页分桶归入蓝色的 **`✦ <短名>`** Chrome 标签组（同短名自动合并并自动接管变灰的旧同名组，不同短名并行隔离，与用户自己的标签页及 Hermes 互不干扰）。

- **首次用浏览器前先调用 `browser_set_group`（免弹窗）设定 `<短名>`**：
  - 传入不带前缀的最短可识别名称（服务会自动格式化为 `✦ <短名>`）：
  - **课程作业/学习**：直接使用课程代码（如 `COMP3278`、`ECO1104`、`COMP2501`），服务同一门课的 Moodle/LearnUs、笔记、仓库、参考百科归入同一课程组，不同课程分开。
  - **项目与具体事务**：使用最短的 **1 个词、项目名或常见缩写**（如 `API`、`Gruper`、`Visa`、`Sluice`、`HKPC`、`Playwright`、`Dev`）；仅在需要区分歧义时才加第 2 个词，省略一切冗余词和整句页面标题。
  - **禁滥用网站名与泛词**：不要用 `GitHub`、`Moodle`、`ChatGPT` 当组名（除非该服务本身就是研究对象）；仅在确属 AI 模型/接口/Agent 工具主题时才用 `AI`，不当作杂项兜底。
  - 若同一对话中途切换到另一门课或完全不同的新任务，再次调用 `browser_set_group` 切换即可。
- **标签页新建与收尾原则**：
  - 开始任务时先设好 `browser_set_group`，再用 `browser_tabs`（`action: "list"`）查看该组现有标签页，或用 `browser_tabs`（`action: "new"`, `url: "..."`）打开页面（组内初始空白 `about:blank` 占位页会被自动复用或清理，无需手动关闭）；**绝不改动或关闭用户自己原本打开的标签页**。
  - **任务结束时自动关闭**：任务途中仅用作跳转、搜索中转或临时核对的中间过渡标签页；
  - **任务结束时必须保留**：带有有效登录态的工作页，以及判断用户接下来会继续查看、阅读或接着操作的最终目标页面。

## 3. 页面读取、批量执行、真实鼠标点击与抖动回退

- **快照精简与按需坐标**：
  - 默认调用 `browser_snapshot` 获取元素 `target`（`v2.0.1` 默认开启无损 ARIA 结构压实并关闭全量 `[box=...]`、自动折叠重复兄弟节点与长下拉项、限制单次响应 <= 30 KB 并在同页操作后返回基线隔离的增量 Diff，常规页面稳定压入 10 KB 内联阈值）；仅在版面布局、图表或视觉样式本身重要时才调用 `browser_take_screenshot`（截图时蓝色 `Antigravity` 光标会自动隐藏）。
  - 面对大型表单或复杂企业后台（如 SAP SuccessFactors、Workday、Moodle），优先调用 `browser_snapshot({ interactive: true })` 仅提取交互控件与结构地标。
  - **仅在需要 `browser_mouse_click_xy` 坐标点击回退时**，才传 `browser_snapshot({ boxes: true })` 按需获取 `[box=x,y,width,height]`。
- **多步连贯操作优先合并为 `browser_batch`（单回合完成）**：
  - 当页面快照中已拿到多个已知控件引用（如连续填写多项输入框/单选框/下拉框、**同页连续点击多个课件/附件下载链接**、勾选协议、切换标签或分步展开菜单）时，**优先合并进单次 `browser_batch({ actions: [...] })`**（最多 20 步，中间步 `0ms` settle 且免中间快照，遇首个报错或弹窗自动停在 `failed_index` 并返回末尾快照），避免「一回合只点一个按钮/下单个文件/填一格」的慢速循环。
  - 常规多字段文本填写也可配合 `browser_fill_form` 放入 `browser_batch`；仅当声明式步骤无法处理极复杂的自定义前端组件时，才回退使用需审批的 `browser_run_code_unsafe`。
- **真实鼠标点击与抖动回退**：
  - 点击按钮、展开菜单与触发文件下载时，必须走真实鼠标点击事件，**不要**编写脚本直接抓取或绕过页面鼠标事件链：
    1. 常规情况调用 `browser_click`（传入快照中的 `target`）；
    2. 若遇到 Moodle / LearnUs / SAP 等存在持续动画或布局抖动的页面，导致 `browser_click` 卡在可见性/稳定性检查超时，调用 `browser_snapshot({ boxes: true })` 取目标 `[box=x,y,width,height]` 的中心点 `(x + width/2, y + height/2)`，改用 **`browser_mouse_click_xy`** 执行真实鼠标坐标点击。
- **下载落地检查**：Windows 主机上的浏览器下载可能由下载管理器接管并直接落入用户的下载目录（如 `%USERPROFILE%\Downloads` 或自定义下载管理器目录），不一定触发浏览器的下载完成回调；真实点击下载链接后，直接核对下载目录中的新文件与哈希。

## 4. 提交确认边界

- 准备阶段的填写表单、选择控件、上传附件、准备草稿属于可连贯完成的准备工作，可用 `browser_batch` 一气呵成；但**严禁将不可逆的最终提交（Submit / Apply）、删除已有记录、对外发送邮件/消息或支付下单混入准备阶段的 `browser_batch`**。若无当前对话中的明确提交授权，必须在填妥备齐后停下请用户做一次确认。
