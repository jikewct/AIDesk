# 独立集成测试

以下命令从仓库根目录执行。首次使用先运行 `npm run setup`。

| 目录 | 验证内容 | 命令 |
| --- | --- | --- |
| [aidesk-desktop](aidesk-desktop/) | 免安装目录、双击脚本、关闭回收和独立 Host 复用 | `npm run package` 后运行 `npm run smoke:packaged` |
| [aidesk-desktop](aidesk-desktop/) | Electron 自动启动隔离 Host，验证项目和会话操作 | `npm run smoke` |
| [aidesk-desktop](aidesk-desktop/) | 模拟远端的账号、文件和终端操作 | 先运行 `npm run build:ui`，再分别运行 `npm run smoke:account -w aidesk`、`npm run smoke:files -w aidesk`、`npm run smoke -w aidesk` |
| [aidesk-desktop](aidesk-desktop/) | 开发模式保护已有 Host、显式接管、UI 正常及异常退出、父进程管道关闭 | `npm run test:host` |
| [aidesk-runtime](aidesk-runtime/) | TypeScript SDK 连接真实 Host，使用临时数据和模拟账号服务 | `npm run test:host` |
| [aidesk-server](aidesk-server/) | 已部署服务的就绪状态、管理员登录、查询与退出 | 按[部署说明](../docs/aidesk-server/deployment.md)准备服务后运行 `python3 tests/aidesk-server/smoke.py` |
| [publishing](publishing/) | 临时 Git 仓库中的发布流程 | `python3 -m unittest discover -s tests/publishing` |
| [remote-control](remote-control/README.md) | 第三方远控接口兼容性 | `cargo test --locked -p aidesk-remote-control-tests` |

Cargo 自动发现的集成测试保留在各 crate 的 `tests/` 中，桌面端与 SDK 的单元测试由各包运行。根目录 `npm test` 的默认范围见[开发说明](../README.md#开发)。兼容性测试包属于 Cargo 工作区，需单独指定或使用 `cargo test --workspace`。
