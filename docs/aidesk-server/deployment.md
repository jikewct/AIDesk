# Docker Compose 部署

第五阶段提供心跳、MySQL + 账号服务的一键部署，以及集成验收脚本。
Compose 部署的是云端账号和设备目录服务，含网页后台；设备端 Runtime 在用户设备上运行，
现有 rc relay 和远程连接策略不在本 Compose 栈内。

## 从旧目录升级

Compose 文件位于 `deploy/aidesk-server/`，所有命令从仓库根目录执行，项目名仍为 `aidesk`。复用已有 MySQL 卷时，请先确认根目录的 `.deploy/secrets` 使用原部署的密码文件。若原文件仍在旧工作区，可以将 `AIDESK_SECRETS_DIR` 设为原目录的绝对路径，并在运行 `tests/aidesk-server/smoke.py` 时用 `--password-file` 指定其中的 `admin_password`。若根目录 `.env` 或终端设置了 `COMPOSE_FILE`，请将其中的文件路径改为 `deploy/aidesk-server/compose.yaml` 和所需的覆盖文件路径。重新生成密码不会更新已有数据库的凭据。

## 一键启动

云服务器需安装 Docker Engine、Compose v2 插件（支持 `up --wait`）、Git 和 OpenSSL。
检出代码时包含 submodule，然后从仓库根目录执行：

```bash
git submodule update --init --recursive
./deploy/aidesk-server/up.sh
```

