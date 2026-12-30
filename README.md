# Agent Browser MCP

Agent Browser MCP 是一个面向 AI Agent 与本地开发工作流的 Model Context Protocol (MCP) 浏览器服务。它通过标准 `stdio` 传输为支持 MCP 的客户端提供后台浏览器自动化、Chrome DevTools Protocol (CDP) 调试、前端质量诊断以及跨浏览器测试能力。

项目基于原生 Node.js ESM 构建，无需编译步骤，支持 Windows、macOS 和 Linux 本地运行。

## 核心特性

- **极简 MCP 工具面与动态发现**：仅暴露 4 个顶层 MCP 工具，通过 `agent_browser_find` 按分组、会话或关键词按需检索操作与 JSON Schema，减少上下文占用。
- **后台无打扰自动化**：在任务独占的后台标签页中执行定位、点击、输入、拖拽、上传、下载和提取，不抢占用户焦点，不干扰现有浏览页面。
- **声明式多步工作流**：支持条件分支（`if`）、循环（`repeat`）、跨 `iframe` 与 Shadow DOM 定位、单步后置校验（`expect`）、可逆设备预设、失败截图取证与幂等续跑（`resumeToken` + `continue`）。
- **增量无障碍快照**：支持限定区域、仅保留可交互控件与跨 frame 快照；传入上一次的 `revision` 可返回 `unchanged` 或 `delta` 差分结果。
- **CDP 与 DevTools 诊断**支持任务标签的控制台、网络、性能追踪、Lighthouse 和堆快照，也可查询整实例 Chrome 的实时协议定义与事件流。附着模式保护浏览器及标签的生命周期。
- **跨浏览器测试与前端审计**：支持 Chromium、Chrome、Edge、Firefox 和 WebKit 的声明式场景测试与可信 Playwright 脚本，内置多 URL 版本对比、多引擎像素视觉 diff、网络规则 Mock，以及 `axe-core` (WCAG)、`web-vitals` 和 React Fiber 渲染审计。
- **隐私与安全边界**：内置密码与 OTP 输入框无障碍快照脱敏、仅保留元数据的脱敏 HAR 导出、任务级动作白名单与输出大小上限，以及面向敏感交互的结构化聊天授权机制（`AUTHORIZATION_REQUIRED`）。

## 架构概览

```text
MCP Client (Claude Code / Cursor / VS Code / Codex / 其他 stdio 客户端)
  |
  |  MCP over stdio (4 个公开工具)
  v
main.mjs (Ajv 参数校验 + 按会话队列串行调度)
  |
  +-- chrome (默认会话，Native CDP 引擎: chrome.mjs / workflow.mjs)
  |     +-- 托管模式：按需启动带独立临时配置目录的无头 Chromium (chrome-runtime.mjs)
  |     +-- 附着模式：通过 AGENT_BROWSER_CDP_URL 连接已启动的本地专用 Chrome
  |
  +-- dev:* (DevTools 诊断路由: diagnostics.mjs)
  |     +-- 桥接 chrome-devtools-mcp，并通过 targetFilter 严格锁定到当前任务 tabId
  |
  +-- cdp_* (整浏览器直连 CDP: browser-cdp.mjs)
  |     +-- 下发浏览器级/目标级 CDP 命令、查询 /json/protocol、消费有界事件队列
  |
  +-- edge / isolated (隔离会话: isolated.mjs + isolated-worker.mjs)
  |     +-- 在独立 Worker 线程运行 Playwright 无头 Edge（isolated 失败时回退 Chromium）
  |
  +-- agent_browser_cross_browser (跨引擎测试: playwright-tools.mjs + scenario.mjs)
        +-- 独立子进程并行测试多引擎（Windows WebKit 使用独立不可见桌面隔离）
```

## 环境要求

- **Node.js**：`>= 22.18`
- **浏览器**：首次安装 Chromium 会下载与当前版本匹配的 Playwright Chromium；Chrome 与 Edge 使用系统已安装的浏览器；Firefox 与 WebKit 按需安装。
- **Windows WebKit 测试（可选）**：需要 Python 3（默认使用 `PATH` 中的 `python`，可通过 `AGENT_BROWSER_PYTHON` 指定），用于在独立的不可见 Windows 桌面上启动 WebKit，避免无头 WebKit 弹出或抢占焦点。

