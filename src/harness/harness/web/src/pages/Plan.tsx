import { tr } from '../lib/language';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { newKey, isSelfHosted } from '../api/client';
import type { Job, PlanHead, PlanOp, Task, TaskFields } from '../api/types';
import { MemberChip, ProjectShell } from '../components/ProjectShell';
import { Button, Dialog, Empty, Field, FormError, FormFoot, Mark, Notice, useToast } from '../components/ui';
import { NeralLoader } from '../components/NeralLoader';
import { EXECUTOR_LABEL, JOB_LABEL, STATE_LABEL } from '../lib/format';
import { fileHeads } from '../lib/files';
import { useRetryableWrite } from '../lib/idempotency';
import { planTemplateForGoal } from '../lib/plan-template.mjs';
import { TaskGraph } from '../features/task-graph/TaskGraph';
import { useProject, waitForJob } from '../state/project';
import { errorMessage } from '../state/session';
import { diff, reduce, type DiffSeg } from '../lib/fx';

const splitList = (value: string) => value.split(/[、,，\s]+/).map((item) => item.trim()).filter(Boolean);
const newTaskId = () => 't_' + newKey().replace(/-/g, '').slice(0, 12);
const BLANK: TaskFields = {
  title: '', acceptance: '', points: 2, effort_hours: 8, priority: 2, depends_on: [], skills: [], required_tools: [],
  owner_id: null, agent_id: null, assignment_locked: false, input_version_ids: [], deadline: null, executor: 'mcp',
};

interface Draft {
  edits: Record<string, Partial<TaskFields>>;
  adds: { task_id: string; fields: TaskFields }[];
  removes: string[];
}

type BaselineHead = Pick<PlanHead, 'active_plan_rev' | 'edit_seq'>;
interface TaskEdit {
  taskId: string;
  initial: TaskFields;
  published?: TaskFields;
  baselineHead: BaselineHead;
}

export function PlanPage({ projectId }: { projectId: string }) {
  return (
    <ProjectShell projectId={projectId} tab="plan">
      <PlanBody projectId={projectId} />
    </ProjectShell>
  );
}

