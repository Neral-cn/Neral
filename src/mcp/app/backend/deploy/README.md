# Neral 企业主机

Docker 使用与 Windows 工作台相同的 SQLite、MCP 业务接口和 Iroh 私有传输。部署者在 Linux 自管主机上运行 Docker Engine 与 Compose。准备好团队可访问的域名和证书后，从工程根目录复制配置模板并创建证书目录。

```sh
cd deploy
cp .env.example .env
mkdir -p tls
```

将证书链放在 `tls/cert.pem`，私钥放在 `tls/key.pem`。修改 `.env`，让 `NERAL_SERVER_NAME` 匹配证书域名，让 `NERAL_PUBLIC_ORIGIN` 匹配客户端实际使用的 HTTPS 地址。若使用非默认端口，在 `NERAL_HTTPS_PORT` 和 `NERAL_PUBLIC_ORIGIN` 分别填写端口和含端口的地址。按部署网络设置 `NERAL_HTTPS_LISTEN_IP`。默认仅宿主机自身能连到 HTTPS 端口。成员设备和本机 Agent 连接器需要信任签发 CA。连接器使用私有 CA 时，可在启动它的环境设置 `NODE_EXTRA_CA_CERTS`。

```sh
docker compose config --quiet
docker compose up -d --build --wait
docker compose ps
```

服务通过容器内部回环 HTTP 接受 Caddy 转发。Caddy 提供 HTTPS，网关检查会实际请求 Neral 的健康接口。用成员设备访问配置好的 HTTPS `/api/health`，确认外部入口、证书与就绪状态。回到部署主机为负责人签发工作台链接。

```sh
docker compose exec -T host node src/api/server.mjs owner-link
```

链接包含单次授权，10 分钟内打开并完成兑换。签发下一条链接或服务重启会让尚未兑换的旧链接失效。通过受信任的渠道把链接交给负责人，从其设备打开，随后在工作台为本机连接器签发并导入授权。企业授权配置中使用部署时指定的 HTTPS 地址。 [A 与 B 的交接](../docs/HANDOFF_A_B.md)

跨网项目邀请使用 Iroh。按本部署的网络路由配置 `NERAL_PEER_LISTEN_IP`，并用 `NERAL_IROH_ADVERTISE` 和 `NERAL_SEED_ADVERTISE` 告知客户端可达 UDP 地址。使用企业认可的中继时设置 `NERAL_RELAY_URL`。企业种源额度用 `NERAL_SEED_CAPACITY` 设置，单位为字节。

SQLite、主机密钥和企业种源存放在 `state` 数据卷。更新或重建容器时使用原项目名称与持久卷。恢复后需要重新发放授权。 [备份与恢复](../docs/BACKUP_RESTORE.md)

### 从企业备份恢复

在 `deploy` 目录操作。先等待需要备份的文件达到「已做种」，核对备份输出中的 `seed_files` 和 `missing_seed_files`。以下命令在 Bash 中使用隐藏输入。

```bash
mkdir -p backups
docker compose exec -T host mkdir -p /var/lib/neral/backups
read -rsp 'Backup password: ' neral_backup_password; printf '\n'
printf '%s\n' "$neral_backup_password" | docker compose exec -T host \
  node scripts/host-control.mjs backup /var/lib/neral/backups/enterprise.neralbackup
unset neral_backup_password
docker compose cp host:/var/lib/neral/backups/enterprise.neralbackup ./backups/
```

恢复目标需要是新目录。先生成并检查恢复结果，再停机切换。将恢复目录授权给容器内的 `node` 用户。恢复后的成员、负责人和连接器要重新授权。

```bash
mkdir -p restored
read -rsp 'Backup password: ' neral_backup_password; printf '\n'
printf '%s\n' "$neral_backup_password" | docker compose run --rm -T --no-deps --user 0 \
  -v "$PWD/backups:/archives:ro" -v "$PWD/restored:/restore" host \
  node scripts/host-control.mjs restore /archives/enterprise.neralbackup /restore/host-001
unset neral_backup_password
sudo chown -R 1000:1000 "$PWD/restored/host-001"
export NERAL_RESTORE_ROOT="$PWD/restored/host-001"
docker compose stop gateway host
docker compose -f compose.yaml -f compose.restore.yaml up -d --wait
```

此后管理恢复实例时沿用这两个 Compose 文件。回到原数据卷前先停止恢复实例，再使用原 Compose 文件和原项目名称启动。项目迁移时只运行一个与该主机身份对应的实例。

离线部署可在联网构建机运行 `docker compose build host` 与 `docker compose pull gateway`。使用 `docker compose config --images` 确认应用镜像标签及锁定的 Caddy 摘要，将 Caddy 按该引用标记为离线标签，再用 `docker image save` 导出两个镜像及其标签。目标主机验证镜像归档 SHA-256 并运行 `docker image load`，在 `.env` 里指定所导入的 `NERAL_IMAGE` 和 `NERAL_GATEWAY_IMAGE`，再运行 `docker compose up -d --no-build --pull never --wait`。
