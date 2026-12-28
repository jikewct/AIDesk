# AIDesk Runtime

设备端 Host 提供账号、设备、项目、AI 和远控服务。CLI 和原生大厅通过本地 IPC 访问 Host。内部库位于 `crates/`。

在仓库根目录运行 `npm run build:runtime` 构建桌面版本，运行 `npm run test:runtime` 验证库与 CLI。

- [当前授权规则](../docs/aidesk-runtime/permission-service.md)
- [日志与故障排查](../docs/aidesk-runtime/logging.md)
- [命令指南](../docs/aidesk-runtime/README.md) · [Windows 使用说明](../docs/aidesk-runtime/windows.md)
- [项目结构优化方案](../docs/项目结构优化方案.md) · [架构设计](../docs/aidesk-runtime/runtime-design.md) · [设备服务](../docs/aidesk-runtime/device-service.md) · [项目服务](../docs/aidesk-runtime/project-service.md) · [AI 服务](../docs/aidesk-runtime/ai-service.md)
- [本地 IPC 协议](../docs/protocols/aidesk-runtime/ipc/README.md) · [TypeScript SDK](../sdk/aidesk-runtime/typescript/README.md)
