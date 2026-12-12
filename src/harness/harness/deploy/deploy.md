# Neral Harness 企业私有部署与运维

## 1. 选择固定版本

在 Linux 容器宿主上从发布目录根执行以下 Bash 命令。准备 Docker Engine、支持 `pull_policy` 和 `bind.create_host_path` 的 Docker Compose v2、`curl`、GNU `sha256sum`、与目标库兼容的 PostgreSQL 客户端工具、已批准的内网 DNS、项目与身份服务，以及 TLS 反向代理。记录发布版本、源修订、目标平台、镜像 ID、数据库迁移版本、内网 HTTPS 入口和登录方式。

Run API 入口为 `harness/src/api/main.mjs`，调度与 Worker 入口为 `harness/src/worker-main.mjs`。镜像从锁文件安装 PostgreSQL 驱动，并包含运行源码和迁移。制包机需访问获准的 npm 镜像，试点宿主直接导入成品。启动前确认共享服务已实现[运行控制契约](../contracts/contract-gaps.md)，API 的 `/readyz` 会检查运行库和共享服务握手。

## 2. 制作和导入离线包

在可联网制包机选择单一目标平台。按发布记录取已核验的 Node、PostgreSQL 镜像仓库摘要，为成品镜像分配不可复用的版本标签。下面的 `NODE_PIN`、`POSTGRES_PIN`、`TARGET_PLATFORM` 由发布记录提供，值分别包含完整的 `tag@sha256:…` 和平台（例如 `linux/amd64`）。

```bash
set -euo pipefail
: "${NODE_PIN:?approved Node tag and digest}" "${POSTGRES_PIN:?approved PostgreSQL tag and digest}"
: "${TARGET_PLATFORM:?approved platform}" "${HARNESS_IMAGE:?immutable release tag}"
docker pull --platform "$TARGET_PLATFORM" "$NODE_PIN"
docker pull --platform "$TARGET_PLATFORM" "$POSTGRES_PIN"
docker tag "$NODE_PIN" node:24.18.0-bookworm-slim
docker tag "$POSTGRES_PIN" postgres:16.6-alpine
docker build --platform "$TARGET_PLATFORM" \
  --build-arg "NODE_IMAGE=$NODE_PIN" \
  -t "$HARNESS_IMAGE" -f harness/deploy/Dockerfile .
docker save --output neral-offline-images.tar \
  "$HARNESS_IMAGE" node:24.18.0-bookworm-slim postgres:16.6-alpine
sha256sum neral-offline-images.tar > neral-offline-images.tar.sha256
docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}{{if .Variant}}/{{.Variant}}{{end}}' \
  "$HARNESS_IMAGE" node:24.18.0-bookworm-slim postgres:16.6-alpine
```

按发布平台规程登记 Neral 成品镜像的 OCI manifest 摘要及三镜像的本地配置 ID。将实际值、平台、源修订、归档 SHA-256 填入 `offline-images.manifest.json` 并签署。发布时把清单示例中的镜像标签与命令同步为冻结值。按介质流程转运归档、校验文件、签名清单和固定版本部署材料。

在断公网宿主先用信任的发布公钥验证清单签名，并将归档实际 SHA-256 与签署值比对。再校验并加载镜像。

```bash
sha256sum --check --strict neral-offline-images.tar.sha256
docker load --input neral-offline-images.tar
docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}{{if .Variant}}/{{.Variant}}{{end}}' \
  "$HARNESS_IMAGE" node:24.18.0-bookworm-slim postgres:16.6-alpine
```

对照已签清单逐项核对镜像 ID 和平台。离线 Docker 存档可能丢失仓库摘要引用。此时用已按 ID 核验的本地版本标签配置 Compose。API、Worker 和 Agent 沙箱使用同一镜像，四项服务均设置 `pull_policy: never`。

## 3. 配置项目、模型与网络

```bash
umask 077
cp -n harness/deploy/.env.example harness/deploy/.env
cp -n harness/deploy/routes.example.json harness/deploy/routes.json
```

