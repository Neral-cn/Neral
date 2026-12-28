# Neral 本地智能体终端 · P0

Windows x64 预览版。准备 Git、至少一个本地 CLI 和一个已有提交的可信仓库。支持 Codex CLI、Claude Code、OpenCode，登录和项目授权由各 CLI 自己完成。默认检测当前用户的 npm 安装目录及 PATH 上受支持的本机安装位置。

## 使用

1. 在桌面版进入任一项目，点击左侧「工作台」下方的「多智能体工作台」。它会打开或聚焦独立窗口，不切走当前项目。也可用 Ctrl+Shift+J 直接打开。启动时加 `--agents` 可单独运行终端窗口。普通浏览器不显示本机入口。（旧版的顶部菜单「本地智能体」入口已移除，以左侧导航为准。）
2. 选择仓库后进入启动面板：勾选要启动的智能体，点「并行启动」一次性开多个终端；也可取消勾选后回空态。只勾选部分智能体时按需启动。每次会话从所选仓库的当前 HEAD 建立独立分支 `neral/<UUID>`，不复制未提交修改。重复操作可再开更多终端。
3. 目录策略：已提交的仓库会使用独立 Git worktree 隔离改动；普通目录与没有提交记录的仓库无法创建独立分支，将使用共享目录——多个会话直接改同一份文件，存在互相覆盖的风险，界面会明确提示。请先把仓库初始化并提交后再启动，或在共享模式下自行协调写入。
4. 从左栏选择会话，或用方向键上下移动焦点并按 Enter。点「分屏」同时显示两路，点击目标面板再从左侧切换会话。宽窗口左右排列，小窗口上下排列。点击「状态」查看未提交文件，点击「目录」在资源管理器查看成果。左下角可以单独切换终端明暗，部分 CLI 会自行绘制背景。
5. 「重连」重新连接仍在运行的进程，回放最近最多 256 KiB 输出。停止会话会结束进程。退出整个应用会停止本机终端，重启后可从原记录打开工作目录，无法恢复已经退出的进程或完整对话。
6. 工作目录位于数据目录的 agents/worktrees 下，元数据在 agents/sessions.json。默认数据目录为 %APPDATA%\Neral Collaboration\data。不自动删除分支、合并代码或清理工作树。请先审查并提交需要保留的变更，再用 Git 管理合并与清理。

## 使用边界

- 工作树隔离文件改动，仍共用 Git 对象和本机用户权限。只打开可信仓库，不要把任意外部项目当作隔离环境运行。普通目录与未提交仓库走共享模式（见使用第 3 条），多会话并行写同一份文件有覆盖风险。
- 远程协作页面无法直接调用本机终端接口。会话输出仅在内存中保留，各 CLI 自身的模型联网、数据存储和费用按各自配置执行。
- P0 不包含自动任务委派、跨机执行或语音桌面操作。

## 开发与验证

在 web 目录用 Node 24 执行 `npm ci` 和 `npm run build`。在 desktop 中执行 `npm ci --ignore-scripts`、`node node_modules/electron/install.js`。随后在 desktop-collab 中执行：

```powershell
npm ci --ignore-scripts
npm run build
npm run test:agents
npm run agents
```

显式集成测试会启动三个本地 CLI，使用临时仓库且不提交模型请求。运行 `..\desktop\node_modules\electron\dist\electron.exe agents/electron.smoke.cjs`。打包用 `node build-collab.mjs --workspace-release`。将生成的 resources/app.asar 路径作为集成测试的额外参数，可验证包内组件。
