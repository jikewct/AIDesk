# 账号 HTTP API

| 方法与路径 | 请求 / 响应 |
| --- | --- |
| `GET /health` | 进程存活检查，返回 `{"status":"ok"}`，不代表数据库健康 |
| `GET /ready` | 执行数据库查询的就绪检查，用于容器 healthcheck |
| `POST /api/v1/auth/register` | username、password，成功返回 201 和用户资料 |
| `POST /api/v1/auth/login` | username、password，返回 access_token、token_type、expires_in、user |
| `GET /api/v1/auth/me` | Bearer token，返回当前用户 |
| `POST /api/v1/auth/logout` | Bearer token，撤销当前会话，返回 204 |

```bash
curl --json '{"username":"alice","password":"replace-this-example-password"}' \
  http://127.0.0.1:8080/api/v1/auth/register
curl --json '{"username":"alice","password":"replace-this-example-password"}' \
  http://127.0.0.1:8080/api/v1/auth/login
curl -H "Authorization: Bearer $AIDESK_ACCESS_TOKEN" \
  http://127.0.0.1:8080/api/v1/auth/me
curl -X POST -H "Authorization: Bearer $AIDESK_ACCESS_TOKEN" \
  http://127.0.0.1:8080/api/v1/auth/logout
```

用户名会去除首尾空白并转换成小写，长度为 3～32，仅允许 ASCII 字母、数字、下划线、点和连字符。
密码按原样处理，长度为 12～128 个字符，最多 512 字节，数据库保存带随机盐的 Argon2id 哈希。
注册接口拒绝 role 等未知字段，普通注册固定为 user。
用户 ID 在 JSON 中使用字符串，避免客户端整数精度问题。

会话 token 是 32 个随机字节的十六进制表示，数据库仅保存其 SHA-256 哈希。
每次访问 me/logout 都检查会话过期、撤销状态和用户 active 状态。
退出一个会话不影响同账号其他会话。后台可查看用户状态，暂不提供禁用操作。

错误返回 `{"error":{"code":"...","message":"..."}}`。
参数错误为 400，登录或会话无效为 401，重复用户名为 409，密码工作线程容量满为 429，内部错误为 500。
未知用户和密码错误使用相同登录错误，并执行密码哈希校验。
请求体限制为 4 KiB，响应标记 no-store。服务不记录请求正文、密码或 token。
当前并发密码运算最多 4 个，尚未提供按 IP / 账号的持续请求限流；公网入口应配置访问限流。
过期及撤销的会话保留在数据库中，后续可增加定期清理任务。

设备注册和设备心跳无需登录，使用设备私钥挑战认证；账号绑定和管理另行使用账号会话。
详见 [设备协议](devices.md)。升级服务端会自动应用设备注册拆分 migration，需与新版 Runtime 配套使用。