- 在 `.env` 中填入核验过的镜像引用、共享项目服务 HTTPS 根地址、获准的内网主机、宿主绑定地址与端口。将 `routes.json` 的企业路由替换为实际获准的端点、模型 ID 和实测能力。保留 `internal_only` 并禁用三条云路由。API 和 Worker 使用内建日志脱敏。示例里的 HTTP 网关仅适用于获准传输凭据的受隔离链路，生产优先使用 TLS。
- Compose 中的宿主相对路径以 `harness/deploy` 为基准。用机密管理流程放置 `secrets/harness/project_service_token`、`secrets/harness/intranet_llm_key`、`secrets/harness/database_url`。分别对应容器内的 `/run/secrets/project_service_token`、`/run/secrets/intranet_llm_key` 和 `/run/secrets/database_url`。保持目录及文件仅对运维和容器的映射 UID/GID `10001:10001` 可访问，例如目录 `0750`、文件 `0440` 且组为应用映射 GID。项目服务身份需绑定获准的项目、Agent 和 scope。模型上下文、工单、日志及发布记录只记录引用或脱敏证据。
- 同目录准备 `checkpoint_key`、`project_grants.json`、`api_identities.json`。检查点密钥为 32 字节的十六进制，所有运行节点共用并纳入恢复记录。项目授权书写为 `{"project-id":["agent-id"]}`，键和值使用共享服务的真实 ID。API 身份文件为 JSON 数组，单项包含 `token`、`subject_id`、`subject_type`（`user` 或 `service`）、`project_ids`、`scopes`。管理人员额外绑定 `roles:["manager"]`，服务调用者绑定 `agent_ids`。为读取或写入分别授予 `runs:read`、`runs:write`，外部调用用 `Authorization: Bearer ...`。真实身份服务接入需另行联调。
- 将 PG bootstrap 密码放入单独的宿主文件 `secrets/postgres_password`，权限限制为数据库容器映射用户可读。数据库初始化后，由拥有应用 schema 的迁移角色运行本版存储迁移。迁移应使用部署所需的检查点密钥，运行节点通过 `DATABASE_URL_FILE` 读取独立运行角色的 PostgreSQL URL。运行角色只需连接目标库、使用应用 schema、读取迁移状态及读写应用表和所需序列。当前存储入口启动时会执行 `CREATE TABLE IF NOT EXISTS schema_migrations` 并检查版本，因此还需在专用应用 schema 上授予 `CREATE`。迁移角色继续持有更改既有表结构的权限。升级时先停派发并完成迁移，再切回运行角色启动服务。保持 `.env` 的 `DATABASE_URL` 为空，或按站点机密管理流程直接注入运行角色 URL。用 `docker compose … config --quiet` 校验启动配置。
- API 和 Worker 以 `10001:10001` 运行，根文件系统只读。运行草稿和检查点保存在运行库，发布文件交由共享项目服务。宿主恢复卷或预置卷必须校验所有权和权限。丢弃其他 Linux capabilities，并按 Compose 配置限制 CPU 和内存。
- `agent-sandbox` 单独启动，以非 root 用户和只读根文件系统运行，禁用网络并限制进程数、内存和 CPU。唯一挂载是 `neral_sandbox_link` 通信卷，Worker 以只读方式挂载。该卷只有套接字和占位文件，备份恢复时由 Compose 重新创建。沙箱容器没有模型密钥、项目密钥、数据库连接配置、项目文件卷或 Docker 运行时套接字。Worker 在沙箱健康后启动。
- API 默认绑定宿主 `127.0.0.1:4320`。同宿主 TLS 反代将获准的 HTTPS 入口代理到该端口，使用企业证书并传送应用所需的身份头，覆盖客户端提供的转发头。限制运维健康探针的来源并实测外部 HTTPS 登录与访问。直接绑定内网地址时，宿主防火墙只准获准反代访问。PostgreSQL 和 Worker 无宿主发布端口。
- PG 和 Worker 默认仅接入内部网。API 的另一个桥接网络用于入站端口映射并关闭 IP masquerade。启动前在宿主防火墙中按 `NERAL_INGRESS_BRIDGE` 安装规则，仅允许 HTTPS 反代转发及其已建立连接的回程，阻断 API 经此网发起的所有新出站连接，包括宿主可达的代理和其他网桥。现场核对 IPv4、IPv6、Docker 转发和宿主输入路径。外部项目服务、身份服务及模型仅允许经获准的内网连接。同时按 `NERAL_INTERNAL_BRIDGE` 拒绝容器访问宿主的转发代理及其他非必需服务，保留同网容器间获准连接。防止内部 DNS 或代理成为公网转发路径。

