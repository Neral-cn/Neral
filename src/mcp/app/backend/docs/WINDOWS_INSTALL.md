# Windows 个人端

个人端是 Windows x64 当前用户安装。安装包含本机服务、Node.js 与图形化启动器，首次启动可在同一台电脑的默认浏览器打开工作台。

1. 运行 `NeralSetup-Merged-x64.exe`，按提示确认安装目录。
2. 在开始菜单打开 Neral。选择「启动服务」或「打开工作台」。启动器通过本机健康接口核对当前端口和主机身份。
3. 需要停止主机时选择「停止服务」。查看项目数据目录下的 `logs/host.log` 可定位启动失败。
4. 需要更改端口时，在启动 Neral 前设置 `NERAL_PORT`。默认端口为 `4380`。
5. 安装器注册 `neral:` 邀请链接。点开链接后会启动本机工作台。跨主机邀请通过内置 Iroh 连接到项目主机，也可在工作台粘贴整个链接。

安装版包含 [MCP 与私有文件操作说明](HANDOFF_A_B.md)。从当前活动版本目录运行 `node.exe src/mcp/profile.mjs` 或 `node.exe scripts/neral-file-client.mjs`。

应用默认安装在 `%LOCALAPPDATA%\Neral\App`。数据默认保存在 `%LOCALAPPDATA%\Neral\Data`。运行新版安装器升级，会先请求旧服务停止，再切换到新版。通过 Windows「已安装的应用」卸载会移除安装的版本、开始菜单和协议登记。卸载默认保留项目数据。可在独立提示中选择删除当前数据目录。

在 Windows x64、Node.js 24.18.0 和系统 .NET Framework 4 编译器环境执行 `npm ci --ignore-scripts` 和 `npm run build:windows -- dist/NeralSetup-Merged-x64.exe` 可构建安装包。签名、异网连接和干净 Windows 环境的验证状态见 [兼容性](COMPATIBILITY.md)。
