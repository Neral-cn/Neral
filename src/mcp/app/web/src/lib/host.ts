import { useEffect, useState } from 'react';
import { api, isMock } from '../api/client';
import type { Profile, ProjectSummary } from '../api/types';

/** 同源适配层 /host/status 的返回；只有宿主模式（NERAL_HOST_URL）才有这个接口。 */
export interface HostStatus {
  mode: string;
  host_url: string;
  ready: boolean;
  local_start_available?: boolean;
  host_id: string | null;
  bridge: boolean;
  host_token: string;
  project_deletion?: boolean;
  /** 服务端是否持久化 owner/admin/member 三类角色；旧主机没有该字段。 */
  member_roles?: boolean;
  capabilities?: { member_roles?: boolean; project_roles?: string[] };
  /** 本机私网传输状态：direct=仅直连；relay_configured=已连中继；offline=不可用。 */
  transport?: { state?: 'direct' | 'relay_configured' | 'offline' | string; reason?: string; peer_id?: string };
  /** 本机轻量网页服务与项目主机是否在同一进程；私有服务器模式为 remote。 */
  service?: 'local' | 'private';
}

export interface HostSession {
  access_token: string;
  host_token?: string;
  profile: Profile;
  project: ProjectSummary;
}

export interface HostInvitePreview {
  project_name: string;
  project_id: string;
  kind: 'ordinary' | 'slot' | 'device';
  target_display_name: string | null;
  /** 兑换后的项目角色：admin 或 member。 */
  role?: 'admin' | 'member';
  expires_at: string;
  state: 'unused' | 'used' | 'expired' | 'revoked' | 'target_unavailable';
}

export interface HostInvite {
  invite_url: string;
  expires_at: string;
}

export interface PrivateConnection {
  path: string;
  origin: string;
}

export interface McpBinding {
  binding_id: string;
  label: string;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

/** 探测本机宿主模式；模拟模式不探测，其他模式没有该接口时也返回 null。 */
export function hostStatus(): Promise<HostStatus | null> {
  return isMock
    ? Promise.resolve(null)
    : api<HostStatus>('GET', '/host/status', { authToken: null }).catch(() => null);
}

/** undefined 表示探测中，null 表示非宿主模式。 */
export function useHostStatus(poll = false) {
  const [value, setValue] = useState<HostStatus | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    const refresh = () => void hostStatus().then((status) => {
      if (alive) setValue((previous) => JSON.stringify(previous) === JSON.stringify(status) ? previous : status);
    });
    refresh();
    window.addEventListener('neral:host-started', refresh);
    const interval = poll ? window.setInterval(refresh, 3000) : undefined;
    return () => { alive = false; window.removeEventListener('neral:host-started', refresh); window.clearInterval(interval); };
  }, [poll]);
  return value;
}

export const hostSession = (projectId: string) =>
  api<HostSession>('POST', '/host/sessions', { authToken: null, body: { project_id: projectId } });

export const hostProjects = () => api<{ items: ProjectSummary[] }>('GET', '/host/projects', { authToken: null });

export const deletableProjects = (host: HostStatus) =>
  api<{ items: Pick<ProjectSummary, 'id' | 'name'>[] }>('GET', '/host/projects/deletable', { authToken: host.host_token });

export const deleteHostProject = (host: HostStatus, projectId: string, confirmationName: string) =>
  api('DELETE', `/host/projects/${encodeURIComponent(projectId)}`, { authToken: host.host_token, body: { confirmation_name: confirmationName } });

export const privateConnections = () =>
  api<{ items: PrivateConnection[] }>('GET', '/host/private-connections', { authToken: null });

export const connectPrivateHost = (origin: string, link: string) =>
  api<PrivateConnection>('POST', '/host/private-connections', { authToken: null, body: { origin, link } });

export async function mcpBindings(host: HostStatus) {
  const current = host.ready ? host : await hostStatus();
  return api<{ items: McpBinding[] }>('GET', '/host/mcp-bindings', { authToken: current?.host_token || null });
}

export async function createMcpBinding(host: HostStatus, name: string) {
  const ready = await startLocalHost(host);
  return api<{ profile: Record<string, string> }>('POST', '/host/mcp-bindings', { authToken: ready.host_token, body: { action: 'create', host: name } });
}

export const revokeMcpBinding = (host: HostStatus, bindingId: string) =>
  api('POST', '/host/mcp-bindings', { authToken: host.host_token, body: { action: 'revoke', binding_id: bindingId } });

export interface ProjectSlot {
  display_name?: string;
  handle: string;
  role: 'admin' | 'member';
}

export interface CreateProjectInput {
  name: string;
  deadline: string;
  handle: string;
  owner_name: string;
  slots: Array<ProjectSlot | string>;
}

/** 老私有服务器没有 member_roles 能力时，带角色选择的建项必须显式失败。 */
function assertRoleCapability(status: HostStatus, slots: CreateProjectInput['slots']) {
  const wantsRole = slots.some((slot) => typeof slot !== 'string' && slot.role === 'admin');
  if (wantsRole && status.member_roles !== true) {
    throw new Error('这个项目主机版本不支持成员身份选择（缺少 owner/admin/member 能力）。请升级主机，或改选成员身份后重试；不会把管理员静默降为成员。');
  }
}

async function startLocalHost(status: HostStatus) {
  if (status.ready || !status.local_start_available) return status;
  await api('POST', '/host/start', { authToken: null });
  const ready = await hostStatus();
  if (!ready?.ready) throw new Error('本机项目主机启动失败，请重试。');
  window.dispatchEvent(new Event('neral:host-started'));
  return ready;
}

/** 建项发生在项目令牌存在之前：按需启动本机主机，然后获取主机级令牌。 */
export async function hostCreateProject(input: CreateProjectInput, key: string) {
  const initial = await hostStatus();
  if (!initial) throw new Error('没有连接本机项目主机，无法新建项目。');
  const status = await startLocalHost(initial);
  assertRoleCapability(status, input.slots);
  return api<ProjectSummary>('POST', '/projects', { authToken: status.host_token, body: input, key });
}

export async function privateHostCreateProject(connection: PrivateConnection, input: CreateProjectInput, key: string) {
  if (!/^\/private\/[a-f0-9-]{36}\/$/.test(connection.path)) throw new Error('连接记录无效。');
  const base = connection.path + 'api/v1';
  const status = await api<HostStatus>('GET', '/host/status', { authToken: null, base });
  assertRoleCapability(status, input.slots);
  return api<ProjectSummary>('POST', '/projects', { authToken: status.host_token, body: input, key, base });
}

export const previewInvite = (invite: string) =>
  api<HostInvitePreview>('POST', '/invites/preview', { authToken: null, body: { invite } });

export const redeemInvite = (invite: string, identity: { display_name: string; handle?: string }) =>
  api<HostSession>('POST', '/invites/redeem', { authToken: null, body: { invite, identity } });

export const createInvite = (projectId: string, body: { member_id?: string; ttl_minutes?: number } = {}) =>
  api<HostInvite>('POST', `/projects/${encodeURIComponent(projectId)}/invites`, { body });
