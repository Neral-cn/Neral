# Neral v0.1.2 Motion NetworkUI · Windows x64 源码

这是对应 Neral-v0.1.2-Motion-Windows-x64-NetworkUI.zip 的独立源码树。无需旧版安装目录。建议解压到较短的本地路径，如 C:\dev\Neral。请从本文件所在目录运行命令。

## 一键复现

使用 Windows x64、.NET Framework 4.8 自带的 64 位 csc.exe、官方 Windows x64 Node.js 24.22.1（npm 11.19.1，保留 node.exe 同目录的 LICENSE）和 Python 3.11+（实测 3.13.14）。运行桌面程序需 WebView2 Evergreen Runtime。构建时不需要 API 密钥。

```powershell
.\build.cmd --verify
```

生成 dist\NetworkUI\Neral v0.1.2 Desktop\Neral.exe 及其配套文件、免安装 ZIP 和 NSIS 安装程序。运行时请保留整个 Desktop 文件夹。脚本不自动安装。每次构建新建输出目录，重复构建可传 --out second。不能用旧输出目录覆盖构建。

- 仅编译和核对外壳可运行 python build/build.py --shell-only --verify --out shell 。仅需要 Python、Framework 编译器和 WebView2 SDK。此输出不含服务，不能独立启动。
- 跳过安装程序可用 .\build.cmd --verify --no-installer --out portable 。
- 修改代码后可用 .\build.cmd --out dev1 。不加 --verify 时允许与基线不同。修改后端文件后发布前请复核输出差异，不要把个人文件放入源码目录。
- npm ci 会重建两个工程的 node_modules。构建程序需要访问 npm、NuGet 和 SourceForge。WebView2 和 NSIS 也可提前放入根目录 .cache，文件名及 SHA-256 见 build/tools.lock.json。本次复验使用本机已有并核验过的两个官方工具压缩包。
- Node.js 官方版本目录 https://nodejs.org/dist/v24.22.1/
- WebView2 SDK https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4370.26/microsoft.web.webview2.1.0.4370.26.nupkg
- NSIS https://sourceforge.net/projects/nsis/files/NSIS%203/3.13/nsis-3.13.zip/download

## 工程结构

- app/web 包含未编译 React、TypeScript、Vite 工程、public 静态资源和字体许可、mock、网页服务和桌面适配器。独立开发在此目录执行 npm ci 和 npm run dev。模拟服务不会显示仅桌面程序提供的网络自检入口。
- app/backend 包含 Node.js 项目后端、数据库迁移、MCP、Iroh 网络与文件传输、测试及部署资料。两个 app 子目录各有 package.json 和 package-lock.json。
- src/shell 是 C# WinForms + WebView2 源码。入口 Program.cs。项目采用 csc 直接编译，源文件次序、引用、图标、清单和 x64 编译参数在 build/build.py 中配置，不依赖 Visual Studio 解决方案。
- resources 包含 MCP、网络自检命令和桌面版使用说明。build/NeralSetup.nsi 和 build/build-installer.py 负责安装、卸载、快捷方式和协议注册。previous-assets.json 仅含旧版静态资源相对路径。
- 根目录 .gitattributes 保留换行形式。使用 Git 提交时请保留隐藏文件。子目录的 README 和部署脚本包含历史版本信息，当前 NetworkUI 构建请使用根目录入口。

## 验证口径

Neral.exe SHA-256 为 551f6db9003422417115d9356b84325bc4c90705ebceb2f4fa7a87c252f35632。原版外壳程序集版本仍为 0.1.0.0，发行版为 0.1.2。保留该属性以复现原版。

旧版 Framework 编译器会产生新的 PE 时间戳和模块 GUID。build.py 先编译真实 C# 源码，再在内存中尝试还原这两项元数据，仅在整个文件哈希精确匹配原版时写回。其余情况保留编译器原始输出，严格核验模式会报错。没有打包原 EXE。build/release.sha256.json 是发行目录的逐文件校验表。编译器补丁版本、npm 版本和换行变化都可能造成严格校验失败。ZIP 时间戳与安装包压缩结果不要求逐字节相同。

后端测试在 app/backend 执行 npm test，前端回归在 app/web 执行 npm run mock:test。源码包不含 node_modules、编译产物、运行时、个人数据和凭据。
