# Neral Harness H09/H10 发布验收记录（2026-12-10 B 模块本机基线）

A/B 整合后已通过前端生产构建、Chromium 回归和桌面代理回归。本页保留 B 交接时的验收结果，最新本机结果见 [A/B 整合后复验](../../harness-dev/B模块交付与联调.md#ab-整合后复验)。

| 发布信息 | 填写 |
| --- | --- |
| 版本、源修订、日期与时区 | `neral-b-handoff-2026-12-10`（基于 `Neral-A模块交接包-2026-12-10`）｜ 2026-12-10 UTC+8 |
| 架构、应用/Node/PG 镜像摘要与归档 SHA-256 | `PENDING_EXTERNAL_ENV`（待 Linux 制包机锁定三镜像摘要与归档 SHA-256） |
| 项目库与运行库迁移版本 | 运行库迁移 `001`–`004`（含 `004-conversations.sql`）；共享项目库待目标环境确认 |
| 固定版本 deploy.md、内网 HTTPS 入口、登录方式、成员加入说明 | 见 `harness/deploy/deploy.md`；内网入口与登录方式 `PENDING_EXTERNAL_ENV` |
| 试点机器、环境标识、执行人与复核人 | 本机离线验证：Windows / AMD Ryzen AI 9 H 465 / 24 GiB / Node.js v26.13.0 / SQLite 3.54.0 / Git 2.56.0；执行人：开发者 B |
| 放行状态、签署人、日期、证据包归档位置 | **本机离线基线通过；目标企业环境放行待外部联调补齐** ｜ 2026-12-10 ｜ `harness-dev/B模块交付与联调.md` |

## 1. 离线自动化与回放

2026-12-10 在断公网本机执行以下累积回归，全部后端回归 76/76 通过（零失败、零跳过）。

| 范围 | 命令 | 验收 | 结果与证据 |
| --- | --- | --- | --- |
| 契约与 Demo/MCP 基线 | `node harness-dev/workflow.mjs Baseline` | OpenAPI 核心类型与路径、`demo/smoke.mjs`、SQLite 3.54.0 | `PASS` ｜ 退出码 0，2026-12-10 |
| H01 模板与旧数据 | `node --test harness/test/H01.test.mjs` | 单份可下载版本、旧数据读取、未验收 20%、验收后 50% | `PASS` ｜ 2/2 通过，2026-12-10 |
| H04 确定性回放 | `node --test harness/test/H04.test.mjs` | 两轮往返、同轮两工具、分片 JSON、未知工具、越权版本、输出上限、预算耗尽 | `PASS` ｜ 12/12 通过，2026-12-10 |
| H06 人工介入与取消 | `node --test harness/test/H06.test.mjs` | 等待释放槽位、重启、重复回答、过期步骤 409、取消后无迟到提交 | `PASS` ｜ 5/5 通过，2026-12-10 |
| H07 路由和协议回放 | `node --test harness/test/H07.test.mjs` | 三家协议及内网 Chat、并行工具、工具失败、限流、半截参数、两轮恢复、内网失败无公网转发 | `PASS` ｜ 11/11 通过，2026-12-10 |
| H08 HTTP 契约替身 | `node --test harness/test/H08.test.mjs` | 成功响应及 401/403/404/409/422，跨项目隔离、两版交付与回执 | `PASS` ｜ 4/4 通过，2026-12-10 |
| H09 PostgreSQL | `npm run test:postgres --prefix harness` | 两进程争用、数据库时间租约、旧 fence 拒绝、迁移、崩溃 | `PENDING_EXTERNAL_ENV` ｜ 本机未安装 PostgreSQL 实例，待目标 PG 环境实测 |
| H10 离线试点与恢复 | `node --test harness/test/H10.test.mjs` | 双项目隔离、运行中排空、SQLite 与文件成对备份恢复 | `PASS` ｜ 3/3 通过，2026-12-10 |
| B 独立验收与 A/B 共同回归 | `node --test harness/test/module-b-acceptance.test.mjs` | 记住要求保留标题、跨项目拒绝与批准门控、超时/404 脱敏日志、两版交付授权验收、多进程重启恢复与配对备份 | `PASS` ｜ 6/6 通过，2026-12-10 |
| 沙箱/插件/仓库/会话/修复回归 | `node --test ...`（全量 16 测试文件） | 全量累积回归 | `PASS` ｜ **76/76 通过**，耗时 4.93 s，2026-12-10 |
| 网页端零依赖模拟服与单测 | `workbench-browser.test.mjs` + `mock/smoke.mjs` + `mock/ai-smoke.mjs` | 浏览器工具、模拟服全链路、模型接入与密钥掩码 | `PASS` ｜ 全部通过；`npm run build` 与浏览器回归因断公网无 Vite/TS 记为 `NOT_RUN` |

## 2. 企业内网真实模型两轮工具调用

**状态** `PENDING_EXTERNAL_ENV`（本机已完成 `127.0.0.1` 回环内网 Chat Completions 替身与真实 `worker-main.mjs` 两轮/三轮工具调用验证；待接入目标企业内网真实 LLM 端点后补填实测记录）。

## 3. 云供应商支持矩阵

| 适配器 | 离线回放状态 | 在线支持状态 | 验证重点与证据 |
| --- | --- | --- | --- |
| OpenAI Responses | `OFFLINE_REPLAY_PASS` | `LIVE_PENDING` | `call_id` 与函数结果配对、`previous_response_id` 恢复、截断零执行、429 映射（`H07.test.mjs` 2026-12-10） |
| Anthropic Messages | `OFFLINE_REPLAY_PASS` | `LIVE_PENDING` | 签名 `thinking` 与 assistant 内容块、`tool_use.id`、`tool_result`、`max_tokens` 零执行、429 映射（`H07.test.mjs` 2026-12-10） |
| Google Gemini | `OFFLINE_REPLAY_PASS` | `LIVE_PENDING` | Part 顺序、`thoughtSignature`、`functionResponse`、非终态流拒绝、429 映射（`H07.test.mjs` 2026-12-10） |

## 4. 共享项目服务

| 验收项 | 状态 | 结果与证据 |
| --- | --- | --- |
| H08 与 B-4 契约替身 | `PASS` | `H08.test.mjs`（4/4）与 `module-b-acceptance.test.mjs`（6/6），覆盖 401/403/404/409/422、幂等回执查询、两版交付与角色验收 |
| 真实共享项目服务 | `PENDING_EXTERNAL_ENV` | 待目标环境提供真实共享服务入口与 SSO/OIDC 自省端点 |
| 重复提交 | `PASS`（本机替身） / `PENDING_EXTERNAL_ENV`（真实服务） | 本机验证同幂等键重复提交查回原 `submission_id`，最终交付数 1 |
| 契约差异 | 部分已对齐 / `PENDING_EXTERNAL_ENV` | 根契约已对齐 `Task`、`Resume`、`LeaseOp`、`SubmissionIn`、`POST …/submissions` 与 `/conversation`；`harness-control/*` 待共享组确认 |

## 5. 禁公网部署、备份与空卷恢复

| 验收项 | 状态 | 结果与证据 |
| --- | --- | --- |
| Compose 与配置模板静态校验 | `PASS` | `B-5` 校验 `compose.yaml`、`compose.plugins.yaml`、`compose.coding.yaml` 及 6 份 JSON 配置模板全部合法解析 |
| 空环境镜像导入与启动 | `PENDING_EXTERNAL_ENV` | 待 Linux 制包机锁定镜像摘要与断公网宿主启动验证 |
| 网络出口阻断与容器隔离 | `PENDING_EXTERNAL_ENV` | 待 Linux 宿主防火墙与容器公网探针实测 |
| 脱敏日志验证 | `PASS`（本机多进程） / `PENDING_EXTERNAL_ENV`（容器） | `B-3` 与 A/B 共同验收实测按 `task_id` 查得结构化日志，密钥/令牌/正文零泄漏 |
| 同一恢复点备份与空卷恢复 | `PASS`（SQLite 成对恢复） / `PENDING_EXTERNAL_ENV`（PG + 外部文件卷） | `H10.test.mjs`、`conversation.test.mjs` 与 `module-b-acceptance.test.mjs` 实测 SQLite 运行库+会话+项目文件成对恢复一致 |

## 6. 试点负载（本机合成数据实测）

2026-12-10 在 Windows（AMD Ryzen AI 9 H 465，20 线程，24 GiB，Node.js v26.13.0）执行 `node harness/test/pilot-load.mjs`（内存 SQLite、双 Worker、合成项目服务与模拟模型）：

| 指标 | 本机合成实测 | 真实环境状态 |
| --- | --- | --- |
| 规模 | 50 成员、20 项目、单项目 500 任务、合计 10,000 任务 | 达标（合成） |
| 发现与持久化耗时 | `1,090 ms` | 已记录 |
| 有效提交数 | `10,000`（每项目精确 `500`） | 无重复/漏交 |
| 模拟推理 P95 | `22 ms` | 真实模型推理待测 |
| 就绪到首次领取 P95 / 入队到首次领取 P95 | `74,364 ms` / `73,327 ms`（10,000 项同时就绪的双 Worker 排队耗时） | 真实并发待测 |
| 总耗时 | `77,947 ms` | — |
| 失败 / 过期租约 / 429 / 503 / 结束时队列 | 均为 `0` | — |
| 在线进度刷新 P95（≤ 2 s）与规则重排 P95（≤ 5 s） | `PENDING_EXTERNAL_ENV` | 需在真实共享项目服务实测 |

## 放行签署

- [ ] 禁公网环境至少一条获准真实内网路由完成两轮工具调用（`PENDING_EXTERNAL_ENV`）。
- [ ] 一个真实共享项目从分工走到人工验收（`PENDING_EXTERNAL_ENV`）。
- [x] 本机回归验证两次重复提交只有一份有效交付（真实共享服务待复测）。
- [x] 本机回归验证运行库、会话与文件成对恢复一致（PG 与外部文件卷待实机演练）。
- [ ] 真实共享服务试点负载与三家云适配按目标环境确认放行级别。

放行决定：`本机离线基线通过，待外部环境联调后放行`　执行人：`开发者 B`　日期：`2026-12-10`
