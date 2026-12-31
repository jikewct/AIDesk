# 网页管理后台

第四阶段提供只读用户与设备目录，内置于 aidesk-server。
HTML、CSS 和 JavaScript 编译到服务端二进制，无需 Node.js、前端构建步骤或独立部署。

## 使用

按 [服务端说明](README.md) 设置 DATABASE_URL，然后初始化管理员并启动：

```bash
cargo run -p aidesk-server --locked -- create-admin --username operator
cargo run -p aidesk-server --locked -- serve
```

浏览器打开 `http://127.0.0.1:8080/admin/`，使用刚创建的管理员账号登录。
公网部署需通过 HTTPS 反向代理，页面和 API 使用同一 origin。
普通注册账号无法登录后台，网页本身不提供管理员创建或提权功能。

- 注册用户：ID、用户名、角色、状态、绑定设备数、注册时间。
- 设备目录：名称、10 位数字码、EndpointId、平台、Runtime 版本、所属用户、注册及绑定时间。
- 点击用户设备数可筛选该用户的设备；“全部设备”清除筛选。
- 全部设备包含已解绑记录，其所属用户和绑定时间为空。
- 每页 25 条，支持下一页、回到首页和刷新；时间显示为浏览器本地时间。

浏览器通过 HttpOnly、Secure、SameSite=Strict 的持久 Cookie 恢复登录，刷新、重开和返回页面时都会核验当前管理员权限。
会话默认有效 7 天，访问页面或手动查询时每天最多续期一次，自动轮询不续期。过期后需要重新登录。
退出时撤销服务端会话并清除 Cookie。若网络故障导致退出未确认，请重试，尤其是在公共电脑上。
后台不提供用户修改、删除、设备解绑或远程执行操作。
设备目录已显示心跳在线状态与最近报到时间，可见页面每 30 秒刷新；
该状态不保证 rc 远程连接可用，详见 [心跳协议](../protocols/aidesk-server/http/devices.md#设备心跳)。

## 管理 API

接口说明见[管理 HTTP API](../protocols/aidesk-server/http/admin.md)。

## 测试

```bash
# 无数据库：页面资源、响应头和缺失认证拒绝
cargo test -p aidesk-server --test admin_assets --locked
# 专用测试 MySQL：角色隔离、分页、归属、解绑记录、敏感字段、失效会话
export AIDESK_TEST_DATABASE_URL='mysql://test_admin:replace-password@127.0.0.1:3306/mysql'
cargo test -p aidesk-server --test admin_mysql --locked -- --ignored
```

数据库测试自行创建、清理随机测试库，需要 CREATE/DROP DATABASE 权限。

## 阶段记录

| 阶段 | 交付 | 状态 |
| --- | --- | --- |
| 1 | MySQL migration、账号注册登录、管理员初始化 | 已完成 |
| 2 | 设备身份验证、注册绑定、设备查询与解绑 | 已完成 |
| 3 | aidesk-device HTTP 客户端与 DeviceService | 已完成 |
| 4 | 网页后台用户和设备列表 | 已完成 |
| 5 | 心跳、部署配置和集成验证 | 已实现；容器运行验收见 [部署说明](deployment.md) |
