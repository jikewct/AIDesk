# AIDesk 文档索引

[仓库目录树](../README.md#目录与职责)说明各应用、共享工具和测试的归属。按下表查找设计说明和操作步骤。

| 要了解的内容 | 入口 |
| --- | --- |
| 模块职责与依赖 | [仓库组织](repository-plan.md)、[Rust 工作区](rust-workspace.md) |
| 应用指南 | [桌面端](aidesk-desktop/README.md)、[Runtime](aidesk-runtime/README.md)、[Server](aidesk-server/README.md)、[Relay](aidesk-relay/README.md) |
| Runtime 开发 | [项目结构优化方案](项目结构优化方案.md)、 [设计说明](aidesk-runtime/runtime-design.md)、[Windows CLI](aidesk-runtime/windows.md)、[TypeScript SDK](aidesk-runtime/typescript-sdk.md)、[设备客户端](aidesk-runtime/device-client.md) |
| 设备和远控 | [设备服务](aidesk-runtime/device-service.md)、[命令调用链](aidesk-runtime/runtime-command-architecture.md)、[桌面会话桥接](aidesk-runtime/session-bridge.md) |
| 项目与 AI | [项目服务](aidesk-runtime/project-service.md)、[AI 服务现状](aidesk-runtime/ai-service.md)、[AI 服务 V2 草案](aidesk-runtime/ai-service/README.md)、[Codex 多账户管理方案](aidesk-runtime/ai-service/multi-account-management.md) |
| 账号服务 | [网页后台](aidesk-server/admin.md)、[账号 API](protocols/aidesk-server/http/accounts.md)、[设备 API](protocols/aidesk-server/http/devices.md)、[管理 API](protocols/aidesk-server/http/admin.md) |
| 部署与发布 | [服务端部署](aidesk-server/deployment.md)、[仓库发布脚本](publishing.md) |

## 协议目录

协议按 `protocols/<服务对象>/<通信接口>/` 组织。SDK 按 `sdk/<服务对象>/<编程语言>/` 组织。同一服务的不同语言客户端共用一份协议说明和报文样例。

```text
docs/protocols/
├── aidesk-runtime/ipc/   Host 本地进程间通信
│   ├── README.md         帧格式、方法、参数、响应与错误
│   └── v1.json           协议版本 1 的共享测试样例
└── aidesk-server/http/   账号、设备与管理后台的 HTTP 接口
```

修改 [Runtime IPC 协议](protocols/aidesk-runtime/ipc/README.md) 时，同步检查 [共享样例](protocols/aidesk-runtime/ipc/v1.json)、[Rust 测试](../aidesk-runtime/src/device_service/tests.rs) 和 [TypeScript 测试](../sdk/aidesk-runtime/typescript/test/ipc.test.mjs)。从仓库根目录运行 `npm test`，再用 `npm run test:host` 和 `npm run smoke` 验证真实 Host 与桌面端。
