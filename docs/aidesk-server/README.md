# AIDesk 账号服务

第一阶段提供 MySQL migration、账号注册登录、会话查询和退出，以及管理员初始化命令。
第二阶段已提供设备公钥挑战、注册绑定、列表、重命名和解绑，详见 [设备接口](../protocols/aidesk-server/http/devices.md)。
第三阶段客户端已接入 [DeviceService 和 Runtime CLI](../aidesk-runtime/device-client.md)。
第四阶段已提供 [网页后台用户与设备列表](admin.md)。
第五阶段已提供设备心跳和 [Docker Compose 部署](deployment.md)；rc 连接授权尚待后续接入。

## 数据库与启动

创建独立 MySQL 数据库与数据库用户，示例中的密码需要自行替换。

```sql
CREATE DATABASE aidesk CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'aidesk'@'localhost' IDENTIFIED BY 'replace-with-your-password';
GRANT ALL PRIVILEGES ON aidesk.* TO 'aidesk'@'localhost';
```

从仓库根目录执行。

```bash
export DATABASE_URL='mysql://aidesk:replace-with-your-password@127.0.0.1:3306/aidesk'
cargo run -p aidesk-server --locked -- migrate
cargo run -p aidesk-server --locked -- create-admin --username operator
cargo run -p aidesk-server --locked -- serve
```

管理员命令在终端隐藏输入密码，成功后仅打印用户名和用户 ID。
自动化可使用 `--password-stdin` 从标准输入读取一行密码，避免将密码放入命令参数。
重复创建已存在的用户名会失败，不会把普通账号自动提升为管理员。

serve 和 create-admin 都会先自动应用 migration。省略子命令时默认 serve。
数据库必须预先存在，服务不会创建数据库。migration 使用的数据库账号需要相应建表权限。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `DATABASE_URL` | 必填 | MySQL 连接串，密码中的特殊字符需要 URL 编码 |
| `DATABASE_URL_FILE` | 可选 | 从文件读取连接串，与 DATABASE_URL 二选一；用于 Compose secret |
| `AIDESK_BIND` | `127.0.0.1:8080` | HTTP 监听地址 |
| `AIDESK_SESSION_TTL_SECONDS` | `2592000` | 设备账号会话有效期，默认 30 天，允许 60～2592000 秒 |
| `AIDESK_ADMIN_SESSION_TTL_SECONDS` | `604800` | 管理后台登录有效期，默认 7 天，允许 60～2592000 秒 |
| `AIDESK_SESSION_RENEW_INTERVAL_SECONDS` | `86400` | 两类会话的续期间隔，正整数，实际取配置值与各自有效期一半的较小值 |
| `RUST_LOG` | `info` | 日志过滤 |

[.env.example](../../aidesk-server/.env.example) 提供配置示例，程序本身不自动加载 .env 文件。
连接的 MySQL session 使用 UTC 时区，API 时间字符串使用 UTC。
云端可把应用的 HTTP 端口置于 HTTPS 反向代理后，MySQL 通过内网访问。
普通 HTTP 适用于本机联调，真实账号的公网登录应使用 HTTPS。

## HTTP API

[账号接口](../protocols/aidesk-server/http/accounts.md) · [设备接口](../protocols/aidesk-server/http/devices.md)

## 测试

```bash
cargo test -p aidesk-server --locked
```

普通测试不要求 MySQL。真实数据库集成测试默认 ignored，需要显式指定专用测试实例。

```bash
export AIDESK_TEST_DATABASE_URL='mysql://test_admin:replace-password@127.0.0.1:3306/mysql'
cargo test -p aidesk-server --test accounts_mysql --locked -- --ignored
# 设备身份与账号归属
cargo test -p aidesk-server --test devices_mysql --locked -- --ignored
# 客户端通过真实 HTTP 访问服务端与 MySQL
cargo test -p aidesk-server --test device_client_mysql --locked -- --ignored
# 管理员角色隔离、列表分页和设备筛选
cargo test -p aidesk-server --test admin_mysql --locked -- --ignored
# 设备心跳、重放和绑定生命周期
cargo test -p aidesk-server --test heartbeat_mysql --locked -- --ignored
# 未登录设备注册、心跳及账号绑定分离
cargo test -p aidesk-server --test independent_devices_mysql --locked -- --ignored
```

测试账号需要 CREATE/DROP DATABASE 权限。测试每次创建随机名称的 aidesk_test 数据库，
完成或断言失败后清理该数据库，不清空连接串指定的原数据库。
覆盖重复 migration、输入校验、普通注册角色、并发重复注册、密码哈希、登录、独立会话、
退出、过期、禁用用户失效及管理员创建。进程被强制终止时可能留下 aidesk_test 数据库。