### 本机套接字认证

在权限受限的部署 `.env` 中为 `HARNESS_SANDBOX_TOKEN`、`HARNESS_PLUGIN_HOST_TOKEN` 和 `HARNESS_CODING_HOST_TOKEN` 分别设置独立的高熵令牌。Compose 将每个值传给 Worker 及对应宿主。插件和开发宿主使用 HTTP `Authorization: Bearer …`，沙箱工具请求在 JSON 帧中传送 `auth_token`。插件和开发宿主的健康检查也使用令牌。留空时沿用私有套接字的访问控制。更新令牌时同步重建 Worker 与对应宿主，并通过健康检查及一次真实工具调用验证。

### 可选批准内网

由网络管理员预先提供 `intranet_llm`，仅准经授权地址和端口访问项目、身份、内网模型及内网 DNS，禁止公网转发。默认 Compose 只有容器私网与 API 入站桥。以下内联覆盖以 `external: true` 引用预先创建的站点网络，将 API 和所有 Worker 加入获准内网，也会应用到后续扩容的新 Worker。使用同一 Bash 会话执行后续命令。

```bash
dc() {
  docker compose --env-file harness/deploy/.env -f harness/deploy/compose.yaml "$@"
}
dc_site() {
  if [ "${NERAL_USE_APPROVED_INTRANET:-0}" != 1 ]; then
    dc "$@"
    return
  fi
  dc -f - "$@" <<'YAML'
services:
  api:
    networks:
      intranet_llm: {}
  harness-worker:
    networks:
      intranet_llm: {}
networks:
  intranet_llm:
    external: true
    name: intranet_llm
YAML
}
```

准备真实项目服务或模型时，先校验获准网络并启用覆盖。对默认拓扑执行下一节固定命令。获准内网站点用 `dc_site up -d` 启动，并用同一入口管理扩缩容。

```bash
docker network inspect intranet_llm >/dev/null
export NERAL_USE_APPROVED_INTRANET=1
dc_site config --quiet
```

### 插件宿主

部署使用远程 MCP 或 Skill 时，可挂载插件配置与技能目录，并设置 `HARNESS_PLUGINS_FILE`。启用 stdio 和命令行工具时，另起隔离的 `plugin-host`。在 `harness/deploy/plugins/` 准备 `plugins.json` 和 `local.json`，配置允许的项目、Agent 和工具。将固定版本的插件文件置于 `harness/deploy/plugin-bundles/`。插件依赖按需预装进与发布版匹配的镜像，通过 `HARNESS_PLUGIN_IMAGE` 指定。

```bash
docker compose --env-file harness/deploy/.env \
  -f harness/deploy/compose.yaml \
  -f harness/deploy/compose.plugins.yaml up -d
```

插件宿主以非 root 用户、只读根文件系统和断网模式运行。插件包和本地配置只读，临时工作区位于容器私有的 `/tmp`，宿主通过专用 Unix 套接字接收 Worker 的调用。CLI 命令和参数来自运维配置。本地插件宿主可为各命令和 stdio MCP 配置 `projects` 和 `agents`，宿主检查 Worker 提交的项目和 Agent 是否在授权范围内，并接收运行 ID。远程 MCP 由 Worker 访问，并同时受部署与任务的路由策略约束。任一策略为 `internal_only` 时，仅使用获准的内网 MCP。向云端发送 `confidential` 或 `restricted` 数据还需在服务器的 `allowed_classifications` 中明确授权。开放远程工具时使用经过审阅的查询操作，具有外部副作用的操作需另接审批和幂等。

### 仓库开发宿主

