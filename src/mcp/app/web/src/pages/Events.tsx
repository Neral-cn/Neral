import { Empty } from '../components/ui';
import { clock } from '../lib/format';
import { Link } from '../router';
import { useProject } from '../state/project';
import { useT } from '../state/settings';

const EVENT_LABELS: Record<string, string> = {
  'project.created': '项目已创建',
  'plan.draft_saved': '计划草案已保存',
  'plan.published': '任务方案已发布',
  'task.changed': '任务已更新',
  'task.archived': '任务已归档',
  'task.claimed': '任务已领取',
  'task.blocked': '任务已阻塞',
  'task.unblocked': '任务阻塞已解除',
  'task.completed': '任务已完成',
  'task.accepted': '任务验收通过',
  'task.returned': '任务已退回',
  'task.reopened': '任务已重新打开',
  'file.version_registered': '文件版本已登记',
  'member.slot_added': '新增待加入成员',
  'member.profile_updated': '成员资料已更新',
  'member.preferences_updated': '成员倾向已更新',
  'member.joined': '成员已加入',
  'member.revoked': '成员已移出',
  'invite.created': '邀请链接已生成',
  'invite.revoked': '邀请已撤销',
  'session.authorized': '设备会话已授权',
  'session.revoked': '设备会话已撤销',
};

// 项目动态：事件流里收到的事件，按序号倒序。接口只有流式订阅，没有历史查询，所以显示的是服务保留期内的事件。
export function EventsPage() {
  return <EventsBody />;
}

// 旧驻留 mock 或旧上游的事件正文可能仍带过时执行方式词汇；展示时按兼容语义改写，不改历史数据。
function legacyText(text: string | undefined, fallback: string) {
  if (!text) return fallback;
  return text.replace(/托管运行/g, '兼容执行').replace(/运行节点/g, '执行端').replace(/Agent/g, '成员客户端');
}

function EventsBody() {
  const { data } = useProject();
  const t = useT();
  const { project, tasks, scheduleTasks, files, members, progress, events: timeline } = data!;
  const events = [...timeline].sort((a, b) => b.seq - a.seq);
  const taskTitles = new Map((scheduleTasks ?? tasks).map((task) => [task.id, task.title]));
  const taskDetails = new Set(tasks.map((task) => task.id));
  const memberNames = new Map(members.map((member) => [member.user_id, member.username]));
  const fileNames = new Map(files.map((file) => [file.version_id, file.name]));
  const taskLink = (taskId?: string) => taskId && taskDetails.has(taskId)
    ? `/p/${encodeURIComponent(project.id)}/tasks/${encodeURIComponent(taskId)}` : null;
  return (
    <main className="pane">
        <div className="pane-head">
          <div>
            <h1>{t('动态')}</h1>
            <p>{t('{count} 条事件 · 最新序号 {seq}', { count: events.length, seq: progress.event_cursor })}</p>
          </div>
        </div>
        <section>
          {events.map((event) => {
            const to = taskLink(event.task_id);
            const actor = memberNames.get(event.actor_id ?? '');
            const subject = fileNames.get(event.version_id ?? '') ?? taskTitles.get(event.task_id ?? '') ?? memberNames.get(event.member_id ?? '');
            const label = t(EVENT_LABELS[event.type] ?? '项目动态');
            const title = legacyText(event.text, subject ? `${label} · ${subject}` : label);
            return (
              <div className="entry" key={event.seq}>
                <div className="linewrap">
                  <strong>{to ? <Link to={to}>{title}</Link> : title}</strong>
                  <span className="meta">#{event.seq}{actor ? ` · ${actor}` : ''}</span>
                </div>
                <span className="activity-time">{clock(event.at)}</span>
              </div>
            );
          })}
          {events.length ? null : <Empty>{t('还没有收到事件。')}</Empty>}
        </section>
      </main>
  );
}
