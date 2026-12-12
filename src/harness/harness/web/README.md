# Neral 网页前端

`harness/` 后端配套的网页端：React + TypeScript + Vite，构建成静态资源。接口以根目录的《项目协作核心接口.openapi.json》为准。

## 运行

需要 Node.js 24 或更高版本。

```powershell
npm ci --prefix ..   # 安装 Harness 共用依赖，包括 Agent Skill 的 YAML 解析器
npm install
npm run dev          # http://127.0.0.1:5173 ，自动挂载内存模拟服务
npm run build        # 类型检查并构建到 dist/
npm start            # http://127.0.0.1:4173 ，静态资源 + 模拟服务
npm run mock:test    # 模拟服务的端到端自检
```

对接真实服务时，将 `API_UPSTREAM` 指向共享项目服务。若 Harness 有独立地址，用 `HARNESS_UPSTREAM` 将运行列表、详情、恢复和取消路由到它。共用网关时只设置 `API_UPSTREAM`。

```powershell
$env:API_UPSTREAM = 'http://127.0.0.1:8000'
$env:HARNESS_UPSTREAM = 'http://127.0.0.1:4320'
npm start
```

代理会保留浏览器提交的 Bearer 身份。共享服务和 Harness 需要接受同一用户的凭据，并按项目授权。开发代理和静态服务在配置上游后自动隐藏演示登录和演示对话。若由其他网关直接托管 `dist/`，构建时设置 `VITE_MOCK=false`。

正式桌面版通过 `API_UPSTREAM` 调用共享项目服务。工作台对话需要该服务实现 `POST /api/v1/ai/chat` 并校验项目权限。成功回复应返回 `reply`、`model`，以及待创建文件 `documents: [{ name, content, encoding? }]`。名称保留实际扩展名。文本直接返回 UTF-8 内容。PDF、Office 等二进制文件返回生成器产生的 Base64，并设置 `encoding: "base64"`。桌面端用 `GET /api/v1/me` 识别当前成员，在该成员所选目录创建文件，再显示文件卡。本机工作区路径不会随对话请求传给共享服务。

工作台以 `application/x-ndjson` 接收本机可观察的操作阶段。既有 JSON 客户端仍可直接读取最终回复。服务端在 `GET /api/v1/ai/config` 返回 `reasoning_levels` 和可选的 `output_budget_boost`，声明模型档位及输出额度开关。手动档位在 `POST /api/v1/ai/chat` 附带 `reasoning_effort`，自动档沿用服务端默认策略。开启闪电时则另外发送 `output_budget_multiplier: 1.5`，把当前档位的输出 token 上限提高到 1.5 倍。

DeepSeek V4 的滑动条提供关闭、低、中、高、极高、最高。DeepSeek 将中与极高映射到原生高档，Neral 为中、高、极高分别设置不同的输出额度上限。

## 工作台插件

在输入框左侧点「＋ → 插件」打开列表。可导入标准 `SKILL.md` 或 Neral 工作流 JSON，也可点「让 Neral 安装插件」并提供文件的公开 HTTPS 直链。在对话中输入 `/安装插件 <HTTPS 直链>` 会安装并选中该工作流。已安装插件按本机登录成员保存，选择按成员和项目记住。

Neral 工作流 JSON 示例

```json
{
  "schema_version": 1,
  "name": "调研提纲",
  "description": "组织调研类文档结构",
  "instructions": "依次拟定背景、证据、结论和后续行动。"
}
```

