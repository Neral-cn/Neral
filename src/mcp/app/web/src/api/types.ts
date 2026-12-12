// 与《项目协作核心接口.openapi.json》对应的类型；带「扩展」标记的是前端额外需要的查询接口。

export type Executor = 'mcp' | 'harness';
/** 项目内身份。owner 是创建者且全项目唯一；admin 是额外管理员；member 是普通成员。
 *  reviewer 只保留给旧上游快照的兼容显示，新服务不再返回。 */
export type Role = 'owner' | 'admin' | 'member' | 'reviewer';
export type DataPolicy = 'internal_only' | 'cloud_allowed';
export type TaskState = 'planned' | 'ready' | 'running' | 'blocked' | 'in_review' | 'accepted' | 'cancelled';
export type RunState = 'queued' | 'executing' | 'waiting_user' | 'retry_wait' | 'succeeded' | 'failed' | 'cancelled';
export type FileCategory = 'plan' | 'input' | 'code' | 'report' | 'other';

export interface Problem {
  code: string;
  message: string;
  request_id: string;
  current_rev?: number;
  retry_after_seconds?: number;
}

export interface Profile {
  user_id: string;
  username: string;
  position: string;
  skills: string[];
  preferred_model: string;
  weekly_capacity_hours: number;
}

export interface Project {
  id: string;
  name: string;
  data_policy: DataPolicy;
  default_executor: Executor;
  plan_rev: number;
  deadline?: string | null;
}

/** 扩展：GET /projects 的列表项，带当前成员角色和进度摘要。 */
export interface ProjectSummary extends Project {
  role: Role;
  goal: string;
  created_at: string;
  percent: number | null;
  accepted_points: number;
  total_points: number;
}

/** 扩展：GET /projects/{id}/members 的列表项。
 *  former=true 是已移出成员的历史身份投影：只用于让历史任务、提交、验收和文件引用仍能显示名字，
 *  不再拥有任何项目授权；当前名册不展示这一行。 */
export type Member = Profile & {
  role: Role;
  former?: boolean;
  removed_at?: string | null;
  /** 正式后端的待加入席位：名册可见但尚未加入项目。 */
  pending?: boolean;
};

/** 扩展：项目成员管理接口在移出成员后的返回。 */
export interface MemberRemoval {
  user_id: string;
  removed_at: string;
}

/** 扩展：GET /capabilities 的能力与版本握手；旧服务没有该接口。 */
export interface Capabilities {
  api_version: number;
  features: string[];
  /** 服务端是否持久化额外管理员角色；旧服务没有该字段。 */
  member_roles?: boolean;
  project_roles?: Role[];
  transfer?: {
    /** 私有网络桥接是否可用；不可用时网页只报告等待/未连接，不伪造下载。 */
    bridge: boolean;
    /** 桥接读取的登记来源。 */
    mode: 'private_network' | 'demo' | 'none';
  };
}

export interface Agent {
  id: string;
  owner_id: string;
  label: string;
  executor: Executor;
  runtime: string;
  model_route: string;
  tools: string[];
  policy_status: 'pending' | 'eligible' | 'denied';
}

export interface Task {
  id: string;
  project_id: string;
  task_rev: number;
  title: string;
  state: TaskState;
  acceptance: string;
  depends_on: string[];
  owner_id: string | null;
  agent_id: string | null;
  input_version_ids: string[];
  points: number;
  hold_reason: string | null;
  executor: Executor;
  effort_hours: number;
  priority: number;
  skills: string[];
  required_tools: string[];
  deadline: string | null;
  assignment_locked: boolean;
  /** 扩展：成员完成任务的记录；兼容缺少这些字段的上游快照。 */
  completed_at?: string | null;
  completed_by?: string | null;
  /** 扩展：最近一次提交的验收状态，用于区分「已完成」和「已验收」。 */
  review_state?: 'pending' | 'accepted' | 'returned' | null;
  /** 扩展：delivery 表示带文件提交，completion 表示无文件直接完成。 */
  completion_kind?: 'delivery' | 'completion' | null;
  /** 扩展：待验收交付的文件数。 */
  review_file_count?: number;
  /** 扩展：服务端确认的当前领取持有人；没有领取时为 null。绝不暴露领取 ID/fence。 */
  claim_holder_id?: string | null;
  /** 扩展：服务端领取的到期时间；已过期或没有领取时为 null。 */
  claim_expires_at?: string | null;
  /** 扩展：服务端按当前时间判断领取仍有效。前端只据此显示「进行中」或「重新领取」。 */
  claim_active?: boolean | null;
  /** 扩展：服务端确认领取已到期且当前成员有资格重新领取。 */
  claim_expired?: boolean | null;
}

export interface TaskFields {
  title: string;
  acceptance: string;
  points: number;
  effort_hours: number;
  priority: number;
  depends_on: string[];
  skills: string[];
  required_tools: string[];
  owner_id: string | null;
  agent_id: string | null;
  assignment_locked: boolean;
  input_version_ids: string[];
  deadline: string | null;
  executor: Executor;
}

