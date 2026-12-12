# Neral Harness 后端验证记录

日期为 2026-12-07。HTTP、SQLite、PostgreSQL 和负载测试使用独立临时数据及合成任务。

| 验收范围 | 入口 | 环境与证据 |
| --- | --- | --- |
| 兼容性基线 | `node harness-dev/workflow.mjs Baseline` | 真正的 Demo HTTP 与 MCP stdio 进程。验证登录、项目隔离、文件版本、手动 Harness、依赖和进度。 |
| H01、H02、H03 | `npm test --prefix harness` | 本机 HTTP Demo、SQLite 多连接和重启。验证离线手动和自动交付、旧 `runAt` 接管、先交付后验收、旧存储升级及退回重派。 |
| H05、H06 | 同上 | Worker 子进程在写入前、写入后回执前、确认版本后、提交成功后实际退出。恢复后每项任务保留一次有效文件发布和一次提交。覆盖外部回执未知、过期 fence、预算耗尽、重复恢复、规格变更及取消竞态。 |
| H09 | `node harness/test/with-postgres.mjs` | 临时 PostgreSQL 18.7、两个独立 RunStore、同样的四个进程崩溃点、数据库时钟租约和加密检查点。项目端为进程内夹具。 |
| H10 | `npm test --prefix harness` | 两项目隔离、运行中排空、SQLite 与项目数据成对备份并恢复到空目录。核对已发布文件哈希，继续处理未决任务。 |

## 合成负载

执行 `npm run load --prefix harness`。环境为 Windows、AMD Ryzen 9 9955HX、32 个逻辑线程、约 15 GiB 可见内存，2 个 Worker，内存 SQLite、合成项目服务与模拟模型。每个项目 500 项就绪任务，共 20 个项目、50 名模拟成员。负载脚本区分合成任务就绪、入队与领取时间，并单独计量模拟推理时延。

| 指标 | 结果 |
| --- | --- |
| 发现并持久化 10,000 项派发 | 797 ms |
| 就绪到首次领取 P95 | 40.717 s |
| 入队到首次领取 P95 | 39.960 s |
| 模拟推理 P95 | 14 ms |
| 运行总耗时 | 42.856 s |
| 有效提交数 | 10,000，每项目 500 |
| 测试结束时队列、等待人工、失败、过期或接管的租约 | 均为 0 |
| 429 和 503 重试事件 | 均为 0 |

10,000 项任务在测试开始时同时就绪，排队时延包含并发上限造成的等待。

## 企业试点验收

正式共享项目服务和企业模型路由需由 B 接入。部署包、禁公网环境中的实际模型调用、正式项目验收、企业数据库与文件卷成对恢复及版本回滚的结果，待企业试点记录。在线进度刷新与规则重排的 P95 需要在正式共享服务测量。

## A/B 合并回归

2026-12-07 在 Node.js 24.22.1 复测。

| 命令 | 本次结果 | 环境 |
| --- | --- | --- |
| `npm test --prefix harness` | 46/46 通过，零跳过。覆盖重启恢复、工具流截断、模型协议、Run API 权限和幂等、Demo 任务联调。 | 临时 SQLite、真实 Demo/API/Worker 进程、本机 HTTP 模型和项目替身。 |
| `node harness-dev/workflow.mjs Baseline` | 通过。覆盖登录、项目隔离、文件版本、MCP stdio、Harness、任务依赖与加权进度。 | 真实 Demo HTTP 与 MCP stdio 进程，使用临时数据。 |

合并测试启动独立 API 与 Worker 子进程，从共享项目替身领取任务并读固定输入版本。模型替身提问后停止 Worker，API 接受回答并校验重复提交，重启 Worker 后继续模型对话、上传和提交。项目只收到一次提交，任务进入待验收。

本次未复跑 H09 PostgreSQL，也未构建或启动 Docker 镜像。企业试点需确认[共享服务运行控制契约](contracts/contract-gaps.md)，实测企业模型、正式身份授权、禁公网部署和成对备份恢复，再填入离线镜像实际摘要与发布证据。[部署手册](deploy/deploy.md)

## Agent 沙箱回归

接入工具沙箱后，`npm test --prefix harness` 为 49/49 通过，Demo/MCP 基线通过。受限子进程实际尝试读取、覆盖测试服务器文件和启动其他进程，三个动作均被拒绝。相同文件名的合法草稿只经 Worker 持久化回调保存，测试文件内容保持原样。路径越界、取消和沙箱不可用均未写入草稿。

