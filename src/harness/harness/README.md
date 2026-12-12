# Neral Harness 运行后端

A、B 共用这套 `harness/` 后端。运行模块发现就绪任务、调度和恢复。模型与工具模块执行任务，通过项目适配器交付文件版本，再由项目管理员验收。

## 代码与文件目录

| 位置 | 内容 |
| --- | --- |
| `src/runtime.mjs`、`src/scheduler.mjs`、`src/worker.mjs`、`src/store/`、`migrations/` | A 负责的运行编排、状态持久化和恢复 |
| `src/providers/`、`src/tools/`、`src/project/`、`src/api/`、`deploy/` | B 负责的模型、工具和项目服务接入，以及 API 与部署 |
| `test/` | A/B 联调测试、合成数据和故障恢复回归 |
| [`../harness-dev/`](../harness-dev/) | A/B 任务书、实施手册和验收命令 |
| `../交付包/历史交接/` | 开发者 B 的[原始交接说明](../交付包/历史交接/neral-harness-b-handoff/HANDOFF.md)和 [ZIP](../交付包/历史交接/neral-harness-b-handoff.zip) |

共享接口以[项目协作 OpenAPI](../项目协作核心接口.openapi.json)为准。运行控制扩展和待确认项见[接口差异](contracts/contract-gaps.md)。

## 启动与验收

