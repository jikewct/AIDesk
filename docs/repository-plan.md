# AIDesk 仓库组织与后续规划

前三阶段已落地。日常命令见[根目录说明](../README.md)。第四阶段负责打包、发布和扩展 CI。

## 构建与目录

根目录 package.json 统一开发与验收入口。npm workspace 管理 [aidesk-desktop](aidesk-desktop/README.md) 和 [sdk/aidesk-runtime/typescript](aidesk-runtime/typescript-sdk.md)，依赖版本锁定在根 package-lock.json。根目录 [Cargo 工作区](rust-workspace.md) 管理 aidesk-runtime、aidesk-server、aidesk-relay、Runtime 内部库和兼容性测试。[独立测试](../tests/README.md)按项目或功能归档，服务端部署工具位于 `deploy/aidesk-server/`，远控源码位于 `remote-control/`，与 AIDesk 一起提交，保留独立的 Cargo 工作区。

[桌面构建脚本](../scripts/desktop.mjs) 读取 Cargo 输出中的可执行文件路径，传给 Electron 和 SDK 测试。SDK 独立构建，Electron 类型检查前生成 SDK 产物。组合测试复用同一份 SDK 构建。跨仓库维护工具归入根 scripts，[发布脚本](publishing.md) 保留旧入口转发。

## 模块职责与调用方向

| 模块 | 负责 | 边界 |
| --- | --- | --- |
| Renderer、Preload、shared | 展示与交互、向窗口暴露受限 API、定义桌面视图模型和 IPC 类型 | Renderer 不直接接触 Node、Host 凭据或 SDK 连接。shared 不引用主进程实现 |
| Electron Main | 窗口、调用方校验、选择设备、管理 SDK 客户端和 Viewer、转换用户可见错误 | 本机文件和 PTY 走 LocalDeviceBackend，远端走 SDK。保留两条路径，用相同用例约束行为 |
| runtime-sdk | Host 发现和按需启动、协议编解码、能力判断、订阅与会话清理 | 接收可执行文件路径、数据目录和 PTY 适配器，不推断仓库布局，不依赖 Electron |
| Runtime Host | 组合设备、远控、项目、AI 服务，管理生命周期、权限和持久化 | CLI、lobby 和 SDK 通过 Runtime API 访问宿主业务。保留离线身份初始化和已有的自建宿主模式 |
| aidesk-device、aidesk-rc | 前者管理账号、设备身份与服务端通信，后者处理节点、连接和远控 | 两个 crate 保持独立，由 Runtime 传递所需身份信息。第三方实现细节留在适配层 |
| Server、Relay | 分别提供账号设备服务和网络中继 | 分别构建和验证，桌面默认构建不拉起服务栈 |

[主进程入口](../aidesk-desktop/src/main/index.ts) 创建一个 Runtime 客户端，按窗口注册处理器。[账号与设备](../aidesk-desktop/src/main/ipc/account.ts) 维护账号队列、设备授权和路由。[项目](../aidesk-desktop/src/main/ipc/projects.ts) 与 [AI](../aidesk-desktop/src/main/ipc/ai.ts) 独立执行请求，在返回前再次校验设备归属。三者共用窗口来源校验和关闭清理。终端和 Viewer 各自负责进程生命周期。

Rust 新业务沿用 project_service 和 ai_service 的分层。出现独立消费者或需要编译期限制依赖时再提取 crate。

## 通信协议和验证

窗口契约位于桌面应用的 src/shared。Host 线协议见 [Runtime IPC 协议](protocols/aidesk-runtime/ipc/README.md)。[共享样例](protocols/aidesk-runtime/ipc/v1.json) 覆盖 runtime.info、项目成功与失败响应、ai.connect 的 V2 握手。Rust 和 TypeScript SDK 通过长连接接收结构化会话快照和变更批次。项目和 AI 请求先检查 Host 公布的方法列表，旧 Host 缺少能力时返回 method_not_found。

协议变更应同步更新两端、样例和文档。运行 `npm test`、`npm run test:host` 和 `npm run smoke`。账号和终端回归可在构建后使用 `npm run smoke:account -w aidesk`、`npm run smoke:files -w aidesk` 和 `npm run smoke -w aidesk`。模拟设备测试无法代替真实双机验收。

## 第四阶段待办

增加 `package:desktop`，组装 release Runtime、Electron 产物和相同平台及架构的 node-pty。在没有源码与系统 Runtime 的机器验证安装包，在未安装 Node 和 Electron 的设备单独验证 Runtime。Server、Relay 独立验证和交付。

| 变更范围 | 建议 CI 验证 |
| --- | --- |
| 桌面端、SDK | 类型检查、单元测试、SDK 协议测试。主进程或 SDK 变化加真实 Host 测试 |
| Runtime、共享协议、跨端构建脚本 | 默认测试、相关 Rust 集成测试、SDK 真实 Host 测试和隔离 smoke。项目重点跑 projects，生命周期重点跑 host_lifecycle、host_stop |
| Cargo 公共配置、远控源码 | 覆盖受影响的 Rust 包和远控兼容性测试，desktop 与无 desktop 配置分开记录结果 |
| Server、Relay、部署 | 保留现有 Server Compose 工作流，独立验证 Relay 构建和测试。公共依赖变化也触发对应任务 |
