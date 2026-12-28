# AIDesk Desktop

Electron 桌面客户端通过 [TypeScript SDK](../sdk/aidesk-runtime/typescript/README.md) 连接本机 Runtime，提供设备管理、项目、终端、文件预览和 AI 对话。

在仓库根目录首次运行 `npm run setup`，再用 `npm run dev` 启动开发环境。关闭开发窗口会同时停止本次 Host。已有 Host 时可用 `npm run dev:isolated` 独立调试，或保存工作后用 `npm run dev -- --restart-host` 接管。

[使用与开发指南](../docs/aidesk-desktop/README.md) · [日志与事件对照表](../docs/aidesk-runtime/logging.md) · [集成测试](../tests/README.md) · [Orca 许可声明](../docs/aidesk-desktop/Orca-LICENSE)