export interface PlanOp {
  op: 'add' | 'edit' | 'remove';
  task_id: string;
  fields?: Partial<TaskFields>;
}

export interface PlanHead {
  active_plan_rev: number;
  edit_seq: number;
  pending_job_id: string | null;
  pending_ops: PlanOp[] | null;
}

export interface Job {
  id: string;
  state: 'queued' | 'running' | 'published' | 'failed' | 'superseded';
  base_plan_rev: number;
  published_rev: number | null;
  problem: Problem | null;
  edit_seq: number;
}

export interface Claimed {
  task_id: string;
  task_rev: number;
  lease_id: string;
  fence: number;
  expires_at: string;
}

export interface Upload {
  upload_id: string;
  expires_at: string;
}

export interface Membership {
  project_id: string;
  user_id: string;
  role: Role;
}

export interface Invite {
  invite_url: string;
  expires_at: string;
}

export interface Submission {
  id: string;
  task_id: string;
  task_rev: number;
  state: 'in_review' | 'accepted' | 'rejected';
  summary: string;
  file_version_ids: string[];
  created_at: string;
  note: string;
  /** 真实提交者；旧上游缺少该字段时前端显示未记录，不用验收人代替。 */
  submitter_id?: string | null;
  reviewer_id: string | null;
  /** 扩展：delivery 为提交文件并完成，completion 为无文件直接完成。 */
  kind?: 'delivery' | 'completion' | null;
}

export interface Progress {
  plan_rev: number;
  accepted_points: number;
  total_points: number;
  percent: number | null;
  in_review: number;
  blocked: number;
  unassigned: number;
  event_cursor: number;
  running: number;
}

/** 私有传输登记：磁力/种子版本只记录 info hash 与项目 tracker，内容由做种端提供。
 *  这是真实私网上游的元数据合同；网页不接触公共 tracker、DHT 或第三方下载服务。 */
export interface TransferInfo {
  kind: 'torrent' | 'magnet';
  /** 归一化后的 40 位小写十六进制 info hash。 */
  info_hash: string;
  /** 项目私有 tracker（neral://<host>/<projectId>/announce）。 */
  announce: string;
  /** 由 info hash、名称和私有 tracker 组成的磁力链接。 */
  magnet: string;
  /** 登记时已知的原文件大小；磁力单独登记且种源未出现时为 null。 */
  size_bytes: number | null;
  /** 做种端登记的 SHA-256；未知时为 null，下载完成后再校验。 */
  sha256: string | null;
  /** seeding 可立即取回；waiting 已登记但暂无种源；unregistered 没有本项目登记。 */
  availability: 'seeding' | 'waiting' | 'unregistered';
  seed_count: number;
  server_copy?: boolean;
  has_torrent: boolean;
}

export interface FileVersion {
  version_id: string;
  task_id?: string | null;
  file_id: string;
  version_no: number;
  name: string;
  category: FileCategory | string;
  mime: string;
  uploader_id: string;
  sha256: string;
  created_at: string;
  is_conflict: boolean;
  parent_version_id: string | null;
  /** 扩展：服务端登记的原文件大小。 */
  size_bytes?: number | null;
  /** 扩展：磁力/种子版本的项目私有传输登记；普通文件没有该字段。 */
  transfer?: TransferInfo | null;
}

/** 扩展：真实私网桥接下载的最小状态合同；只有本机桥接服务配置了成员状态时可用。 */
export interface BridgeDownload {
  id: string;
  state: 'queued' | 'downloading' | 'done' | 'failed' | 'cancelled';
  name?: string;
  received: number;
  total: number | null;
  sha256?: string | null;
  message?: string;
  info_hash?: string;
}

export interface Run {
  id: string;
  task_id: string;
  task_rev: number;
  state: RunState;
  step: number;
  route_id: string;
}

export interface RunStep {
  step: number;
  kind: 'model' | 'tool' | 'checkpoint' | 'submit' | string;
  name: string;
  status: 'ok' | 'running' | 'waiting' | 'error' | string;
  summary: string;
  at: string;
}

export interface RunDetail {
  run: Run;
  owner_id?: string;
  cancellation_pending?: boolean;
  question?: string | { step: number; prompt: string; asked_at: string } | null;
  steps: (RunStep | { step_no: number; kind: string; details: Record<string, unknown> | null; created_at: number })[];
  artifacts: { key?: string; version_id?: string; version_no?: number; name: string; kind?: string }[];
  usage?: { input_tokens: number; output_tokens: number; rounds: number } | null;
  error?: string | { code: string; message?: string } | null;
  updated_at?: string;
}

export interface ProjectEvent {
  actor_id?: string | null;
  member_id?: string | null;
  seq: number;
  type: string;
  at: string;
  text?: string;
  task_id?: string;
  run_id?: string;
  state?: string;
  plan_rev?: number;
  version_id?: string;
}

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

/** 扩展：GET /projects/{id}/templates 的模板项。 */
export interface PlanTemplate {
  id: string;
  name: string;
  tasks: string[];
}
