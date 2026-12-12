# Neral 项目协作规则

开始前读取 [当前状态](docs/PROJECT_STATE.md)、[任务跟踪](docs/TASK_TRACKER.md)、[技术决策](docs/DECISIONS.md) 和 [A 与 B 交接](docs/HANDOFF_A_B.md)。一次推进一个工单，结束后补充测试命令、结果、验收证据及依赖。

## 需求与工程边界

- 产品规则以最新版《MCP版核心开发方案》为准。工单和依赖见 `mcp_project_plan.md`。设计规范、已确认契约与参考图用于 UI 和接口。早期 Word 或 Harness 资料仅供工程参考。
- Neral 首版 MCP 面向负责人 Agent。成员通过页面直接完成或登记私有文件后完成。主机管理权限、权重进度与审计，任务重开保留历史。
- `demo/` 是历史回归基线，源文件和静态资源按哈希跟踪。新代码放在 `src/`。新产品持久化使用 `node:sqlite`，业务变更、回执和事件按原子事务设计。
- `src/mcp/`、`src/net/`、`src/torrent/` 由 A 主责。B 负责核心、数据、前端与 Windows 个人端。需跨团队确认的契约保持 Draft，评审结论记录在交接文档。
- 依赖真实项目数据、凭据、种子和设备的验证使用受控环境。自动化测试创建独立临时数据目录。提交前检查 Git 排除规则；所有凭据和真实用户数据留在版本控制之外。

## 回归

运行 `npm run check:runtime`、`npm run lint`、`npm test` 与 `npm run test:demo`。报告中分别记录本地自动化、契约夹具、真实宿主和真实网络证据，以及远程 CI 的实际状态。
