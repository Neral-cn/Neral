import { tr } from '../lib/language';
import { ProjectShell } from '../components/ProjectShell';
import { Empty } from '../components/ui';
import { clock } from '../lib/format';
import { Link } from '../router';
import { useProject } from '../state/project';

// 项目动态：事件流里收到的事件，按序号倒序。接口只有流式订阅，没有历史查询，所以显示的是服务保留期内的事件。
export function EventsPage({ projectId }: { projectId: string }) {
  return (
    <ProjectShell projectId={projectId} tab="events">
      <EventsBody />
    </ProjectShell>
  );
}

function EventsBody() {
  const { data } = useProject();
  const events = [...data!.events].sort((a, b) => b.seq - a.seq);
  const taskLink = (taskId?: string) => (taskId ? `/p/${encodeURIComponent(data!.project.id)}/tasks/${encodeURIComponent(taskId)}` : null);
  return (
    <main className="pane">
        <div className="pane-head">
          <div>
            <h1>{tr("动态", "Activity")}</h1>
            <p>{events.length} 条事件 · 最新序号 {data!.progress.event_cursor}</p>
          </div>
        </div>
        <section>
          {events.map((event) => {
            const to = taskLink(event.task_id);
            return (
              <div className="entry" key={event.seq}>
                <div className="linewrap">
                  <strong>{to ? <Link to={to}>{event.text ?? event.type}</Link> : event.text ?? event.type}</strong>
                  <span className="meta">#{event.seq} · {event.type}</span>
                </div>
                <span className="activity-time">{clock(event.at)}</span>
              </div>
            );
          })}
          {events.length ? null : <Empty>还没有收到事件。</Empty>}
        </section>
      </main>
  );
}
