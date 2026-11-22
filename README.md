# Agent Browser MCP

Agent Browser MCP 为支持第三方 MCP 工具的客户端提供本地浏览器自动化、CDP 调试和跨浏览器测试。服务通过标准 `stdio` 传输使用四个工具，支持 Windows、macOS 和 Linux 上的本地运行环境。

## 安装

需要 Node.js 22.18 或更高版本。首次安装 Chromium 会下载与项目版本匹配的浏览器。

从源码运行：

```sh
npm ci
npm run install:browsers
npm run doctor
```

从本项目构建的发布包安装：

```sh
npm install -g ./dist/agent-browser-mcp-3.0.0.tgz
agent-browser-mcp install
agent-browser-mcp doctor
```

Linux 如果还缺少浏览器系统依赖，可以使用 `agent-browser-mcp install --with-deps chromium`。按需额外安装 `firefox` 和 `webkit`。Chrome 和 Edge 使用系统已安装的对应浏览器。Windows 的 WebKit 测试需要 Python 3 来启动独立桌面，默认使用 PATH 中的 `python`。

## 接入 MCP 客户端

把启动命令设为 `agent-browser-mcp`。从源码接入时可直接指定 Node 和入口文件，适合 PATH 里缺少全局 npm 启动器的客户端。将下面的占位路径替换成仓库在运行机器上的绝对路径。

```json
{
  "mcpServers": {
    "agent_browser": {
      "command": "node",
      "args": ["/absolute/path/to/agent_browser/bin/agent-browser-mcp.mjs"]
    }
  }
}
```