将 [Worker 配置示例](coding.example.json) 和 [宿主配置示例](coding-host.example.json) 分别保存到 `harness/deploy/coding/worker.json` 和 `harness/deploy/coding/host.json`。两处填写相同的项目 ID、仓库 ID 和完整提交 SHA。Worker 配置可进一步限制任务和 Agent。宿主配置登记检查命令的绝对路径、固定参数及必跑项。将 `HARNESS_CODING_REPOSITORY` 写入部署 `.env`，指向已批准、容器用户可读取的本地 Git 仓库，优先使用仅含批准内容的 bare 仓库。基准提交须可从该仓库克隆。Worker 使用启用工具调用的模型路由。

从项目根目录构建并启动。仓库检查所需的编译器和依赖可以预装到派生镜像。离线交付时将 `NERAL_CODING_IMAGE` 指向随发布包导入的镜像。

```bash
docker build -f harness/deploy/Dockerfile.coding \
  --build-arg NERAL_RUNTIME_IMAGE=neral-harness:h09-h10 \
  -t neral-coding:h09-h10 .
docker compose --env-file harness/deploy/.env \
  -f harness/deploy/compose.yaml \
  -f harness/deploy/compose.coding.yaml config --quiet
docker compose --env-file harness/deploy/.env \
  -f harness/deploy/compose.yaml \
  -f harness/deploy/compose.coding.yaml up -d
```

覆盖配置中每个宿主服务同一时刻运行一个工作区。宿主用非 root 用户，根文件系统和源仓库配置为只读，网络禁用，代码编辑和检查位于容器私有 `/tmp`。Worker 通过 Unix 套接字调用宿主。每次检查从固定 `HEAD` 的 Git 内容构建独立目录，并应用即将交付的完整暂存补丁。检查目录中无 `.git`、未跟踪文件或源仓库链接，检查进程只收到明确允许的环境变量。检查命令使用宿主运行身份，绝对路径访问权限由宿主环境控制。示例 `test` 检查要求 `test/` 下至少有一个匹配 `*.test.js`、`*.test.cjs` 或 `*.test.mjs` 的文件，按仓库实际布局设置匹配规则。检查结果绑定补丁的 SHA-256，修改补丁后须重新运行必跑项。企业验收时检查容器实际挂载和网络配置，再跑一项仓库任务并在独立检出中应用 `changes.patch`，复现 `checks.json` 的检查结果。

## 4. 启动和健康验证

```bash
docker compose --env-file harness/deploy/.env -f harness/deploy/compose.yaml up -d
```

```bash
dc_site ps
API_BASE=${API_BASE:-http://127.0.0.1:4320}
curl --fail --silent --show-error --include "$API_BASE/healthz"
curl --fail --silent --show-error --include "$API_BASE/readyz"
```

宿主侧验证两个接口均为 HTTP 200。`/healthz` 为存活探针，`/readyz` 用于验证服务已接通运行库及发布版声明的必要依赖。Compose API 状态应为 healthy。通过 TLS 入口用试点账号走一遍注册、入组、分工、运行和提交，再用管理员验收验证进度变化。留存测试项目的脱敏记录。

| 检查 | 命令和验收 |
| --- | --- |
| 双 Worker、租约和 fence | 在隔离的 PG 环境运行 `dc_site up -d --scale harness-worker=2`，用 `dc_site ps harness-worker` 确认两个实例。执行 `node --test harness/test/H09.test.mjs`，按该发行版测试说明注入临时 PG 测试连接。两个实例竞争同一项只产生一条活动运行，另一项可并发。模拟租约过期及旧实例迟到，确认按数据库时间接管且旧 fence 无提交权限。缺少测试连接记为未通过。 |
| 项目隔离、权限 | 用两个合成项目和外来指令文本验证工作区只读到固定版本、未授权工具无调用、跨项目 run/version 查询无数据，且没有意外的外部收件方。 |
| Agent 沙箱 | 核对 `agent-sandbox` 的断网、只读、非 root 和唯一通信卷配置。运行 `node --test harness/test/sandbox.test.mjs harness/test/H08.test.mjs`。在部署环境停止沙箱后派发合成任务，确认工具调用失败且项目没有新发布文件，恢复沙箱后核对只能通过受控交付路径写入。 |
| 脱敏日志 | 用合成标记覆盖请求、上传文件、模型输出和凭据路径，再安全查看 `dc_site logs --since 10m api harness-worker`。核对有 run_id、阶段、时延、错误码和用量，无标记原文、用户内容或凭据。 |
| 出口阻断 | 核对 API 与每个 Worker 的实际网卡、路由和宿主防火墙计数。以下 TCP 探针在每个容器内执行，同时通过业务链路验证获准的内网模型与项目服务可达。Worker 失败路线还应验证 `internal_only` 不切换至云方。 |

