# Neral 实现说明

[部署指南](../README.md) · [产品需求](../product/README.md) · [协作说明](../跨版本协作说明.md)

## 模块和数据归属

| 路径 | 职责 |
|---|---|
| [harness/harness/src](harness/harness/src) | Harness 运行编排、任务调度和执行逻辑。数据库迁移及部署模板位于同级 migrations 和 deploy |
| [web/src](harness/harness/web/src) | React 工作台，使用 TypeScript 和 Vite 构建 |
| [web/selfhosted](harness/harness/web/selfhosted) | 自托管 HTTP 服务。server.mjs 处理请求，store.mjs 管理业务数据，db.mjs 管理数据库，ai-config.mjs 管理账号模型配置 |
| [web/desktop-collab](harness/harness/web/desktop-collab) | Electron 主进程与预加载脚本，network.cjs 负责组网，build-collab.mjs 组装内置服务和前端。构建工具依赖来自相邻 desktop 目录 |
| [mcp/app/backend](mcp/app/backend) | Node.js 24 后端。src/api/server.mjs 提供 API，src/mcp/stdio.mjs 提供工具入口，contracts 定义领域和传输契约 |
| [mcp/app/web](mcp/app/web) | desktop-launcher.mjs 组织桌面服务生命周期，server.mjs 提供网页服务，dist 保存原版页面及资源 |
| [compat](compat) | 增量包解压副本，保留相对安装路径。根目录 ZIP 可直接分发 |

## 一次跨版本访问

~~~mermaid
sequenceDiagram
    participant M as MCP 首页
    participant L as 本地网页服务
    participant W as 独立 WebView2 窗口
    participant H as Harness 主机
    M->>L: POST /api/v1/host/harness-window
    L->>W: 启动 Neral-Harness.exe
    L-->>M: 204 进程已启动
    W->>H: 用户核对并打开邀请地址
    H-->>W: 返回登录和项目页面
    W->>H: 登录、兑换邀请、读取任务
    H-->>W: 按成员权限返回项目数据
~~~

1. 对照 [原版首页](mcp/app/web/dist/index.html) 和 [补丁首页](compat/app/web/dist/index.html)，新增一行脚本引用。[harness-window.js](compat/app/web/dist/harness-window.js) 在带 NetworkUI 标记的首页挂载入口。
2. [补丁服务](compat/app/web/server.mjs) 相对原版新增两行，导入并分发到 [harness-window.mjs](compat/app/web/harness-window.mjs)。该模块检查方法、Origin、Sec-Fetch-Site 和 X-Neral-Window。校验失败返回 403，进程启动失败返回 503。204 只表示子进程已启动，登录结果在窗口中确认。
3. [HarnessWindow.cs](compat/HarnessWindow.cs) 使用 WebView2 加载团队主机。远端使用 HTTPS，本机调试可用 localhost 或 127.0.0.1 的 HTTP 地址。窗口限制跨站跳转与新窗口，按主机隔离浏览数据。关闭 MCP 主窗口后团队窗口可继续工作。
4. Harness 主机处理账号、邀请和项目授权。任务与文件写入同一主机，原生 Iroh 项目继续使用设备身份。兼容层没有数据库同步、邀请转换或向 MCP 工具注册项目的逻辑。

## 开发与回归

从仓库根目录执行，先按[部署指南](../README.md)安装依赖。

~~~powershell
npm.cmd run build --prefix src/harness/harness/web
npm.cmd run test:selfhosted --prefix src/harness/harness/web
npm.cmd run check:runtime --prefix src/mcp/app/backend
npm.cmd run test:m00 --prefix src/mcp/app/backend
node --check src/compat/app/web/server.mjs
node --check src/compat/app/web/harness-window.mjs
~~~

修改权限时覆盖管理员与普通成员、项目隔离、退出后的会话撤销。修改组网时覆盖已有转发规则、证书未就绪和主机离线。更新 NetworkUI 时先比较两份 server.mjs 和 index.html，再把入口移植到新版本，避免旧文件覆盖新功能。

版本号以桌面交付包为准。MCP 后端 package.json 独立标为 0.1.0-alpha.1。

## NetworkUI 构建流程

- [前端源码](mcp/app/web/src)使用 React 和 TypeScript。Vite 读取 [public](mcp/app/web/public) 资源并生成 dist。在 app/web 执行 npm ci 后可用 npm run dev 或 npm run mock:test。
- [Program.cs](mcp/src/shell/Program.cs) 为桌面入口，MainForm.cs 管理 WebView2 窗口，BackendProcess.cs 对接本地服务。[build.py](mcp/build/build.py) 直接调用 Framework 的 csc.exe 编译，编译参数、图标、清单和引用都在脚本中指定。
- [build.cmd](mcp/build.cmd) 从源码重建桌面程序、安装依赖并编译前端，将服务脚本和 resources 组装为便携目录。可继续通过 [NSIS 脚本](mcp/build/NeralSetup.nsi) 创建安装程序。后端目录内的旧版安装脚本不用于此流程。
- 严格校验使用[发行文件清单](mcp/build/release.sha256.json)。后端的 Git 属性指定 demo-baseline.json 使用 LF，原发行包使用 CRLF。仅当转换后的 SHA-256 与原版一致时，构建脚本才在打包副本恢复 CRLF。源码和发行校验表保持不变。

详见[构建环境及工具版本](mcp/README.md)。跨版本补丁在原版校验完成后单独安装。
