# 开发与回归

使用 Node.js 24.x、随附 npm 和 Git。先运行 `npm ci --ignore-scripts` 安装锁定依赖，再运行 `npm start` 启动主机，本地负责人在另一个终端运行 `npm run workspace`。默认只绑定 `127.0.0.1:4380`。通过 `NERAL_DATA` 设置独立数据目录，通过 `NERAL_PORT` 区分并行测试主机。

| 命令 | 验证 |
| --- | --- |
| `npm run lint` | 项目 JavaScript 语法 |
| `npm test` | 工程、SQLite、MCP、工作台、Iroh、私有文件、备份及 Windows 服务回归 |
| `npm run test:demo` | 旧 Demo 冒烟 |
| `npm run test:browser` | 实际 Chromium 页面及交互 |
| `npm run build:windows` | Windows x64 安装包 |
| `npm run test:windows` | Windows 隔离目录安装、启停、重新安装、卸载与数据复验 |
| `npm run test:agent-stdio -- <启动程序> <参数>` | 已提供的管理员 MCP 连接器初始化、工具发现 |

浏览器验证从本机 Playwright 或 `NERAL_PLAYWRIGHT` 指定的模块加载驱动，可用 `NERAL_CHROMIUM` 指定 Chromium 系浏览器。截图落在 `dist/qa`，可用 `NERAL_BROWSER_EVIDENCE` 覆盖。Windows 打包固定使用 Node.js 24.18.0 x64 及系统 .NET Framework C# 编译器。

给现有数据升级时，迁移前在数据目录下保存 SQLite 副本。Iroh 内置接入默认启用。可用 `NERAL_INTEGRATION` 加载负责人明确配置的团队组件，或用 `NERAL_NETWORK=0` 关闭内置组件。[当前接口](API_CONTRACT.md)
