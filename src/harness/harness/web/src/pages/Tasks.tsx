import { tr } from '../lib/language';
import { useEffect, useRef } from 'react';
import type { TaskState } from '../api/types';
import { Link, navigate, useRoute } from '../router';
import { MemberChip, ProjectShell } from '../components/ProjectShell';
import { Empty, Mark } from '../components/ui';
import { EXECUTOR_LABEL, STATE_LABEL } from '../lib/format';
import { pop, flash } from '../lib/fx';
import { useProject } from '../state/project';
import { useSession } from '../state/session';

const STATE_OPTIONS = ['', 'ready', 'running', 'blocked', 'in_review', 'planned', 'accepted', 'cancelled'];

export function TasksPage({ projectId }: { projectId: string }) {
  return (
    <ProjectShell projectId={projectId} tab="tasks">
      <TasksBody projectId={projectId} />
    </ProjectShell>
  );
}

function TasksBody({ projectId }: { projectId: string }) {
  const { data } = useProject();
  const { profile } = useSession();
  const { query } = useRoute();
  const owner = query.get('owner') ?? '';
  const state = query.get('state') ?? '';
  const q = query.get('q') ?? '';
  const filter = (key: string, value: string) => {
    const params = new URLSearchParams(query);
    if (value) params.set(key, value);
    else params.delete(key);
    navigate(`/p/${encodeURIComponent(projectId)}/tasks${params.size ? '?' + params : ''}`, true);
  };
  const tasks = data!.tasks.filter((task) => (!owner
    || (owner === 'unassigned' ? !task.owner_id : task.owner_id === owner))
    && (!state || task.state === state) && task.title.toLowerCase().includes(q.trim().toLowerCase()));
  const progress = data!.progress;
  const agentName = (agentId: string | null) => data!.agents.find((agent) => agent.id === agentId)?.label ?? (agentId ? '其他成员的 Agent' : '未指派');

  // 状态变化（领取 / 提交 / 验收）只让变化的行弹一下并闪一次，入场动画不重放。
  const knownStates = useRef(new Map<string, TaskState>());
  useEffect(() => {
    const changed: string[] = [];
    for (const task of data!.tasks) {
      const previous = knownStates.current.get(task.id);
      if (previous && previous !== task.state) changed.push(task.id);
    }
    knownStates.current = new Map(data!.tasks.map((task) => [task.id, task.state]));
    if (!changed.length) return;
    requestAnimationFrame(() => {
      for (const id of changed) {
        const row = document.querySelector(`[data-task-row="${CSS.escape(id)}"]`);
        if (!row) continue;
        row.classList.add('is-changed');
        void pop(row, { from: 0.97 });
        void flash(row);
        window.setTimeout(() => row.classList.remove('is-changed'), 700);
      }
    });
  }, [data]);
  return (
    <main className="pane">
        <div className="pane-head">
          <div>
            <h1>{tr("任务", "Tasks")}</h1>
            <p>
              计划 v{progress.plan_rev} · 已验收 {progress.accepted_points} / {progress.total_points} 点 · {progress.running} 执行中 · {progress.in_review} 待验收 · {progress.blocked} 阻塞 · {progress.unassigned} 待分配
            </p>
          </div>
          {data!.project.role === 'manager' ? <Link to={`/p/${encodeURIComponent(projectId)}/plan`} className="outline">修改计划</Link> : null}
        </div>
        <div className="filters">
          <input type="search" aria-label="搜索任务" placeholder="搜索任务" value={q} onChange={(event) => filter('q', event.target.value)} />
          <select aria-label="按负责人筛选" value={owner} onChange={(event) => filter('owner', event.target.value)}>
            <option value="">全部负责人</option>
            <option value={profile!.user_id}>我负责的</option>
            <option value="unassigned">待分配</option>
            {data!.members.filter((member) => member.user_id !== profile!.user_id).map((member) => (
              <option key={member.user_id} value={member.user_id}>{member.username}</option>
            ))}
          </select>
          <select aria-label="按状态筛选" value={state} onChange={(event) => filter('state', event.target.value)}>
            {STATE_OPTIONS.map((option) => (
              <option key={option} value={option}>{option ? STATE_LABEL[option as keyof typeof STATE_LABEL] : '全部状态'}</option>
            ))}
          </select>
        </div>
        <section>
          {tasks.map((task, index) => (
            <div className={`item task-in ${task.state}`} key={task.id} data-task-row={task.id} style={{ animationDelay: `${Math.min(index * 18, 120)}ms` }}>
              <Link to={`/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(task.id)}`} className="taskBtn">
                <Mark state={task.state} />
                <span>
                  <span className="tasktitle">{task.title}</span>
                  <span className="meta">
                    <MemberChip userId={task.owner_id} /> · {agentName(task.agent_id)} · {EXECUTOR_LABEL[task.executor]} · {task.points} 点 · 预计 {task.effort_hours} 小时
                  </span>
                </span>
              </Link>
              <span className="pill">{STATE_LABEL[task.state]}</span>
            </div>
          ))}
          {tasks.length ? null : <Empty>没有符合条件的任务</Empty>}
        </section>
      </main>
  );
}