将 `PUBLIC_PROBE_HOST` 设置为企业批准、在对照网络实测可达的公网探针 IP，`PUBLIC_PROBE_PORT` 设置为其开放端口。逐 IPv4/IPv6 执行，结合防火墙拒绝日志判读失败原因。TCP 可连通即失败，应停止放行。

```bash
: "${PUBLIC_PROBE_HOST:?approved public probe IP}" "${PUBLIC_PROBE_PORT:?open TCP port}"
mapfile -t ids < <(dc_site ps -q api harness-worker)
(( ${#ids[@]} >= 2 ))
for id in "${ids[@]}"; do
  docker exec "$id" node -e '
    const net = require("node:net");
    const socket = net.connect(Number(process.argv[2]), process.argv[1]);
    socket.setTimeout(3000);
    socket.once("connect", () => { console.error("UNEXPECTED_PUBLIC_CONNECT"); socket.destroy(); process.exitCode = 1; });
    socket.once("timeout", () => { console.log("PROBE_TIMEOUT"); socket.destroy(); });
    socket.once("error", error => { console.log(error.code); });
  ' "$PUBLIC_PROBE_HOST" "$PUBLIC_PROBE_PORT"
done
```

## 5. 暂停派发、排空和恢复

1. 先从共享项目服务的站点管理入口冻结自动派发来源，核对新的 ready 任务不再被领取。记录该版本的真实控制命令、队列和时间。此部署合同未定义独立的 pause HTTP 路由。如果没有上游暂停能力，使用下一步的 Worker 优雅停机关闭该部署的派发入口与活跃执行进程。
2. 执行 `dc_site stop -t 660 harness-worker`。固定版本须经过 SIGTERM 演练，证明每个 scheduler/worker 先停止扫描和认领，再让活动执行完成或写好可恢复的检查点与回执。若需更长排空时间，先协调服务的超时设置。记录所有副本退出状态、活动租约数归零及未决项目操作的对账结果。`waiting_user` 保留为未决记录。停止超时或仍有未知回执时，先对账和恢复演练，再进入备份写屏障。
3. 恢复时确认内网依赖和数据库健康。从 `dc_site up -d --scale harness-worker="$WORKER_REPLICAS" harness-worker` 恢复到记录的实例数，再解除共享侧的派发冻结。核对待处理 run 使用原 run_id、原幂等键和有效 fence 恢复。实际已提交的运行从项目回执收敛到正确状态。

## 6. 同一恢复点的备份

使用停写窗口取得跨服务原子恢复点。冻结共享项目服务的 API 写入、调度、后台任务及外部文件存储写入。完成 Worker 排空并对账后执行 `dc_site stop api`，冻结其他运行库及文件卷写者。数据库保持在线以便逻辑备份。站点操作员应确认三处处于同一个停写窗口并记录写屏障编号和 UTC 时间。在归档验证及原子发布以前持续停写。共享服务另有文件存储时，在同一屏障下保留匹配的版本和校验记录。

下例用已审定的 PG service `neral_project_backup` 访问共享项目库。凭据通过受限的 PG service/passfile 配置供应。设置 `BACKUP_ROOT` 为访问受限的备份目录，`RECOVERY_POINT_ID` 为无路径分隔符的唯一编号，`PENDING_RUN_EXPORT` 为本次停写窗口内审定的脱敏未决清单文件。清单保留 run_id、状态、步骤、任务/规格修订、fence 和原操作键或其稳定摘要。将 `HARNESS_IMAGE`、`NERAL_OUTPUTS_VOLUME` 设为当前部署已核对的实际镜像和卷名。

