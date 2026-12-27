# AIDesk

AIDeskUI 和 AIDeskRuntime 在同一工作区开发，分别构建和运行。UI 通过 TypeScript SDK 与本机 Runtime Host 通信。远程设备只需要运行对应的 Runtime。

## 本地开发

安装 Node.js 22.12+、npm、Rust 稳定版和 Git。平台依赖见 [Runtime 构建说明](AIDeskRuntime/README.md) 和 [Windows 说明](AIDeskRuntime/WINDOWS.md)。首次准备新工作区时，在根目录运行：

```sh
npm run setup
npm run dev
```

`setup` 初始化子模块并按 UI 的锁文件安装依赖。已有依赖时直接运行 `npm run dev`。开发命令先构建带桌面功能的 Runtime，再启动 Electron。UI 会复用当前数据目录中已有的 Host。修改 Rust 后如需验证新版本，可用独立的 `AIDESK_DATA_DIR` 启动，避免影响正在运行的会话。

| 根目录命令 | 用途 |
| --- | --- |
| `npm run dev:ui` | 只启动 UI 开发服务器 |
| `npm run build` | 构建桌面版 Runtime 和 UI |
| `npm run build:runtime`、`npm run build:ui` | 分别构建 |
| `npm start` | 预览已构建的 UI |
| `npm test` | UI、SDK、Runtime 库和 CLI 测试 |
| `npm run smoke` | 构建并用临时数据目录验证 Electron 自动启动真实 Host 和项目管理 |

## 目录

- [AIDeskUI](AIDeskUI/README.md) 包含 Electron、React 和 [TypeScript SDK](AIDeskUI/packages/runtime-sdk/README.md)。依赖和锁文件由该目录下的 npm workspace 管理。
- [AIDeskRuntime](AIDeskRuntime/README.md) 包含 Rust 客户端、服务器、中继和部署工具。运行其文档中的 Cargo 命令前先进入该目录。
- `AIDeskRuntime/third_party/remote-control` 保留为 Git 子模块。主仓库只记录所用提交。子模块有未提交修改时，先保存修改再执行更新。

开发模式按 `AIDESK_RUNTIME_BIN`、本工作区 `AIDeskRuntime/target/debug`、`target/release`、系统 PATH 的顺序查找运行程序。SDK 的真实 Host 测试需要将 `AIDESK_RUNTIME_BIN` 指向可执行文件的绝对路径。

## 初始源码

本仓库由本地 main 分支的源码快照建立。迁移前的历史保留在原仓库。

| 来源 | 提交 |
| --- | --- |
| AIDesk | `6bf38c9758480686057bc11a45cf65a1dff02fd4` |
| AIDeskRuntime | `0ce8eefeac336ca2077a8ecad995cbed8bc95cd1` |
| remote-control | `e84e83c81647599d2a367cb950edada065c8a78d` |