function PlanBody({ projectId }: { projectId: string }) {
  const { data, refresh } = useProject();
  const toast = useToast();
  const write = useRetryableWrite();
  const id = encodeURIComponent(projectId);
  const isManager = data!.project.role === 'manager';
  const [draft, setDraft] = useState<Draft>({ edits: {}, adds: [], removes: [] });
  const [reason, setReason] = useState('');
  const [editing, setEditing] = useState<TaskEdit | null>(null);
  const [planning, setPlanning] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  const [busy, setBusy] = useState(false);
  const [collapsing, setCollapsing] = useState(false);
  const [error, setError] = useState('');
  const [draftBase, setDraftBase] = useState<BaselineHead | null>(null);
  const [method, setMethod] = useState('template');
  const [template, setTemplate] = useState('');
  const { active_plan_rev, edit_seq, pending_job_id: pendingJobId, pending_ops: pendingOps } = data!.planHead;
  const baselineHead = { active_plan_rev, edit_seq };
  const stale = draftBase !== null && (draftBase.active_plan_rev !== active_plan_rev || draftBase.edit_seq !== edit_seq);
  const clearDraft = () => {
    setDraft({ edits: {}, adds: [], removes: [] });
    setReason('');
    setDraftBase(null);
  };

  const tasks = data!.tasks.filter((task) => task.state !== 'cancelled');
  useEffect(() => {
    if (!pendingJobId) return;
    let alive = true;
    waitForJob(projectId, pendingJobId, (value) => {
      if (alive) setJob(value);
    })
      .then(() => {
        if (alive) refresh();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pendingJobId, projectId, refresh]);

  const ops = useMemo<PlanOp[]>(() => [
    ...draft.adds.map((add) => ({ op: 'add' as const, task_id: add.task_id, fields: add.fields })),
    ...Object.entries(draft.edits).map(([task_id, fields]) => ({ op: 'edit' as const, task_id, fields })),
    ...draft.removes.map((task_id) => ({ op: 'remove' as const, task_id })),
  ], [draft]);
  const changed = ops.length > 0;

  const fieldsOf = (task: Task): TaskFields => ({
    title: task.title, acceptance: task.acceptance, points: task.points, effort_hours: task.effort_hours, priority: task.priority,
    depends_on: task.depends_on, skills: task.skills, required_tools: task.required_tools, owner_id: task.owner_id, agent_id: task.agent_id,
    assignment_locked: task.assignment_locked, input_version_ids: task.input_version_ids, deadline: task.deadline, executor: task.executor,
  });

  const saveEdit = ({ taskId, initial, published, baselineHead }: TaskEdit, fields: TaskFields) => {
    const modified = (Object.keys(fields) as (keyof TaskFields)[]).filter((key) => JSON.stringify(initial[key]) !== JSON.stringify(fields[key]));
    setEditing(null);
    if (published && !modified.length) return;
    setDraftBase((current) => changed ? current : baselineHead);
    setDraft((current) => {
      if (!published) {
        const base = current.adds.find((add) => add.task_id === taskId);
        return base
          ? { ...current, adds: current.adds.map((add) => (add.task_id === taskId ? { task_id: taskId, fields } : add)) }
          : { ...current, adds: [...current.adds, { task_id: taskId, fields }] };
      }
      const diff: Partial<TaskFields> = { ...current.edits[taskId] };
      for (const key of modified) {
        if (JSON.stringify(published[key]) === JSON.stringify(fields[key])) delete diff[key];
        else Object.assign(diff, { [key]: fields[key] });
      }
      const edits = { ...current.edits };
      if (Object.keys(diff).length) edits[taskId] = diff as Partial<TaskFields>;
      else delete edits[taskId];
      return { ...current, edits };
    });
  };

  const remove = (taskId: string) => {
    setDraftBase((current) => changed ? current : baselineHead);
    setDraft((current) => {
      const adds = current.adds.filter((add) => add.task_id !== taskId);
      if (adds.length !== current.adds.length) return { ...current, adds };
      const edits = { ...current.edits };
      delete edits[taskId];
      return { ...current, edits, removes: [...current.removes, taskId] };
    });
  };

  const submitPlan = () => {
    if (busy || stale || !draftBase || pendingJobId) return;
    setBusy(true);
    setError('');
    write<Job>('PATCH', `/projects/${id}/plan`, { base_plan_rev: draftBase.active_plan_rev, base_edit_seq: draftBase.edit_seq, reason: reason.trim(), ops })
      .then(async (created) => {
        setJob(created);
        const finished = await waitForJob(projectId, created.id, setJob);
        await refresh();
        if (finished.state === 'published') {
          clearDraft();
          toast(`计划 v${finished.published_rev} 已发布`);
        }
        else setError(finished.problem?.message ?? '计划作业没有完成');
      })
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };

  const generate = (form: FormData) => {
    if (busy) return;
    setBusy(true);
    setError('');
    write<Job>('POST', `/projects/${id}/plan-jobs`, {
        source_version_ids: form.getAll('source').map(String),
        goal: String(form.get('goal')),
        method,
        template_id: method === 'template' ? template : undefined,
        deadline: String(form.get('deadline') || '') || undefined,
        base_plan_rev: data!.planHead.active_plan_rev,
    })
      .then(async (created) => {
        setPlanning(false);
        setJob(created);
        const finished = await waitForJob(projectId, created.id, setJob);
        await refresh();
        if (finished.state === 'published') toast(`规划完成，计划 v${finished.published_rev} 已发布`);
        else setError(finished.problem?.message ?? '规划作业没有完成');
      })
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };

  const planFiles = fileHeads(data!.files.filter((file) => file.category === 'plan'));
  const rowFields = (task: Task) => ({ ...fieldsOf(task), ...draft.edits[task.id] });
  const shown = [...tasks.filter((task) => !draft.removes.includes(task.id)).map((task) => ({ id: task.id, task, fields: rowFields(task), isNew: false })), ...draft.adds.map((add) => ({ id: add.task_id, task: undefined, fields: add.fields, isNew: true }))];

  // 修改对比：删掉的字显示删除线，新加的字带下划线；同时列出保留与将重排的任务。
  const textDiffs = useMemo(() => {
    const result: { key: string; label: string; segs: DiffSeg[] }[] = [];
    for (const task of tasks) {
      const patch = draft.edits[task.id];
      if (!patch || draft.removes.includes(task.id)) continue;
      if (typeof patch.title === 'string' && patch.title !== task.title) {
        result.push({ key: `${task.id}:title`, label: `${task.title} · 标题`, segs: diff(task.title, patch.title) });
      }
      if (typeof patch.acceptance === 'string' && patch.acceptance !== task.acceptance) {
        result.push({ key: `${task.id}:acceptance`, label: `${patch.title ?? task.title} · 验收条件`, segs: diff(task.acceptance, patch.acceptance) });
      }
    }
    return result;
  }, [draft, tasks]);
  const kept = tasks.filter((task) => !draft.removes.includes(task.id) && !draft.edits[task.id]);
  const rearranged = [
    ...tasks.filter((task) => draft.removes.includes(task.id)).map((task) => ({ id: task.id, label: task.title, kind: 'remove' as const })),
    ...tasks.filter((task) => draft.edits[task.id]).map((task) => ({ id: task.id, label: draft.edits[task.id].title ?? task.title, kind: 'edit' as const })),
    ...draft.adds.map((add) => ({ id: add.task_id, label: add.fields.title || '未命名任务', kind: 'add' as const })),
  ];
  const charCount = (value: string) => [...value].length;
  const oldChars = tasks.reduce((sum, task) => sum + charCount(task.title) + charCount(task.acceptance), 0);
  const newChars = shown.reduce((sum, item) => sum + charCount(item.fields.title) + charCount(item.fields.acceptance), 0);

  return (
    <main className="pane">
      <div className="pane-head">
        <div>
          <h1>{tr("计划树", "Plan")}</h1>
            <p>当前版本 v{data!.planHead.active_plan_rev} · 编辑序号 {data!.planHead.edit_seq} · {tasks.length} 项任务</p>
          </div>
          {isManager ? (
            <div className="actions">
              <Button onClick={() => {
                const templates = data!.templates;
                setMethod(templates.length ? 'template' : 'llm');
                setTemplate(templates.find(({ id }) => id === planTemplateForGoal(data!.project.goal))?.id ?? templates[0]?.id ?? '');
                setPlanning(true);
              }} disabled={busy || changed || Boolean(pendingJobId)}>{tr("发起规划", "Plan project")}</Button>
              <Button variant="solid" onClick={() => setEditing({ taskId: newTaskId(), initial: { ...BLANK, executor: data!.project.default_executor }, baselineHead })} disabled={busy || (changed && stale) || Boolean(pendingJobId)}>{tr("新增任务", "Add task")}</Button>
            </div>
          ) : null}
        </div>

        {!isManager ? <Notice>只有项目管理员可以修改计划。你在这里看到的是当前已发布的版本。</Notice> : null}
        {job && (job.state === 'queued' || job.state === 'running') ? <Notice>计划作业{JOB_LABEL[job.state]}，基于 v{job.base_plan_rev}。</Notice> : null}
        {pendingJobId && <Notice>待发布{pendingOps?.length
          ? ` ${pendingOps.length} 项修改（新增 ${pendingOps.filter(({ op }) => op === 'add').length}，编辑 ${pendingOps.filter(({ op }) => op === 'edit').length}，移除 ${pendingOps.filter(({ op }) => op === 'remove').length}）。`
          : '的计划正在处理。'}</Notice>}
        {job?.state === 'superseded' && <Notice>此作业已被较新的计划变更取代。</Notice>}
        {job?.state === 'failed' ? <Notice tone="error">计划作业失败，已保留原计划：{job.problem?.message}</Notice> : null}
        {stale && changed && !busy && <Notice tone="error">计划已更新。下方保留了 v{draftBase?.active_plan_rev} 的本地修改，核对后可放弃并基于当前版本重新编辑。</Notice>}
        <FormError>{error}</FormError>

        <TaskGraph inline open onClose={() => undefined} />

        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{tr("任务", "Tasks")}</th>
                <th>{tr("负责人", "Owner")}</th>
                <th>{tr("执行方式", "Executor")}</th>
                <th>点数</th>
                <th>工时</th>
                <th>依赖</th>
                <th>{tr("状态", "Status")}</th>
                {isManager ? <th aria-label="操作" /> : null}
              </tr>
            </thead>
            <tbody>
              {shown.map(({ id: taskId, task, fields, isNew }) => (
                <tr key={taskId} className={isNew || draft.edits[taskId] ? 'changed' : undefined}>
                  <td>
                    <span className="cell-title">{fields.title || '未命名任务'}</span>
                    <span className="meta">{fields.acceptance}</span>
                  </td>
                  <td><MemberChip userId={fields.owner_id} /></td>
                  <td>{EXECUTOR_LABEL[fields.executor]}</td>
                  <td>{fields.points}</td>
                  <td>{fields.effort_hours} 小时</td>
                  <td>{fields.depends_on.map((depId) => data!.tasks.find((item) => item.id === depId)?.title ?? depId).join('、') || '—'}</td>
                  <td>{task ? <span className="state"><Mark state={task.state} />{STATE_LABEL[task.state]}</span> : <span className="pill">待发布</span>}</td>
                  {isManager ? (
                    <td className="row-actions">
                      <button type="button" className="link" disabled={busy || (changed && stale) || Boolean(pendingJobId)} onClick={() => setEditing({ taskId, initial: fields, published: task && fieldsOf(task), baselineHead })}>编辑</button>
                      {task?.state === 'accepted' ? null : <button type="button" className="link" disabled={busy || (changed && stale) || Boolean(pendingJobId)} onClick={() => remove(taskId)}>移除</button>}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
          {!shown.length ? <Empty>还没有任务。发起规划，或手动新增任务。</Empty> : null}
        </div>

        {isManager && changed ? (
          <>
            <section className="fx-diff" aria-label="修改对比">
              <div className="fx-diff-lists">
                <section>
                  <h4>保留 · {kept.length}</h4>
                  {kept.slice(0, 6).map((task) => <p key={task.id}><i className="fx-check" aria-hidden="true" />{task.title}</p>)}
                  {kept.length > 6 ? <p className="fx-diff-count">等 {kept.length} 项</p> : null}
                  {!kept.length ? <p className="fx-diff-count">没有保持不变的任务</p> : null}
                </section>
                <section>
                  <h4>将重排 · {rearranged.length}</h4>
                  {rearranged.slice(0, 6).map((item) => (
                    <p key={item.id}>
                      <span className="fx-redo" aria-hidden="true">{item.kind === 'remove' ? '−' : item.kind === 'add' ? '+' : '↺'}</span>
                      {item.kind === 'remove' ? <del>{item.label}</del> : item.label}
                    </p>
                  ))}
                  {rearranged.length > 6 ? <p className="fx-diff-count">等 {rearranged.length} 项</p> : null}
                </section>
              </div>
              {textDiffs.slice(0, 3).map((item) => (
                <div key={item.key}>
                  <p className="fx-diff-count">{item.label}</p>
                  <div className="fx-diff-text">
                    {item.segs.map((seg, index) => seg.type === 'same'
                      ? <span key={index}>{seg.text}</span>
                      : seg.type === 'del' ? <del key={index}>{seg.text}</del> : <ins key={index}>{seg.text}</ins>)}
                  </div>
                </div>
              ))}
              {textDiffs.length > 3 ? <p className="fx-diff-count">另有 {textDiffs.length - 3} 处文字修改</p> : null}
              <p className="fx-diff-count">字数 <b>{oldChars}</b> → <b>{newChars}</b> · {ops.length} 项修改</p>
            </section>
            <form
              className="savebar"
              onSubmit={(event) => {
                event.preventDefault();
                const dels = [...document.querySelectorAll<HTMLElement>('.fx-diff del')];
                if (!dels.length || reduce()) {
                  submitPlan();
                  return;
                }
                setCollapsing(true);
                Promise.all(dels.map((el) => el.animate(
                  [{ opacity: 1, maxWidth: '20em' }, { opacity: 0, maxWidth: '0em' }],
                  { duration: 180, easing: 'cubic-bezier(.4, 0, .2, 1)', fill: 'forwards' },
                ).finished.catch(() => {}))).then(() => {
                  submitPlan();
                  setCollapsing(false);
                });
              }}
            >
              <input name="reason" required maxLength={200} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="修改原因，例如：补充复核任务" aria-label="修改原因" />
              <span className="meta">{ops.length} 项修改</span>
              <Button onClick={clearDraft} disabled={busy}>放弃</Button>
              <Button type="submit" variant="solid" disabled={busy || collapsing || stale || Boolean(pendingJobId)}>
                {busy || collapsing ? <><NeralLoader label="正在发布计划" />发布中…</> : '保存并发布'}
              </Button>
            </form>
          </>
        ) : null}


        {editing ? (
          <TaskDialog
            key={editing.taskId}
            initial={editing.initial}
            isNew={!editing.published}
            tasks={shown.filter((task) => task.id !== editing.taskId).map(({ id, fields }) => ({ id, title: fields.title }))}
            onClose={() => setEditing(null)}
            onSave={(fields) => saveEdit(editing, fields)}
          />
        ) : null}

        <Dialog open={planning} title={tr("发起规划", "Plan project")} onClose={() => setPlanning(false)}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              generate(new FormData(event.currentTarget));
            }}
          >
            <Field label={tr("目标", "Goal")} hint="规划器按目标拆解任务并匹配负责人。">
              <textarea className="field" name="goal" required maxLength={1600} rows={3} defaultValue={data!.project.goal} />
            </Field>
            <fieldset className="pick">
              <legend>方案文件</legend>
              {planFiles.length ? (
                planFiles.map((file) => (
                  <label className="check" key={file.version_id}>
                    <input type="checkbox" name="source" value={file.version_id} defaultChecked />
                    <span>{file.name} <span className="tag">v{file.version_no}</span></span>
                  </label>
                ))
              ) : (
                <p className="meta">可以直接按目标规划，也可以先在「文件」页上传方案。</p>
              )}
            </fieldset>
            <div className="two">
              <Field label="方式">
                <select name="method" value={method} onChange={(event) => setMethod(event.target.value)}>
                  {data!.templates.length > 0 && <option value="template">应用模板</option>}
                  <option value="llm">内网模型</option>
                </select>
              </Field>
              {method === 'template' && <Field label={tr("模板", "Template")}>
                <select name="template_id" required value={template} onChange={(event) => setTemplate(event.target.value)}>
                  {data!.templates.map((template) => (
                    <option key={template.id} value={template.id}>{template.name}（{template.tasks.join(' → ')}）</option>
                  ))}
                </select>
              </Field>}
            </div>
            <Field label="截止日期（可选）"><input type="date" name="deadline" /></Field>
            <FormError>{error}</FormError>
            <FormFoot>
              <Button onClick={() => setPlanning(false)}>{tr("取消", "Cancel")}</Button>
              <Button type="submit" variant="solid" disabled={busy}>{tr("发起规划", "Plan project")}</Button>
            </FormFoot>
          </form>
        </Dialog>
      </main>
  );
}

function TaskDialog({ initial, isNew, tasks, onClose, onSave }: { initial: TaskFields; isNew: boolean; tasks: Pick<Task, 'id' | 'title'>[]; onClose: () => void; onSave: (fields: TaskFields) => void }) {
  const { data } = useProject();
  const [fields, setFields] = useState<TaskFields>(initial);
  const [skills, setSkills] = useState(initial.skills.join('、'));
  const [tools, setTools] = useState(initial.required_tools.join('、'));
  const [error, setError] = useState('');
  const set = <K extends keyof TaskFields>(key: K, value: TaskFields[K]) => setFields((current) => ({ ...current, [key]: value }));
  const agents = data!.agents.filter((agent) => agent.owner_id === fields.owner_id && agent.executor === fields.executor);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!fields.title.trim() || !fields.acceptance.trim()) return setError('标题和验收条件不能为空');
    if (fields.points <= 0 || fields.effort_hours <= 0) return setError('权重和工时必须大于 0');
    onSave({
      ...fields,
      skills: skills === initial.skills.join('、') ? initial.skills : splitList(skills),
      required_tools: tools === initial.required_tools.join('、') ? initial.required_tools : splitList(tools),
    });
  };

  return (
    <Dialog open title={isNew ? tr("新增任务", "Add task") : tr("编辑任务", "Edit task")} wide onClose={onClose}>
      <form onSubmit={submit}>
        <Field label={tr("标题", "Title")}><input value={fields.title} required maxLength={120} onChange={(event) => set('title', event.target.value)} /></Field>
        <Field label={tr("验收条件", "Acceptance criteria")}><textarea className="field" rows={3} value={fields.acceptance} required maxLength={2000} onChange={(event) => set('acceptance', event.target.value)} /></Field>
        <div className="three">
          <Field label="权重（点）"><input type="number" min={0.5} step={0.5} value={fields.points} onChange={(event) => set('points', Number(event.target.value))} /></Field>
          <Field label="预计工时"><input type="number" min={0.5} step={0.5} value={fields.effort_hours} onChange={(event) => set('effort_hours', Number(event.target.value))} /></Field>
          <Field label="优先级"><input type="number" min={0} step={1} value={fields.priority} onChange={(event) => set('priority', Number(event.target.value))} /></Field>
        </div>
        <div className="three">
          <Field label={tr("负责人", "Owner")}>
            <select value={fields.owner_id ?? ''} onChange={(event) => setFields({ ...fields, owner_id: event.target.value || null, agent_id: null, assignment_locked: false })}>
              <option value="">待分配</option>
              {data!.members.map((member) => (
                <option key={member.user_id} value={member.user_id}>{member.username} · {member.position}</option>
              ))}
              {fields.owner_id && !data!.members.some((member) => member.user_id === fields.owner_id)
                ? <option value={fields.owner_id}>{fields.owner_id}</option> : null}
            </select>
          </Field>
          <Field label="Agent">
            <select value={fields.agent_id ?? ''} onChange={(event) => set('agent_id', event.target.value || null)}>
              <option value="">未指派</option>
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>{agent.label} · {EXECUTOR_LABEL[agent.executor]}</option>
              ))}
              {fields.agent_id && !agents.some((agent) => agent.id === fields.agent_id) ? <option value={fields.agent_id}>当前 Agent（其他成员登记）</option> : null}
            </select>
          </Field>
          <Field label={tr("执行方式", "Executor")}>
            <select value={fields.executor} onChange={(event) => setFields({ ...fields, executor: event.target.value as TaskFields['executor'], agent_id: null })}>
              <option value="mcp">{tr("成员客户端", "Member")}</option>
              {!isSelfHosted && <option value="harness">{tr("托管运行", "Managed")}</option>}
            </select>
          </Field>
        </div>
        <div className="two">
          <Field label="技能" hint="用顿号分隔。"><input value={skills} onChange={(event) => setSkills(event.target.value)} placeholder="研究、分析" /></Field>
          <Field label="必需工具" hint="用顿号分隔。"><input value={tools} onChange={(event) => setTools(event.target.value)} placeholder="read_input、finish" /></Field>
        </div>
        <fieldset className="pick">
          <legend>{tr("前置任务", "Dependencies")}</legend>
          {tasks.length ? (
            tasks.map((task) => (
              <label className="check" key={task.id}>
                <input type="checkbox" checked={fields.depends_on.includes(task.id)} onChange={(event) => set('depends_on', event.target.checked ? [...fields.depends_on, task.id] : fields.depends_on.filter((id) => id !== task.id))} />
                <span>{task.title}</span>
              </label>
            ))
          ) : (
            <p className="meta">没有可选的前置任务。</p>
          )}
        </fieldset>
        <fieldset className="pick">
          <legend>固定输入版本</legend>
          {data!.files.length ? data!.files.map((file) => (
            <label className="check" key={file.version_id}>
              <input type="checkbox" checked={fields.input_version_ids.includes(file.version_id)}
                onChange={(event) => set('input_version_ids', event.target.checked
                  ? [...fields.input_version_ids, file.version_id]
                  : fields.input_version_ids.filter((versionId) => versionId !== file.version_id))} />
              <span>{file.name} <span className="tag">v{file.version_no}</span>{file.is_conflict && ' · 冲突分支'}</span>
            </label>
          )) : <p className="meta">可在文件库上传输入资料。</p>}
        </fieldset>
        <div className="two">
          <Field label="截止日期（可选）"><input type="date" value={fields.deadline ?? ''} onChange={(event) => set('deadline', event.target.value || null)} /></Field>
          <label className="check inline">
            <input type="checkbox" checked={fields.assignment_locked} onChange={(event) => set('assignment_locked', event.target.checked)} />
            <span>锁定负责人，重排时不改动</span>
          </label>
        </div>
        <FormError>{error}</FormError>
        <FormFoot>
          <Button onClick={onClose}>{tr("取消", "Cancel")}</Button>
          <Button type="submit" variant="solid">加入草稿</Button>
        </FormFoot>
      </form>
    </Dialog>
  );
}