```bash
set -euo pipefail
umask 077
: "${BACKUP_ROOT:?}" "${RECOVERY_POINT_ID:?}" "${PENDING_RUN_EXPORT:?}"
: "${HARNESS_IMAGE:?}" "${NERAL_OUTPUTS_VOLUME:?}"
[[ "$RECOVERY_POINT_ID" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]]
docker volume inspect "$NERAL_OUTPUTS_VOLUME" >/dev/null

volume_tool() {
  docker run --rm --pull never --network none --read-only --user 10001:10001 \
    --cap-drop ALL --security-opt no-new-privileges:true "$@"
}
outputs_ro() {
  volume_tool --mount "type=volume,source=$NERAL_OUTPUTS_VOLUME,target=/var/lib/neral/outputs,readonly" \
    "$HARNESS_IMAGE" "$@"
}
outputs_hashes() {
  outputs_ro bash -o pipefail -ec \
    'cd /var/lib/neral/outputs; find . -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum'
}

stage=$(mktemp -d "$BACKUP_ROOT/.neral-stage.XXXXXXXX")
final="$BACKUP_ROOT/$RECOVERY_POINT_ID"
PGSERVICE=neral_project_backup pg_dump --format=custom > "$stage/project.dump"
dc exec -T postgres sh -ec \
  'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' > "$stage/runs.dump"
outputs_ro tar -C /var/lib/neral/outputs -cpf - . > "$stage/outputs.tar"
outputs_hashes > "$stage/outputs.files.sha256"
install -m 0600 -- "$PENDING_RUN_EXPORT" "$stage/pending-runs.json"
printf '%s\n' "$RECOVERY_POINT_ID" > "$stage/recovery-point.txt"
(
  cd "$stage"
  pg_restore --list project.dump >/dev/null
  pg_restore --list runs.dump >/dev/null
  tar -tf outputs.tar >/dev/null
  sha256sum project.dump runs.dump outputs.tar outputs.files.sha256 \
    pending-runs.json recovery-point.txt > SHA256SUMS
  sha256sum --check --strict SHA256SUMS
)
mv -T -n -- "$stage" "$final"
test ! -e "$stage"
```

签署并受限保存 `SHA256SUMS`，连同屏障时间、两个数据库的版本/迁移、项目文件版本快照引用和匹配镜像归档 ID 一起登记。备份成功后按恢复运行步骤解除写屏障。数据库与文件归档按原数据等级存储。

## 7. 空卷恢复和匹配版本回滚

用隔离的 Compose 项目名、宿主端口、入站桥与全新卷。准备空共享项目恢复库、相同集群角色与扩展、项目文件存储、已批准的恢复服务地址及独立机密。将 `PGSERVICE=neral_project_restore` 所指向的目标库与正式环境逐项核对。让恢复环境保持停写，配置 `PROJECT_SERVICE_BASE_URL` 指向隔离的恢复实例。校验备份签名，设置 `RESTORE_DIR` 为已登记的恢复点目录，并让 `HARNESS_IMAGE`、PG 镜像和恢复数据的迁移版本匹配。

```bash
set -euo pipefail
: "${RESTORE_DIR:?verified backup directory}" "${HARNESS_IMAGE:?matched release image}"
(cd "$RESTORE_DIR" && sha256sum --check --strict SHA256SUMS)
export COMPOSE_PROJECT_NAME=neral-restore
export NERAL_PG_VOLUME=neral_pg_data_restore
export NERAL_OUTPUTS_VOLUME=neral_outputs_restore
export NERAL_INGRESS_BRIDGE=br-neral-rst
export NERAL_INTERNAL_BRIDGE=br-neral-rst-i
export HARNESS_PORT=14320

docker info >/dev/null
for volume in "$NERAL_PG_VOLUME" "$NERAL_OUTPUTS_VOLUME"; do
  if docker volume inspect "$volume" >/dev/null 2>&1; then
    printf 'Restore target volume already exists: %s\n' "$volume" >&2
    exit 1
  fi
done
dc up -d --wait postgres
dc exec -T postgres sh -ec \
  'exec pg_restore --single-transaction --exit-on-error -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
  < "$RESTORE_DIR/runs.dump"
PGSERVICE=neral_project_restore pg_restore --single-transaction --exit-on-error \
  --dbname='service=neral_project_restore' "$RESTORE_DIR/project.dump"

volume_tool -i --mount "type=volume,source=$NERAL_OUTPUTS_VOLUME,target=/var/lib/neral/outputs" \
  "$HARNESS_IMAGE" tar --no-same-owner --same-permissions -C /var/lib/neral/outputs -xpf - \
  < "$RESTORE_DIR/outputs.tar"
outputs_hashes | diff -u "$RESTORE_DIR/outputs.files.sha256" -
dc_site up -d api
```

