// 与《项目协作核心接口.openapi.json》对应的类型；带「扩展」标记的是前端额外需要的查询接口。

export type Executor = 'mcp' | 'harness';
export type Role = 'manager' | 'member' | 'reviewer';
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

/** 扩展：GET /projects/{id}/members 的列表项。 */
export type Member = Profile & { role: Role };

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

/** 扩展：工作区，GET/PUT /workspace、POST /workspace/pick（桌面版）。 */
export interface WorkspaceInfo {
  path: string | null;
  name: string | null;
}

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** 扩展：模型接入配置，GET/PUT/DELETE /ai/config、POST /ai/test、POST /ai/chat。 */
export interface AiConfigInfo {
  configured: boolean;
  provider: 'openai' | 'anthropic' | 'gemini' | null;
  baseUrl: string;
  model: string;
  reasoning_levels?: ReasoningEffort[];
  output_budget_boost?: boolean;
  label: string;
  keyHint: string;
  updated_at: string | null;
}

export interface AiTestResult {
  ok: boolean;
  latency_ms: number;
  sample: string;
}

/** 扩展：POST /ai/models，从上游读取可用模型（允许用未保存的草稿）。 */
export interface AiModelList {
  models: string[];
}

export type ChatStage = 'prepare' | 'model' | 'browse' | 'apply' | 'write' | 'plugin';
export interface ChatActivity {
  duration_ms: number;
  stages: ChatStage[];
}

export interface AiChatResult {
  reply: string;
  model: string;
  actions?: { type: string; summary: string; file?: { name: string; version_id?: string } }[];
  browser?: {
    kind: 'github' | 'page';
    status: 'ok' | 'failed' | 'empty' | 'disabled';
    request: string;
    details?: string;
  };
}

/** 扩展：项目的运行设置，GET/PUT /projects/{id}/runtime。 */
export interface RuntimeInfo {
  model_route: string | null;
  approval: 'auto' | 'approve';
  tools: { browser: boolean; terminal: boolean };
}

export interface ChatPlugin {
  id: string;
  name: string;
  description: string;
  format: 'agent-skill' | 'neral-workflow';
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
  reviewer_id: string | null;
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

export interface FileVersion {
  size_bytes: number;
  version_id: string;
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
  agent_id?: string;
  delivery?: {
    submission_id?: string;
    file_version_ids?: string[];
    summary?: string;
    changes?: string[];
    checks?: { name: string; passed: boolean; details?: string }[];
  } | null;
  events?: { seq?: number; kind: string; details?: Record<string, unknown> | null; created_at?: number | string }[];
  cancellation_pending?: boolean;
  question?: string | { step: number; prompt: string; asked_at: string; kind?: 'clarify' | 'approve' } | null;
  pending_approval?: { call_id: string; name: string; arguments_sha256: string; reason: string } | null;
  steps: (RunStep | { step_no: number; kind: string; details: Record<string, unknown> | null; created_at: number })[];
  artifacts: { key?: string; version_id?: string; version_no?: number; name: string; kind?: string }[];
  usage?: { input_tokens: number; output_tokens: number; rounds: number } | null;
  tools?: { browser: boolean; terminal: boolean };
  approval?: 'auto' | 'approve';
  error?: string | { code: string; message?: string } | null;
  error_detail?: { code: string; retryable: boolean; status: number | null; message: string; retry_after_ms?: number } | null;
  updated_at?: string;
}

export interface ProjectEvent {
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
