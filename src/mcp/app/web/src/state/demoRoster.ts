import { useMemo, useSyncExternalStore } from 'react';
import type { Member, ProjectSummary, Role } from '../api/types';
import type { SetupDraft } from '../lib/projectSetup';

/** 旧版本把创建者和管理员都存成 manager；读取时归一为 owner/admin。 */
const normalizeRole = (role: string, owner: boolean): Role =>
  owner ? 'owner' : role === 'manager' || role === 'admin' ? 'admin' : role === 'reviewer' ? 'reviewer' : 'member';
const canAdminister = (role: Role | string) => role === 'owner' || role === 'admin' || role === 'manager';

export interface RosterMember {
  id: string;
  handle: string;
  role: Role;
  joined: boolean;
  invitation?: string;
  membership?: string;
  /** 仅历史投影使用：移出时间，用于显示历史身份而不恢复授权。 */
  removedAt?: string;
}

export interface DemoRoster {
  project: ProjectSummary;
  ownerId: string;
  preview: boolean;
  /** 当前名册：已移出的成员不会留在这里，也不会变回未加入占位。 */
  members: RosterMember[];
  /** 已移出成员的最小历史身份投影；只读，不再拥有任何授权。 */
  formerMembers?: RosterMember[];
}

type PreviewCredential = { memberId: string; membership: string };
type Credentials = Record<string, PreviewCredential>;
const ROSTERS = 'neral.demo.rosters.v1';
const CREDENTIALS = 'neral.demo.memberships.v1';
const CHANGE = 'neral-demo-roster-change';

function read(storage: Storage, key: string, fallback: string) {
  try { return storage.getItem(key) ?? fallback; }
  catch { return fallback; }
}

function parse<T>(value: string, fallback: T): T {
  try { return JSON.parse(value) as T; }
  catch { return fallback; }
}

function subscribe(callback: () => void) {
  window.addEventListener('storage', callback);
  window.addEventListener(CHANGE, callback);
  return () => {
    window.removeEventListener('storage', callback);
    window.removeEventListener(CHANGE, callback);
  };
}

export function useDemoRosters() {
  const rosters = useSyncExternalStore(subscribe, () => read(localStorage, ROSTERS, '[]'));
  const credentials = useSyncExternalStore(subscribe, () => read(sessionStorage, CREDENTIALS, '{}'));
  return useMemo(() => ({
    rosters: parse<DemoRoster[]>(rosters, []),
    credentials: parse<Credentials>(credentials, {}),
  }), [rosters, credentials]);
}

function saveCredential(projectId: string, member: RosterMember) {
  if (!member.membership) throw new Error('该成员尚未加入。');
  const credentials = parse<Credentials>(read(sessionStorage, CREDENTIALS, '{}'), {});
  credentials[projectId] = { memberId: member.id, membership: member.membership };
  sessionStorage.setItem(CREDENTIALS, JSON.stringify(credentials));
  window.dispatchEvent(new Event(CHANGE));
}

function modify<T>(operation: (rosters: DemoRoster[]) => T): Promise<T> {
  const write = () => {
    const rosters = parse<DemoRoster[]>(read(localStorage, ROSTERS, '[]'), []);
    const value = operation(rosters);
    localStorage.setItem(ROSTERS, JSON.stringify(rosters));
    window.dispatchEvent(new Event(CHANGE));
    return value;
  };
  return navigator.locks ? navigator.locks.request(ROSTERS, write) : Promise.resolve().then(write);
}

export function fromMembers(members: Member[]): RosterMember[] {
  return members.map((member, index) => ({
    id: member.user_id, handle: member.username,
    role: normalizeRole(member.role, member.role === 'owner' || (index === 0 && (member.role as string) === 'manager')),
    joined: !member.pending,
  }));
}

export function previewMember(roster: DemoRoster | undefined, credentials: Credentials) {
  if (!roster) return undefined;
  const saved = credentials[roster.project.id];
  return saved && roster.members.find((member) => member.joined && member.id === saved.memberId && member.membership === saved.membership);
}

export function previewSummary(roster: DemoRoster, member: RosterMember): ProjectSummary {
  return { ...roster.project, role: member.role };
}

export function createDemoProject(draft: SetupDraft) {
  return modify((rosters) => {
    const id = 'preview-' + draft.draftId;
    let roster = rosters.find((item) => item.project.id === id);
    if (!roster) {
      const members = draft.roster.map(({ handle, role }, index) => ({
        id: crypto.randomUUID(), handle, role: normalizeRole(role, index === 0), joined: index === 0,
        membership: index === 0 ? crypto.randomUUID() : undefined,
      }));
      roster = {
        project: {
          id, name: draft.name, goal: '', deadline: draft.deadline, role: 'owner',
          data_policy: 'internal_only', default_executor: 'mcp', plan_rev: 0,
          created_at: new Date().toISOString(), total_points: 0, accepted_points: 0, percent: 0,
        },
        ownerId: members[0].id, members, preview: true,
      };
      rosters.push(roster);
    }
    return roster;
  }).then((roster) => {
    saveCredential(roster.project.id, roster.members.find((member) => member.id === roster.ownerId)!);
    return roster.project.id;
  });
}

