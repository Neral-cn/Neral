# P1 从本机交付到项目审核：可行链路与缺口

> 只读审查，基于 worktree `P1-worktrees/fable` 的 Neral web 源码。本文不把本地验收当作项目审核；未改任何代码。

## 0. 结论

- 项目内的**提交 → 审核**链路是完整可用的：领取任务（lease）→ 三步上传文件版本 → 提交交付（submission）→ 管理员/验收人 accept/return。
- P1 的**本机交付产物本身不会进入项目审核**：必须先作为项目文件版本上传，且提交时必须有“已领取的 mcp 任务”的 lease；本地验收记录不会写进项目 submission。
- 现成代码里**没有**“本地交付一键转入项目审核”的 API/UI；只能人工在项目的 TaskDetail 里领取、上传、提交，或后续新增桥接（本次未做）。

## 1. 可直接复用的 UI 链路

| 步骤 | UI（文件:行） | API | 服务端校验（文件:行） |
|---|---|---|---|
| 领取任务 | `web/src/pages/TaskDetail.tsx:132-146, 175-178` | `POST /projects/{p}/tasks/{t}/claims` | `submitTask` 前的 `claimTask` `selfhosted/server.mjs:1240-1260`：任务必须 `executor=mcp`、`state=ready`、owner 本人或 manager；写 lease（lease_id/fence/120s） |
| 上传文件 | `web/src/pages/TaskDetail.tsx:345-438` 的 SubmitDialog；`web/src/lib/upload.ts:20-56` | `POST /projects/{p}/uploads` → `PUT .../content` → `POST .../commit` | 路由 `server.mjs:1868-1870`；`initUpload:1360-1390`（类别 plan/input/code/report/other、大小上限、必须 SHA-256、file_id/base_version_id 必须同文件）；`uploadContent:1396-1450`（流式写入并校验大小与哈希）；`commitUpload:1450+`（生成不可变版本） |
| 提交交付 | `web/src/pages/TaskDetail.tsx:370-412`（POST 在 392） | `POST /projects/{p}/tasks/{t}/submissions` | `submitTask:1310-1323`：`requireLease`（task_rev + lease_id + fence + 未过期 + 同用户，`server.mjs:754-763`）；`file_version_ids` 非空且必须属于本项目；summary ≤1000；任务置 `in_review` |
| 验收 | `web/src/pages/TaskDetail.tsx:441-470`（POST 在 456） | `POST /projects/{p}/tasks/{t}/reviews` | `reviewTask:1325-1351`：仅 manager/reviewer（`canReview:470-473`）；task_rev 一致；submission 必须 in_review；decision=`accept/return`；note ≤500；accept→accepted，return→ready/planned |
| 查询 | TaskDetail 加载 submissions；Files 页 | `GET .../submissions`（1863）、`GET .../file-versions`（1871）、`GET .../file-versions/{id}/content`（1872） | `listSubmissions:1230-1234`；`listFiles:1522-1533` |

前端 API 封装：`web/src/api/client.ts` 的 `api/write/useRetryableWrite`，上传用 `web/src/lib/upload.ts` 的 `uploadFile()`（带幂等键与断点续传状态）。

## 2. 补丁 API（计划修订）

- 路由：`PATCH /projects/{p}/plan`（`server.mjs:1853`，`replayRole: manager`）。
- 处理：`patchPlan` `server.mjs:1056-1140`。
  - 必须 manager；`base_plan_rev` 必须等于当前 `plan_rev`，否则 409 `STALE_REV`；`base_edit_seq` 必须匹配，否则 409 `EDIT_CONFLICT`。
  - `ops` 为 add/edit/remove 数组 + `reason` ≤200；已验收任务禁止改执行规格；涉及 running/in_review 的规格变更会把任务退回 planned 并作废未决交付（`rejectOpenSubmissions`）。
  - 成功后 `plan_rev`/`edit_seq` 自增，写 kind=`patch` 的计划作业。
- UI：`web/src/pages/Plan.tsx:140` 以 `base_plan_rev`/`base_edit_seq` 发 PATCH；`:235` 显示版本冲突提示。

## 3. 角色与版本校验

- 角色集合：`ROLES = manager/member/reviewer`（`server.mjs:31`）；成员 `project_role` 入参校验（`:957`）；验收仅 manager/reviewer（`canReview:470-473`）。
- 版本与并发：任务 `task_rev` + lease `lease_id/fence` + 过期时间（`requireLease:754-763`）；文件版本不可变，上传时 `file_id/base_version_id` 必须属于同一文件（`initUpload:1370-1376`）；内容写入重新核对大小/SHA-256（`uploadContent`）；提交时逐项校验版本属于本项目（`submitTask:1315-1316`）；计划补丁用 `plan_rev + edit_seq` 双游标。
- MCP Agent 的 operator/agent_scopes 在 `src/mcp/app/backend/src/api/host-access.mjs`（operator_bindings、agent_scopes），那是**主机侧 Agent 授权**，与项目提交/审核的角色校验不是同一条链路；项目审核只认项目成员角色。

