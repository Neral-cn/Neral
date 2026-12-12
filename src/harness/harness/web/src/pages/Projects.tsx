import { tr } from '../lib/language';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, isMock, isSelfHosted } from '../api/client';
import type { AiConfigInfo, Job, Project, ProjectSummary, WorkspaceInfo } from '../api/types';
import { GlobalPage, useSubmit } from '../components/Mast';
import { Button, Dialog, Empty, Field, FormError, FormFoot, Notice, useToast } from '../components/ui';
import { EXECUTOR_LABEL, POLICY_LABEL, ROLE_LABEL } from '../lib/format';
import { useRetryableWrite } from '../lib/idempotency';
import { stageEnter, stageLink } from '../lib/stage';
import { planTemplateForGoal } from '../lib/plan-template.mjs';
import { Link, navigate } from '../router';
import { allPages, waitForJob } from '../state/project';
import { errorMessage } from '../state/session';
import { PersonalWorkspace } from '../components/PersonalWorkspace';

export function ProjectsPage() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState(false);
  const [dialogPolicy,setDialogPolicy] = useState('internal_only');
  const [leaving, setLeaving] = useState(false);
  const [planningProject, setPlanningProject] = useState<Project | null>(null);
  const goalSubmitting = useRef(false);
  const active = useRef(false);
  const leaveTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      window.clearTimeout(leaveTimer.current);
    };
  }, []);
  // 新建的项目第一次打开时，舞台会播「把项目扔进项目目录」。
  const markIntake = (projectId: string) => {
    try {
      sessionStorage.setItem('neral.intake.pending', projectId);
    } catch {
      // 隐私模式下写不进 sessionStorage：打开项目时按创建时间判断。
    }
  };
  const leaveTo = (url: string) => {
    setLeaving(true);
    // 舞台启用时先播「被吸入」，播完由舞台跳转。
    if (stageEnter(url)) return;
    leaveTimer.current = window.setTimeout(() => navigate(url), 280);
  };
  const [workspace, setWorkspace] = useState<WorkspaceInfo>({ path: null, name: null });
  const [wsDialog, setWsDialog] = useState(false);
  const [wsError, setWsError] = useState('');
  const toast = useToast();
  const create = useSubmit();
  const write = useRetryableWrite();

  const load = () => {
    setLoading(true);
    setError('');
    return allPages<ProjectSummary>((cursor) => api('GET', '/projects', { query: { cursor } }))
      .then(setProjects)
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setLoading(false));
  };
  useEffect(() => {
    load();
    // 正式协作模式不提供本机工作区；文件通过项目文件页上传归档。
    if (isSelfHosted) return;
    api<WorkspaceInfo>('GET', '/workspace')
      .then(setWorkspace)
      .catch(() => setWorkspace({ path: null, name: null }));
  }, []);

  const submit = (data: FormData) =>
    create.run(async () => {
      const project = await write<Project>('POST', '/projects', {
        name: String(data.get('name')), data_policy: String(data.get('data_policy')), default_executor: String(data.get('default_executor')),
      });
      setDialog(false);
      toast('项目已创建');
      markIntake(project.id);
      leaveTo(`/p/${encodeURIComponent(project.id)}/plan`);
    });

  const runGoal = async (goal: string, policy:string) => {
    if (goalSubmitting.current || create.busy || leaving) return;
    if (!goal) {
      setDialogPolicy(policy);
      setDialog(true);
      return;
    }
    if (goal.length>1600) {
      create.setError(tr('请将项目目标缩短至 1600 字以内','Limit the project goal to 1600 characters.'));
      return;
    }
    const firstSentence = goal.split(/[。！？!?\n]|\.(?=\s|$)/u, 1)[0].trim() || goal;
    const name = Array.from(firstSentence).slice(0, 30).join('');
    goalSubmitting.current = true;
    setPlanningProject(null);
    try {
      await create.run(async () => {
        const project = await write<Project>('POST', '/projects', {
          name, goal, data_policy: policy, default_executor: 'mcp',
        });
        setPlanningProject(project);
        markIntake(project.id);
        void load();
        try {
          const configured = (!isMock && !isSelfHosted) || await api<AiConfigInfo>('GET', '/ai/config')
            .then((config) => config.configured)
            .catch((cause) => {
              if (cause instanceof ApiError && cause.status === 401) throw cause;
              return false;
            });
          const method = configured ? 'llm' : 'template';
          const job = await write<Job>('POST', `/projects/${encodeURIComponent(project.id)}/plan-jobs`, {
            source_version_ids: [], goal, method, base_plan_rev: project.plan_rev,
            template_id: method === 'template' ? planTemplateForGoal(goal) : undefined,
          });
          const finished = await waitForJob(project.id, job.id);
          if (finished.state !== 'published') throw new Error(finished.problem?.message ?? '规划作业没有完成');
          if (active.current) {
            toast(`规划完成，计划 v${finished.published_rev} 已发布`);
            leaveTo('/p/' + encodeURIComponent(project.id));
          }
        } catch (cause) {
          throw new Error(`项目已创建，规划失败：${errorMessage(cause)}`);
        }
      });
    } finally {
      goalSubmitting.current = false;
    }
  };

  const pickWorkspace = async () => {
    setWsError('');
    try {
      setWorkspace(await api<WorkspaceInfo>('POST', '/workspace/pick'));
      toast('工作区已选择');
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 501) setWsDialog(true);
      else if (!(cause instanceof ApiError && cause.status === 409)) toast(errorMessage(cause));
    }
  };

  const saveWorkspace = (data: FormData) =>
    api<WorkspaceInfo>('PUT', '/workspace', { body: { path: String(data.get('path') ?? ''), name: String(data.get('name') ?? '') } })
      .then((value) => {
        setWorkspace(value);
        setWsDialog(false);
        toast('工作区已保存');
      })
      .catch((cause) => setWsError(errorMessage(cause)));

  return (
    <GlobalPage
      title={tr("项目", "Projects")}
      intro={loading ? tr('加载中…','Loading…') : projects.length + tr(' 个项目',projects.length === 1 ? ' project' : ' projects')}
      actions={<Button variant="solid" disabled={create.busy || leaving} onClick={() => {setDialogPolicy('internal_only');setDialog(true);}}>{tr("新建项目", "New project")}</Button>}
    >
      <section className={`home-hero${leaving ? ' leaving' : ''}`} aria-label={tr("快速开始", "Quick start")}>
        <PersonalWorkspace key={planningProject?.id ?? 'home'} busy={create.busy || leaving} planning={Boolean(planningProject)} onCreate={runGoal} />
        {!isSelfHosted && <div className="hero-foot">
              <span className="workspace-chip" title={workspace.path ?? undefined}>
                <i aria-hidden="true" />
                工作区：<b>{workspace.name ?? '未选择'}</b>
                {workspace.path ? <small>{workspace.path}</small> : null}
              </span>
              <button type="button" className="hero-link" onClick={pickWorkspace}>选择工作区</button>
        </div>}
        <FormError>{create.error}</FormError>
        {create.error && planningProject ? <Link className="hero-link" to={`/p/${encodeURIComponent(planningProject.id)}/plan`}>{tr("打开计划", "Open plan")}</Link> : null}
      </section>

      {loading ? (
        <Empty>{tr("正在加载项目…", "Loading projects\u2026")}</Empty>
      ) : error ? <Notice tone="error">{error} <Button onClick={load}>{tr("重试", "Retry")}</Button></Notice> : projects.length ? (
        <div className="project-list">{projects.map((project) => (
          <Link key={project.id} to={`/p/${encodeURIComponent(project.id)}`} className="projectlink" onClick={stageLink(`/p/${encodeURIComponent(project.id)}`)}>
            <div className="linewrap">
              <strong>{project.name}</strong>
              <span className="meta">
                {project.goal || tr("还没有目标", "No goal yet")} · {ROLE_LABEL[project.role]} · {POLICY_LABEL[project.data_policy]} · {tr("默认","Default ")}{EXECUTOR_LABEL[project.default_executor]} · {tr("计划","Plan")} v{project.plan_rev}
              </span>
            </div>
            <span className="tag">{project.percent === null ? tr("待规划", "Not planned") : `${project.percent}%`}</span>
          </Link>
        ))}</div>
      ) : (
        <Empty>{tr("还没有项目。点击「新建项目」或在个人工作区输入「新建项目」和目标。", "Choose New project or type “New project” and a goal above.")}</Empty>
      )}

      <Dialog open={dialog} title={tr("新建项目", "New project")} onClose={() => setDialog(false)}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submit(new FormData(event.currentTarget));
          }}
        >
          <Field label={tr("项目名称", "Project name")}><input name="name" required maxLength={50} placeholder={tr("例如 客户调研报告", "Customer research")} /></Field>
          <div className="two">
            <Field label={tr("数据策略", "Data policy")}>
              <select key={dialogPolicy} name="data_policy" defaultValue={dialogPolicy}>
                <option value="internal_only">{tr("仅内网", "Internal only")}</option>
                <option value="cloud_allowed">{tr("允许云端", "Cloud allowed")}</option>
              </select>
            </Field>
            <Field label={tr("默认执行方式", "Default executor")}>
              <select name="default_executor" defaultValue="mcp">
                <option value="mcp">{tr("成员客户端", "Member")}</option>
                {!isSelfHosted && <option value="harness">{tr("托管运行", "Managed")}</option>}
              </select>
            </Field>
          </div>
          <p className="hint">{tr("创建者成为项目管理员。创建后先上传方案，再发起规划。使用公网模型（DeepSeek、OpenAI 等）请选择「允许云端」；「仅内网」项目只能接内网网关。", "You will manage this project. Upload a brief to start planning. Choose Cloud allowed to use public APIs such as DeepSeek or OpenAI.")}</p>
          <FormError>{create.error}</FormError>
          <FormFoot>
            <Button onClick={() => setDialog(false)}>{tr("取消", "Cancel")}</Button>
            <Button type="submit" variant="solid" disabled={create.busy}>{tr("创建", "Create")}</Button>
          </FormFoot>
        </form>
      </Dialog>

      <Dialog open={wsDialog} title="选择工作区" onClose={() => setWsDialog(false)}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            saveWorkspace(new FormData(event.currentTarget));
          }}
        >
          <p className="hint">当前运行方式不能打开系统文件夹选择框，可以手动填写本机文件夹。</p>
          <Field label="文件夹路径"><input name="path" maxLength={400} defaultValue={workspace.path ?? ''} placeholder="D:\项目\调研" /></Field>
          <Field label="名称（可选）"><input name="name" maxLength={120} defaultValue={workspace.name ?? ''} placeholder="留空则取文件夹名" /></Field>
          <FormError>{wsError}</FormError>
          <FormFoot>
            <Button onClick={() => setWsDialog(false)}>{tr("取消", "Cancel")}</Button>
            <Button type="submit" variant="solid">保存工作区</Button>
          </FormFoot>
        </form>
      </Dialog>
    </GlobalPage>
  );
}