- Claude Code 和 Cursor 可使用这类 `mcpServers` 配置。[Claude Code 手册](https://code.claude.com/docs/en/mcp) · [Cursor 手册](https://cursor.com/docs/mcp)
- VS Code 的 `mcp.json` 使用 `servers` 作为顶层键，可给该条目加上 `"type": "stdio"`。[VS Code 手册](https://code.visualstudio.com/docs/agent-customization/mcp-servers)
- Codex 的 `config.toml` 使用 `[mcp_servers.agent_browser]`，填入相同的 `command` 和 `args`。
- 其他客户端用标准 MCP `stdio` 方式配置本地命令。浏览器和产物路径都位于实际启动该命令的电脑。

## 浏览器配置

默认在第一次浏览器操作时启动无头 Chromium。每个 MCP 进程使用独立的临时用户目录和动态本地调试端口，正常退出时关闭浏览器并清理目录。`agent-browser-mcp doctor` 可以先检查依赖。

| 环境变量 | 用途 |
| --- | --- |
| `AGENT_BROWSER_CDP_URL` | 连接已启动的专用 Chrome，例如 `http://127.0.0.1:9223`。接受无凭据的本地回环地址。专用 Chrome 应使用独立的用户数据目录。 |
| `AGENT_BROWSER_EXECUTABLE` | 管理模式下使用指定 Chromium 系浏览器的绝对可执行路径。 |
| `AGENT_BROWSER_HEADLESS` | 设成 `false` 可以为管理模式明确启用带界面的浏览器。 |
| `AGENT_BROWSER_STAGING` | 管理模式的临时目录根位置，默认位于操作系统的临时目录内。 |
| `AGENT_BROWSER_OUTPUT` | 隔离会话的产物根目录。显式指定输出文件时使用调用参数里的绝对路径。 |
| `PLAYWRIGHT_BROWSERS_PATH` | 自定义 Playwright 浏览器缓存，安装和使用时设置同一个值。 |
| `AGENT_BROWSER_PYTHON` | Windows WebKit 独立桌面辅助程序使用的 Python 解释器。 |

连接外部 Chrome 时，只有显式附加到同一实例的客户端才会共享该实例的浏览器状态。CDP 可以控制连接的浏览器，跨浏览器的脚本入口以 MCP 当前用户身份运行可信本地代码。选择自己专用的浏览器配置目录，并用本地进程方式连接。[Chrome 调试配置说明](https://developer.chrome.com/blog/remote-debugging-port)

## 入口

| MCP 工具 | 用途 |
| --- | --- |
| `agent_browser_find` | 按操作、分组或会话查能力。需要参数时传 `includeSchemas: true`，分页读取。 |
| `agent_browser_action` | 在一个会话中执行一项操作。 |
| `agent_browser_workflow` | 在同一个后台 Chrome 标签中执行多步操作，可在点击后验证结果，支持分支、重复和 iframe。 |
| `agent_browser_cross_browser` | 用同一段可信 Playwright 脚本测试多个浏览器，每次从独立环境开始。 |

### 给后台页面点一个按钮

向 `agent_browser_action` 传入以下参数。

```json
{"operation":"tabs","arguments":{"action":"open","url":"https://example.org"}}
```

返回的 `tabId` 同时适用于页面交互、网络检查和 DevTools。先读取 `snapshot`，再使用该页实际存在的定位器。例如，测试页上有名为“保存”的按钮时，可以这样点击。

```json
{"operation":"click","tabId":"<上一步返回的 ID>","arguments":{"locator":{"role":"button","name":"保存"}}}
```

任务完成后，调用 `tabs`，传入同一个 `tabId` 和 `arguments: {"action":"close"}`。要在页面上临时关闭 JavaScript，可查询 `cdp` 的参数，在该标签内使用 `Emulation.setScriptExecutionDisabled`，验证后恢复。

### 调试整个专用 Chrome

`agent_browser_action` 的 `operation: "cdp", variant: "browser"` 连接当前 MCP 的专用 Chrome。可发送当前 Chrome 支持的任意 CDP 方法，包括浏览器级命令和已有标签的调试命令。

```json
{"operation":"cdp","variant":"browser","arguments":{"method":"Browser.getVersion"}}
```

- 用 `Target.getTargets` 查找目标。用 `Target.attachToTarget` 传入 `targetId` 和 `flatten: true`。将返回的 `sessionId` 传给后续标签级 CDP 命令。
- 用 `variant: "events"` 读取当前调试连接收到的事件。可按 `sessionId`、事件全名或 `Network.` 等域前缀筛选。把返回的 `nextCursor` 作为下一次的 `after`。缓冲上限为 1024 条或 4 MiB，若游标落后于已清理的事件，返回 `dropped: true`。
- 用 `variant: "disconnect"` 断开调试连接并清空事件，不会关闭浏览器。旧的 CDP `sessionId` 随连接失效。
- 日常页面自动化仍通过任务的 `tabId`，临时修改的调试设置在任务结束时恢复。真实登录 Cookie、令牌和凭据留在浏览器内。

### 查找限制和申请授权

- `agent_browser_find` 传 `includeRestrictions: true` 会返回限制目录，包括文件选择器、新窗口、测试范围、Service Worker 和 Network 脱敏。
- `agent_browser_action` 使用 `operation: "cdp", variant: "protocol"` 从当前 Chrome 读取方法与参数，可通过 `query` 搜索方法名。普通标签入口和整实例入口都直接发送 CDP 命令，由 Chrome 判断命令是否适用于目标。CDP 调用无需逐条授权。
- 遇到权限限制时，工具返回 `AUTHORIZATION_REQUIRED` 及原因和后续操作。助手在普通聊天里说明具体操作并征求同意。用户明确同意后，助手按原目标继续。拒绝或取消时结束该操作。工作流阻塞信息还会记录原步骤的执行阶段。
- 当隔离场景使用 `scenario.serviceWorkers: "allow"` 时，助手取得聊天授权后可为同一场景的一次调用传入 `serviceWorkersApproved: true`。这种场景需要单独运行，因为请求拦截依赖 Service Worker 保持停用。

## 快照、自检、截图差异和网络记录

下面的操作从 `agent_browser_action` 调用。除 `doctor` 外，传入专用 Chrome 的任务 `tabId`。

| 操作 | 参数与结果 |
| --- | --- |
| `snapshot` | `arguments: {"selector":"main","interactive":true}` 只查看唯一匹配区域内的可交互控件。后续沿用该参数并传入 `since`（上一次返回的 `revision`）。`kind=delta` 时，在上一版 `nodes` 的 `change.index` 处删除 `deleteCount` 个节点并插入 `change.nodes`。`unchanged` 表示沿用上一版。`full` 表示用返回的 `nodes` 更新基线。 |
| `doctor` | 只传 `{"operation":"doctor"}`。返回当前 MCP 和 Node 版本、专用 Chrome 端口状态，以及各 Playwright 浏览器的可执行文件检查结果。检查浏览器文件时无需启动浏览器。 |
| `screenshot`，`variant=diff` | 先保存普通背景截图，随后传绝对路径 `baselinePath` 和 `outputPath`。两张图需有相同尺寸。`tolerance` 默认 8（每通道 0–255）。输出 PNG 用红色标出差异，并返回变化像素的比例和范围。也可在工作流中使用 `action=screenshot_diff`。 |
| `network`，`variant=start / stop / log / export` | 导航前调用 `start`，完成操作后调用 `stop`。通过 `log` 读取已完成的请求，可按 `hostname`、`resourceType`、`status` 或 `statusClass` 筛选。用相同筛选参数和绝对 `outputPath` 调用 `export`，写入新的 HAR 1.2 文件。 |

快照引用适用于当前标签和文档。HAR 仅保留请求来源、方法、状态、耗时等元数据。每次录制用独立的资源编号区分路径，路径、查询参数、请求头、Cookie、请求体和响应正文都不写入文件。每个标签保留最近 500 条完整记录，`dropped` 报告丢弃的记录数。结束记录后再次调用 `start` 开始一份新记录。

## 任务能力

| 能力 | 从哪个入口使用 |
| --- | --- |
| 条件等待 | `wait`、工作流 `assert` 和动作的 `expect` 可等待 URL、DOM 就绪、元素状态或 HTTP 回应。用 `expect.response` 时，先注册监听，再执行一次动作。 |
| 跨 iframe | `snapshot(allFrames=true)` 按 framePath 列出控件；同一标签内可直接使用返回的 ref。导航、分离或重新连接后重新取快照。 |
| 定位和输入 | `label`、`placeholder`、`testId`、`within`、CSS、角色和快照引用可用于定位。支持组合键、设定勾选状态、滚动到控件、双击和右击。专用 Chrome 的右击派发页面 contextmenu 事件，原生指针右击使用隔离场景。 |
| 标签管理 | `tabs/open` 可指定唯一 `name`。`tabs/follow` 将链接打开为新的后台任务标签。在仍运行的同一 MCP 中，`release` 与 `recover` 以原浏览器身份和 target ID 重连。测试脚本打开的新窗口使用隔离场景的 `popup`。 |
| 结构化提取 | `extract` 接收 `row`、命名的 `fields` 和可选的区域 `selector`，可读取表格、卡片或列表。使用 `variant=batch` 一次读取最多八个任务标签。字段值来自网页，按数据处理。 |
| 文件和粘贴 | `upload` 支持多文件。`download/progress` 返回传输字节数。`fileCheck` 可核对大小、后缀、文件签名或 SHA-256，校验通过后交付指定文件。`clipboard/write` 与 `clipboard/paste` 默认使用标签私有文本。显式选择 `system` 才会访问 Windows 剪贴板。 |
| 工作流与录制 | `recipe/save、read、run` 处理可编辑的本地 JSON。`record、finish` 记录本连接通过工作流执行成功的步骤，自动把输入值和文件路径替换成参数。分支用 `if`，循环用 `repeat`，单步验证用 `expect`。 |
| 失败恢复 | 返回失败步骤、派发状态、耗时和已完成结果。工作流可传 `diagnostics:true` 记录错误类别，或传 `failureScreenshot` 保存失败现场。收到 `resumeToken` 时，可在原标签调用 `continue`，传入能证明业务操作已成功的 `guard`。只有这个条件成立才执行余下步骤。 |
| 截图与录制 | `screenshot` 支持元素、矩形、遮罩和带引用编号的控件标注；`diff` 比较 PNG。用工作流 `if` 决定是否截图。隔离场景支持关键帧、带时间的清单和缩略图总览，原有的隔离录像入口为 `video`。 |
| 网络模拟 | 跨浏览器 `scenario.rules` 按路径和资源类型模拟响应、延迟、失败和超时。步骤 `offline、online` 切换测试环境网络。 |
| 环境预设 | 工作流的 `device` 可设置视口、显示比例、触摸、横屏、显示偏好、语言和时区。执行成功、失败或取消后按逆序恢复。隔离场景使用独立浏览器上下文。 |
| 前端诊断 | `scenario.audit` 可选 `accessibility、vitals、react`，依次提供限定区域的 axe WCAG 规则结果、单次访问观测到的 Web Vitals，以及 React 提交时的组件树与渲染计数。未观测到的指标列在 `unobserved`。组件名称取决于应用构建。 |
| 跨环境对比 | 为同一份 `scenario` 传 1–2 个 URL 和多个浏览器，报告引擎版本、断言、请求异常和差异。传入 `outputDirectory` 后还会逐 URL、逐引擎比较截图。视觉差异和断言结果分别报告。 |
| 任务边界 | 普通标签可设 `policy.actions` 和 `policy.outputBytes`。工作流白名单使用步骤名，如 `fill`；其他操作用操作名或 `operation.variant`。隔离场景可设 `origins`、`actions`，把测试用 localStorage 夹具限定到指定源。来源限制覆盖测试上下文路由的 HTTP(S) 请求，启用时阻止 HTTP 重定向和 WebSocket，服务工作线程也保持关闭。可信本地脚本入口拥有本机权限。 |
| 自检与回收 | `doctor` 比较运行中和安装目录的版本。`deep:true` 实际启动选定的浏览器，渲染页面并检查 PNG。`doctor/reap` 按 `idleMs` 回收此服务拥有的空闲隔离实例；任务标签通过 `tabs/close` 释放。 |
| MCP 发现 | `find` 提供分页、会话和分组筛选。`includeSchemas` 读取参数定义，`examples` 读取调用示例，`format:"structured"` 返回 MCP 的 structuredContent。 |

### 一次提交，核对两项结果

传给 `agent_browser_workflow`。页面按钮在 iframe 内，结果提示在顶层页面时，可用跨 frame 快照的引用定位按钮，再用顶层 CSS 核对提示。

```json
{
  "tabId": "<任务标签>",
  "steps": [{
    "action": "click",
    "locators": [{"ref": "<提交按钮引用>"}],
    "expect": {
      "response": {"path": "/orders", "method": "POST", "status": 201},
      "locators": [{"css": ".order-status"}],
      "contains": "已保存"
    }
  }]
}
```

### 在两种浏览器上验收两个版本

传给 `agent_browser_cross_browser`，将示例地址替换成应用的实际地址。每个 URL 都从独立上下文开始，报告中给出实际使用的引擎和版本。

```json
{
  "browsers": ["edge", "firefox"],
  "timeoutMs": 60000,
  "scenario": {
    "urls": ["http://localhost:3000/v1", "http://localhost:3000/v2"],
    "checks": [{"selector": "main h1", "state": "visible"}],
    "audit": ["accessibility", "vitals"],
    "scope": "main",
    "device": {"preset": "mobile", "colorScheme": "dark"},
    "outputDirectory": "/absolute/path/to/test-results/order-form",
    "mask": [".clock"],
    "keyframes": true
  }
}
```

带 `origins` 的测试适合已知应用及其测试夹具。单次实验测得的 Web Vitals 和自动无障碍规则结果应结合实际用户数据与人工检查解释。浏览器会话隔离不提供操作系统级沙箱保证。

## 会话

| 选择 | 运行方式 |
| --- | --- |
| 默认或 `session=chrome` | 使用管理模式的 Chromium，或通过 `AGENT_BROWSER_CDP_URL` 连接专用 Chrome。每个 MCP 连接管理自己创建的任务标签。 |
| `session=edge` | 启动无头 Microsoft Edge。相同 `instance` 在多次调用之间保留页面，不同名字使用独立浏览器。 |
| `session=isolated` | 首选无头 Edge。仅在启动失败时改用配套 Chromium。已发送的页面动作只执行一次。结果的 MCP 元数据含实际引擎。 |
| 跨浏览器工具 | 支持已安装的 Chrome、Edge，以及配套 Chromium、Firefox、WebKit。每次最多并行测试两个浏览器。 |

隔离会话使用 `close_session` 释放。对耗时的保留会话脚本，可在 `arguments` 里设置 `timeoutMs`，范围为 1 至 90 秒。超时或取消会关闭受影响的实例。可信脚本拥有本机用户权限。Windows 上的 WebKit 测试使用独立桌面。

## 构建与测试

```sh
npm ci
npm test
npm run install:browsers -- chromium firefox webkit
npm run test:live
npm run build
npm run test:package
```

`npm run build` 生成 `dist/agent-browser-mcp-3.0.0.tgz`。`test:package` 将它安装到新建的临时目录，从无关工作目录启动标准 MCP 客户端，检查工具加载、管理模式、后台页面、两种 CDP 调用和退出清理。测试输出与浏览器临时配置放在被 Git 忽略的 `tmp/` 下。

实时集成覆盖截图、快照、HAR、跨引擎页面行为、会话回收和聊天授权。Chromium 是测试基线，其他已安装且可用的浏览器会加入矩阵。GitHub Actions 在 Windows、macOS 和 Linux 上执行安装、测试与构建。

标准输入输出用于 MCP 协议，运行错误通过标准错误输出。连接和调用示例见上文。