type RosterContext = { project: ProjectSummary; members: Member[]; viewerId: string };

function manage(rosters: DemoRoster[], { project, members, viewerId }: RosterContext) {
  if (!canAdminister(project.role)) throw new Error('只有项目所有者或额外管理员可以管理邀请和成员。');
  let roster = rosters.find((item) => item.project.id === project.id);
  if (!roster) {
    roster = { project, ownerId: members.find((member) => member.role === 'owner')?.user_id ?? viewerId, members: fromMembers(members), preview: false };
    rosters.push(roster);
  }
  if (!roster.members.some((member) => member.id === viewerId && member.joined && canAdminister(member.role))) {
    throw new Error('当前身份已无法管理此项目。');
  }
  return roster;
}

export function issueDemoInvite(context: RosterContext, target: { memberId: string } | { handle: string; role: Role }) {
  return modify((rosters) => {
    const roster = manage(rosters, context);
    let member: RosterMember | undefined;
    if ('memberId' in target) {
      member = roster.members.find((item) => item.id === target.memberId);
    } else {
      const handle = target.handle.normalize('NFKC').trim();
      if (!handle || handle.length > 32) throw new Error('请填写 1–32 个字符的队员代号。');
      if (!(['admin', 'member'] as string[]).includes(target.role)) throw new Error('请选择管理员或成员。');
      member = roster.members.find((item) => item.handle.toLowerCase() === handle.toLowerCase());
      if (member && member.role !== target.role) throw new Error('该代号已有角色。请从名册中的对应行邀请。');
      if (!member) {
        member = { id: crypto.randomUUID(), handle, role: target.role, joined: false };
        roster.members.push(member);
      }
    }
    if (!member) throw new Error('名册中找不到这位成员。');
    if (member.joined) throw new Error('这位成员已经加入项目。');
    member.invitation ??= crypto.randomUUID();
    return { member, url: inviteUrl(member.invitation) };
  });
}

export function inviteUrl(invitation: string) {
  const url = new URL(location.origin + location.pathname);
  url.hash = '/join?invite=' + encodeURIComponent(invitation);
  return url.toString();
}

export function findInvitation(rosters: DemoRoster[], invitation: string) {
  for (const roster of rosters) {
    const member = roster.members.find((item) => !item.joined && item.invitation === invitation);
    if (member) return { roster, member };
  }
}

export function joinDemoProject(invitation: string) {
  return modify((rosters) => {
    const match = findInvitation(rosters, invitation);
    if (!match) throw new Error('邀请链接已失效，或这份邀请不在当前浏览器的演示数据中。');
    const { roster, member } = match;
    member.joined = true;
    member.membership = crypto.randomUUID();
    delete member.invitation;
    saveCredential(roster.project.id, member);
    return roster.project.id;
  });
}

/** 把成员从当前名册移到历史投影，并撤销本机邀请与凭证；成员不会回到「未加入」占位。 */
export function removeDemoMember(context: RosterContext, memberId: string) {
  return modify((rosters) => {
    const roster = rosters.find((item) => item.project.id === context.project.id);
    // 服务端成员可能还没有浏览器本地名册（例如示例项目直接由 mock 提供）：这里无需补建。
    if (!roster) return;
    const viewer = roster.members.find((item) => item.id === context.viewerId && item.joined);
    if (!viewer || !canAdminister(viewer.role)) throw new Error('当前身份已无法管理此项目。');
    const target = roster.members.find((item) => item.id === memberId);
    if (memberId === context.viewerId || memberId === roster.ownerId || target?.role === 'owner') throw new Error('不能移出项目创建者或自己。');
    // 额外管理员只能由所有者移出；普通管理员不能互相踢出。
    if (target?.role === 'admin' && viewer.role !== 'owner') throw new Error('只有项目所有者可以移出额外管理员。');
    const index = roster.members.findIndex((item) => item.id === memberId && item.joined);
    if (index < 0) return;
    const [member] = roster.members.splice(index, 1);
    delete member.membership;
    delete member.invitation;
    roster.formerMembers ??= [];
    if (!roster.formerMembers.some((item) => item.id === member.id)) {
      roster.formerMembers.push({ ...member, joined: false, removedAt: new Date().toISOString() });
    }
    // 如果被移出的人恰好在本浏览器保存了项目凭证，也一并撤销。
    const credentials = parse<Credentials>(read(sessionStorage, CREDENTIALS, '{}'), {});
    if (credentials[roster.project.id]?.memberId === memberId) {
      delete credentials[roster.project.id];
      sessionStorage.setItem(CREDENTIALS, JSON.stringify(credentials));
    }
  });
}