## 安装

### 从源码运行

```sh
git clone https://github.com/kakahuote1/Agent_Browser.git agent_browser
cd agent_browser
npm ci
npm run install:browsers
npm run doctor
```

### 从构建产物全局安装

```sh
npm run build
npm install -g ./dist/agent-browser-mcp-3.0.6.tgz
agent-browser-mcp install
agent-browser-mcp doctor
```

Linux 如果缺少浏览器系统依赖，可执行：

```sh
agent-browser-mcp install --with-deps chromium
```

按需安装其他测试引擎：

```sh
agent-browser-mcp install chromium firefox webkit
```

## CLI 命令

```text
agent-browser-mcp [serve]       以 stdio 模式启动本地 MCP 服务
agent-browser-mcp install       安装与项目版本匹配的 Playwright Chromium
agent-browser-mcp install ...   将参数与浏览器名称转发给 Playwright install
agent-browser-mcp doctor        检查服务、专用 Chrome 与本地浏览器可用性
agent-browser-mcp --version     输出当前版本号
agent-browser-mcp --help        查看帮助信息
```

## 接入 MCP 客户端

全局安装后，将客户端启动命令设为 `agent-browser-mcp`。从源码接入或客户端 `PATH` 中缺少全局 npm 启动器时，直接指定 `node` 与入口文件的绝对路径：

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

不同客户端的配置位置与结构说明：

