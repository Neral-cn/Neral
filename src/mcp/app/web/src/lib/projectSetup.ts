import type { ProjectSummary } from '../api/types';
import { currentLang, type Lang } from '../i18n';

/** 创建者固定为唯一 owner；其余席位由创建者选择 admin（额外管理员）或 member。 */
export type RosterEntry = { handle: string; role: 'owner' | 'admin' | 'member' };
export type SetupInput = {
  name: string;
  deadline: string;
  server: { mode: 'local' | 'private'; origin?: string };
  roster: RosterEntry[];
};
export type SetupDraft = SetupInput & { draftId: string };

/** 建项表单的已知校验错误：界面按当前语言展示，其它错误保留原文。 */
export class SetupInputError extends Error {}

export const todayInputDate = () => dateInput(new Date());

function dateInput(date: Date) {
  const pad = (value: number) => String(value).padStart(2, '0');
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
}

// This package's bundled API exposes these sample projects only after identity is chosen.
export function sampleProjects(): ProjectSummary[] {
  const now = new Date();
  now.setUTCHours(0, 0, 0, 0);
  const base = { data_policy: 'internal_only', default_executor: 'mcp', plan_rev: 1, role: 'member' } as const;
  const brand = new Date(now);
  brand.setUTCDate(brand.getUTCDate() - 2);
  return [
    { ...base, id: 'p_report', name: '客户调研报告', goal: '完成客户调研报告，交付一份可执行的行动建议。', created_at: now.toISOString(), percent: 20, accepted_points: 2, total_points: 10 },
    { ...base, id: 'p_brand', name: '品牌活动策划', goal: '为新品牌发布策划一场面向存量客户的活动。', created_at: brand.toISOString(), percent: 0, accepted_points: 0, total_points: 5 },
  ];
}

export function previewProjectDeadline(projectId: string, createdAt: string) {
  const demoDays = projectId === 'p_report' ? 14 : projectId === 'p_brand' ? 21 : 0;
  const date = new Date(createdAt);
  if (!demoDays || !Number.isFinite(date.valueOf())) return null;
  date.setUTCDate(date.getUTCDate() + demoDays);
  return date.toISOString().slice(0, 10);
}

export function makeSetupDraft(input: SetupInput): SetupDraft {
  const name = input.name.trim();
  if (!name) throw new SetupInputError('请填写项目名称。');
  const deadline = new Date(input.deadline + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.deadline) || !Number.isFinite(deadline.valueOf()) ||
      deadline.toISOString().slice(0, 10) !== input.deadline || input.deadline < todayInputDate()) {
    throw new SetupInputError('请选择今天或之后的项目截止日期。');
  }
  const roster = input.roster.map(({ handle, role }, index) => ({
    handle: handle.normalize('NFKC').trim(),
    // 兼容旧草稿里的 manager：旧界面把创建者和管理员都用同一个词；现在 owner 唯一、管理员单列。
    role: index === 0 ? 'owner' as const : role === 'admin' || (role as string) === 'manager' ? 'admin' as const : 'member' as const,
  }));
  if (!roster.length || roster.length > 20 || roster.some((entry) => !entry.handle)) {
    throw new SetupInputError('请填写 1–20 位成员的代号。');
  }
  if (new Set(roster.map((entry) => entry.handle.toLocaleLowerCase())).size !== roster.length) {
    throw new SetupInputError('同一项目中的成员代号需要唯一。');
  }
  if (roster[0]?.role !== 'owner') throw new SetupInputError('第一位成员是项目创建者，固定为项目所有者。');
  const server: SetupInput['server'] = { mode: input.server.mode };
  if (server.mode === 'private') {
    let address: URL;
    try { address = new URL(input.server.origin?.trim() ?? ''); }
    catch { throw new SetupInputError('请填写有效的私有服务器 HTTPS 地址。'); }
    if (address.protocol !== 'https:' || address.username || address.password || address.pathname !== '/' || address.search || address.hash) {
      throw new SetupInputError('请填写仅包含域名和可选端口的 HTTPS 地址。');
    }
    server.origin = address.origin;
  }
  return { name, deadline: input.deadline, roster, server, draftId: crypto.randomUUID() };
}

