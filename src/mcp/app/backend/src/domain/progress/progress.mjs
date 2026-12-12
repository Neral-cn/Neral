export function projectProgress(ctx) {
  const counts = ctx.get(`SELECT COUNT(*) AS total_tasks,
      COUNT(CASE WHEN state = 'completed' THEN 1 END) AS completed_tasks,
      COUNT(CASE WHEN t.assignee_member_id IS NULL OR m.membership_state = 'revoked' THEN 1 END) AS unassigned_tasks,
      COUNT(CASE WHEN m.membership_state = 'pending' THEN 1 END) AS pending_member_tasks,
      COALESCE(SUM(weight), 0) AS total_weight,
      COALESCE(SUM(CASE WHEN state = 'completed' THEN weight END), 0) AS completed_weight
    FROM tasks t LEFT JOIN project_members m ON m.project_id = t.project_id AND m.member_id = t.assignee_member_id
    WHERE t.project_id = ? AND t.state <> 'archived'`, ctx.projectId);
  return {
    project_id: ctx.projectId,
    plan_rev: ctx.project.plan_rev,
    ...counts,
    open_tasks: counts.total_tasks - counts.completed_tasks,
    percent: counts.total_weight === 0 ? null : Math.round(1000 * counts.completed_weight / counts.total_weight) / 10,
  };
}