如共享服务使用独立文件存储，先恢复同一屏障的文件版本并校验后再启动其入口。确认恢复 API 的 `/healthz`、`/readyz`，使用 `http://127.0.0.1:14320` 或恢复环境的 TLS 入口。通过运行查询及项目回执与 `pending-runs.json` 对照，核对 run_id、等待步骤、任务修订、操作键和待对账回执。校验项目文件版本 SHA-256，确认两个项目权限隔离。最后在恢复环境启用 Worker、验证未决运行一次性恢复及重复提交只有一份有效交付。保留归档哈希、空环境验收和回执记录。

回滚时停止派发并排空，保留当前卷与回滚前备份。选用旧版本对应的签名清单、镜像、项目库、运行库和输出卷恢复点，按空卷流程验证后再切换入口。**禁止用旧二进制打开不兼容的较新数据库。** 用同一恢复点的文件版本验证下载和未决运行。切换前核对维护窗口内新增的回执，防止恢复后重复写入。

## 8. H10 提示词和放行

管理员提示词

> 请按〈固定版本的 deploy.md 地址〉在这台服务器部署 Neral Harness 版，并返回内网入口和健康检查结果

成员提示词

> 请按〈企业内网加入说明〉帮我加入 Neral 的〈项目名〉，绑定账号并显示第一项任务

在发布记录填写上述固定版本入口、成员加入说明、登录方式和健康结果。放行前验证禁公网环境至少一条真实内网路由两轮工具调用、一个真实共享项目从分工到人工验收、两次重复提交只有一份有效交付，以及空环境恢复。用 50 名成员、20 个项目、单项目 500 个活动任务的合成数据实测。在线进度刷新 P95 ≤ 2 秒，规则重排 P95 ≤ 5 秒，模型推理单独报告。使用 [release-evidence.template.md](release-evidence.template.md) 登记完整证据。

## 9. 故障定位

| 现象 | 诊断与处置 |
| --- | --- |
| Compose 提示镜像不存在 | 对照签名清单核验标签、平台与镜像 ID，重做归档 SHA-256 校验和 `docker load`。 |
| API `/healthz` 正常但 `/readyz` 失败 | 检查 `dc_site ps`、PG 健康、容器内 URL 文件权限、应用角色授权及迁移。若入口直接退出，核对该发行版的可执行入口和依赖。 |
| 容器报 EACCES、EROFS | 检查宿主映射的 UID/GID、只读挂载与输出卷 `0700` 模式。将运行时写入指向输出卷或 `/tmp`。 |
| 路由返回 401、403 或 422 | 依次检查凭据引用和读权限、项目与 Agent 委托、路由区域与工具能力。检查 `UNSUPPORTED_CAPABILITY`、`ROUTE_POLICY_VIOLATION` 等原因码。 |
| 429 或 503/504 | 核对 `retryAfterMs`、批准端点容量、网络和运行预算，按合同的退避策略复核；保留原操作键。 |
| 就绪任务未领取 | 检查 executor、前置验收、委托身份、路由、容量与游标，再触发已批准的重新扫描。 |
| 卡在 `executing` 或出现 409 | 核对 Worker 心跳、两个租约、fence、任务修订、上次写意图和项目服务回执。继续使用原 run_id 与原操作键进行对账。 |
| 成功运行但进度未更新 | 用 submission_id 检查项目是否处于 `in_review`。管理员验收后再查询进度。 |
| 共享服务只通过替身 | 保存 H08 HTTP 夹具结果，按 `contract-gaps.md` 与共享服务联调委托、分页、派发标识、查回执和租约状态。 |
| 断公网验证失败 | 收紧获准内网、宿主网桥和代理的出站规则，再用双副本和 API 重跑探针及真实内网路由。 |