从项目根目录执行以下命令。Demo 和 SQLite 回归使用 Node.js 24 自带的 SQLite。PostgreSQL 测试另外使用锁定版本的驱动。 [node-postgres](https://www.npmjs.com/package/pg)

```powershell
node demo/server.mjs
node harness-dev/workflow.mjs Baseline
npm test --prefix harness
npm ci --prefix harness
$env:HARNESS_TEST_PG = '<可创建测试 schema 的临时数据库连接>'
npm run test:postgres --prefix harness
npm run load --prefix harness
```

Demo 默认使用本地模板并保留手动启动。设置 `DEMO_HARNESS_AUTO` 为逗号分隔的项目 ID 可启用后台派发，`*` 表示当前数据目录中的全部项目。要试用内网模型，将 `DEMO_HARNESS_ROUTES_FILE` 指向内网路由 JSON，将 `DEMO_HARNESS_ROUTE_ID` 设置为其中的路由 ID，并按需配置 `HARNESS_ALLOWED_INTERNAL_HOSTS`。任务详情会显示运行状态、等待问题、恢复和取消操作。

兼容旧 `runAt` 任务，首次认领后记录稳定派发标识并转由 Worker 执行。退回时保留规格版本并生成新的派发标识。测试通过临时目录和临时端口运行。

已有 PostgreSQL 二进制时，可设置 `HARNESS_PG_BIN` 为其 `bin` 路径，再执行 `node harness/test/with-postgres.mjs` 启动临时 PostgreSQL，并核验测试后清理。Windows 非 ASCII 路径遇到初始化编码问题时，将二进制和 `HARNESS_PG_TMP` 指向 ASCII 路径。

## 合并后的运行接口

企业入口为 `node harness/src/api/main.mjs` 和 `node harness/src/worker-main.mjs`。共享服务的正式接口及运行控制扩展见 [契约差异](contracts/contract-gaps.md)，容器配置见 [部署手册](deploy/deploy.md)。

### 系统提示词

> 你是Neral，项目协作与开发助手

### Agent 工具沙箱与审批门控

默认工具为 `read_input`、`write_draft`、`ask_user`、`finish`（`finish` 支持可选 `changes` 与 `checks` 返回改动与检查结果）。Worker 启动首次模型调用前会按 `(project_id, owner_id)` 读取 A 模块会话存储中的历史要求，按参考资料隔离注入并冻结进检查点。Worker 核验权限和固定输入版本后，把单次调用所需的数据送入新建的工具子进程。进程启用 Node 权限限制，只能读取工具入口和协议源码，无法写文件或启动子进程。草稿由 Worker 按运行保存，再经项目接口上传。对于插件中配置的 `approval_required_tools` / `requires_approval`、任务策略 `approval_required_tools` / `approval_mode: 'approve'` 或具删除/外发语义的非内置工具，运行会在执行前强制暂停进入 `waiting_user`（写入 `pending_approval`），仅在人工显式批准后按冻结参数哈希执行。

企业 Compose 启动独立的 `agent-sandbox` 容器，Worker 通过专用 Unix 套接字访问。容器断网、非 root、根文件系统只读，仅挂载套接字卷。企业 Worker 需要可用的沙箱服务才启动，运行中沙箱故障按可重试失败处理。Windows 本地 Demo 和 SQLite 验收使用同样的受限工具子进程。验证命令为 `node --test harness/test/sandbox.test.mjs harness/test/H08.test.mjs harness/test/module-b-acceptance.test.mjs`。

### 开源插件接入

Worker 通过 `HARNESS_PLUGINS_FILE` 加载管理员配置，按项目及可选的 Agent 范围开放插件。使用 [运行配置示例](deploy/plugins.example.json) 和 [本地宿主配置示例](deploy/plugin-host.example.json)，替换项目、Agent、插件地址、二进制与 Skill 目录。Demo 选用模型执行路由后也可加载同一配置。

| 类型 | Worker 提供的能力 |
| --- | --- |
| MCP 工具 | 用官方 SDK 协商协议、发现并调用已允许的工具。支持 stdio 和 Streamable HTTP，后者可读取 JSON 与 SSE 响应，认证支持配置好的 Bearer。模型侧工具名形如 `mcp__issues__get_issue`。 |
| Agent Skills | 解析标准 `SKILL.md` 的 YAML 和说明，将已启用技能提供给模型。模型可用 `read_skill` 读取正文或同一技能包中的文本参考、资源和脚本。可执行工具权限仍由项目配置决定。 |
| 命令行工具 | 管理员预设命令和参数，作为 `cli__verify` 等工具调用。Worker 可将运行快照中的已授权版本放进临时工作区。调用返回退出码、stdout 和 stderr，最终结果通过既有草稿与验收路径提交。 |

本地 stdio 和命令行由独立的插件宿主执行。每次调用都有新的临时工作区，正常退出或取消后自动清理。Streamable HTTP 的会话在同一轮 Worker 执行期间复用，结束时关闭。首版 stdio 按调用启动，适合无跨调用状态的插件。任务的 `allowed_tools` 如有明确列表，插件仍需在该列表里。运行详情记录插件工具名与结果状态。

启用插件需要运行 `npm ci --prefix harness`。仅启用远程 MCP 或 Skill 时，Worker 可直接读取配置。启用 stdio 或命令行工具时需提供 `HARNESS_PLUGIN_SOCKET`。企业容器接入见[插件部署](deploy/deploy.md#插件宿主)。回归命令为 `node --test harness/test/plugins.test.mjs`。

### Git 仓库开发模式

给 Worker 设置 `HARNESS_CODING_FILE`，把项目绑定到固定的 Git commit，并按需限制到指定任务和 Agent。多个项目可分别配置各自的宿主套接字。仓库开发使用支持工具调用的模型路由。Demo 使用 `DEMO_HARNESS_ROUTES_FILE` 时也可加载这组配置。可从[仓库开发部署](deploy/deploy.md#仓库开发宿主)和[配置示例](deploy/coding.example.json)开始。

- Agent 开始时读取仓库根目录 `AGENTS.md`，缺省时读取 `CLAUDE.md`。它可以列目录、搜索和读取文本、精确替换代码、创建文件及查看 Git Diff。工作区从固定提交检出，最终 Patch 上限为 64 KiB。
- Agent 可以运行已登记的代码检查。检查进程在一次性副本执行，结果记录退出码和限长输出。`finish` 要求有实际 Diff，且本次 Diff 的必跑检查均通过。
- 等待人工回答或由 Worker 恢复时，检查点保存 Diff 和对应的检查结果。交付进入现有任务验收，包含可应用的 `changes.patch` 和包含基准提交、Diff 哈希及实际检查结果的 `checks.json`。

若任务通过 `allowed_tools` 显式指定工具，需加入 `finish`、`code_check` 及任务所需的仓库工具。仓库开发集成测试为 `node --test harness/test/coding.test.mjs`，使用真实 Git 和检查命令，模型响应由测试夹具提供。

### 模块接口

| 接入点 | A 提供的入口 | 适配方的约定 |
| --- | --- | --- |
| 运行服务 | `startRuntime({store, project, routes})` 返回 `service` | `get(projectId, runId)` 返回严格的 OpenAPI Run 投影，`detail` 单独返回步骤、事件、问题和产物元数据。HTTP 层完成身份与项目授权，`resume` 传 `{expected_step, answer}`，`cancel` 接受撤销请求后由 Worker 收敛。 |
| 调度 | `Scheduler.scan` 和 `Scheduler.reconcile` | `listProjects()` 返回当前身份范围内的项目，`listReady(projectId, {cursor, limit})` 返回 `{items, nextCursor}`。每项包含 RunInput 字段以及 `state`、`executor`、`assignment_valid`、`dependencies_satisfied`，并提供固定版本归属。建议实现 `inspect(ctx)` 供定期对账，确认当前派发已正常提交也属于有效结果。 |
| 模型循环 | 可信路由表 `Map<route_id, {allows, run}>` | `allows` 校验发现项和固定输入快照。流式循环归适配方，`run` 接收 `input`、`signal` 和恢复资料，返回 `{summary, artifacts}` 或 `{question, checkpoint}`。 |
| 项目写入 | `claim` → `beginUpload` → `putArtifact` → `confirmVersion` → `submit` | 写请求带 `operationKey`、`signature`、派发快照、`workerFence`、项目 `lease` 和 `signal`。同键同参复用回执，同键异参返回 409。项目服务在事务内校验规格、派发、租约和撤销标识。 |
| 项目对账 | `lookupReceipt(ctx, operationName)` 及 `revoke(ctx)` | 查询返回 `found`、`absent` 或 `unknown`。只有最终确认本次写入无效时返回 `absent`，可能仍在执行时返回 `unknown`。适配器逐项声明 `replaySafe[name]`。撤销与提交共用项目侧事务约束，返回 `{revoked: true, submission?}`，关闭未完成的上传并返回已存在的提交回执。 |

`claim` 和 `heartbeat` 返回 OpenAPI `Claimed` 形状，Demo 可额外携带 `command_rev`。接管同一派发时项目服务接受更大的 Worker fence 并废止旧租约。上传回执依次包含 `upload_id`、`sha256` 和 `version_id`。提交回执包含 `submission_id` 与匹配的 `file_version_ids`。传输与过载错误可通过 `RunError(code, status, {retryAfterMs})` 传递，`definitive=true` 表示本次写入确认未生效。生产适配器负责端点、身份、版本下载权限和工具限制。

每轮模型请求前调用 `reserveRound({inputTokens})` 预留预算，并以返回的上限调用模型。用 `recordUsage({input_tokens, output_tokens})` 结算，调用中断或无用量回执时按预留上限核销。通过 `checkpoint(value)` 持久化供应商原生续接资料，恢复时从 `savedCheckpoint` 读取。通过 `readVersion(version_id)` 读取固定版本，`writeDraft(key, {name, bytes})` 持久化受限草稿。工具流负责参数拼接、允许清单和原生配对，Worker 负责提交。

## 项目文件与交付版本

- Worker 将运行草稿、检查点和交付回执写入运行库，通过 `ProjectPort` 上传文件。项目服务保存已提交的版本并提供下载。企业环境由共享项目服务负责文件管理，Harness 按返回的固定版本 ID 读取。
- Demo 在 `DEMO_DATA` 指定的目录保存数据，默认是 `demo/data/`。`workspace.json` 保存项目和文件版本元数据，`<sha256>.blob` 保存文件内容，`harness.sqlite` 保存运行记录。备份和恢复需要使用同一时间点的数据。
- Demo 为同一任务的同名交付续接版本。退回重做后，每份文件可以按各自的版本 ID 下载。`outputs` 保留历史，`latestOutputVersionIds` 表示最近一次提交的整批文件。
- 前置任务验收后，下游 Harness 派发固定整批交付的版本 ID。MCP 的任务上下文也返回同一批版本。旧数据可通过已有回执恢复对应批次，升级前已派发的任务继续使用原有输入快照。

## 运行与恢复

PostgreSQL 的 Worker 租约使用数据库时钟，认领使用行锁和 `SKIP LOCKED`。所有运行节点共享同一 `checkpointKey`，使用 32 字节的十六进制密钥保护检查点、人工回答和草稿内容。Demo 可通过 `HARNESS_CHECKPOINT_KEY` 启用同样的加密。已结束运行的这些内容默认保留七天，到期清理，回执与事件摘要继续保留。

调用 `pauseDispatch()` 暂停扫描派发，`drain()` 等待各槽当前运行退出并停止后台循环，再关闭数据库连接。可为新进程重新启动 Runtime 并继续处理已持久化的队列。用 `store.metrics(projectId?)` 查询队列和活动租约，用 `store.eventCounts(projectId?)` 查询事件累计值。详情接口按运行读取各阶段、用量、错误码和交付标识。

在同一恢复点保存运行库、项目库和文件卷。恢复到空目录或新库，核对文件哈希、待处理队列、提交回执和所用密钥，再启动工作进程。版本回滚配对使用对应程序、数据库快照、文件卷和密钥。SQLite 回归已演练配套快照恢复。正式项目库、外部文件卷和企业发布包的联动仍需在试点环境验收。
