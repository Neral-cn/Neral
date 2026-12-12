// 与前端演示服一致的规划模板。正式模式不配置模型时直接使用模板拆解。
export const TEMPLATES = {
  'research-report': {
    name: '调研报告',
    tasks: [
      { title: '需求摘要', acceptance: '列出调研目标、范围和可验收的结论。', points: 2, effort_hours: 16, skills: ['研究'], executor: 'mcp' },
      { title: '数据清洗', acceptance: '提供原始依据、处理步骤和一份可复核的结果。', points: 3, effort_hours: 24, skills: ['分析'], executor: 'mcp' },
      { title: '撰写报告', acceptance: '整合前序成果，给出结论与行动建议。', points: 5, effort_hours: 32, skills: ['撰写'], executor: 'mcp', depends_on: [0, 1] },
    ],
  },
  'software-delivery': {
    name: '软件交付',
    tasks: [
      { title: '确定需求与验收场景', acceptance: '列出功能范围、验收场景和边界。', points: 2, effort_hours: 16, skills: ['研究'], executor: 'mcp' },
      { title: '实现并验证核心功能', acceptance: '提供可运行的实现、测试记录和已知限制。', points: 5, effort_hours: 40, skills: ['分析', '工程'], executor: 'mcp' },
      { title: '整理集成报告与交付说明', acceptance: '给出部署步骤、回滚方式和验收清单。', points: 3, effort_hours: 16, skills: ['撰写'], executor: 'mcp', depends_on: [1] },
    ],
  },
  'activity-plan': {
    name: '活动策划',
    tasks: [
      { title: '梳理受众与活动目标', acceptance: '说明目标人群、核心信息和衡量方式。', points: 2, effort_hours: 16, skills: ['研究'], executor: 'mcp' },
      { title: '编制资源与执行排期', acceptance: '给出资源清单、里程碑和责任人。', points: 3, effort_hours: 24, skills: ['分析'], executor: 'mcp' },
      { title: '完成活动提案与交付清单', acceptance: '提交完整提案和可执行的交付清单。', points: 5, effort_hours: 32, skills: ['撰写'], executor: 'mcp', depends_on: [0, 1] },
    ],
  },
};

export function planTemplateForGoal(goal) {
  if (/软件|系统|网站|开发|应用程序/.test(goal)) return 'software-delivery';
  if (/活动|品牌|发布|乐队|演出|展览|赛事/.test(goal)) return 'activity-plan';
  return 'research-report';
}