- **Claude Code / Cursor**：使用上述 `mcpServers` 配置。参考 [Claude Code 文档](https://code.claude.com/docs/en/mcp) 与 [Cursor 文档](https://cursor.com/docs/mcp)。
- **VS Code**：在 `mcp.json` 中使用 `servers` 作为顶层键，可附加 `"type": "stdio"`。参考 [VS Code 文档](https://code.visualstudio.com/docs/agent-customization/mcp-servers)。
- **Codex**：在 `config.toml` 中配置 `[mcp_servers.agent_browser]`，填入相同的 `command` 和 `args`。
- **其他 MCP 客户端**：按标准 MCP `stdio` 方式配置本地命令。浏览器进程与产物文件均位于实际启动服务的本机环境。

## 环境变量配置

默认在首次执行浏览器操作时按需启动无头 Chromium。每个 MCP 进程使用独立的临时用户数据目录与动态本地调试端口，服务正常退出时自动关闭浏览器并清理临时目录。

| 环境变量 | 说明 |
| --- | --- |
| `AGENT_BROWSER_CDP_URL` | 附着到已启动的本地专用 Chrome，例如 `http://127.0.0.1:9223`。仅接受无凭据、无路径的 HTTP 本地回环地址（`127.0.0.1`、`localhost`、`[::1]`）。 |
| `AGENT_BROWSER_EXECUTABLE` | 托管模式下指定 Chromium 系浏览器可执行文件的绝对路径。 |
| `AGENT_BROWSER_HEADLESS` | 设为 `false` 时，托管模式以有界面窗口启动浏览器；默认无头运行。 |
| `AGENT_BROWSER_STAGING` | 托管模式临时配置目录、下载暂存目录和 Playwright 临时目录的根路径，默认位于系统临时目录内。 |
| Windows 本机 Edge 自动测试 | 在 `Agent Browser 安装目录/.disable-edge-automation` 建立空文件，阻止此安装的 Agent Browser 自动启动 Edge。删除该文件可恢复。 |
| `AGENT_BROWSER_OUTPUT` | 隔离会话（`edge` / `isolated`）产物的根目录；调用参数显式传入绝对路径时优先使用参数路径。 |
| `PLAYWRIGHT_BROWSERS_PATH` | 自定义 Playwright 浏览器缓存路径，安装与运行时需保持一致。 |
| `AGENT_BROWSER_PYTHON` | Windows WebKit 独立桌面辅助程序使用的 Python 3 解释器路径或命令名，默认 `python`。 |

> 提示：连接外部 Chrome 时，应使用独立的用户数据目录，避免将个人日常浏览器配置暴露给自动化任务。参考 [Chrome 远程调试说明](https://developer.chrome.com/blog/remote-debugging-port)。

## MCP 工具与用法

| MCP 工具 | 用途 |
| --- | --- |
| `agent_browser_find` | 按 `query`、`operation`、`variant`、`session`、`group` 查询支持的操作；支持 `includeSchemas`、`includeRestrictions`、`examples`、分页（`offset`/`limit`）及 `format: "structured"`。 |
| `agent_browser_action` | 在指定会话中执行单步操作（默认 `session: "chrome"`）。 |
| `agent_browser_workflow` | 在单个 Chrome 任务标签页中执行多步工作流，支持分支、循环、iframe、设备预设、诊断和失败恢复。 |
| `agent_browser_cross_browser` | 使用声明式 `scenario` 或可信本地 Playwright 脚本测试一个或多个浏览器引擎。 |

### 1. 基础页面交互（`agent_browser_action`）

打开后台任务标签页：

```json
{
  "operation": "tabs",
  "arguments": {
    "action": "open",
    "url": "https://example.org"
  }
}
```

先获取页面交互控件快照，再通过返回的 `tabId` 和定位器执行操作：

```json
{
  "operation": "snapshot",
  "tabId": "<上一步返回的 tabId>",
  "arguments": {
    "selector": "main",
    "interactive": true
  }
}
```

```json
{
  "operation": "click",
  "tabId": "<上一步返回的 tabId>",
  "arguments": {
    "locator": { "role": "button", "name": "保存" }
  }
}
```

任务结束后关闭标签页：

```json
{
  "operation": "tabs",
  "tabId": "<上一步返回的 tabId>",
  "arguments": { "action": "close" }
}
```

#### 3.0.6 附着到已运行的 Chrome

一次性标签（`disposable: true`）在独立的浏览器上下文中运行。每个标签用同一条专用连接创建上下文和隐藏页。关页、断线或 MCP 退出时，由 Chrome 在断开连接时先清理隐藏页，再释放上下文。旧版直接释放仍有隐藏页的上下文，可能导致整个 Chrome 崩溃。升级后请重新连接所有使用旧版的 MCP 客户端，再执行一次性任务。

- `tabs/open` 默认使用 Chrome 的隐藏目标，无需可见窗口、辅助页或模拟点击。常规任务沿用原浏览器配置及登录环境。返回 `hidden: true`，默认视口为 1280 × 800。`tabs/follow` 继承原任务的模式。一次性下载仍使用独立上下文。
- 隐藏目标适合查找控件、填表、提取和网络诊断。需要像素截图时，在首次开页时显式指定 `{"action":"open","url":"https://example.org/","renderMode":"minimized"}`。这个模式直接创建只有任务页的独立最小化窗口。每个任务页对应一个窗口。MCP 不会自动切换模式、重载表单或操作旧版本留下的标签。
- 若浏览器不支持隐藏目标，默认开页会直接报错。隐藏目标缺少可靠的截图表面，截图请求会提示使用最小化模式。隐藏页与独立下载页都不会自动升级为可见标签。
- 隐藏页的生命周期由单独的调试连接维持。页面操作连接中断时，可在同一浏览器内重新附着原目标，重新获取快照后使用新的元素引用。维持连接断开、MCP 退出或浏览器重启后，隐藏页会失效，未保存的内容可能丢失。MCP 不会重放已发出的提交、输入、导航和 CDP 命令。
- `tabs/close` 只接受本连接持有的 `tabId`。`tabs/release` 后在同一 MCP 内用 `tabs/recover` 继续操作。需要跨 MCP 退出保留页面时，用最小化模式并显式释放。用户移走或恢复的窗口、最后一个普通标签不会被自动关闭。结束整实例调试请用 `cdp/disconnect`。
- `doctor` 会核对 WebSocket 是否能响应。附着端口无法确认时返回 `available=false` 和 `running=null`，可检查 `chrome.reason` 和启动快捷方式的调试端口。更新后重连 MCP，核对 `service.version` 和 `service.restartRequired`。

### 2. 多步工作流与单步后置校验（`agent_browser_workflow`）

3.0.2 的条件与回执规则

- `if`、`wait`、`assert`、`expect` 和续跑 `guard` 会在同一次页面求值中核对 URL、文档就绪状态和元素条件。等待响应时可以指定重定向前的路径及状态码。多候选定位在同一次求值内复用开放的 Shadow DOM 根列表。
- `select` 在事件处理后核对选中的值。页面同步回滚或替换控件会得到 `VALUE_REJECTED`，动作已经发出。异步业务处理仍应通过 `expect` 核对。
- 导航、刷新使用当前步骤的剩余预算，底层单次加载上限为 8 秒。超时后先检查页面。步骤 `elapsedMs` 含验证和观察，可按 `actionMs`、`verifyMs` 和 `observeMs` 查看各阶段，未执行的阶段不计入。
- 指定 `selector` 的快照优先读取局部无障碍树。局部结果不足或获取超时时回退到整帧读取，沿用原有的深度与截断规则。
- 跨浏览器场景会结合目标输入事件、请求身份和开始时间检查响应。仍建议用界面条件区分操作后的同路径并发请求。`hidden` 不接受 `contains`。检查未执行时返回 `passed:null`、`notRun:true`，页面对比按计划编号报告差异。

- 单步、工作流步骤和 `expect` / `guard` 都支持 `locator` 或 `locators`。`{ "css": ".choice", "text": "确认" }` 匹配同时满足两项的元素；列表中的定位器按顺序尝试。匹配到多个元素时，错误结果可提供候选数量和当前帧的少量 `ref`。
- Chrome 的 `press` 支持 `Esc`、`Ctrl+a`、`Cmd+a`、`PageUp`、`PageDown` 等写法。`Cmd` 对应 `Meta`。`urlIs` 默认精确比较；`urlMatch: "ignore_trailing_slash"` 可显式忽略 HTTP(S) 路径末尾的一个斜杠。
- `tabs/open`、导航和输入操作可加 `observe: true`，在同一次调用返回交互快照。传入 `observe: { "since": "<revision>" }` 请求增量。`background: false` 也会在后台打开，返回 `background: true`。
- `network/log` 和 `network/export` 的 `hostname` 接受域名、带端口的主机名或 HTTP(S) URL。过滤按实际主机名，结果回显该主机名。网络记录继续使用脱敏的来源和状态信息。
- 流程失败时，`phase` 只描述失败的那一步。`pending` 表示本步尚未发出，`dispatch-attempted` 表示结果不确定，`dispatched` 表示已发出动作。先查看 `completed`，不要重发已执行的输入。
- 后两种状态可能带 `resumeToken`。可以先在同一标签截图，再用 `continue` 传入 `token` 和 `guard`。续跑沿用原验证框架、设备设置、已选分支、循环位置和剩余执行预算。导航或新输入可使令牌失效。校验失败时先查看业务状态。
- `contains` 和 `state` 需要 `locator` 或 `locators`。无效的 CSS 会报错，不能单凭选择器错误进入 `elseSteps`。响应校验只接受本次派发尝试开始后的匹配请求。页面有同路径轮询时，建议同时校验业务文案。
- 输入时若焦点离开目标，`type`、`paste` 和带定位器的 `press` 会停止。`fill` 遇到浏览器拒绝的值或同步回读不一致会返回 `VALUE_REJECTED`。检查错误阶段再决定下一步。
- 默认 Chrome 的 `extract` 可用 `selector` 限定唯一元素。`limit` 在链接、JSON-LD 和行提取模式限制条数，在文本和 HTML 模式限制字符数，截短的 HTML 可能不完整。结构化提取同时传 `row` 与 `fields`，省略 `mode`。配方回放最多接受 400 个参数。

在动作发出前先监听目标 HTTP 响应，点击后同时校验响应状态与页面提示（支持跨 iframe 的快照引用 `ref`）：

```json
{
  "tabId": "<任务标签 tabId>",
  "steps": [
    {
      "action": "click",
      "locators": [{ "ref": "<提交按钮引用>" }],
      "expect": {
        "response": { "path": "/orders", "method": "POST", "status": 201 },
        "locators": [{ "css": ".order-status" }],
        "contains": "已保存"
      }
    }
  ]
}
```

### 3. 整实例 Chrome 的 CDP 调试

通过 `agent_browser_action` 调用 `operation: "cdp"` 可直接操作专用 Chrome 的 CDP 接口：

- `variant: "protocol"`：读取当前 Chrome 的 live `/json/protocol`，支持按 `query` 搜索方法名及返回参数 Schema。
- `variant: "browser"` 支持浏览器级和目标级 CDP 命令。调用 `Target.attachToTarget` 时指定 `flatten: true`，后续目标级命令携带返回的 `sessionId`。
- 附着模式下，两个 CDP 入口都拦截直接关闭、崩溃、创建目标、销毁上下文及旧式嵌套消息等操作，返回 `CHROME_LIFECYCLE_PROTECTED`。可用 `protocol` 的 `blockedOnly: true` 查询具体方法。其余命令仍可影响共享实例，调试时仅操作授权目标。
- `variant: "events"`：通过 `after` 游标分页消费调试事件，支持按 `sessionId`、完整事件名或 `Network.` 等域前缀过滤；缓冲上限为 1024 条或 4 MiB，落后于已清理区间时返回 `dropped: true`。
- `variant: "disconnect"`：断开浏览器级调试连接并清空事件队列，不关闭浏览器。

```json
{
  "operation": "cdp",
  "variant": "browser",
  "arguments": {
    "method": "Browser.getVersion"
  }
}
```

### 4. 跨浏览器与双版本验收（`agent_browser_cross_browser`）

在多个浏览器上对比 1 至 2 个 URL，自动执行断言、无障碍/性能/React 审计、关键帧采集与跨版本/跨引擎视觉差异比对：

```json
{
  "browsers": ["edge", "firefox"],
  "timeoutMs": 60000,
  "scenario": {
    "urls": ["http://localhost:3000/v1", "http://localhost:3000/v2"],
    "checks": [{ "selector": "main h1", "state": "visible" }],
    "audit": ["accessibility", "vitals"],
    "scope": "main",
    "device": { "preset": "mobile", "colorScheme": "dark" },
    "outputDirectory": "/absolute/path/to/test-results/order-form",
    "mask": [".clock"],
    "keyframes": true
  }
}
```

## 能力清单

| 分类 | 能力说明 |
| --- | --- |
| **生命周期** | `tabs`（open / list / close / release / recover / follow）、`navigate`、`back`、`forward`、`reload`、`close_session`。同一 MCP 进程最多同时管理 64 个 Chrome 任务标签和 8 个隔离浏览器实例。 |
| **页面检查与提取** | `snapshot`（支持区域限制、仅交互控件、增量 `since`、`allFrames` 跨 iframe、DevTools 变体）、`find`、`extract`（text / links / html / jsonld / 结构化行列提取 / 最多 8 标签的 `batch` 批量提取）、`environment`、`highlight`、`annotate`。 |
| **页面交互** | `click`（支持 `auto`/`native`/`dom`、双击、右击、勾选 `check`）、`input`（fill / type / form）、`hover`、`drag`、`press`（快捷键组合）、`select`、`upload`、`drop`、`mouse_button`、`scroll`、`dialog`、`clipboard`（默认标签私有内存剪贴板，显式 `scope: "system"` 才读写 Windows 系统剪贴板）。 |
| **条件等待与断言** | `wait`、工作流 `assert` 和动作 `expect`，支持等待 URL、文档 `readyState`、元素可见/隐藏/启用/禁用/勾选状态以及特定 HTTP 响应。 |
| **截图与视觉对比** | `screenshot`（支持元素、自定义矩形 `clip`、敏感区域 `mask` 遮罩和带引用编号的 `annotate` 标注）、`screenshot` `variant=diff`（基于像素通道容差输出红标差异 PNG 与变化区域坐标）、`pdf`、`recording`、`video`、场景 `keyframes` 与缩略图总览（contact sheet）。 |
| **文件下载与校验** | `download` 支持一次性隔离上下文捕获浏览器下载，或在已登录普通标签内通过会话凭据流式下载；`download/progress` 查询进度；`fileCheck` 在交付前校验文件大小、后缀、文件头签名（png/jpeg/gif/pdf/zip/utf8）和 SHA-256。 |
| **网络与性能诊断** | `network`（start / stop / log / export 脱敏 HAR 1.2，保留最近 500 条；以及 DevTools 请求检查与轻量响应元数据）、`console`、`emulate`、`trace`、`lighthouse`、`heap_snapshot`、`cdp`。 |
| **工作流、配方与恢复** | `recipe`（save / read / record / finish / run，录制自动将输入值与文件路径参数化为 `{{inputN}}`）；工作流支持 `diagnostics: true` 和 `failureScreenshot`；带副作用步骤失败后返回 `resumeToken`，需通过 `continue` 传入业务后置条件 `guard` 验证后再续跑，防止重复提交。 |
| **前端审计与网络模拟** | 跨浏览器场景支持 `scenario.rules`（mock / delay / abort / timeout）、`offline`/`online` 切换、`localStorage` 夹具，以及 `accessibility`（axe WCAG 2.0–2.2 A/AA）、`vitals`（CLS/LCP/INP/FCP/TTFB）和 `react`（组件树与渲染次数）审计。 |
| **自检与资源回收** | `doctor` 检查运行中与磁盘安装版本、专用 Chrome 端点和各 Playwright 浏览器可执行文件；`deep: true` 实际拉起浏览器验证渲染和 PNG 输出；`doctor` `variant=reap` 按 `idleMs` 回收当前服务拥有的空闲隔离实例。 |

## 会话模式

| 会话选择 | 运行行为 |
| --- | --- |
| 默认或 `session: "chrome"` | 使用托管模式无头 Chromium，或通过 `AGENT_BROWSER_CDP_URL` 附着专用 Chrome。每个 MCP 进程只管理自己创建的后台任务标签。 |
| `session: "edge"` | 启动无头 Microsoft Edge。相同 `instance` 在多次调用之间保持页面状态，不同名称相互隔离。 |
| `session: "isolated"` | 首选无头 Edge；仅在启动失败时自动回退至配套 Chromium。结果元数据 `_meta.engine` 标明实际使用的引擎。 |
| `agent_browser_cross_browser` | 每次调用均从全新上下文启动，支持 `edge`、`chrome`、`chromium`、`firefox`、`webkit`，每次最多并行 2 个引擎，总预算 1–90 秒。 |

隔离会话使用 `close_session` 释放；对耗时操作可在隔离脚本参数中设置 `timeoutMs`（1000–90000 ms），超时或取消会自动关闭受影响的实例。

## 安全与隐私设计

1. **凭据与敏感输入防护**：通过 Node.js 模块加载 Hook（`protect-snapshot.mjs`）在内存中修补 Playwright 无障碍序列化器，屏蔽 `password` 和 `one-time-code` / `current-password` / `new-password` 字段的值，避免密码进入快照输出。
2. **网络日志脱敏**：`network/log` 与 `network/export` 仅保留来源（origin）、方法、状态码和耗时；路径通过单次捕获随机密钥生成的 HMAC 标识符表示，不记录路径明文、查询参数、请求头、Cookie 和消息正文。标准 DevTools 诊断默认开启请求头脱敏（`redactNetworkHeaders: true`）。
3. **结构化限制与用户授权**：当触发文件选择器（`workflow.file_picker`）、新开窗口（`workflow.popup`）、原生浏览器弹窗（`workflow.prompt`）、标签策略拦截（`tab.action_policy`）、测试范围越界（`scenario.scope`）或隔离场景请求启用 Service Worker（`scenario.service_workers`）时，工具中止执行并返回 `AUTHORIZATION_REQUIRED` 及后续指引，由助手在聊天中向用户说明并确认。可通过 `agent_browser_find` 传入 `includeRestrictions: true` 查询完整限制目录。
4. **策略边界与输出限制**：任务标签支持设置 `policy.actions`（允许执行的操作/步骤白名单）和 `policy.outputBytes`（响应大小上限，默认 256 KiB，超出返回截断摘要）；跨浏览器场景支持 `origins`（强制拦截非白名单源请求、HTTP 重定向和 WebSocket）与 `actions` 白名单。
5. **可信代码执行边界**：`agent_browser_cross_browser` 的 `code`/`filename` 以及隔离会话的 `script` 入口以当前本地用户权限执行可信 JavaScript 代码；浏览器会话隔离不等同于操作系统级安全沙箱。

## 构建与测试

```sh
# 安装依赖
npm ci

# 运行单元测试与契约测试
npm test

# 安装跨浏览器测试引擎并运行实时集成测试
npm run install:browsers -- chromium firefox webkit
npm run test:live

# 构建发布包 (dist/agent-browser-mcp-3.0.6.tgz)
npm run build

# 独立临时目录安装并执行端到端 MCP 冒烟测试
npm run test:package
```

说明：

- `npm run test:package` 会将生成的 `.tgz` 包安装到全新临时目录，从独立工作目录启动标准 MCP 客户端，验证工具发现、托管模式启动、后台标签操作、标签级与整浏览器级 CDP 调用以及退出后的临时目录清理。
- 测试输出与临时浏览器配置默认生成在被 `.gitignore` 忽略的 `tmp/` 目录下。
- GitHub Actions 工作流（`.github/workflows/ci.yml`）在 Windows、macOS 和 Linux 上执行安装、测试与打包验证。

## 项目结构

```text
agent_browser/
├── bin/
│   └── agent-browser-mcp.mjs   # CLI 入口 (serve / install / doctor)
├── scripts/
│   ├── build.mjs               # 打包生成 dist/agent-browser-mcp-<version>.tgz
│   └── test-package.mjs        # 离线安装包端到端冒烟测试
├── tests/                      # 单元、契约与实时浏览器集成测试
├── main.mjs                    # MCP stdio 服务器主入口与请求调度
├── catalog.mjs                 # 公开工具定义、操作路由与动态发现目录
├── spec.mjs                    # 公共 JSON Schema 组件与场景校验规则
├── chrome-runtime.mjs          # 托管模式 Chromium 生命周期与临时目录管理
├── chrome-cdp.mjs              # Chrome CDP WebSocket 客户端与协议读取
├── task-window.mjs             # 隐藏目标的生命周期和可选最小化窗口
├── window-lock.mjs             # 协调同一浏览器的跨进程关闭保护
├── browser-cdp.mjs             # 整浏览器级 CDP 连接与有界事件缓冲区
├── chrome.mjs                  # 任务标签管理、策略拦截与 Chrome 操作实现
├── chrome-schema.mjs           # Chrome 原生操作的 Schema 定义
├── tab-workflow.mjs            # 标签级工作流上下文、取证与恢复令牌编排
├── workflow.mjs                # 30 步工作流引擎与隔离世界 DOM 定位/交互器
├── snapshots.mjs               # 无障碍树读取、过滤与增量差分计算
├── frames.mjs                  # 跨 iframe 逐层解析与坐标换算
├── frame-index.mjs             # 全 frame 快照索引与截图标注/遮罩区域采集
├── devices.mjs                 # 设备预设与可逆 CDP 模拟覆写栈
├── downloads.mjs               # 隔离上下文下载捕获与会话凭据流式下载
├── task-files.mjs              # 路径校验、文件签名/SHA-256 校验、配方与剪贴板
├── network-log.mjs             # 脱敏网络元数据录制与 HAR 1.2 导出
├── response-watch.mjs          # 基于 CDP 事件的 HTTP 响应条件等待
├── capture.mjs                 # PNG 遮罩、像素编号标注与关键帧拼图
├── screenshot-diff.mjs         # PNG 像素差异对比与差异图输出
├── diagnostics.mjs             # chrome-devtools-mcp 单标签隔离桥接
├── isolated.mjs                # 隔离浏览器命名实例管理与空闲回收
├── isolated-worker.mjs         # 运行 Playwright MCP Backend 的 Worker 线程
├── protect-snapshot.mjs        # Node 加载 Hook：屏蔽密码与 OTP 快照值
├── browser-restrictions.mjs    # 结构化限制目录与 BrowserRestriction 错误类
├── doctor.mjs                  # 服务与本地浏览器健康检查
├── playwright-tools.mjs        # 跨浏览器多进程调度与跨引擎结果比对
├── playwright-worker.mjs       # 单浏览器测试子进程执行器
├── playwright-desktop.py       # Windows WebKit 不可见桌面隔离启动器
├── scenario.mjs                # 声明式跨浏览器测试场景、路由模拟与版本对比
└── frontend-audit.mjs          # axe-core / web-vitals / React Fiber 审计注入
```

## 协议与输出说明

- MCP 协议通信使用标准输入输出（`stdin` / `stdout`），运行日志与清理告警输出至标准错误（`stderr`）。
- 网页文本与提取数据默认视为不可信内容，由调用方按数据处理。
