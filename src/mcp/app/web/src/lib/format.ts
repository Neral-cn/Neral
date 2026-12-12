import type { Member, ProjectEvent, RunState, Task, TaskState } from '../api/types';
import { currentLang, t } from '../i18n';

const STATE_TEXT: Record<TaskState, string> = {
  planned: '等待前置',
  ready: '可领取',
  running: '进行中',
  blocked: '已阻塞',
  in_review: '待验收',
  accepted: '已验收',
  cancelled: '已取消',
};

const RUN_TEXT: Record<RunState, string> = {
  queued: '排队中',
  executing: '执行中',
  waiting_user: '等待回答',
  retry_wait: '等待重试',
  succeeded: '已提交交付',
  failed: '失败',
  cancelled: '已取消',
};

const CATEGORY_TEXT: Record<string, string> = {
  plan: '方案',
  input: '输入资料',
  code: '代码',
  report: '任务交付',
  other: '其他',
};

const ROLE_TEXT: Record<string, string> = {
  owner: '项目所有者', admin: '管理员', member: '成员', reviewer: '验收人',
  // 旧快照的 manager 只在历史数据里出现；显示为管理员，不再产生新的 owner 语义。
  manager: '管理员',
};
const POLICY_TEXT: Record<string, string> = { internal_only: '仅内网', cloud_allowed: '允许云端' };
// 旧 Harness 执行方式只作为兼容数据保留；界面不再显示托管运行/运行节点/Agent 等词。
const EXECUTOR_TEXT: Record<string, string> = { mcp: '成员客户端', harness: '旧版兼容执行' };
const JOB_TEXT: Record<string, string> = { queued: '排队中', running: '处理中', published: '已发布', failed: '失败', superseded: '已被取代' };
const SUBMISSION_TEXT: Record<string, string> = { in_review: '待验收', accepted: '已通过', rejected: '已退回' };

export const stateLabel = (state: TaskState) => t(STATE_TEXT[state]);

/** 成员完成（提交文件或直接标记）即计入进度；管理员验收只登记结论。 */
export const isTaskComplete = (task: Pick<Task, 'state'>) => task.state === 'in_review' || task.state === 'accepted';

/** 区分「已完成」「已验收」与「待验收」，避免把直接完成显示成验收通过。 */
export function taskStatusLabel(task: Task) {
  if (task.state === 'in_review') return task.completion_kind === 'completion' ? t('已完成') : t('待验收');
  if (task.state === 'accepted') {
    if (task.review_state === 'accepted') return t('已验收');
    if (task.completed_at || task.completed_by) return t('已完成');
    return t('已验收');
  }
  return stateLabel(task.state);
}

export const isPendingReview = (task: Task) => task.review_state === 'pending';
export const runLabel = (state: RunState) => t(RUN_TEXT[state]);
export const categoryLabel = (category: string) => t(CATEGORY_TEXT[category] ?? category);
export const roleLabel = (role: string) => t(ROLE_TEXT[role] ?? role);
export const policyLabel = (policy: string) => t(POLICY_TEXT[policy] ?? policy);
export const executorLabel = (executor: string) => t(EXECUTOR_TEXT[executor] ?? executor);
export const jobLabel = (state: string) => t(JOB_TEXT[state] ?? state);
export const submissionLabel = (state: string) => t(SUBMISSION_TEXT[state] ?? state);
export const STATE_OPTIONS = Object.keys(STATE_TEXT) as TaskState[];

// 成员强调色：Scan、Forest、Sea、Soil、Lunar stone、Iris ice、Sand、Minerals、Soft sand、Ballet veil
export const TONES = ['#BDD3F5', '#D0E5BB', '#C4E7E2', '#D2CBBE', '#B2B4B7', '#E0E3ED', '#F0ECE6', '#414D64', '#EDEBE0', '#F8F8F8'];
export const OWN_TONE = '#3c3b39';

