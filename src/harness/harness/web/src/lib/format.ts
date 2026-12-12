import { tr } from './language.ts';
import type { Member, RunState, Task, TaskState } from '../api/types';

export const STATE_LABEL: Record<TaskState, string> = {
  get planned() { return tr('等待前置','Waiting'); },
  get ready() { return tr('可领取','Ready'); },
  get running() { return tr('执行中','In progress'); },
  get blocked() { return tr('已阻塞','Blocked'); },
  get in_review() { return tr('待验收','In review'); },
  get accepted() { return tr('已验收','Accepted'); },
  get cancelled() { return tr('已取消','Cancelled'); },
};

export const RUN_LABEL: Record<RunState, string> = {
  get queued() { return tr('排队中','Queued'); },
  get executing() { return tr('执行中','In progress'); },
  get waiting_user() { return tr('等待回答','Waiting for reply'); },
  get retry_wait() { return tr('等待重试','Retry pending'); },
  get succeeded() { return tr('已提交交付','Submitted'); },
  get failed() { return tr('失败','Failed'); },
  get cancelled() { return tr('已取消','Cancelled'); },
};

export const CATEGORY_LABEL: Record<string, string> = {
  get plan() { return tr('方案','Plan'); },
  get input() { return tr('输入资料','Input'); },
  get code() { return tr('代码','Code'); },
  get report() { return tr('任务交付','Deliverable'); },
  get other() { return tr('其他','Other'); },
};

export const ROLE_LABEL: Record<string, string> = { get manager() { return tr('管理员','Manager'); }, get member() { return tr('成员','Member'); }, get reviewer() { return tr('验收人','Reviewer'); } };
export const POLICY_LABEL: Record<string, string> = { get internal_only() { return tr('仅内网','Internal only'); }, get cloud_allowed() { return tr('允许云端','Cloud allowed'); } };
export const EXECUTOR_LABEL: Record<string, string> = { get mcp() { return tr('成员客户端','Member'); }, get harness() { return tr('托管运行','Managed'); } };
export const JOB_LABEL: Record<string, string> = { get queued() { return tr('排队中','Queued'); }, get running() { return tr('处理中','Processing'); }, get published() { return tr('已发布','Published'); }, get failed() { return tr('失败','Failed'); }, get superseded() { return tr('已被取代','Superseded'); } };
export const SUBMISSION_LABEL: Record<string, string> = { get in_review() { return tr('待验收','In review'); }, get accepted() { return tr('已通过','Approved'); }, get rejected() { return tr('已退回','Returned'); } };

// 成员强调色：Scan、Forest、Sea、Soil、Lunar stone、Iris ice、Sand、Minerals、Soft sand、Ballet veil
export const TONES = ['#BDD3F5', '#D0E5BB', '#C4E7E2', '#D2CBBE', '#B2B4B7', '#E0E3ED', '#F0ECE6', '#414D64', '#EDEBE0', '#F8F8F8'];
export const OWN_TONE = '#3c3b39';

export const dayMs = 86_400_000;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
export function parseCalendarDate(value: Date | string): Date | null {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? new Date(value.getFullYear(), value.getMonth(), value.getDate()) : null;
  }
  const match = DATE_ONLY.exec(value.trim());
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const parsed = new Date(year, month - 1, day);
    return parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === day ? parsed : null;
  }
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()) : null;
}
export const toDay = (value: Date | string) => parseCalendarDate(value) ?? new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate());
export const addDays = (day: Date, count: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate() + count);
export const diffDays = (from: Date, to: Date) => Math.round((toDay(to).getTime() - toDay(from).getTime()) / dayMs);
export const monthFirst = (day: Date, offset = 0) => new Date(day.getFullYear(), day.getMonth() + offset, 1);
export const monthLabel = (day: Date) => `${day.getFullYear()}年${day.getMonth() + 1}月`;
export const dateLabel = (day: Date) => `${day.getMonth() + 1}月${day.getDate()}日`;
export const periodLabel = (first: Date, last: Date) =>
  `${first.getFullYear()}年${dateLabel(first)} – ${first.getFullYear() === last.getFullYear() ? '' : `${last.getFullYear()}年`}${dateLabel(last)}`;
