# 桌面端免安装部署

在目标系统的仓库根目录运行 `npm run setup` 和 `npm run package`。构建机需要 Node.js 22.12+、npm、Rust 和平台原生编译工具。macOS 使用 Xcode Command Line Tools，Windows x64 使用 MSVC 和 Windows SDK。使用与目标架构相同的 Node.js 和 Rust 工具链。

| 构建环境 | 可选平台命令 | 拷贝目录 | 双击入口 |
| --- | --- | --- | --- |
| macOS Apple Silicon | `npm run package:mac` | `dist/mac-arm64/AIDesk/` | `AIDesk.command` |
| macOS Intel | `npm run package:mac` | `dist/mac-x64/AIDesk/` | `AIDesk.command` |
| Windows x64 | `npm run package:win` | `dist/win-x64/AIDesk/` | `AIDesk.bat` |

打包时优先复用通过 SHA-256 校验的 Electron 缓存。首次下载超时可设置 `ELECTRON_MIRROR` 后重试。

保留整个目录及其相对路径。macOS 拷贝时保留可执行权限和应用内符号链接。可用 `ditto -c -k --keepParent dist/mac-arm64/AIDesk AIDesk-mac-arm64.zip` 传输。脚本会打开终端窗口，使用期间请保留它，结束时关闭 AIDesk 主窗口。目标机无需安装 Node.js、Rust 或开发工具。使用 Codex、Claude Code 时，执行任务的设备仍需配置对应工具。

## 进程与数据

- 入口先用 `runtime/aidesk-runtime host-info` 检查同一数据目录。已有可用 Host 时直接打开 Desktop，关闭窗口后该 Host 保持运行。
- 没有可用 Host 时，脚本运行 `host --managed`，等待本次进程输出 `@host-ready`，最多等待约 30 秒。启动失败不打开空窗口。脚本持有标准输入管道，Desktop 退出后关闭写端，等待 Host 释放资源。脚本不向数据目录发送全局停止命令。
- 正式版 Desktop 只连接 Host。已单独部署 Host 时，可直接打开 `desktop/AIDesk.app` 或 `desktop/AIDesk.exe`。保留同级 `runtime/`，远程查看器仍需调用其中的程序。重复打开同一用户配置的 Desktop 会聚焦已有窗口。
- 默认 Runtime 数据目录为用户主目录下的 `.aidesk/aidesk`，支持 `AIDESK_DATA_DIR` 和 `AIDESK_SERVER_URL`。桌面偏好保存在 Electron 用户配置目录。升级前退出应用，替换整个程序目录；避免把数据保存在构建输出中，重新打包会替换该目录。
- macOS 使用本地临时签名，尚未进行 Developer ID 签名和公证。Windows 未做商业签名。跨机分发时系统可能提示安全检查。远程控制所需的屏幕录制、辅助功能权限仍按系统要求授权。

## 构建与验收

`scripts/desktop.mjs` 编译带 desktop 特性的 Release Runtime。`scripts/package-desktop.mjs` 在临时目录构建 UI，用 @electron/packager 封装 Electron、主进程、预加载和渲染资源，按 CPU 架构解包 node-pty 原生依赖，再组合平台脚本和 Runtime。无需安装包或常驻服务。Linux 尚未接入。

构建后执行 `npm run smoke:packaged`。测试将成品复制到含中文和空格的临时路径，使用独立的设备数据、模拟注册服务、Electron 配置和可见副屏窗口，检查启动失败、本机设备、本地终端、重复启动、窗口关闭和已有 Host 复用。仅测试进程使用临时本机调试端口。发布前还应在目标机双击入口，验证系统安全提示、本地终端、远程查看器及 AI 工具。
