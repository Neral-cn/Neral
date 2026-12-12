import { useLayoutEffect, useMemo, useRef } from 'react';
import { calendarTones, deriveSchedule } from '../lib/format';
import { buildShortTitles } from '../lib/shortTitle';
import { previewProjectDeadline } from '../lib/projectSetup';
import { SchedulePanel } from '../components/Schedule';
import { TaskGraph } from '../components/TaskGraph';
import { useProjectEntrance } from '../state/entrance';
import { useProject } from '../state/project';
import { useSession } from '../state/session';

export function Workbench() {
  return <WorkbenchBody />;
}

function WorkbenchBody() {
  const { data } = useProject();
  const { profile } = useSession();
  const entrance = useProjectEntrance();
  const root = useRef<HTMLElement>(null);
  // 本次进入项目后第一次看到工作台时播一次入场；直接给真实面板挂标记，不触发整树重渲染。
  // 切标签回来由项目外壳的一次性认领拦下；减少动效时认领后直接呈现终态。
  useLayoutEffect(() => {
    if (root.current) entrance?.enterWorkbench(root.current);
  }, [entrance]);
  const { project, tasks, scheduleTasks, members, events, previewViewerId } = data!;
  const userId = previewViewerId ?? profile?.user_id ?? '';
  const deadline = project.deadline ?? previewProjectDeadline(project.id, project.created_at);
  const tones = useMemo(() => calendarTones(project.id, members), [project.id, members]);
  const taskDetails = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const teamTasks = useMemo(() => scheduleTasks?.map((task) => taskDetails.get(task.id) ?? task) ?? tasks, [scheduleTasks, taskDetails, tasks]);
  const schedule = useMemo(() => deriveSchedule(teamTasks, members, project.created_at, userId, tones, events, deadline), [teamTasks, members, project.created_at, userId, tones, events, deadline]);
  // 排期与任务图共用同一份简名，避免两个视图各自计算。
  const shortTitles = useMemo(() => buildShortTitles(schedule.map(({ task }) => ({ id: task.id, title: task.title }))), [schedule]);
  return (
    <main className="wb-workbench" ref={root}>
      <SchedulePanel items={schedule} createdAt={project.created_at} deadline={deadline} members={members} tones={tones}
        projectId={project.id} taskDetails={taskDetails} shortTitles={shortTitles} />
      <TaskGraph items={schedule} projectId={project.id} taskDetails={taskDetails} shortTitles={shortTitles} canRevisePlan={project.role === 'owner' || project.role === 'admin'} />
    </main>
  );
}