H08 启动独立沙箱、API 和 Worker 进程，经 Windows 本地管道完成真实工具调用与恢复提交。Linux Compose 的断网、只读挂载及资源限制待部署环境实测。

## 开源插件回归

`npm test --prefix harness` 最终通过 51/51，Demo/MCP 基线通过。串行回归也通过 51/51。此前与外部包安装并行运行时，两个已有的 H05 子进程超过 7 秒超时，单独复跑均通过。

- 插件联调用真实子进程、回环 HTTP、临时管道和 SQLite。Worker 在同一任务内调用 stdio MCP 与 Streamable HTTP MCP，读取 Skill 参考文件，运行登记的命令并提交一次待验收文件。用例也核验了任务授权、参数校验、HTTP 会话关闭和取消后清理工作区。
- 在临时目录安装了开源 `@modelcontextprotocol/server-filesystem@2.4.2`，通过 Harness 插件宿主实际发现并调用 `list_directory`，读取一个合成文件所在的临时目录。
- 校验了插件 Compose YAML 和两个 JSON 示例的解析。Linux 插件容器的启动与隔离效果待部署环境实测。

## Git 仓库开发回归

2026-12-08 在 Windows、Node.js 24.22.1 上运行 `npm test --prefix harness`，52/52 通过。`node harness-dev/workflow.mjs Baseline` 的 Demo 和 MCP 基线通过。

仓库集成测试使用真实 Git、已登记的 Node 检查命令、本地管道、加密 SQLite 检查点和模型回放。测试在检查失败后编辑代码，等待人工回答并重新打开运行库，恢复后创建新文件。旧检查结果无法放行新的 Diff。测试在独立检出中应用交付 Patch 并重跑检查，确认原仓库保持干净，临时工作区清理完毕。路径越界和创建 Git 忽略文件均被拒绝，检查生成的临时文件未进入 Patch。

仓库宿主 Compose YAML 和两个 JSON 示例通过解析与配置检查。真实模型路由和 Linux 容器隔离仍需在部署环境联调。

## A/B 文件交付回归

`npm test --prefix harness` 通过 53 项，`node harness-dev/workflow.mjs Baseline` 通过。H08 使用本地 Demo、Worker、SQLite 和模型替身验证两份文件先提交、退回，再按相反顺序重新提交。两份文件分别续为 v2，v1 和 v2 均可按版本 ID 下载。前置任务验收后，下游任务读取了最新一轮交付的两份文件。

## B 模块独立验收与 A/B 共同回归（2026-12-10）

在 `Neral-A模块交接包-2026-12-10` 基础上补齐 B 模块需求与根契约对齐，2026-12-10 在 Windows、Node.js v26.13.0、SQLite 3.54.0、Git 2.56.0 断公网环境复测：

| 命令 | 结果 | 覆盖范围 |
| --- | --- | --- |
| `node harness-dev/workflow.mjs Baseline` | 通过 | 根契约 `Task`/`Run`/`Claimed`/`Resume`/`LeaseOp`/`SubmissionIn` 与 `POST …/submissions` 预检，Demo HTTP + MCP stdio 冒烟 |
| `npm test --prefix harness`（16 个测试文件） | **76/76 通过**，零跳过 | H01–H08、H10、沙箱、插件、仓库开发、修复回归、会话及 `module-b-acceptance.test.mjs`（记住要求保留标题、跨项目拒绝与审批门控、超时/404 脱敏日志、两版交付与授权验收、多进程重启恢复与配对备份） |
| `node harness/test/pilot-load.mjs` | 通过 | 50 成员 × 20 项目 × 500 任务（10,000 有效提交，0 失败/过期/429/503，总耗时 77.95 s） |
| `node --test harness/web/workbench-browser.test.mjs`、`node harness/web/mock/smoke.mjs`、`node harness/web/mock/ai-smoke.mjs` | 全部通过 | 浏览器工具、模拟服全链路与 AI 模型接入 |

详见 [B 模块交付与联调](../harness-dev/B模块交付与联调.md) 与 [2026-12-10 发布验收记录](deploy/release-evidence-2026-12-10.md)。真实企业内网模型、真实共享项目服务、PostgreSQL 实机（H09）、Linux 离线镜像封板及联网前端 `dist/` 构建仍按外部环境缺项单独跟踪。
