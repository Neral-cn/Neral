import type { TaskState } from '../api/types';
import { Link, navigate, useRoute } from '../router';
import { MemberChip } from '../components/ProjectShell';
import { Empty, Mark } from '../components/ui';
import { STATE_OPTIONS, clock, isPendingReview, nameOf, stateLabel, taskStatusLabel } from '../lib/format';
import { useProject } from '../state/project';
import { useSession } from '../state/session';
import { useT } from '../state/settings';

export function TasksPage({ projectId }: { projectId: string }) {
  return <TasksBody projectId={projectId} />;
}

function TasksBody({ projectId }: { projectId: string }) {
  const { data } = useProject();
  const { profile } = useSession();
  const { query } = useRoute();
  const t = useT();
  const owner = query.get('owner') ?? '';
  const state = query.get('state') ?? '';
  const q = query.get('q') ?? '';
  const reviewOnly = query.get('review') === 'pending';
  const filter = (key: string, value: string) => {
    const params = new URLSearchParams(query);
    if (value) params.set(key, value);
    else params.delete(key);
    navigate(`/p/${encodeURIComponent(projectId)}/tasks${params.size ? '?' + params : ''}`, true);
  };
  const role = data!.project.role;
  const canReview = role === 'owner' || role === 'admin' || role === 'reviewer';
  const pendingCount = data!.tasks.filter(isPendingReview).length;
  const keyword = q.trim().toLowerCase();
  // 待验收的交付排在前面，管理员从列表进入详情时不需要再找。
  const tasks = data!.tasks
    .filter((task) => (!owner
      || (owner === 'unassigned' ? !task.owner_id : task.owner_id === owner))
      && (!state || task.state === state)
      && (!reviewOnly || isPendingReview(task))
      && task.title.toLowerCase().includes(keyword))
    .sort((a, b) => Number(isPendingReview(b)) - Number(isPendingReview(a)));
  const progress = data!.progress;
  const filtering = Boolean(owner || state || q.trim() || reviewOnly);
  return (
    <main className="pane">
        <div className="pane-head">
          <div>
            <h1>{t('任务')}</h1>
            <p>
              {t('计划 v{rev}', { rev: progress.plan_rev })} · {t('已完成 {done} / {total} 点', { done: progress.accepted_points, total: progress.total_points })} · {pendingCount} {t('待验收')} · {progress.running} {t('进行中')} · {progress.blocked} {t('阻塞')} · {progress.unassigned} {t('待分配')}
            </p>
          </div>
        </div>
        <div className="filters">
          <input type="search" aria-label={t('搜索任务')} placeholder={t('搜索任务')} value={q} onChange={(event) => filter('q', event.target.value)} />
          <select aria-label={t('按负责人筛选')} value={owner} onChange={(event) => filter('owner', event.target.value)}>
            <option value="">{t('全部负责人')}</option>
            <option value={profile!.user_id}>{t('我负责的')}</option>
            <option value="unassigned">{t('待分配')}</option>
            {data!.members.filter((member) => member.user_id !== profile!.user_id).map((member) => (
              <option key={member.user_id} value={member.user_id}>{member.username}</option>
            ))}
          </select>
          <select aria-label={t('按状态筛选')} value={state} onChange={(event) => filter('state', event.target.value)}>
            {['', ...STATE_OPTIONS].map((option) => (
              <option key={option} value={option}>{option ? stateLabel(option as TaskState) : t('全部状态')}</option>
            ))}
          </select>
          {canReview ? (
            <button type="button" className={'review-chip' + (reviewOnly ? ' on' : '')} aria-pressed={reviewOnly} onClick={() => filter('review', reviewOnly ? '' : 'pending')}>
              {t('待我验收')} <span>{pendingCount}</span>
            </button>
          ) : null}
          {filtering ? <button type="button" className="link" onClick={() => navigate(`/p/${encodeURIComponent(projectId)}/tasks`, true)}>{t('重置')}</button> : null}
        </div>
        <section>
          {tasks.map((task) => {
            const pending = isPendingReview(task);
            const submitter = task.completed_by ? nameOf(data!.members, task.completed_by) : '';
            const attachments = task.review_file_count ?? 0;
            return (
              <div className={`item ${task.state}${pending ? ' pending-review' : ''}`} key={task.id}>
                <Link to={`/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(task.id)}`} className="taskBtn">
                  <Mark state={task.state} />
                  <span>
                    <span className="tasktitle">{task.title}</span>
                    <span className="meta">
                      <MemberChip userId={task.owner_id} /> · {task.points} {t('点')}
                      {task.deadline ? ` · ${t('截止 {date}', { date: task.deadline })}` : ''}
                      {pending ? ` · ${attachments ? t('待验收 {count} 个附件', { count: attachments }) : t('已完成 · 无附件')}${submitter ? ` · ${submitter}` : ''}${task.completed_at ? ` · ${clock(task.completed_at)}` : ''}` : ''}
                    </span>
                  </span>
                </Link>
                <span className={'pill' + (pending ? ' pending' : '')}>{taskStatusLabel(task)}</span>
              </div>
            );
          })}
          {tasks.length ? null : <Empty>{t('没有符合条件的任务')}</Empty>}
        </section>
      </main>
  );
}
