# 管理 HTTP API

| 方法与路径 | 参数和返回 |
| --- | --- |
| `POST /api/v1/admin/login` | username、password；仅 active 管理员登录，响应格式与普通账号登录一致 |
| `GET /api/v1/admin/users` | after_id、limit；返回 users、next_cursor，用户附带 device_count |
| `GET /api/v1/admin/devices` | after_id、limit、可选 user_id；返回 devices、next_cursor |
| `POST /api/v1/auth/logout` | 撤销当前后台会话，复用已有退出接口 |

查询必须携带 `Authorization: Bearer <token>`，每次检查会话有效性、账号状态和当前管理员角色。
缺失、撤销、过期或禁用会话返回 401，普通用户返回 403。
管理员登录校验角色后才创建会话；普通用户尝试后台登录不会创建会话。
普通登录接口获得的有效管理员 token 也可访问管理 API。
列表接口只返回展示字段，不返回密码哈希、token 或设备私钥。

分页默认 25、允许 1～100，按数据库 ID 升序，以 next_cursor 作为下一次 after_id。
ID、owner_id、数字设备码均使用字符串，EndpointId 使用小写十六进制。
设备 owner_id、owner_username 和 bound_at 可为空，user_id 筛选只返回该用户当前绑定设备。
筛选不存在的用户返回空列表。分页是当前数据的查询结果，不是跨请求的事务快照。

页面资源使用严格 CSP、禁止框架嵌入和 MIME 嗅探；所有响应标记 no-store。
页面通过 textContent 展示数据库文本，不把设备名称等作为 HTML 执行。
后台登录复用既有密码校验与并发限制；公网入口的持续请求限流仍需按服务端说明配置。