export function creationPrompt(draft: SetupDraft, lang: Lang = currentLang()) {
  const payload = {
    draft_id: draft.draftId,
    project: { name: draft.name, deadline: draft.deadline },
    host: draft.server,
    roster: draft.roster,
    keys: { create_project: draft.draftId + ':create', add_member_slots: draft.draftId + ':roster', initial_plan: draft.draftId + ':plan' },
  };
  const instructions = lang === 'en' ? [
    'Create a project in Neral from the draft below. The scope I authorise covers the host, the project and the member roster in this draft, plus the initial tasks required by the plan I provide with this creation request.',
    '1. First read the detailed plan body or the original attachments I provide with this prompt, and keep them as project material. If the plan is missing, an attachment cannot be read, or the task scope cannot be determined from it, ask me to supply it before continuing.',
    '2. From the plan, extract deliverables, milestones, fixed dates, member assignments and duration constraints. Break them into reviewable tasks, each with a task identifier, owner, acceptance criteria, prerequisite tasks, planned start date and planned end date. Use YYYY-MM-DD for dates, order them by dependency and member availability, and make sure no planned end date is later than the project deadline. If a critical date is missing, the schedule conflicts, or dependencies form a cycle, ask me to confirm before writing.',
    '3. Check the Neral MCP host and the grant, and inspect the real parameters of the project creation, roster and plan tools. The first roster entry is the unique project owner; the remaining entries carry role “admin” (an additional administrator) or “member”. If the interfaces cannot store the project deadline, the task start and end dates, or these member roles, report the missing capability and do not create the project yet. Never downgrade a selected admin to member silently.',
    '4. Once the prerequisites are met, create the project and register the remaining members as pending placeholders. Read the project context and the current plan revision, assign tasks with the real member IDs, and publish the initial plan with dates and dependencies. When retrying the same write, keep the original parameters and the operation keys from the creation draft. Do not send invitations by default.',
    '5. Read back the project, the roster and the published plan, and confirm the task dates and dependencies were saved; the workbench builds its schedule and progress graph from them. Report creation as complete only after that check passes, and return the project_id, the deployment address and the plan revision. Do not echo grant files or tokens.',
  ] : [
    '请在 Neral 中按下面的建项草稿创建一个项目。我授权的范围包括这份草稿中的主机、项目、成员名册，以及我随建项请求提供的方案所需的初始任务。',
    '1. 先读取我随提示词提供的详细方案正文或原始附件。将它们作为项目资料。方案缺失、附件无法读取，或无法据此确定任务范围时，请我补齐，再继续建项。',
    '2. 根据方案提取交付物、里程碑、固定日期、成员分工及工期约束。拆成可验收的任务，每项包含任务标识、负责人、验收条件、前置任务、计划开始日期和计划结束日期。日期使用 YYYY-MM-DD，按依赖顺序和成员可用时间安排，确保计划结束日不晚于项目截止日。发现关键日期缺失、排期冲突或循环依赖时，请我确认后再写入。',
    '3. 核对 Neral MCP 主机和授权，检查建项、名册及计划工具的实际参数。名册第一项是唯一项目所有者；其余项携带「admin（额外管理员）」或「member（成员）」角色。如果接口不能保存项目截止日、任务起止日期或这些成员角色，请报告缺失能力，先不创建项目，禁止把所选管理员静默降为成员。',
    '4. 前置条件齐备后创建项目，登记其余成员为待加入占位。读取项目上下文和当前计划修订，用实际成员 ID 分配任务，并发布含日期和依赖的初始计划。重试同一次写入时保持原参数及建项草稿中的操作键，默认不发邀请。',
    '5. 回读项目、名册和已发布计划，核对任务日期及依赖已经保存，工作台会据此生成排期和进程图。确认校验通过后再报告建项完成，返回 project_id、部署地址及计划修订。请勿回显授权文件或令牌。',
  ];
  return [...instructions, '', JSON.stringify(payload, null, 2)].join('\n');
}

