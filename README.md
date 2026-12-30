# AIDesk

桌面应用通过 TypeScript SDK 连接本机 Runtime Host。远程设备可单独运行 Runtime，账号服务和中继分别部署。

## 目录与职责

四个 `aidesk-*` 目录分别对应可独立构建的应用。应用目录保留实现、专用脚本和包内测试。详细文档、独立集成测试和部署配置按项目名集中管理。

```text
AIDesk/
├── aidesk-desktop/                  Electron 桌面客户端
│   └── src/                         主进程、预加载脚本、渲染界面及共享类型
├── aidesk-runtime/                  设备端运行时
│   ├── src/                         Host、CLI、项目和 AI 服务
│   ├── crates/
│   │   ├── aidesk-device/           设备身份、账号及心跳
│   │   └── aidesk-rc/               远控节点与桌面能力适配
│   └── tests/                       Runtime 集成测试
├── aidesk-server/                   账号、设备目录和网页管理后台
├── aidesk-relay/                    网络中继服务
├── sdk/aidesk-runtime/typescript/   Runtime 客户端 SDK，供 Electron 和 Node.js 使用
├── docs/                            跨项目文档与索引
│   ├── aidesk-desktop/              桌面使用指南与界面资料
│   ├── aidesk-runtime/              命令、架构、设备、项目和 AI 服务
│   ├── aidesk-server/               账号服务、管理后台与部署指南
│   ├── aidesk-relay/                中继配置与运行指南
│   └── protocols/                   按服务和协议组织的接口说明与报文样例
├── third_party/remote-control/      独立维护的远控 Git 子模块
├── tests/                           独立集成测试与兼容性验证
│   ├── aidesk-desktop/              Electron 冒烟测试与模拟设备
│   ├── aidesk-runtime/              SDK 与真实 Host 联调
│   ├── aidesk-server/               已部署服务验收
│   ├── publishing/                  多仓库发布流程测试
│   └── remote-control/              远控子模块兼容性测试
├── scripts/                         跨项目构建、联调与发布工具
├── deploy/aidesk-server/            Dockerfile、Compose 配置与启动脚本
├── Cargo.toml                       Rust 工作区成员及共享依赖
├── Cargo.lock                       Rust 依赖版本
├── package.json                     npm 工作区和统一命令入口
└── package-lock.json                npm 依赖版本
```

**应用说明**　[桌面端](aidesk-desktop/README.md) · [Runtime](aidesk-runtime/README.md) · [Server](aidesk-server/README.md) · [Relay](aidesk-relay/README.md)

**开发参考**　[文档索引](docs/README.md) · [TypeScript SDK](sdk/aidesk-runtime/typescript/README.md) · [Runtime IPC](docs/protocols/aidesk-runtime/ipc/README.md) · [测试说明](tests/README.md) · [部署](docs/aidesk-server/deployment.md)

## 开发

安装 Node.js 22.12+、npm、Rust 稳定版和 Git。平台依赖见 [Rust 构建说明](docs/rust-workspace.md) 和 [Windows 说明](docs/aidesk-runtime/windows.md)。在仓库根目录执行：

```sh
npm run setup
npm run dev
```

已有工作区迁移后也需在根目录重新安装依赖。若旧目录内的子模块有本地修改，请先保存再更新。`npm run dev` 编译并托管本次 Host，关闭 UI 或按 Ctrl+C 会一并停止 Host。已有 Host 时默认拒绝启动。保存工作后可用 `npm run dev -- --restart` 正常退出同目录托盘并接管 Host（也支持 `--restart-host`），或用 `npm run dev:isolated` 启动独立的临时环境。详见[开发模式说明](docs/aidesk-desktop/README.md#启动)。

| 根目录命令 | 用途 |
| --- | --- |
| `npm run setup` | 检出固定版本的子模块并按根锁文件执行 npm ci |
| `npm run dev`、`npm run dev:isolated` | 构建桌面 Runtime，启动常规或隔离开发环境 |
| `npm run helper:install` | 在 Windows 上编译并手动安装或更新桌面服务和 Helper，需管理员授权 |
| `npm run dev:ui`、`npm start` | 仅启动 UI 开发服务器、预览已构建的 UI |
| `npm run build` | 构建带 desktop 功能的 Runtime、SDK 和 Electron 应用 |
| `npm run build:runtime`、`npm run build:ui`、`npm run build:sdk` | 分别构建，UI 会先构建 SDK |
| `npm run package:installer` | [构建 macOS DMG 或 Windows 安装程序、独立应用及签名更新清单](docs/aidesk-desktop/deployment.md) |
| `npm run release -- patch` | 升级桌面版本、构建安装包并发布到 ECS，可传 `minor`、`major` 或指定版本 |
| `npm run release:ecs` | [仅发布当前平台的正式安装包和签名清单到阿里云 ECS](docs/aidesk-desktop/deployment.md#仅发布到-ecs) |
| `npm run release:check` | 离线校验三个平台的正式安装包、版本和签名 |
| `npm run release:ci` | [触发 main 分支的正式构建和双源发布](docs/aidesk-desktop/deployment.md#一键发布) |
| `npm run release:publish` | 将本地已构建的全套正式产物发布到 GitHub Releases 和 ECS |
| `npm run package`、`npm run smoke:packaged` | [构建并验证 macOS 应用或 Windows 免安装目录](docs/aidesk-desktop/deployment.md) |
| `npm run build:desktop` | 单独构建桌面应用及 SDK，与 `build:ui` 等价 |
| `npm run build:server`、`npm run build:relay`、`npm run build:all` | 独立构建服务端、中继或全部应用 |
| `npm test` | 桌面和 SDK 单元测试、跨端协议样例、Runtime 库和终端 CLI 测试 |
| `npm run test:ui`、`npm run test:sdk`、`npm run test:runtime` | 分别测试桌面与 SDK、仅 SDK、仅 Rust |
| `npm run test:host` | 用本次构建的真实 Host 和模拟账号服务测试 SDK 启动、重连和会话 |
| `npm run smoke` | 构建后用隔离的 Electron 和真实 Host 验证项目管理及 AI 会话路由 |

常规 `dev` 可指定 `AIDESK_RUNTIME_BIN` 跳过 Runtime 构建。隔离开发、真实 Host 测试和冒烟测试始终使用 Cargo 返回的绝对路径，支持 `CARGO_TARGET_DIR`。只启动 UI 时按环境变量、工作区 `target/debug`、`release`、系统 PATH 的顺序查找。

## 初始源码

本仓库由本地 main 分支的源码快照建立。迁移前的历史保留在原仓库。

| 来源 | 提交 |
| --- | --- |
| AIDesk | `6bf38c9758480686057bc11a45cf65a1dff02fd4` |
| AIDeskRuntime | `0ce8eefeac336ca2077a8ecad995cbed8bc95cd1` |
| remote-control | `e84e83c81647599d2a367cb950edada065c8a78d` |