export const dayMs = 86_400_000;
const locale = () => (currentLang() === 'en' ? 'en-US' : 'zh-CN');
export const toDay = (value: Date | string) => {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(`${value}T00:00:00`);
  const date = typeof value === 'string' ? new Date(value) : value;
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
};
export const addDays = (day: Date, count: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate() + count);
export const diffDays = (from: Date, to: Date) => Math.round((toDay(to).getTime() - toDay(from).getTime()) / dayMs);
export const monthFirst = (day: Date, offset = 0) => new Date(day.getFullYear(), day.getMonth() + offset, 1);
const dateOptions = {
  month: { year: 'numeric', month: 'long' },
  day: { month: 'short', day: 'numeric' },
  full: { year: 'numeric', month: 'short', day: 'numeric' },
} satisfies Record<string, Intl.DateTimeFormatOptions>;
const dates = new Map<string, Intl.DateTimeFormat>();
function formatDate(day: Date, detail: keyof typeof dateOptions) {
  const language = locale();
  if (!Number.isFinite(+day)) return day.toLocaleDateString(language, dateOptions[detail]);
  const key = language + detail;
  let formatter = dates.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(language, dateOptions[detail]);
    dates.set(key, formatter);
  }
  return formatter.format(day);
}
export const monthLabel = (day: Date) => formatDate(day, 'month');
export const dateLabel = (day: Date) => formatDate(day, 'day');
export const periodLabel = (first: Date, last: Date) =>
  `${formatDate(first, 'full')} – ${formatDate(last, 'full')}`;
