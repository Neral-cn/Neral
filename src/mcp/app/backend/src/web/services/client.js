const messages = {
  SESSION_INVALID: "当前设备授权已失效。请使用负责人提供的有效邀请。",
  OPERATOR_REQUIRED: "请从 Neral 本机启动器打开工作台以取得负责人授权。",
  OWNER_REQUIRED: "此操作需要项目负责人授权。",
  TASK_NOT_ASSIGNED: "只有当前任务负责人可以标记完成。",
  PROJECT_NOT_FOUND: "这个项目不存在或当前设备无权访问。",
  TASK_NOT_FOUND: "这个任务不存在或当前设备无权访问。",
  REVISION_CONFLICT: "已有更新。请读取当前版本后重新提交。",
  IDEMPOTENCY_CONFLICT: "该操作标识已用于其他内容。请核对当前数据。",
  DEPENDENCY_CYCLE: "前置任务形成了依赖循环。",
  DEPENDENCY_UNAVAILABLE: "所选前置任务已归档、已移除或不属于本项目。",
  HANDLE_TAKEN: "该代号在项目中已使用。",
  REMOTE_UNAVAILABLE: "暂时连不上项目主机。确认主机在线后重试。",
  INVALID_INVITE: "请检查邀请格式。",
  INVITE_NOT_FOUND: "邀请无效或无法找到。",
  INVITE_USED: "邀请已经使用。",
  INVITE_EXPIRED: "邀请已经过期。",
  INVITE_REVOKED: "邀请已经撤销。",
  INVITE_INACTIVE: "邀请目前不可使用。",
  SLOT_ALREADY_CLAIMED: "该成员占位已被认领。",
  INVITE_TARGET_UNAVAILABLE: "邀请对应的成员目前无法取得授权。",
  FILE_PROVIDER_UNAVAILABLE: "本机没有可用的授权私有文件组件。",
  AGENT_BINDING_INVALID: "此 Agent 绑定已失效。",
  FORBIDDEN: "当前身份无权执行该操作。",
  INVALID_INPUT: "请检查填写内容。",
  TASK_NOT_OPEN: "该任务已经完成或归档。",
  TASK_NOT_COMPLETED: "该任务目前未完成。",
  CONNECTION_LOST: "无法连接当前主机。恢复连接后可重试刚才的操作。",
};

export class ApiError extends Error {
  constructor(code, status, details = {}) {
    const field = code === "INVALID_INPUT" && details.field ? " " + details.field : "";
    super((messages[code] ?? ("操作失败（" + code + "）")) + field);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

async function request(path, body) {
  let response;
  try {
    response = await fetch(path, {
      credentials: "same-origin",
      ...(body === undefined ? {} : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      }),
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    throw new ApiError("CONNECTION_LOST", 0);
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(result.error?.code ?? "HTTP_" + response.status, response.status, result.error?.details);
  return result;
}

const submissions = new Map();

export const client = {
  get(path) { return request(path); },
  post(path, payload) { return request(path, payload); },
  query(operation, input, invite) {
    return request("/api/commands/" + operation, { input, ...(invite ? { invite } : {}) });
  },
  async command(operation, input, invite) {
    const signature = JSON.stringify([operation, input, invite]);
    const key = submissions.get(signature) ?? crypto.randomUUID();
    submissions.set(signature, key);
    try {
      const result = await request("/api/commands/" + operation, {
        input, idempotency_key: key, ...(invite ? { invite } : {}),
      });
      submissions.delete(signature);
      return result;
    } catch (error) {
      if (error.status > 0 && error.status < 500) submissions.delete(signature);
      throw error;
    }
  },
};

export function subscribeToProject(projectId, initialCursor, { invalidate, status, expired }) {
  const query = new URLSearchParams({ project_id: projectId, after: initialCursor });
  const source = new EventSource("/api/events?" + query);
  let cursor = initialCursor;
  source.addEventListener("ready", () => status("online"));
  source.addEventListener("change", (event) => {
    const batch = JSON.parse(event.data);
    if (batch.cursor <= cursor) return;
    cursor = batch.cursor;
    invalidate(cursor);
  });
  source.addEventListener("reset", () => {
    source.close();
    invalidate(null);
  });
  source.addEventListener("authorization_lost", () => {
    source.close();
    status("unauthorized");
    expired();
  });
  source.addEventListener("error", () => status("reconnecting"));
  source.addEventListener("stream_error", () => status("reconnecting"));
  return () => source.close();
}
