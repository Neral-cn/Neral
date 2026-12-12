# Harness 与共享项目服务的接口差异

基本字段、路径和返回码以 [根目录 OpenAPI](../../项目协作核心接口.openapi.json) 为准。正式适配器用任务的 `id`、`task_rev`、`input_version_ids` 建立快照。领取只在请求体传 `task_rev`，续租传 `LeaseOp`。文件字节走 `file-versions/{version_id}/content`。上传使用 `name`、`category=report`、`size_bytes`、`sha256`，内容 PUT 接受 204，确认时按正式契约发空 POST。提交返回的 `Submission.id` 映射为运行交付回执的 `submission_id`。

## 提交给共享组确认的运行控制接口

以下接口在本地 HTTP 替身中可联调，正式服务需确认并实现等价行为。

| 接口或字段 | 约定 |
| --- | --- |
| 服务身份 | 受限 Bearer 代表配置中的项目和 Agent。共享服务执行最终身份校验。运行时用本地项目/Agent 授权表再做限制。 |
| `GET /api/v1/harness-capabilities` | 共享服务实现运行控制语义后返回 `{"runtime_control":1}`。Worker 启动时检查，API 在 `/readyz` 检查。 |
| 就绪任务扩展 | `GET .../tasks?state=ready` 使用正式游标。提供每次派发唯一的 `dispatch_key`，或提供从零开始且在退回重做时自增的 `attempt_no`。可补充 `route_id`、`route_policy`、`data_classification`、`allowed_tools`、`approval_mode`、`approval_required_tools`、`input_manifest`。根契约已将 `Task` 与 `TaskView` 对齐并补齐 `Resume`、`LeaseOp`、`SubmissionIn` 和 `POST .../submissions`；扩展字段的最终载体仍需与共享组确认。 |
| `X-Harness-Context` | Base64URL 编码 JSON，含 `run_id`、`task_id`、`dispatch_key`、`task_rev`、`worker_fence`、`owner_id`、`agent_id`、`lease_id`、`lease_fence`、`signature`。共享服务在事务中校验任务归属、规格、租约及撤销状态。Worker fence 增长后仅同一派发可接管，等待人工后恢复也要重新领取。 |
| `GET .../tasks/{id}/harness-control/assignment` 和 `/lease` | 分别检查冻结的派发，以及当前租约。用 409 表示规格或派发变化。服务端仍需在每次写动作内校验，尤其是提交与撤销之间的竞争。 |
| `GET .../tasks/{id}/harness-control/receipts/{key}?operation=...` | 返回 `{"status":"found","receipt":{...}}`、`{"status":"absent"}` 或 `{"status":"unknown"}`。须以服务身份、路径、操作名及签名绑定回执。只有动作确认从未发生时返回 `absent`。提交回执需含 `submission_id` 和原 `file_version_ids`。 |
| `POST .../tasks/{id}/harness-control/revoke` | 复用 `Idempotency-Key`，在项目事务中撤销写入资格和未完成的上传。若项目已接受提交，则返回 `{"revoked":true,"submission":{...}}`，保留已发布交付。 |
| 运行发现与页面详情 | Harness 提供 `GET /api/v1/projects/{project_id}/runs?task_id=...` 和单个运行的 `/detail` 扩展（含步骤、事件、等待问题、待批准操作 `pending_approval`、交付摘要/改动/检查结果 `delivery`、用量 `usage` 及结构化错误 `error_detail`），并提供 `GET/POST /api/v1/projects/{project_id}/conversation`（A/B 联调私有会话接口，已写入根契约 `x-neral-extension: harness`）。标准查询、恢复、取消遵循根契约的 200/200/202 和六字段 Run，人工操作需要幂等键。 |

[H08 测试](../test/H08.test.mjs)启动真实 Harness API 和 Worker 子进程，使用临时 SQLite、合成项目数据和本机 HTTP 模型与项目替身。企业验证按[部署手册](../deploy/deploy.md)执行。

## 网页端扩展接口（已写入根契约）

网页端需要的协作与展示接口已经补进[根契约](../../项目协作核心接口.openapi.json)，版本 1.1.0，统一带 `x-neral-extension: collab` 标记，与运行控制核心接口分开：

- 身份与项目：`GET /me`、`PUT /me/profile`、`GET/POST /projects`、`GET /projects/{id}/members`、`GET/POST /agents`、`GET /projects/{id}/agents`、邀请与兑换。
- 计划：`GET/PATCH /projects/{id}/plan`、`POST /projects/{id}/plan-jobs`、`GET /projects/{id}/plan-jobs/{job_id}`、`GET /projects/{id}/templates`。
- 任务与验收：`GET /projects/{id}/tasks`、`GET /projects/{id}/tasks/{task_id}`、`GET .../submissions`、`POST .../block`、`POST .../unblock`、`POST .../reviews`。
- 进度与事件：`GET /projects/{id}/progress`、`GET /projects/{id}/events`（SSE，410 重建快照）。
- 运行设置：`GET/PUT /projects/{id}/runtime`，模型路由、执行模式（auto/approve）与工具开关；运行节点按此配置派发。
- 文件与运行：`GET /projects/{id}/file-versions`、`GET /projects/{id}/runs/{run_id}/detail`。

共享项目服务按扩展实现后，网页端把 `API_UPSTREAM` 指向它即可；`harness/web/mock` 是这些接口的参考实现。

### 模型接入与工作区扩展

根契约 1.2 追加了 `GET/PUT/DELETE /ai/config`、`POST /ai/test`、`POST /ai/chat` 与 `GET/PUT /workspace`、`POST /workspace/pick`，同样标记 `x-neral-extension`：

- 密钥只保存在本机服务端配置文件，接口只返回末四位掩码。
- `/ai/chat` 支持 `project_id`、`history` 与 `file_ids`，服务端拼装项目上下文后调用模型。
- 桌面版由主进程设置 `NERAL_DESKTOP=1`，`/workspace/pick` 才能打开系统文件夹选择框；网页版返回 501，前端退回手动填写。