export const clock = (value: string) =>
  new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
export const fileSize = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
export const initial = (name: string) => name.slice(-1);

export function toneOfMember(members: Member[], userId: string | null | undefined, viewerId: string | undefined) {
  if (userId && userId === viewerId) return OWN_TONE;
  const index = members.findIndex((member) => member.user_id === userId);
  return index < 0 ? '#B2B4B7' : TONES[index % TONES.length];
}
export const nameOf = (members: Member[], userId: string | null | undefined) => members.find((member) => member.user_id === userId)?.username ?? '未分配';

/** 按工时推算的排期：每人每天 8 小时，独立成员可并行，后继任务在前置结束后开始；仅用于展示，后端提供真实日期后替换。 */
export interface ScheduleItem {
  task: Task;
  start: Date;
  end: Date;
  by: string;
  tone: string;
  mine: boolean;
  hasCycle?: boolean;
  overdue?: boolean;
  invalidDeadline?: boolean;
}

export function deriveSchedule(tasks: Task[], members: Member[], createdAt: string, meId: string): ScheduleItem[] {
  const base = toDay(createdAt);
  const active = tasks.filter((task) => task.state !== 'cancelled');
  const byId = new Map(active.map((task) => [task.id, task]));
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const task of active) {
    const validDeps = [...new Set(task.depends_on.filter((id) => byId.has(id)))];
    inDegree.set(task.id, validDeps.length);
    for (const depId of validDeps) {
      const list = dependents.get(depId) ?? [];
      list.push(task.id);
      dependents.set(depId, list);
    }
  }
  const queue = active.filter((task) => (inDegree.get(task.id) ?? 0) === 0).map((task) => task.id);
  const ordered: Task[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    const task = byId.get(id)!;
    ordered.push(task);
    for (const nextId of dependents.get(id) ?? []) {
      const nextDeg = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg === 0) queue.push(nextId);
    }
  }
  const cyclicIds = new Set(active.filter((task) => (inDegree.get(task.id) ?? 0) > 0).map((task) => task.id));
  const placed = new Map<string, { start: number; end: number; hasCycle: boolean; overdue: boolean; invalidDeadline: boolean }>();
  const available = new Map<string, number>();
  for (const task of [...ordered, ...active.filter(task => cyclicIds.has(task.id))]) {
    const deps = task.depends_on.map((id) => placed.get(id)).filter((item): item is NonNullable<typeof item> => Boolean(item));
    const free = task.owner_id ? available.get(task.owner_id) ?? 0 : 0;
    const start = Math.max(free, ...deps.map((item) => item.end + 1));
    const duration = Math.max(1, Math.ceil((task.effort_hours || 8) / 8));
    const end = start + duration - 1;
    let overdue = false;
    let invalidDeadline = false;
    if (task.deadline) {
      const parsedDeadline = parseCalendarDate(task.deadline);
      if (!parsedDeadline) invalidDeadline = true;
      else if (end > diffDays(base, parsedDeadline)) overdue = true;
    }
    if (task.owner_id) available.set(task.owner_id, end + 1);
    placed.set(task.id, { start, end, hasCycle: cyclicIds.has(task.id), overdue, invalidDeadline });
  }
  return active
    .filter((task) => placed.has(task.id))
    .map((task) => {
      const { start, end, hasCycle, overdue, invalidDeadline } = placed.get(task.id)!;
      return {
        task,
        start: addDays(base, start),
        end: addDays(base, end),
        by: nameOf(members, task.owner_id),
        tone: toneOfMember(members, task.owner_id, meId),
        mine: task.owner_id === meId,
        hasCycle,
        overdue,
        invalidDeadline,
      };
    });
}