桌面端的 `GET /api/v1/chat-plugins` 返回 `items: [{ id, name, description, format }]`。向同一路径 `POST` 可提交 `{ content }` 导入文本，或提交 `{ source }` 安装 HTTPS 文件。单个文件上限 32 KB。发送对话时客户端附加所选的 `plugin_id`。正式桌面端会验证插件归属于当前成员，并将其作为 `plugin_context: { name, instructions }` 转发给共享项目服务。共享服务应以参考资料处理该字段，继续按原有项目和工具权限执行。工作台插件保存的是工作流指令，MCP、stdio 和命令行工具仍由 [Harness 插件宿主](../README.md#开源插件接入) 配置。

## 页面

| 页面 | 地址 | 主要接口 |
| --- | --- | --- |
| 登录 | 未登录时显示 | 模拟登录 `POST /auth/dev-login`；真实环境粘贴访问令牌 |
| 项目列表、新建项目 | `#/projects` | `GET /projects`、`POST /projects` |
| 工作台 | `#/p/{id}` | `GET /progress`、`GET /tasks`、`GET /file-versions`、事件流 `GET /events` |
| 任务列表 | `#/p/{id}/tasks` | `GET /tasks`（按状态、负责人筛选） |
| 任务详情 | `#/p/{id}/tasks/{taskId}` | `GET /tasks/{id}`、领取、延长领取、阻塞、解除阻塞、提交、验收、托管运行 |
| 计划 | `#/p/{id}/plan` | `GET /plan`、`PATCH /plan`、`POST /plan-jobs`、`GET /plan-jobs/{jobId}` |
| 文件 | `#/p/{id}/files` | `GET /file-versions`、三步上传、下载 |
| 成员 | `#/p/{id}/team` | `GET /projects/{id}/members`、`GET /projects/{id}/agents`、`POST /invites` |
| 动态 | `#/p/{id}/events` | 事件流收到的事件 |
| 成员档案 | `#/me` | `GET /me`、`PUT /me/profile`、`POST /agents` |
| 加入项目 | `#/join?token=…` | `POST /invites/redeem` |

工作台左侧显示进度圆环、项目导航和项目目录，右侧上方是估算排期，下方是项目对话。排期默认显示当前用户的任务，可叠加其他成员、切换时段并打开月历。当前用户的强调色为深灰。目录可按成员、类型、日期和文件名筛选。文件页支持按格式和版本号筛选，从历史中下载指定版本，上传新版时以当前正式版本为基线。

首页顶部是目标输入与工作区。输入「/goal 目标」或直接输入目标，即可创建项目并自动规划，完成后进入计划页。「选择工作区」在桌面版里打开系统文件夹选择框，在浏览器里可以手动填写路径。工作区通过 GET/PUT /workspace 保存，系统选择框用 POST /workspace/pick（仅桌面版）。

演示对话使用本地规则回复项目进度、排期和任务问题。正式服务尚无项目对话接口。托管运行的人工提问和回复位于任务详情，使用 Harness 的运行接口。

## 运行设置

项目工作台对话输入框下方的运行设置条显示当前模型、执行模式和两个工具开关，点开后可修改以下设置。

- **模型与 API**：选择模型路由（内网模型、Claude、GPT、Gemini、模板回放）；「添加 API」可登记自定义名称、提供方、模型路由、Base URL 和 API Key。密钥只保存在本机浏览器，不会上传；正式部署由服务端保存路由凭据。自定义 API 会加入模型列表。
- **执行模式**：自动，或需批准——需批准时托管运行生成交付后暂停，等待人工确认再提交。
- **工具**：开启内置浏览器后，工作台可搜索 GitHub 公开仓库和读取公开 HTTPS 网页。可以直接输入「帮我上 GitHub 搜索桌面宠物」，或用 `/github 关键词` 和 `/打开 HTTPS链接`。桌面端确认项目浏览器权限后才查询，外部网站只收到本次指定的搜索词或链接。工作台会保留搜索结果和失败原因，发送「重试」可沿用上一轮搜索词。工具开关也随任务派发。

工作台按登录成员和项目在本机保存最近 100 条对话。切页、刷新或重启后可以从同一项目继续。发送新消息时最多附上最近 24 条会话记录，受总长度限制。

这些设置读写项目的运行设置（`GET/PUT /projects/{id}/runtime`），管理员修改会应用到此后派发的托管运行：运行详情显示模型路由、启用的工具，并在需批准模式下先问一次再提交。非管理员的修改保存在本机浏览器。

## 目录

| 位置 | 内容 |
| --- | --- |
| `src/api/` | 接口类型和客户端：访问令牌、幂等键、错误、SSE 事件流、文件下载 |
| `src/state/` | 登录会话；当前项目的快照（进度、任务、文件、成员、Agent、计划）和事件订阅 |
| `src/components/` | 工作台外壳、排期、通用控件 |
| `src/pages/` | 各页面 |
| `src/styles/` | `base.css`、`workbench.css` 来自现有 Demo 的美术样式，`app.css` 是新增页面的版式 |
| `mock/api.mjs` | 内存模拟服务，按 OpenAPI 实现全部接口，数据重启后重置 |
| `mock/smoke.mjs` | 模拟服务的端到端自检 |
| `server.mjs` | 静态资源服务，可挂载模拟服务或转发到真实服务 |

## 模拟服务

模拟服务覆盖登录、档案、项目、邀请、Agent、规划作业、计划变更、任务状态机、三步上传、验收、进度、事件流和托管运行（排队、执行、等待人工回答、恢复、取消）。示例数据是「客户调研报告」：需求摘要 2 点、数据清洗 3 点、撰写报告 5 点，第三项依赖前两项并由托管运行执行；另有一个当前账号无权访问的项目用来验证隔离。

模拟服务里托管运行会自动推进到「等待回答」，回答后生成交付并进入待验收；项目运行设置的执行模式为「需批准」时，生成交付后会再停一次等待提交批准。运行使用项目设置的模型路由和工具。任务、计划和文件的所有写操作都要求 `Idempotency-Key`：同键同参重放，同键异参返回 409。

## 扩展接口

网页端需要的协作与展示接口已写入根契约 [项目协作核心接口.openapi.json](../../项目协作核心接口.openapi.json)，用 `x-neral-extension: collab` 标记，与运行控制核心接口分开。共享项目服务需要实现它们：

| 接口 | 用途 |
| --- | --- |
| `GET /projects`、`POST /projects` | 当前成员可见的项目列表与新建项目 |
| `GET /me`、`PUT /me/profile`、`GET/POST /agents` | 成员档案与 Agent 登记 |
| `GET /projects/{id}/members`、`GET /projects/{id}/agents` | 项目成员与项目内 Agent |
| `GET /projects/{id}/runtime`、`PUT /projects/{id}/runtime` | 项目运行设置：模型路由、执行模式、工具 |
| `POST /projects/{id}/invites`、`POST /invites/redeem` | 一次性邀请与兑换 |
| `GET/PATCH /projects/{id}/plan`、`POST /projects/{id}/plan-jobs`、`GET /projects/{id}/plan-jobs/{jobId}` | 计划读取、修改与规划作业 |
| `GET /projects/{id}/templates` | 规划模板列表 |
| `GET /projects/{id}/tasks`、`GET /projects/{id}/tasks/{taskId}` | 任务列表与详情（状态、权重、负责人） |
| `GET /projects/{id}/tasks/{taskId}/submissions` | 任务的交付记录 |
| `POST /projects/{id}/tasks/{taskId}/block`、`unblock`、`reviews` | 阻塞、解除阻塞与验收 |
| `GET /projects/{id}/progress`、`GET /projects/{id}/events` | 进度快照与事件流 |
| `GET /projects/{id}/file-versions` | 按成员、类别与版本筛选文件 |
| `GET/PUT /workspace`、`POST /workspace/pick` | 首页工作区：保存本机文件夹，桌面版可打开系统选择框 |
| `GET /projects/{id}/runs/{runId}/detail` | 运行步骤、问题与产物（由 Harness 提供） |

模拟服务实现了上表全部接口，可作为共享项目服务的参考实现；只属于模拟服务的两个动作是登录 `POST /auth/dev-login` 和手动重新派发 `POST /projects/{id}/tasks/{taskId}/dispatch`。

只存在于模拟服务、不属于正式接口的两个动作：登录 `POST /auth/dev-login`，以及手动重新派发 `POST /projects/{id}/tasks/{taskId}/dispatch`。

## 排期

工作台的排期是估算。任务没有起止日期字段，现有算法将同层任务顺序错开一天，后继任务在前置任务结束后开始，每天按 8 小时计，截止日会截断估算区间。

## 模型接入（API 配置后直接干活）

在对话输入框下方的运行设置中打开「AI 连接」：

- 支持 OpenAI 兼容（含内网网关）、Anthropic、Google Gemini 三种提供方；填 Base URL、模型名称和 API Key，点「保存并测试」会真实调用一次模型并显示延迟与回复。
- 桌面/演示模式的密钥只写在本机服务端的配置文件（默认 `~/.neral/ai.json`，可用 `NERAL_CONFIG_DIR` 改目录）。自托管模式下每个账号的密钥加密保存在服务主机的 SQLite，主密钥取 `NERAL_AI_SECRET` 或数据目录的 `ai-secret.key`；接口只返回末四位掩码，不会回传页面。
- 使用公网模型时，项目数据策略必须是「允许云端」；「仅内网」项目只接受回环或私网地址的内网网关。
- 配置后，工作台对话可使用项目上下文。管理员可以让模型新增、修改或删除任务，或者更新目标。桌面版选择工作区后，模型生成的文档会写入该目录并同步归档到项目文件；自托管网页模式直接保存为项目文件版本。对话下方显示文件名称和下载入口。同名文件会生成新版本。
- 发起规划选「内网模型」时由模型拆解任务，托管运行生成交付时由模型撰写 Markdown 正文。未配置或调用失败时退回本地规则与模板。

端到端回归：

```powershell
node mock/ai-smoke.mjs   # 配置、掩码、测试、对话、模型规划、模型生成交付
```

## 桌面应用

`desktop/` 是 Electron 桌面版：启动内置服务后在应用窗口里打开，不再经过浏览器。打包产物 `deliverables/Neral.exe`（`desktop/out/Neral.exe`）是免安装单文件。

```powershell
cd desktop
npm install            # 首次
npm start              # 开发运行
npm run dist           # 打包 portable exe（GitHub 不通时用镜像：
                       #   ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
                       #   ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/）
```

## 打包 Windows 可执行文件

第一版单文件程序放在 `交付包/Neral.exe`，双击即启动内置服务并打开浏览器。默认端口 4173 被占用时会自动往后找空闲端口；检测到已经有一个 Neral 在运行会直接打开它；端口冲突或启动失败会写入 exe 同目录的 `neral-error.log` 并停留提示。环境变量 `PORT` 可指定端口，`NERAL_NO_OPEN=1` 只启动不打开浏览器。程序图标与网页图标是 Neral 的六芒星标识。它内置了静态资源和内存模拟服务，不需要安装 Node.js；接入真实服务时设置 `API_UPSTREAM`（可选 `HARNESS_UPSTREAM`）即可，和 `npm start` 的行为一致。

重新构建的做法（Node.js 24，首次会下载约 50 MB 的基础运行时到 `~/.pkg-cache`）：

```powershell
# 1. 构建前端
npm run build

# 2. 准备打包目录：复制 server.mjs、upstream.mjs、mock/api.mjs、dist
#    并把 server.mjs 里 import.meta.url 换成 __dirname、导出 start()、去掉 argv 自启动判断

# 3. 用 esbuild 把入口打成单个 CommonJS，再用 pkg 打包
npx esbuild main.mjs --bundle --platform=node --format=cjs --outfile=Neral.cjs
npx @yao-pkg/pkg . --targets node22-win-x64 --output out/Neral.exe
```

`package.json` 的 `pkg.assets` 需要包含 `dist/**/*`。产物未签名，首次运行若被 SmartScreen 拦截，选择「更多信息 → 仍要运行」。
