# Neral · 项目协作工作台

Neral 把项目目标、任务分工、文件版本和验收记录放在同一个工作台。团队可在一台 Windows 主机运行 Harness，成员从浏览器或 MCP 桌面进入同一项目。

[实现说明](src/README.md) · [PRD 与流程图](product/README.md) · [跨版本协作原文](跨版本协作说明.md) · [下载兼容包](https://github.com/Neral-cn/Neral/raw/refs/heads/main/Neral-NetworkUI-Harness-addon.zip)

| 使用场景 | 版本 | 加入方式 |
|---|---|---|
| 搭建团队主机 | [Harness 2026-12-12](src/harness/harness) | 账号和项目 HTTPS 邀请 |
| 本机建项目、跨网直连或中继协作 | [MCP Motion v0.1.2 NetworkUI](src/mcp) | 设备身份与 `neral:` 邀请 |
| 从 MCP 加入 Harness | [兼容包](src/compat)，已有原版可跳到第 3 节 | 在独立窗口兑换 HTTPS 邀请 |

**已经安装好程序？** 两台电脑协作可直接看 [MCP 中继协作](#mcp-relay) 或 [Harness 使用教程](#harness-guide)。需要从源码构建或安装跨版本补丁，请看下方第 1 至 3 节。

<a id="mcp-relay"></a>
## MCP 中继协作

例如，你在家里创建项目，队友在学校加入。两人都运行 NetworkUI 桌面版，使用内置公网中继时无需先配置 Tailscale 或部署 Harness。项目仍保存在创建者的电脑上，协作期间请保持该电脑联网、唤醒并运行 Neral。

### 创建者发出邀请

1. 启动 `Neral.exe`，在「项目列表 → 新建项目」填写项目名称和成员信息，选择「在本机创建项目」。已有本机项目可直接打开。
2. 打开项目成员列表，点击「邀请成员」。给普通队友选择成员权限。填写队员代号可生成专属邀请，留空可生成普通邀请。点击「生成链接」。
3. 查看**本次邀请**下方的提示。看到「此邀请包含中继地址，可尝试跨网连接」后，点击「复制链接」，把完整的 `neral:` 链接私发给一位成员。链接使用一次后失效，多人加入请分别生成。
4. 若提示「此邀请未附中继地址」或无法确认中继状态，先按下文进行网络自检，等主机取得中继地址后重新生成链接，再把新链接发给异网成员。

### 队友加入并验证

1. 在自己的电脑打开 Neral，选择「项目列表 → 加入项目」，粘贴完整邀请。等待主机确认，核对项目、席位和角色，填写称呼后加入。
2. 双方打开同一项目的成员列表，确认能看到彼此。创建者分配一项测试任务，队友领取并提交一个小文件，创建者下载核对。这样可以同时验证项目权限、任务更新和文件传输。
3. 若邀请已使用、过期或被撤销，先检查项目是否已在列表里。尚未加入时请管理员重新签发。主机退出后，重新打开原电脑上的 Neral 可恢复项目、设备身份和仍有效的邀请。

### 如何判断中继是否可用

两端打开项目列表的「设置 → 网络与连接」，也可以双击程序目录里的 `网络自检.cmd`。

| 操作 | 怎么测 | 如何看结果 |
|---|---|---|
| 本机公网自检 | 两人分别运行一次 | 检查本机能否取得中继地址并建立连接。单机通过后仍需验证两台设备之间的连通性 |
| 发起双机测试 | A 电脑连家庭网络，B 电脑连手机热点。A 生成一次性测试码并私发给 B | A 保持测试窗口打开，测试最长持续 3 分钟 |
| 加入双机测试 | B 在「加入双机测试」粘贴测试码 | 查看 SHA-256 校验结果以及直连和中继各自的接收量。校验通过表示本次测试数据完整 |

Iroh 可以借助中继建立连接，随后走直连，也可以通过中继转发。**邀请含中继地址不保证全程经过中继**。两条路径的统计包含协议开销，因此总量可能超过测试数据的 128 KiB。自检使用临时身份和随机数据，不读取项目文件，只检测内置公网中继。双机测试码只用于自检，加入项目仍需单独的项目邀请。

<a id="harness-guide"></a>
## Harness 使用教程

以两人完成一份「客户调研报告」为例。管理员在一台 Windows 电脑运行 `Neral-Collaboration.exe`，成员通过浏览器或安装了兼容包的 MCP 团队窗口访问这台主机。各自在本机新建服务会产生不同的项目库。

### 第一步 · 管理员创建项目

1. 首次启动时在主机本地填写管理员用户名（2–32 个字符）和密码（至少 10 个字符），确认密码后点击「创建管理员并打开工作台」，再用刚创建的账号登录。已有账号直接登录。
2. 点击「新建项目」，名称填「客户调研报告」，默认执行方式选「成员客户端」。只需要手动分工时可以保留「仅内网」，无需配置模型。计划使用公网模型时，先确认项目资料可以发给外部服务，再选「允许云端」。
3. 点击「创建」，进入项目。可以先在文件页上传调研方案，让成员加入后看到统一的资料。

### 第二步 · 让成员连上主机并加入项目

1. **管理员配置网络。** 按下方第 1 节完成 Tailscale 登录与「设置 → 团队组网 → 一键配置组网」。看到「私网已连接」后，通过「邀请加入 Tailscale」让成员入网。组网按钮仅在主机桌面主窗口显示。
2. **成员检查入口。** 登录同一团队网络，打开管理员通过「复制链接」提供的 HTTPS 首页。能看到登录页表示已连上主机，接下来还要取得项目权限。
3. **管理员签发项目邀请。** 在团队组网面板下方选择「客户调研报告」，点击「生成邀请」，把包含 `#/join?token=…` 的第二条链接私发给成员。默认是普通成员权限，24 小时内有效，只能使用一次。
4. **成员兑换。** 在浏览器打开完整项目邀请，或在 MCP 的「连接 Harness 团队 ↗」粘贴邀请。新用户按提示注册，已有账号登录后兑换。若未自动加入，到团队页粘贴尚未使用的邀请。以后用主机首页登录即可。

### 第三步 · 分配任务、提交文件和验收

| 操作人 | 操作 | 预期结果 |
|---|---|---|
| 管理员 | 打开「计划 → 新增任务」，填写「整理 5 份访谈记录」，指定刚加入的成员为负责人，执行方式选「成员客户端」。保存任务后点击「保存并发布」 | 计划发布后，成员可在任务列表找到该任务 |
| 成员 | 在「任务」中按「我负责的」筛选，打开任务详情并点击「领取任务」 | 任务进入执行中。若无法领取，先检查负责人、执行方式和前置任务是否已完成 |
| 成员 | 点击「提交交付」，选择已有项目文件或通过「或上传新文件」添加报告，确认选中正确版本后提交 | 任务进入待验收。领取已过期时，先重新领取再提交 |
| 管理员 | 打开待验收任务，下载报告核对内容，选择「验收通过」或「退回修改」 | 通过后检查项目进度。退回时写明要修改的内容，成员修订后重新提交 |

### 可选 · 使用 AI 和结束共享

- **配置模型。** 各成员使用自己的账号，在工作台输入框下方打开「运行设置 → AI 连接 → 配置 API」，填写服务地址、密钥并选择模型。「仅内网」项目使用内网网关。管理员也可在计划页发起规划，核对生成的任务、依赖和负责人。
- **暂时离线。** 退出主机程序会停止协作服务。再次打开同一台主机上的程序，使用原账号和原数据目录继续工作。Windows 协作版默认数据目录为 `%APPDATA%\Neral Collaboration\data`。
- **撤销共享。** 退出程序后私网转发规则仍可能保留。若不再共享，请先在团队组网面板点击「停止共享」，再退出主机。自行配置的外部转发规则由原工具管理。

### 可选 · 桌面智能操作（悬浮球）

P1.3.1 修复了悬浮球松开后误报“没有听到说话声”的问题。语音使用 Windows 本机中文语音识别器。按住麦克风，等出现“在听”后说话，松开即可检查草稿。识别失败会保留原有文字，按 Esc 可取消本轮语音。

打开协作版后，屏幕上方中央会出现一颗六芒星指针小圆球。它和普通窗口分开绘制，透明区域点击穿透，只有球和展开后的输入条会接收点击。

1. **入口与发起指令。** 主界面顶部导航（项目 / 档案 / 加入一排）和项目左侧导航都有「悬浮球」入口，点击即唤出并展开悬浮球输入框（不弹大面板）；原来工作台里的「桌面操控」弹窗已删除，只保留悬浮球。直接在输入框打字回车即可执行。也可以按住右侧麦克风或按已启用的全局说话热键（`Ctrl+Alt+Space`）说话：**语音转写只填进悬浮球当可编辑草稿，改好按回车才执行，绝不自动开始**。Esc 或点别处收起。
2. **模型配置。** 智能模式直接复用主界面「运行设置 → AI 连接 → 配置 API」里当前账号保存的配置，不需要重复配置；在主界面修改后下一次任务立即生效，无需重启。模型必须能看图。
   临时改用另一套模型时，可以新建 `%APPDATA%\Neral Collaboration\data\agents\pilot.json` 覆盖主界面配置：

   ~~~json
   {"baseUrl":"https://api.openai.com/v1","apiKey":"你的密钥","model":"模型名"}
   ~~~

   OpenAI 兼容接口的 `baseUrl` 填到 `/v1`；Anthropic 兼容接口填站点根地址。主界面没有配置时才回退到环境变量 `NERAL_PILOT_BASE_URL`、`NERAL_PILOT_API_KEY`、`NERAL_PILOT_MODEL`。都没有配置时界面显示「未配置模型 API」，不会伪造执行结果。本版用 DeepSeek V4.1 flash 1214（PPIO）实测：看截图后定位并点击按钮、点击输入框并输入文本均完成。
3. **执行方式。** 程序截取整个屏幕 → 把截图和你的话发给模型 → 按模型给出的动作行真实移动鼠标、点击、拖拽、滚动、输入或按键 → 再截屏，直到模型说完成或达到 12 步上限。点击、输入前会先判断是否有人接管。
4. **执行前确认与中途停止。** 「执行前确认」强制开启、不可关闭：每次任务开始前弹一次系统确认框，明确授权整次任务（完整显示指令与隐私说明），确认后才截屏。执行中按 Esc 两次、点悬浮球上的停止按钮、`Ctrl+Alt+Q`、或自己按任意键/点任意位置，都会立即统一取消语音与桌面执行并中断任务，之前的操作不会撤回。
5. **已知边界。** 屏幕截图会包含当时屏幕上的全部内容，只把截图发给你信任的模型服务。模型可能看错或误解，只在不涉及真实交易、可撤销的测试数据上演示，并亲自核对结果。执行器按物理像素换算坐标，Windows 显示缩放（如 150%）下截图与点击位置一致。

<a id="build-desktop"></a>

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
npm.cmd ci --prefix desktop --ignore-scripts
node desktop/node_modules/electron/install.js
npm.cmd ci --prefix desktop-collab --ignore-scripts
node desktop-pet/build.mjs
node desktop-collab/build-collab.mjs --workspace-release
~~~

输出为 `web/desktop-collab/out-workspace-时间戳/Neral-Collaboration.exe`。只生成内置服务和静态资源时，最后一步改用 `--no-pack`。打包过程会用系统自带的 .NET Framework `csc` 编译 `Target / Desktop / Voice / Pilot` 四个本机执行器并放进内嵌运行时，不需要另装 .NET SDK。仅部署网页服务可参考[自托管指南](src/harness/harness/web/selfhosted/README.md)，其中的相对路径从 `src/harness` 开始。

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
- **验证范围**　本次通过 Harness 前端构建、34 项自托管与组网测试、11 项 MCP M00 测试。MCP 前端回归测试通过，已从源码构建 Windows x64 便携版和 NSIS 安装程序。解压后 1,042 个文件的路径和 SHA-256 与原版逐一匹配。未实际安装、启动新构建的桌面程序，未重新打包 Harness Electron 或完成双机异网验收。原协作说明中的“本机已安装”和测试记录描述的是交付时环境。协作桌面版（`feature/desktop-swarm`）另有智能体测试 225 项（1 项跳过）与自托管测试 35 项通过；悬浮球、模型配置（pilot.json 与主界面配置两种来源）和本机执行器端到端冒烟通过；用 DeepSeek V4.1 flash 1214 实测看截图点击按钮、点击输入框并输入文本通过。

## 源码范围

Harness 来自 2026-12-12 含源码交付包。MCP 已合入 v0.1.2 Motion NetworkUI 完整源码包，包括 [React 前端](src/mcp/app/web/src)、[Node.js 后端](src/mcp/app/backend)、[C# 桌面外壳](src/mcp/src/shell)和[打包脚本](src/mcp/build)。兼容包另附[独立窗口源码](src/compat/HarnessWindow.cs)。第三方许可随各模块保留。