export const clock = (value: string) =>
  new Date(value).toLocaleString(locale(), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
export const fileSize = (bytes: number) =>
  bytes < 1024 ? `${bytes} B`
    : bytes < 1024 ** 2 ? `${Math.max(1, Math.round(bytes / 1024))} KiB`
    : bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(1)} MiB`
    : `${(bytes / 1024 ** 3).toFixed(bytes % 1024 ** 3 ? 2 : 1)} GiB`;
export const initial = (name: string) => name.slice(-1);

export function toneOfMember(members: Member[], userId: string | null | undefined, viewerId: string | undefined) {
  if (userId && userId === viewerId) return OWN_TONE;
  const index = members.findIndex((member) => member.user_id === userId);
  return index < 0 ? '#B2B4B7' : TONES[index % TONES.length];
}
export const nameOf = (members: Member[], userId: string | null | undefined) => members.find((member) => member.user_id === userId)?.username ?? t('未分配');

const CALENDAR_TONES = ['#BDD3F5', '#D0E5BB', '#C4E7E2', '#D2CBBE', '#E5B7C4', '#CBBEE7', '#E9CC9B', '#AFC8D1', '#DFB7A0', '#B9C3A6'];

function colorIndex(value: string) {
  let hash = 2166136261;
  for (const character of value) hash = Math.imul(hash ^ character.codePointAt(0)!, 16777619);
  return hash >>> 0;
}

/** 项目和成员的固定种子用于抽色，新增成员优先取尚未使用的颜色。 */
export function calendarTones(projectId: string, members: Member[]): Map<string, string> {
  const available = [...CALENDAR_TONES];
  return new Map(members.map(({ user_id }, index) => {
    const seed = colorIndex(`${projectId}:${user_id}`);
    const [tone] = available.length ? available.splice(seed % available.length, 1) : [];
    return [user_id, tone ?? `hsl(${(colorIndex(projectId) + index * 137.508) % 360} 48% 67%)`];
  }));
}

type SchedulableTask = Task & {
  lease?: { user_id: string } | null;
  scheduled_start?: string | null;
  scheduled_end?: string | null;
  claimed_at?: string | null;
};

type ScheduleClaim = { userId: string; revision: number; at: string };
const inMemoryClaims = new Map<string, ScheduleClaim>();
const scheduleClaimKey = (task: Task) => `neral.schedule.claim.${task.project_id}.${task.id}`;

export function rememberScheduleClaim(task: Task, userId: string) {
  const key = scheduleClaimKey(task);
  const claim = { userId, revision: task.task_rev, at: new Date().toISOString() };
  inMemoryClaims.set(key, claim);
  try {
    sessionStorage.setItem(key, JSON.stringify(claim));
  } catch {
    // 浏览器阻止存储时，当前页面仍可使用领取记录。
  }
}

function recentScheduleClaim(task: SchedulableTask, eventAt?: string) {
  if (task.state !== 'running') return undefined;
  const key = scheduleClaimKey(task);
  let claim = inMemoryClaims.get(key);
  if (!claim) {
    try {
      claim = JSON.parse(sessionStorage.getItem(key) ?? 'null') ?? undefined;
    } catch {
      return undefined;
    }
  }
  if (claim?.revision !== task.task_rev) return undefined;
  // 事件流可能来自另一次领取。只在时间相符时采用本机领取人。
  if (eventAt && Math.abs(Date.parse(eventAt) - Date.parse(claim.at)) > 10_000) return undefined;
  return claim;
}

export function taskBelongsTo(task: SchedulableTask, viewerId: string | undefined, events: ProjectEvent[]) {
  if (!viewerId || task.state === 'cancelled') return false;
  const latestClaim = events.filter((event) => event.type === 'task.claimed' && event.task_id === task.id).at(-1);
  return (task.lease?.user_id ?? recentScheduleClaim(task, latestClaim?.at)?.userId ?? task.owner_id) === viewerId;
}

export interface ScheduleItem {
  task: Task;
  ownerId: string | null;
  start: Date;
  end: Date;
  by: string;
  tone: string;
  mine: boolean;
}

export function deriveSchedule(
  tasks: SchedulableTask[],
  members: Member[],
  createdAt: string,
  meId: string,
  memberTones: Map<string, string>,
  events: ProjectEvent[],
  deadline?: string | null,
): ScheduleItem[] {
  const base = toDay(createdAt);
  const asOffset = (value?: string | null) => {
    if (!value || !Number.isFinite(+toDay(value))) return undefined;
    return diffDays(base, toDay(value));
  };
  const projectDue = asOffset(deadline);
  const claims = new Map<string, string>();
  for (const event of events) {
    if (event.type !== 'task.claimed' || !event.task_id) continue;
    const previous = claims.get(event.task_id);
    if (!previous || event.at > previous) claims.set(event.task_id, event.at);
  }
  const active = tasks.filter((task) => task.state !== 'cancelled');
  const byId = new Map(active.map((task) => [task.id, task]));
  const levelCache = new Map<string, number>();
  const level = (task: Task, seen = new Set<string>()): number => {
    if (levelCache.has(task.id)) return levelCache.get(task.id)!;
    if (seen.has(task.id)) return 1;
    seen.add(task.id);
    const deps = (task.depends_on ?? []).map((id) => byId.get(id)).filter((dep): dep is Task => Boolean(dep));
    const value = deps.length ? 1 + Math.max(...deps.map((dep) => level(dep, seen))) : 1;
    levelCache.set(task.id, value);
    return value;
  };
  const placed = new Map<string, { start: number; end: number }>();
  const claimByTask = new Map(active.map((task) => [task.id, recentScheduleClaim(task, claims.get(task.id))]));
  const perLevel = new Map<number, number>();
  for (const task of [...active].sort((a, b) => level(a) - level(b))) {
    const deps = (task.depends_on ?? []).map((id) => placed.get(id)).filter((item): item is { start: number; end: number } => Boolean(item));
    const depth = level(task);
    const stagger = perLevel.get(depth) ?? 0;
    perLevel.set(depth, stagger + 1);
    const claimedStart = task.state === 'running'
      ? asOffset(task.claimed_at ?? claims.get(task.id) ?? claimByTask.get(task.id)?.at) ?? diffDays(base, new Date())
      : undefined;
    const plannedStart = asOffset(task.scheduled_start);
    const estimatedStart = Math.max(stagger, ...deps.map((item) => item.end + 1), 0);
    const plannedEnd = asOffset(task.scheduled_end);
    let start = plannedStart ?? claimedStart ?? estimatedStart;
    if (claimedStart !== undefined) start = Math.min(start, claimedStart);
    const duration = Math.max(1, Math.ceil((task.effort_hours || 8) / 8));
    const taskDue = asOffset(task.deadline);
    const due = Math.min(projectDue ?? Infinity, taskDue ?? Infinity);
    const estimatedEnd = claimedStart === undefined
      ? start + duration - 1
      : Math.max(start, claimedStart) + duration - 1;
    const end = Math.max(start, Math.min(Math.max(plannedEnd ?? estimatedEnd, claimedStart ?? start), Math.max(due, claimedStart ?? start)));
    placed.set(task.id, { start, end });
  }
  return active
    .filter((task) => placed.has(task.id))
    .map((task) => {
      const { start, end } = placed.get(task.id)!;
      const owner = task.lease?.user_id ?? claimByTask.get(task.id)?.userId ?? task.owner_id;
      return {
        task,
        ownerId: owner && memberTones.has(owner) ? owner : null,
        start: addDays(base, start),
        end: addDays(base, end),
        by: nameOf(members, owner),
        tone: memberTones.get(owner ?? '') ?? '#B2B4B7',
        mine: owner === meId,
      };
    });
}
