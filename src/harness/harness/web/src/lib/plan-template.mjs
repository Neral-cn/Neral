export function planTemplateForGoal(goal) {
  if (/软件|系统|网站|开发|应用程序/.test(goal)) return 'software-delivery';
  if (/活动|品牌|发布|乐队|演出|展览|赛事/.test(goal)) return 'activity-plan';
  return 'research-report';
}
