# 核心业务接口

**状态** Draft · draft-1  
**责任人** A / B

成员端和管理员 MCP 共用同一组核心命令。项目权限与设备会话由主机判定，访问控制覆盖对象、事件和回执。下面的对象字段与命令名称用于 A、B 评审。

| 对象 | 字段候选与语义 |
| --- | --- |
| 项目 | `project_id`、`name`、`goal`、`plan_rev`。主机持有权威项目记录。 |
| 项目成员与占位 | `project_id`、`member_id`、`membership_state`、`display_name`、`handle`、`job_title`、`role`。占位认领沿用原 ID，岗位标签独立于系统权限。 |
| 邀请 | `invite_id`、`project_id`、可选 `target_member_id`、`expires_at`、`state`。普通邀请在兑换时创建成员，定向邀请保留占位身份。秘密以验证值保存，过期、已用和撤销的邀请无法再兑换。 |
| 设备会话 | `session_id`、`project_id`、`member_id`、`expires_at`、`revoked_at`。设备可独立撤销，访问范围绑定项目。 |
| 成员倾向 | `project_id`、`member_id`、`strengths`、`preferences`、`constraints`。按稳定成员 ID 维护。 |
| 任务、依赖与修订 | `project_id`、`task_id`、`assignee_member_id`（可为 `null`）、`state`、`weight`、`task_rev`。依赖由 `task_id` 和 `depends_on_task_id` 表示，限定在项目内。`plan_rev` 表示项目计划快照修订，独立于任务修订。 |
| 文件与版本 | `project_id`、`file_id` 标识逻辑文件。`version_id` 标识不可变版本，记录任务、登记成员、名称、类型、大小及受控的种子元数据引用。 |
| 完成记录 | `completion_id`、`project_id`、`task_id`、`task_rev`、`member_id`、可选 `version_id` 与说明。直接完成或绑定固定版本后完成均计入进度，重开时保留历史版本及完成记录。 |
| 项目进度 | `project_id`、`completed_tasks`、`total_tasks`、`completed_weight`、`total_weight`。由当前有效计划导出。空计划显示待规划，文件做种可用性单独更新。 |
| 操作事件 | `project_id`、`cursor`、`type`、`actor_member_id`（按主体类型扩展）、`occurred_at`、对象引用和结果摘要。事件不带明文凭据。 |
| 操作键及回执 | `idempotency_key`，按可信主体与操作隔离，现有项目操作还绑定项目范围。回执绑定规范化请求和原业务结果。 |

管理员 MCP 映射为 `create_project`、`get_project_context`、`add_member_slots`、`create_invite`、`set_member_preferences`、`apply_task_plan` 和 `get_project_progress`。成员端需要兑换邀请、读取本项目、直接完成或登记交付并完成。另由项目负责人发起重开、修改计划与撤销授权。命令名称与 HTTP 路径各自在评审中确认。

写命令使用 `idempotency_key`。同一作用域、同键同参且仍获授权时返回原结果，同键异参返回 409。主机先校验授权，再在作用域内完成回执检查及修改。新业务写入、操作回执及事件在同一事务内提交。计划写入检查提交者的 `plan_rev`，单任务写入检查 `task_rev`，冲突时提供授权范围内的当前修订。拒绝自依赖、未知任务、循环与跨项目引用。邀请兑换的有效性和写入在同一事务内校验。

候选错误形状为 `{ status, code, details }`。状态码 401 表示未认证或会话失效，403 表示权限不足，404 表示对象不存在或不可见，409 表示版本或操作键冲突，422 表示字段或业务校验失败。

**待确认事项** ID 编码、操作键规范化与保留周期、回执查询入口和返回范围、修订增长条件、任务依赖的完成限制、事件游标重放及快照边界、成员和任务状态字典、种子元数据引用格式。固定示例见 [业务夹具](fixtures/core-domain.json)。
