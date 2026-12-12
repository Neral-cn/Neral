# A 与 B 的合并说明

合并工程沿用 B 的库 `neral.sqlite`。A 版压缩包中的旧项目、文件和旧版账号仍在原归档中。原始 `demo/` 继续用于基线回归。正式运行只从 `src/` 加载，A 的旧 JSON 项目服务、旧界面和随包工具没有加入正式工程。

| 功能 | 合并后行为 |
| --- | --- |
| 建项、成员、邀请、偏好 | 七个 MCP 工具和工作台使用同一个项目、成员 ID 和一次性邀请。预留席位被认领后保留原分工。 |
| 草稿、发布和进度 | 保存草稿保留当前计划版本号，正式发布才加一。进度按任务工作量计算。 |
| 任务和历史 | 前置任务会显示在分工里。成员可以提前完成后续任务。负责人可直接编辑已完成任务，旧修订及完成记录保留。 |
| 文件库 | 项目资料可以独立发布。任务被分配人或负责人可以提交任务交付物。每个版本保留发布人、哈希和登记时间。 |
| 跨网与做种 | B 的设备授权按 Iroh 对端校验。成员或设备被撤销后不能申请新的 Tracker 授权。在途传输会续查权限。 |
| 部署和恢复 | Windows 与 Linux 容器运行同一套服务。企业入口使用 HTTPS 和单次管理链接。加密备份保留 SQLite、主机身份、企业种源身份和已落盘的留存文件。恢复时重置授权。 |

三份共享草案继续保持 `Draft`，由 A、B 和 Harness 组共同冻结。[网络](../contracts/network-transport.md) · [核心业务](../contracts/core-domain.md) · [Harness 字段](../contracts/harness-fields.md)

## 管理员 MCP

在工作台的「连接 Agent」里生成授权配置。复制到本机的 `grant.json`，在项目目录执行以下命令。在已安装的 Windows 版本中，可使用安装目录内的 `node.exe` 执行相同脚本。

```powershell
Get-Content -Raw grant.json | npm.cmd run --silent mcp:profile -- import local
npm.cmd run --silent mcp:profile -- config local codex
```

将第二条命令的输出加入宿主配置。还可用 `json`、`opencode-v1` 或 `opencode-v2` 生成宿主配置。授权内容只在本机保存，退出工作台后仍可在工作台撤销绑定。图形宿主的具体组合见 [兼容性](COMPATIBILITY.md)。

## 邀请和私有文件

成员安装 Neral 后可以打开 `neral:` 邀请，或将整个链接粘贴到工作台的「输入邀请」。个人版默认启用 Iroh 的地址发现和中继，并尝试直接连接。项目主机在同一数据目录下重启会优先复用保存的 UDP 监听端口。旧版本已发出的纯直连票据若指向已失效的临时端口，需要重新签发。企业可按网络策略配置内网直连或指定中继。 [企业部署](../deploy/README.md)

上传与下载使用随包的私有文件客户端。负责人发送给文件客户端的邀请需要单独生成，已经在工作台认领过的邀请不能再次使用。已加入的成员可以由负责人签发「设备授权」邀请，认领后沿用原成员身份。

```powershell
Get-Clipboard -Raw | npm.cmd run --silent files:private -- join - member.json 林同学 ui-a
npm.cmd run --silent files:private -- project member.json
npm.cmd run --silent files:private -- publish member.json .\notes.txt --category 项目资料 --key notes-v1
npm.cmd run --silent files:private -- publish member.json .\delivery.txt --category 交付物 --key delivery-v1 --task <task-id> --complete --task-rev <task-rev>
npm.cmd run --silent files:private -- download-version member.json <version-id> .\received.txt
```

通过 `project member.json` 获取任务 ID 和预览时的 `task_rev`。若提交返回 `REVISION_CONFLICT`，先查看任务的新要求，确认文件是否符合，再使用新修订和新操作键提交。较新的文件版本可通过 `--base <version-id>` 发布。原请求重试使用相同参数和操作键。做种时保留客户端进程运行。启用企业做种后，企业主机可在获得完整文件后继续提供下载。成员配置 `member.json` 和同目录的 `member.json.key` 属于设备凭据。

已有私有 `.torrent` 可以通过 `--torrent <文件>` 与源文件一起发布：客户端逐片校验源文件与种子一致，并核对私有 tracker 与 info hash，不一致时拒绝做种。

## 连接器受控交付

2026-12-10 起，主机不再提供「远程 Agent 指定服务器文件路径」的交付动作（`/api/agent/commands/deliver_task_file` 返回 `OPERATION_NOT_FOUND`）。文件读取与做种只在 Harness 所在机器的受信连接器里进行，服务端只做成员鉴权、版本登记与回执追踪。

- 工具：`deliver_task_file`（`src/mcp/stdio.mjs` 本地注册，仅当配置了交付源时出现）。
- 配置：连接器配置目录下的 `delivery.json`，或 `NERAL_DELIVERY_CONFIG` 指定的文件。使用 `projects` 对象，以正式项目 ID 为键。每项填写 `member_state_file`（本人 `member.json` 的绝对路径）和 `allowed_roots`（允许读取的绝对目录数组）。没有配置就没有这个工具。成员授权文件、设备私钥和连接器配置目录不能作为交付源。
- 入参：`project_id`、`task_id`、`file_path`、`category`、`operation_key`，可选 `torrent_path`。不接受 `base_version_id`、`complete_task`、`task_rev`。
- 边界：连接器只打开点名且已授权的文件。主机在登记事务内验证任务仍处于进行中，并且提交人就是任务负责人。单文件不超过 1 GiB，已有种子的描述文件不超过 256 KiB。该工具只新增附件。
- 幂等：同操作键、同任务、同类别、同文件哈希及种子标识的重试返回原记录且不重复登记。连接器重启后由主机存档回执回答，不再重新做种。主机也须更新到支持事务内校验的版本。
- 做种寿命等于连接器进程寿命。连接器退出后版本记录仍在，主机显示等待种源，需要重新做种才能下载。

```powershell
node src/mcp/stdio.mjs local
```

本地验收使用 `node --test tests/agent-delivery.test.mjs`，覆盖同键并发、新登记后字节校验、项目及凭据边界、拒绝关闭任务和连接器正常退出后停止做种。用例使用同一台机器上的独立连接器进程和私有对端，未接入目标 Harness 的实际运行环境或跨网部署。

[测试记录](TEST_REPORT.md) · [Windows 安装](WINDOWS_INSTALL.md) · [备份和恢复](BACKUP_RESTORE.md)