export function connectionPrompt(lang: Lang = currentLang(), portable = false) {
  const portableCommands = lang === 'en'
    ? 'In the Neral v0.1 release folder, import the local grant in PowerShell with Get-Content -Raw "<path to grant.json>" | .\\MCP.cmd import local. Then run .\\MCP.cmd config local <host format>. Use the generated stdio arguments and keep the existing configuration. Handle the grant file locally and keep its contents out of chat.'
    : '在 Neral v0.1 发布文件夹打开 PowerShell，运行 Get-Content -Raw "<授权文件路径>" | .\\MCP.cmd import local 导入授权。再运行 .\\MCP.cmd config local <宿主格式> 生成配置。使用生成的 stdio 启动参数，保留已有配置。授权文件只在本机处理，请勿将内容复制到聊天中。';
  const instructions = lang === 'en' ? [
    'Please connect Neral MCP in my current Agent host.',
    'First check whether a Neral connection configuration already exists. If it does, load it and confirm the connection through tool discovery. If it is missing, ask me to issue a connector grant in the deployed Neral workbench and to import the grant configuration on this machine.',
    portable ? portableCommands : 'In the Neral backend source directory, you can import the configuration from standard input with npm run --silent mcp:profile -- import local, then generate the configuration with npm run --silent mcp:profile -- config local <host format>. On Windows PowerShell use npm.cmd instead. Use the configuration format the host supports and the generated stdio launch arguments, and keep the existing configuration. Handle the grant content on this machine only; do not copy it into the chat.',
    'After connecting, run tool discovery first and report whether you can read the project information I am authorised for.',
    'Only verify the connection and the read permission. Do not create a project, change tasks or publish. If the service, the grant or the host configuration is missing, just tell me which step is missing.',
  ] : [
    '请帮我在当前 Agent 宿主中连接 Neral MCP。',
    '先检查是否已有 Neral 连接配置。若已有，加载配置并通过工具发现确认连接。缺少配置时，请提示我在已部署的 Neral 工作台签发连接器授权，并在本机导入授权配置。',
    portable ? portableCommands : '在 Neral 后端源码目录，可用 npm run --silent mcp:profile -- import local 从标准输入导入配置，再用 npm run --silent mcp:profile -- config local <宿主格式> 生成配置。Windows PowerShell 对应使用 npm.cmd。使用宿主支持的配置格式和生成的 stdio 启动参数，保留已有配置。授权内容只在本机处理，请勿复制到聊天中。',
    '连接后先进行工具发现，并报告是否可读取我授权的项目信息。',
    '只验证连接和读取权限，不执行建项、改任务或发布。若服务、授权或宿主配置缺失，直接告诉我缺哪一步。',
  ];
  return instructions.join('\n');
}

export function planRevisionPrompt(projectId: string, lang: Lang = currentLang()) {
  const reference = '当前页面的项目参考 ID 为 ' + JSON.stringify(projectId) + '，以正式主机上的项目为准。';
  const referenceEn = 'The project reference ID on this page is ' + JSON.stringify(projectId) + '; take the project on the formal host as authoritative.';
  const instructions = lang === 'en' ? [
    'Please adjust the plan and the task schedule of the current project in Neral according to the requirements I provide. First check the project and the current plan revision through the connected host. ' + referenceEn,
    'Every uploaded file is read-only, including the files uploaded by me and by other members, and including task delivery files and their historical versions.',
    'Do not modify, overwrite, delete, move, rename or replace any file, and do not create a new version by re-uploading. Preserve the content, version, location, ownership, permissions and the task or delivery record links of the existing files. When adjusting the schedule, the prerequisites or removing tasks, do not indirectly change these files or their links either.',
    'Only call operations that write the plan draft or the plan data. An uploaded plan file may be used as a read-only reference. If a plan change would affect existing files or links, skip that change and explain why.',
    'When finished, read the plan back and check the file records and links you can read. Report the adjustments you actually made, and the changes you skipped because of file protection.',
  ] : [
    '请在 Neral 中按我提供的要求调整当前项目的方案和任务计划。先通过已连接的主机核对项目和当前计划修订。' + reference,
    '所有已上传文件一律只读，包括我自己和其他成员上传的文件，也包括任务交付文件与它们的历史版本。',
    '禁止修改、覆盖、删除、移动、重命名、替换文件，或通过重新上传生成新版本。保留现有文件的内容、版本、位置、归属、权限和与任务或交付记录的关联。调整排期、前置任务或移除任务时，也不能间接改动这些文件和关联。',
    '只调用会写入方案草稿或计划数据的操作。已上传的方案文件可以作为只读参考。如果某项计划改动会影响现有文件或关联，请跳过该项并说明原因。',
    '完成后回读计划，并核对可读取的文件记录及关联。报告实际完成的调整，以及因文件保护而跳过的改动。',
  ];
  return instructions.join('\n');
}
