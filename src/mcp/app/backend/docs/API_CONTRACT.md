# 本机应用接口

本节描述当前可运行的 B 侧实现。共享字段仍处于 Draft，联合评审见 [三份草案](../contracts/README.md)。

- `GET /api/health` 返回服务、主机 ID 和本次运行的实例 ID。`GET /api/projects` 列出当前浏览器可访问的项目。`GET /api/connection` 返回实际本机状态、已接入的传输状态及有权查看的 Agent 绑定。
- `POST /api/commands/<operation>` 接受 `{ "input": {}, "idempotency_key": "…" }`。写请求需提供操作键。公开邀请预览与兑换还需在外层传 `invite`。兑换用项目级 HttpOnly Cookie 返回设备会话。
- `POST /api/agent/commands/<operation>` 使用独立 Agent Bearer 凭据，允许 [夹具中的七个管理员命令](../contracts/fixtures/agent-tools.json)。首次成功转发后主机记下实际调用时间。
- `POST /api/agent-bindings` 需要负责人浏览器会话。以 `{"action":"create","host":"Claude Code"}` 签发绑定。宿主名称用于显示和撤销时辨认，可为任意 1 至 100 字符的有效显示名称。
- `POST /api/receipt` 与 `POST /api/agent/receipt` 按授权主体、命令、项目范围和操作键查回执。建项前的命令可省略项目 ID。
- 远端成员通过其本机的 `POST /api/receipt` 查询远端项目的写入结果。请求包含 `project_id`、`operation` 和原写入的 `idempotency_key`。本机将查询转发给项目主机，并复用项目成员授权。
- `GET /api/events?project_id=…&after=…` 支持 `Last-Event-ID`，发送 `ready`、`change`、`reset`、`authorization_lost`。事件顺序以游标为准。快照内同带当前游标。
- `POST /api/files/access` 接受项目 ID、版本 ID 和 `operation`。下载与复制由已授权组件处理，启停服务器做种需要项目负责人权限。

失败响应包含 `error.status`、`error.code`、`error.details`。未认证为 401，无角色权限为 403，授权范围外对象为 404，修订或重复使用冲突为 409，输入校验为 422，缺少已配置组件为 503。详细场景见 [联调交接](HANDOFF_A_B.md)。