脚本通过 `--project-directory` 将构建上下文和相对路径固定在仓库根目录。脚本检查运行环境、生成随机密码、构建服务端镜像并启动服务。
MySQL 就绪后，admin-init 自动执行 migration 并初始化管理员；随后服务通过 `/ready` 检查。
首次构建需要联网拉取镜像和 Cargo 依赖。服务与网页在同一镜像，不需要额外前端部署。
依赖启动顺序按 Compose 的 [healthcheck 与 depends_on 条件](https://docs.docker.com/compose/how-tos/startup-order/) 配置。

默认后台地址 `http://127.0.0.1:8080/admin/`，管理员名 `operator`。
密码保存在 `.deploy/secrets/admin_password`，可在服务器本机查看该文件。
脚本不把密码输出到日志；`.deploy/` 已加入 Git 和 Docker build context 排除规则。

默认只发布宿主机回环端口。云端访问可通过 SSH 隧道，或由宿主机的 HTTPS 反向代理
转发到 `127.0.0.1:8080`，保持页面和 API 同源。如需在可信网络临时开放 HTTP：

```bash
AIDESK_HOST_BIND=0.0.0.0 AIDESK_HTTP_PORT=8080 ./deploy/aidesk-server/up.sh
```

这会开放该 HTTP 端口；公网真实账号登录应走 HTTPS。

可通过 shell 环境变量定制启动，脚本不会覆盖已有 secret 文件：

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `AIDESK_HOST_BIND` | `127.0.0.1` | 宿主机监听地址 |
| `AIDESK_HTTP_PORT` | `8080` | 宿主机 HTTP 端口 |
| `AIDESK_ADMIN_USERNAME` | `operator` | 初始化管理员名 |
| `AIDESK_SESSION_TTL_SECONDS` | `2592000` | 设备账号会话有效期，默认 30 天，允许 60～2592000 秒 |
| `AIDESK_ADMIN_SESSION_TTL_SECONDS` | `604800` | 管理后台登录有效期，默认 7 天，允许 60～2592000 秒 |
| `AIDESK_SESSION_RENEW_INTERVAL_SECONDS` | `86400` | 两类会话的续期间隔，正整数，实际取配置值与各自有效期一半的较小值 |
| `AIDESK_SECRETS_DIR` | `.deploy/secrets` | 密码与数据库 URL 文件目录 |
| `RUST_LOG` | `info` | 服务端日志过滤 |

使用自定义变量时，建议 export 后再执行部署及后续 Compose 命令，保持配置一致。
Dockerfile 默认用 `rust:1-bookworm` 构建和 `debian:bookworm-slim` 运行，数据库为 `mysql:8.4`。
Cargo 依赖由 Cargo.lock 固定；若需固定基础镜像，可在 Compose build.args 中设置 RUST_IMAGE，
并将 MySQL / Debian 基础镜像固定为经过验证的 digest。
Dockerfile 支持 RUNTIME_IMAGE、CARGO_BUILD_JOBS（默认 1）、CARGO_REGISTRY_MIRROR、
DEBIAN_MIRROR 和 DEBIAN_SECURITY_MIRROR 构建参数。
`deploy/aidesk-server/compose.aliyun.yaml` 为当前 amd64 云主机提供镜像与包源覆盖，固定的基础镜像摘要
已与官方仓库核对；不修改 Docker 或宿主机的全局配置。

```bash
COMPOSE_FILE=deploy/aidesk-server/compose.yaml:deploy/aidesk-server/compose.aliyun.yaml ./deploy/aidesk-server/up.sh
```

## 数据和密码

- MySQL 使用命名 volume `mysql_data`，不向宿主机发布数据库端口。
- 服务端以非 root 用户运行，文件系统只读；仅授予所需 [Compose secrets](https://docs.docker.com/compose/how-tos/use-secrets/)。
- 主机 secret 目录权限为 0700，文件为 0644，以便 Compose 挂载后容器内非 root 用户读取。
  文件在宿主机受私有目录保护，但仍是明文文件，需要随数据库备份妥善保管。
- admin-init 幂等：已有相同管理员与密码时通过，不覆盖密码、不提升普通账号。
  密码或账号状态不一致时启动报错，需人工核对，不能通过删除 secret 自动重置数据库密码。
- MySQL 初始化密码只作用于新数据卷；修改文件不会自动修改既有数据库账号。

```bash
docker compose --project-directory . -f deploy/aidesk-server/compose.yaml ps
docker compose --project-directory . logs --tail=100 server admin-init
docker compose --project-directory . -f deploy/aidesk-server/compose.yaml stop
docker compose --project-directory . -f deploy/aidesk-server/compose.yaml start
# 停止并移除容器，保留数据库 volume 和主机 secrets
docker compose --project-directory . -f deploy/aidesk-server/compose.yaml down
# 代码更新后重新构建、应用新 migration
./deploy/aidesk-server/up.sh
```

删除 volume 会丢失账号、设备及会话。升级前应备份 MySQL，保留同一 Compose project 名称和 secrets。
当前没有内置备份、密码轮换或自动恢复策略。

## 心跳使用

在设备上启动 host 或 lobby，即可自动注册设备并保持心跳，无需账号登录。Runtime 通过 DeviceService 创建、复用本机密钥：

```bash
export AIDESK_SERVER_URL='https://your-aidesk-server.example'
# 在独立终端保持 host 运行，也可启动 desktop 构建的 lobby
cargo run -p aidesk-runtime --locked -- host
# 另一个终端可查询注册结果和手动诊断心跳
cargo run -p aidesk-runtime --locked -- device-code
cargo run -p aidesk-runtime --locked -- heartbeat
```

默认路径和 `--data-dir` 见 [Runtime 说明](../aidesk-runtime/README.md)。
Host 自动每 30 秒发送心跳，`heartbeat` 用于手动上报一次。
网络错误、429 和服务端 5xx 自动重试。设备独立报到，已登录且绑定匹配时随心跳续期，默认每天最多一次。
升级时检查部署环境是否显式设置了旧的 86400 秒有效期。已有会话仍需在到期前收到有效心跳，过期后须重新登录。
网页管理后台依赖 Secure Cookie，公网需先配置同源 HTTPS，或使用 SSH 端口转发后通过 localhost 访问。
在线表示设备进程最近报到，不保证已取得远控路由或控制授权。
心跳协议与在线判定见 [设备接口](../protocols/aidesk-server/http/devices.md)。

## 验收

部署后使用 Python 3 验证就绪、管理员鉴权、列表与退出，不输出凭据：

```bash
python3 tests/aidesk-server/smoke.py
# 自定义端口、管理员或 secrets 目录时显式传入
python3 tests/aidesk-server/smoke.py --url http://127.0.0.1:8080 --username operator \
  --password-file .deploy/secrets/admin_password
```

脚本创建并撤销一次管理员登录会话，不修改用户和设备资料。
`.github/workflows/server-compose.yml` 在独立 Linux runner 构建启动完整栈、执行冒烟测试、
检查重复初始化与服务重启，然后移除 CI 临时数据卷。

本机业务回归使用专用测试 MySQL（需要 CREATE/DROP DATABASE 权限）：

```bash
cargo test --workspace --locked
export AIDESK_TEST_DATABASE_URL='mysql://test_admin:replace-password@127.0.0.1:3306/mysql'
cargo test -p aidesk-server --tests --locked -- --ignored
```

本机完成了 MySQL 5.7 + HTTP 集成和 Compose 配置解析。
2026-12-25 已在阿里云实际完成镜像构建、MySQL 8.4 容器启动、管理员初始化、
后台 API 冒烟测试和公网账号 / 设备注册、签名心跳、重放拒绝、改名、解绑与角色隔离验证。
CI 工作流尚未触发执行。

## 当前阿里云部署

| 项目 | 配置 |
| --- | --- |
| SSH | `ali_66`（47.122.109.66） |
| 部署目录 | `/home/wangchangtao/aidesk-deploy/app` |
| 后台地址 | [HTTPS 管理后台](https://47.122.109.66/admin/) |
| 管理员 | `operator` |
| 密码位置 | 部署目录内 `.deploy/secrets/admin_password` |
| 数据卷 | `aidesk_mysql_data`，数据库端口不对公网发布 |
| Compose 配置 | `.env` 保存 HTTP 监听地址与 COMPOSE_FILE 镜像覆盖选择 |

2026-12-31 已部署支持滑动续期的服务端，使用 `https://47.122.109.66`。账号 API、后台和 `/ready` 由更新服务的 Nginx 代理，`/health` 保留为 Nginx 的 204 检查。80 端口保留 ACME 验证，其余请求跳转 HTTPS。公网 8080 已关闭，`.env` 中 `AIDESK_HOST_BIND=127.0.0.1` 仅供本机检查。旧客户端须升级或将账号服务地址改为 `https://47.122.109.66`。账号凭证按服务地址隔离，切换到 HTTPS 后首次使用需重新登录。

阿里云覆盖配置依赖已有的 `aidesk-updates_default` 网络，只有 server 服务额外接入该网络。先按[证书和更新服务说明](../aidesk-desktop/deployment.md)启动 Nginx，再部署账号服务。更新代理时同时同步 `updates/releases.conf` 和 `updates/conf/releases.conf`，避免定时续签覆盖。当前回滚备份位于 `~/aidesk-deploy/backups/lease-20261231`，原镜像标签为 `aidesk-server:before-lease-20261231`。

维护命令：

```bash
ssh ali_66
cd ~/aidesk-deploy/app
docker compose --project-directory . ps -a
python3 tests/aidesk-server/smoke.py
docker compose --project-directory . logs --tail=100 server
# 查看初始化密码
cat .deploy/secrets/admin_password
```

当前部署使用本地未提交的源码快照，不依赖远程 Git 分支；后续更新需要同步新源码再重新构建。
现有 RustDesk 和 rc-relay 容器独立运行。
