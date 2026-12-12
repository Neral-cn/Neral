# Neral · 项目协作工作台

Neral 把项目目标、任务分工、文件版本和验收记录放在同一个工作台。团队可在一台 Windows 主机运行 Harness，成员从浏览器或 MCP 桌面进入同一项目。

[实现说明](src/README.md) · [PRD 与流程图](product/README.md) · [跨版本协作原文](跨版本协作说明.md) · [下载兼容包](https://github.com/Neral-cn/Neral/raw/refs/heads/main/Neral-NetworkUI-Harness-addon.zip)

| 使用场景 | 版本 | 加入方式 |
|---|---|---|
| 搭建团队主机 | [Harness 2026-12-12](src/harness/harness) | 账号和项目 HTTPS 邀请 |
| 本机建项目、使用 MCP 工具 | [Motion v0.1.2 NetworkUI](src/mcp) | 设备身份与 `neral:` 邀请 |
| 从 MCP 加入 Harness | [兼容包](src/compat)，已有原版可跳到第 3 节 | 在独立窗口兑换 HTTPS 邀请 |

## 1. 部署 Harness 主机

准备 Windows x64、Git、Node.js 24.22.1 x64 和 npm 11。首次下载依赖和 Electron 需要联网。以下使用 PowerShell，各节从仓库根目录开始。

~~~powershell
git clone https://github.com/Neral-cn/Neral.git
Set-Location Neral
~~~

### 构建协作桌面版

~~~powershell
Set-Location src/harness/harness
npm.cmd ci
Set-Location web
npm.cmd ci
npm.cmd run build
npm.cmd run test:selfhosted
npm.cmd ci --prefix desktop
node desktop/node_modules/electron/install.js
node desktop-collab/build-collab.mjs --workspace-release
~~~

输出为 `web/desktop-collab/out-workspace-时间戳/Neral-Collaboration.exe`。只生成内置服务和静态资源时，最后一步改用 `--no-pack`。仅部署网页服务可参考[自托管指南](src/harness/harness/web/selfhosted/README.md)，其中的相对路径从 `src/harness` 开始。

1. 启动协作版，初始化管理员并登录，创建或打开项目。保持主机在线。
2. 主机安装并登录 [Tailscale](https://tailscale.com/download/windows)，进入「设置 → 团队组网 → 一键配置组网」。按提示启用 MagicDNS 和 HTTPS Certificates，等待显示「私网已连接」。证书域名会进入公开日志，请避免使用敏感设备名。
3. 让成员加入同一团队网络并允许访问主机 HTTPS。先验证成员能打开主机首页，再为目标项目生成邀请。入网和加入项目需要分别完成。
4. 私下发送邀请。默认成员邀请可用一次、有效期 24 小时。请勿将邀请、密码或 API 密钥贴到公开 Issue。

## 2. 从源码构建 MCP 桌面版

已有原版便携包可直接运行 `Neral.exe`，安装兼容包请跳到第 3 节。准备 Windows 10/11 x64、.NET Framework 4.8、Python 3.11+、官方 Node.js 24.22.1 x64 和 npm 11.19.1。保留 node.exe 同目录的 LICENSE。运行桌面程序还需要 [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。首次构建需要下载依赖和 WebView2 SDK。

~~~powershell
Push-Location src/mcp
.\build.cmd --verify --no-installer
Pop-Location
$dest = (Resolve-Path 'src/mcp/dist/NetworkUI/Neral v0.1.2 Desktop').Path
Start-Process "$dest/Neral.exe"
~~~

确认构建成功后再启动。请保留整个 Desktop 目录。要同时制作 NSIS 安装程序，在 `src/mcp` 运行 `.\build.cmd --verify --out installer`。每次构建使用新的输出目录名。修改源码开发时去掉 `--verify`，否则与发行版不同的文件会导致校验失败。详见[完整构建指南](src/mcp/README.md)。

在项目列表选择本机创建项目，或用原生邀请加入。数据默认位于 `%LOCALAPPDATA%\Neral\host-data`。关闭本机主机后，依赖该主机的成员暂时离线。详见[桌面使用说明](src/mcp/使用说明.txt)。

## 3. 安装跨版本兼容包

**仅适用于原版 v0.1.2 Motion NetworkUI。** 新增的 `Neral-Harness.exe` 未签名，可先审阅 [C# 源码](src/compat/HarnessWindow.cs)。以下命令沿用第 2 节的 `$dest`，已有便携版请将它设为包含 `Neral.exe` 的目录。完全退出 MCP，保留原有 WebView2 DLL。

~~~powershell
$backup = "$dest-backup-$(Get-Date -Format yyyyMMdd-HHmmss)"
Copy-Item $dest $backup -Recurse
Get-FileHash ./Neral-NetworkUI-Harness-addon.zip -Algorithm SHA256
~~~

核对 SHA-256 为 `39738BC911DACE0010DD3A188B62F493E6A9149B27064CA356A8DDB81B620EC8` 后执行。

~~~powershell
Expand-Archive ./Neral-NetworkUI-Harness-addon.zip -DestinationPath $dest -Force
Start-Process "$dest/Neral.exe"
~~~

点击「连接 Harness 团队 ↗」，也可直接打开 `Neral-Harness.exe`。粘贴完整的 `https://主机名/#/join?token=…`，核对域名，注册或登录后兑换。若未自动加入，在团队页再次粘贴未兑换的邀请。后续可直接输入主机首页地址。切换账号前先退出团队窗口中的登录。

回滚时退出两个窗口，从备份恢复 `app/web/server.mjs` 和 `app/web/dist/index.html` 即可停用入口。若需恢复全部程序文件，直接使用备份目录启动。

## 4. 验收与维护

- **验收**　成员领取任务并上传测试文件，管理员核对项目 ID、成员、任务状态，下载比对文件后验收。再让成员换用手机热点重复一次，验证异网访问。
- **连接失败**　先从成员浏览器打开主机 HTTPS 首页。打不开时检查主机在线状态、私网访问策略、证书与 443 转发。能打开却看不到项目时检查账号、目标项目和邀请有效期。MCP 网络自检只覆盖原生中继。
- **备份**　停服后备份 Harness 整个数据目录。使用自定义 `NERAL_DATA_DIR` 时记录实际路径。保管好 `ai-secret.key` 或单独配置的 `NERAL_AI_SECRET`，丢失后无法解密已有模型密钥。MCP 数据单独备份。
- **验证范围**　本次通过 Harness 前端构建、34 项自托管与组网测试、11 项 MCP M00 测试。MCP 前端回归测试通过，已从源码构建 Windows x64 便携版和 NSIS 安装程序。解压后 1,042 个文件的路径和 SHA-256 与原版逐一匹配。未实际安装、启动新构建的桌面程序，未重新打包 Harness Electron 或完成双机异网验收。原协作说明中的“本机已安装”和测试记录描述的是交付时环境。

## 源码范围

Harness 来自 2026-12-12 含源码交付包。MCP 已合入 v0.1.2 Motion NetworkUI 完整源码包，包括 [React 前端](src/mcp/app/web/src)、[Node.js 后端](src/mcp/app/backend)、[C# 桌面外壳](src/mcp/src/shell)和[打包脚本](src/mcp/build)。兼容包另附[独立窗口源码](src/compat/HarnessWindow.cs)。第三方许可随各模块保留。