## 4. P1“本地交付 → 项目审核”真实可做的操作

1. 在项目里确定一个 `state=ready`、`executor=mcp`、owner 为当前用户（或 manager 代领）的任务。
2. 打开 TaskDetail → 领取任务 → 在 SubmitDialog 里把本地产物作为 `report`（或 `code`）类文件上传；上传是三段式并自动生成不可变版本。
3. 勾选文件版本、填写交付说明（≤1000 字）→ 提交；任务进入 `in_review`。
4. 由 manager/reviewer 在 TaskDetail 验收：通过则 `accepted`，退回则任务回到 `ready/planned` 并记录 note。

限制：单文件大小受 `maxUploadBytes` 限制；上传必须带正确 SHA-256（`uploadFile()` 已处理）；summary/note 有长度限制；审核人必须有 manager/reviewer 角色。

## 5. 缺口（不能当作已接通）

1. **没有“本地交付→项目 submission”的一键 API**。本地验收/报告不是项目 submission，必须上传为项目文件版本后走 `submissions`。
2. **提交必须带有效 lease**。没有已领取的 `executor=mcp` 任务无法提交；`claimTask` 明确拒绝非 mcp executor，coding 任务不能走这条路。
3. **无任务关联的本地产物无法挂到审核**：submission 绑定 task_id + task_rev，必须先有任务。
4. **本地 UI 与项目 TaskDetail 无深链/共享状态**：目前只能在项目窗口手动领取、上传、提交；P1 若要做“一键转审核”，需要新增桥接 API（本次未实现，也不能在 HANDOFF 外改代码）。
5. **审核结论只存在项目侧**：accept/return 写入项目 submission 与事件流；本地“验收”状态不会被项目读取，反之亦然。

## 6. 证据索引

- `web/selfhosted/server.mjs`：路由表 1846-1880；`claimTask` 1240-1260；`submitTask` 1310-1323；`reviewTask` 1325-1351；`patchPlan` 1056-1140；`initUpload` 1360-1390；`uploadContent` 1396-1450；`commitUpload` 1450+；`listFiles` 1522-1533；角色 31/470/957；`requireLease` 754-763。
- `web/src/pages/TaskDetail.tsx`：提交对话框 345-438；验收对话框 441-470；领取 132-146、175-178。
- `web/src/lib/upload.ts`：三步上传 20-56。
- `web/src/pages/Plan.tsx`：PATCH 计划 140；版本冲突提示 235。
- `web/src/api/types.ts`：`Submission` 205-216、`FileVersion` 230-245、`TaskState` 6。
- `src/mcp/app/backend/src/api/host-access.mjs`：operator_bindings / agent_scopes（与项目审核角色分离）。

## 7. 项目审核桥接（P1 追加，2026-12-29）

协议：`window.neralDesktop.readDelivery(projectId: string, taskId: string, rev: number): Promise<null | { id: string; result: string; rev: number }>`
语义：只读返回“已在本机批准、且任务版本一致”的最新交付摘要；没有则 null。

实现（仅 `web/src/pages/TaskDetail.tsx`）：
- 在 SubmitDialog 内用**局部结构类型**访问 `window.neralDesktop.readDelivery`，不声明全局 Window 类型；`ProjectShell.tsx` 的可选方法与 preload 由 Pi 负责。
- 仅当 `leaseIsLive(lease)` 且 `readDelivery` 可用时显示「读取本地交付」按钮；读取结果先进入预览（id / rev / result），不写库。
- 预览后必须再点「上传为报告文件」才调用现有 `uploadFile(projectId, file, 'report')` 生成不可变版本并自动勾选；上传复用原提交/审核流程，**绝不自动提交**。
- 摘要填充：上传成功后仅当交付说明为空时填入 result（截 1000 字）；已有内容一律不覆盖。
- 版本防护：`useEffect` 依赖 `task.id/task.task_rev`，任务版本变化立即清空预览；导入前再次校验 `delivery.rev === task.task_rev`；上传仍受 lease 与既有 `STALE_REV` 校验。
- 失败/边界：读取 null 时提示“需本机已批准且版本一致”；上传失败保留预览可重试；成功后清空预览避免重复导入。

验证：
- 使用主仓 `typescript` 对 worktree 执行 `tsc -p tsconfig.json --noEmit`，退出码 0（临时 junction `node_modules` 已删除，主仓依赖未改）。
- 未构建、未打包、未推送；本桥接只读写本地交付摘要与项目文件上传，审核仍走 `POST .../reviews`。
- 缺口：真实 `readDelivery` 的实现与 preload 暴露不在本 worktree 的授权范围，需 Pi 接入；未接入时按钮不显示，无降级路径。
