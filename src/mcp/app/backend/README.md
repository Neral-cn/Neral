# Neral

Neral 在负责人电脑上托管项目。负责人通过 Agent 建项和分工，成员登记项目身份、完成任务，通过私有文件客户端发布项目资料和交付物。工作台显示主机计算的进度和历史。

## 启动

Windows x64 预发布包由 `npm run build:windows -- dist/NeralSetup-Merged-x64.exe` 生成。安装后从开始菜单打开 Neral 并选择「打开工作台」。安装与备份说明见 [Windows 个人端](docs/WINDOWS_INSTALL.md) 和 [备份与恢复](docs/BACKUP_RESTORE.md)。

开发环境需要 Node.js 24.x、npm 和 Git。依赖版本由 `package-lock.json` 固定。

```powershell
npm ci --ignore-scripts
npm start
```

在同一仓库的另一个终端运行 `npm run workspace`，在默认浏览器获得本机负责人授权。服务默认使用 `127.0.0.1:4380`。详细命令、浏览器回归及测试隔离见 [开发与回归](docs/DEVELOPMENT.md)。

Linux 容器启动和企业做种配置见 [企业部署](deploy/README.md)。

## 项目资料

- [使用说明](docs/USER_GUIDE.md)
- [架构](docs/ARCHITECTURE.md) · [数据库](docs/DATABASE.md) · [本机应用接口](docs/API_CONTRACT.md)
- [项目状态](docs/PROJECT_STATE.md) · [任务跟踪](docs/TASK_TRACKER.md) · [测试报告](docs/TEST_REPORT.md)
- [契约草案](contracts/README.md) · [A 与 B 的交接](docs/HANDOFF_A_B.md) · [兼容性](docs/COMPATIBILITY.md)
- [分阶段交付与成本](docs/DELIVERY_PHASES.md) · [故障排查](docs/TROUBLESHOOTING.md) · [版本变更](docs/CHANGELOG.md)

历史源码与静态资源保存在 `demo/`。运行 `npm run demo` 启动历史演示，运行 `npm run test:demo` 做冒烟回归。[原 Demo README](demo/README.md)
