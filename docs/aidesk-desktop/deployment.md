# 桌面端部署

首次构建在仓库根目录运行 `npm run setup`。生成独立应用用 `npm run package`，同时生成安装包和更新清单用 `npm run package:installer`。构建机需要 Node.js 22.12+、npm、Rust 和平台原生编译工具。macOS 使用 Xcode Command Line Tools，Windows x64 使用 MSVC 和 Windows SDK。使用与目标架构相同的 Node.js 和 Rust 工具链。

| 构建环境 | 可选平台命令 | 拷贝内容 | 双击入口 |
| --- | --- | --- | --- |
| macOS Apple Silicon | `npm run package:mac` | `dist/mac-arm64/AIDesk.app` | `AIDesk.app` |
| macOS Intel | `npm run package:mac` | `dist/mac-x64/AIDesk.app` | `AIDesk.app` |
| Windows x64 | `npm run package:win` | `dist/win-x64/AIDesk/` | `AIDesk.exe` |

打包时优先复用通过 SHA-256 校验的 Electron 缓存。首次下载超时可设置 `ELECTRON_MIRROR` 后重试。

Windows 需要保留整个免安装目录及其相对路径。Mac 只需复制完整的 `AIDesk.app`，跨机分发推荐使用 DMG。目标机无需安装 Node.js、Rust 或开发工具。执行 AI 任务的设备需安装并登录对应 CLI。

同账号设备默认可使用目标机的 Codex 和 Claude Code 登录状态及额度。若不信任账号下全部设备，请在目标 Host 启动前设置 `AIDESK_ALLOW_ACCOUNT_CODEX=0` 和 `AIDESK_ALLOW_ACCOUNT_CLAUDE=0`。已配置的隔离启动器仍可使用，详见[远程访问](../aidesk-runtime/README.md#远程访问)。

## macOS 应用与 DMG

| 根目录命令 | 产物 | 更新方式 |
| --- | --- | --- |
| `npm run package` 或 `npm run package:mac` | `AIDesk.app` | 退出程序后手动替换 |
| `npm run package:installer` | `AIDesk.app`、`AIDesk-<版本>-mac-<架构>.dmg`、`latest-mac-<架构>.json` | 菜单栏检查更新或手动替换 |

Apple Silicon 产物在 `dist/mac-arm64/`，Intel 在 `dist/mac-x64/`。每个包仅支持对应架构。打开 DMG，把应用拖到「应用程序」，推出映像后从安装位置启动。应用内置 `Contents/Resources/runtime/aidesk-runtime`，无需启动脚本或终端窗口。若使用旧版启动脚本，先退出旧版再启动新应用。

安装版启动 15 秒后及每 6 小时检查 GitHub Releases。按目标架构后台下载 DMG，用户确认后校验摘要、只读挂载、复制到应用所在卷，检查代码签名、应用标识、版本与更新公钥。校验通过后退出旧程序并替换、重启。更新需要对应用所在目录有写权限。若当前目录只读，可把应用移到 `~/Applications` 后重试。

### 签名与公证

本机运行 `npm run package` 或 `npm run package:installer` 时，若未设置 `AIDESK_MAC_IDENTITY`，首次构建会创建有效期十年的 `AIDesk Local Code Signing` 自签名证书和私钥，导入当前用户的默认钥匙串。后续构建复用同一身份，不修改系统信任根。遇到同名的多个身份或签名失败时构建报错，不回退到临时签名。钥匙串如提示使用密钥，请先确认申请程序为系统的 codesign。

主应用标识为 `com.aidesk.desktop`，Runtime 使用 `com.aidesk.runtime`，各个 Electron Helper 有独立的固定标识。可通过 `codesign -dr- /Applications/AIDesk.app` 和 `codesign -dr- /Applications/AIDesk.app/Contents/Resources/runtime/aidesk-runtime` 查看身份规则。自签名版本应包含稳定的标识和证书指纹。迁移构建机前请在钥匙串访问中加密备份证书及私钥，切勿提交到仓库。相同名称的新证书具有不同指纹。

对外分发前，在构建机钥匙串中配置 Developer ID Application 证书和 `notarytool` 凭据，使用以下环境变量构建。指定公证配置后，脚本会分别提交应用和 DMG，并附加公证票据。

```sh
export AIDESK_MAC_IDENTITY="Developer ID Application: 组织名 (TEAMID)"
export AIDESK_MAC_NOTARY_PROFILE="钥匙串中的公证配置名"
npm run package:installer
```

Apple 代码签名和公证用于系统安全检查，更新清单另用 Ed25519 签名。首次本地构建安装版时，默认生成 `~/.aidesk-build/AIDesk-release.pem`。私钥必须妥善备份。CI 正式构建需将 `AIDESK_UPDATE_KEY` 指向已有私钥。

## Windows 单文件安装版

在 Windows x64 上执行 `npm run package:installer`。它会先构建 Release 免安装目录，再生成 `dist/win-x64/AIDesk-Setup-<版本>-x64.exe` 和 `latest-win-x64.json`。首次构建需下载校验过的 NSIS 编译器。只要免安装目录时继续使用 `npm run package`。

- 将一个 Setup EXE 交给用户即可。双击默认安装到 `%LOCALAPPDATA%\Programs\AIDesk_<版本>`（如 `AIDesk_0.1.0`），创建开始菜单项，可选择桌面快捷方式、登录时后台启动和 Windows 桌面服务。后两项首次安装默认关闭。
- 只有选择安装或更新 Helper 时请求 UAC。取消授权仍保留主程序。服务与随包 Runtime 一致时跳过重复安装。安装后也可从设置中的“Windows 远程控制”查询服务状态和协议版本、安装、更新或卸载服务。
- 双击新版安装包可离线升级。安装器直接解压到独立的版本目录，若目录已存在则追加 `_2`、`_3` 等序号。解压成功后请求旧桌面端及其管理的 Host 退出，更新开始菜单、桌面快捷方式、登录启动项和卸载信息，保留用户数据。发现更高版本时拒绝降级。退出或升级会中断远控和终端连接。
- 在 Windows “已安装的应用”中卸载会移除安装目录、快捷方式和该应用的启动项。账号、设备身份、项目、偏好及机器级 Helper 保留。若要移除 Helper，先在设置中卸载它。请勿把个人文件放在程序目录。

### 旧版清理

切换启动入口后，安装器只尝试清理上次登记的安装目录，包括早期的 `%LOCALAPPDATA%\Programs\AIDesk`。旧版仍在运行时跳过清理。遇到占用或权限限制，安装器会提示未清理完的路径，托盘更新则由新版启动后提示。新版安装仍然成功，不会回滚或安排重启删除。旧目录可能只剩部分文件。请勿运行其中的旧卸载程序。

## 使用 GitHub Releases 更新

1. Windows 本地第一次构建安装版会在 `%USERPROFILE%\.aidesk-build\AIDesk-release.pem` 生成 Ed25519 发布私钥。妥善离线备份，严禁提交或随包分发。换机或在 CI 发布时通过 `AIDESK_UPDATE_KEY` 指向同一私钥文件。更换密钥后，旧客户端只接受由旧密钥签名的更新，需手动重新安装才能改信新密钥。
2. 提升 `aidesk-desktop/package.json` 的三段数字版本并同步锁文件，运行 `npm run package:installer`。在 `jikewct/AIDesk` 创建标签为 `v<版本>` 的稳定版 Release，将相同版本的各平台产物上传到同一个 Release，设为 Latest。Windows 上传 Setup EXE 和 `latest-win-x64.json`，Mac 上传各自的 DMG 和 `latest-mac-arm64.json` 或 `latest-mac-x64.json`。每个平台和架构必须沿用其旧版信任的密钥。不要改名或修改 EXE。构建命令不会自动发布。
3. Windows 安装版启动 15 秒后以及每 6 小时检查一次稳定版。客户端验证清单签名、产品、版本、文件名、大小及 SHA-256，下载到用户配置目录的 `updates`，托盘提示后由用户确认重启。也可从托盘手动检查。更新不自动改变 Helper。清单签名不替代 Windows Authenticode，首次安装仍应确认来源。
4. Windows 隔离测试设置 `AIDESK_INSTALLER_TEST=1` 和独立的 `AIDESK_DIST_DIR`，生成 AIDeskTest 安装包，使用单独的密钥、安装目录和用户配置，禁用自启与服务变更。测试源 `AIDESK_TEST_FEED=http://127.0.0.1:<端口>/` 需提供 `latest/download/latest-win-x64.json` 和 `download/v<版本>/<文件名>`。正式版忽略测试源。

## 进程与数据

### Windows

- 双击包根目录的 `AIDesk.exe`。Desktop 在当前用户会话中复用已有 Host，或无控制台启动 `runtime/aidesk-runtime.exe host`。关闭主窗口会保留托盘和 Host，双击托盘图标或再次启动可恢复窗口。
- 托盘可查看在线状态、复制设备码、打开日志目录和重启桌面端启动的 Host。选择“退出 AIDesk”或执行 `.\AIDesk.exe --quit` 关闭桌面端及其后台 Host。独立启动的 Host 不由托盘停止或重启。
- “登录时自动启动”默认关闭。勾选后只在当前用户登录时以 `--background` 启动托盘和 Host。移动目录前先取消勾选，迁移后重新启用。注销会结束用户进程。需要锁屏控制且尚未安装 Helper 时，可在设置中安装，或双击包内的 `Install-Service.cmd`。
- Desktop 意外退出后 Host 可继续工作。托盘运行时每 5 秒检查 Host，仅在确认不可用时拉起，失败后逐步延长到 60 秒。重启不会恢复已中断的远控或终端会话。
- 若启动时发现桌面端留下的后台 Host 与当前包的 Runtime 摘要不同，托盘会提示切换。确认后重启到当前包版本。免安装版不下载更新。更新整个便携包前应从托盘退出。
- 可设置 `AIDESK_DIST_DIR` 指定打包和验收输出根目录，默认使用 `dist`。如旧包仍在运行，请使用独立输出目录或先退出。

### macOS

- 应用复用独立 Host，或在后台启动并监控随包 Host。关闭窗口后保留菜单栏图标和 Host，点菜单栏的「打开主界面」或再次启动即可恢复。若图标被收起，请展开系统隐藏的菜单栏项目。选择「退出 AIDesk」或按 ⌘Q 会停止桌面端管理的 Host，独立启动的 Host 继续运行。
- 菜单栏可复制设备码、查看日志、重启托管的 Host 和选择登录时自动启动。登录启动仅驻留后台。初次使用时按需允许本地网络、屏幕录制和辅助功能权限。

#### 能看到 Mac 画面，但鼠标和键盘无响应

屏幕录制负责采集画面，辅助功能负责向被控 Mac 发送鼠标和键盘事件。请在**被控 Mac** 上检查权限。

1. 将 AIDesk 拖到「应用程序」后再打开。侧栏提示键鼠不可用时，点击「申请辅助功能权限」。若没有出现系统提示，再点「打开辅助功能设置」，也可从菜单栏「远程控制权限」直接进入。
2. 在「系统设置 → 隐私与安全性 → 辅助功能」中启用正在使用的 AIDesk。若列表中没有它，点「+」选择实际安装的应用。若复用了单独启动的 Host，请检查启动该 Host 的应用，或在确认没有活动连接后退出独立 Host，再由 AIDesk 启动。
3. 返回应用稍等几秒，确认菜单栏中「辅助功能（鼠标和键盘）」与「屏幕录制」均已授权。若状态仍未更新，请从菜单栏彻底退出并重新打开，重新连接并确认控制端未启用只读模式。从临时签名迁移到固定签名、重建证书或改用 Developer ID 时可能需要重新授权。固定签名有助于跨版本识别，首次授权和系统要求的再次确认仍须手动完成。

从安装版应用目录检查当前用户 Host 的实际权限可运行 `/Applications/AIDesk.app/Contents/Resources/runtime/aidesk-runtime host-info`。输出中 `mac_permissions.screen` 表示可采集画面，`mac_permissions.input` 表示可发送键鼠事件。旧 Host 不返回这两个字段时，菜单仍可打开系统设置。

### 通用设置

- 默认 Runtime 数据目录为用户主目录下的 `.aidesk/aidesk`，支持 `AIDESK_DATA_DIR` 和 `AIDESK_SERVER_URL`。桌面偏好保存在 Electron 用户配置目录。升级前退出应用，替换整个程序目录；避免把数据保存在构建输出中，重新打包会替换该目录。
- macOS 未配置 Developer ID 或公证时仅适用于本地验证。Windows 未做商业签名。跨机分发时系统可能提示安全检查。远程控制所需的屏幕录制、辅助功能权限仍按系统要求授权。

## 构建与验收

`scripts/desktop.mjs` 编译带 desktop 特性的 Release Runtime。`scripts/package-desktop.mjs` 在临时目录构建 UI，用 @electron/packager 封装 Electron、主进程、预加载和渲染资源，按 CPU 架构解包 node-pty 原生依赖，再组合平台脚本和 Runtime。无需安装包或常驻服务。Linux 尚未接入。

构建后执行 `npm run smoke:packaged`。测试将成品复制到含中文和空格的临时路径，使用独立的设备数据、模拟注册服务、Electron 配置和可见副屏窗口，检查本机设备、本地终端、重复启动、窗口关闭和已有 Host 复用。两端均验证后台启动、窗口恢复和 Host 恢复。Mac 本地窗口验收需要辅助功能权限。仅测试进程使用临时本机调试端口。发布前还应在目标机双击入口，验证系统安全提示、本地终端、远程查看器及 AI 工具。

### macOS 更新验收

在独立目录构建测试包，再使用本地回环签名源验收。以下命令不会发布 Release 或替换「应用程序」中的正式版。

```sh
AIDESK_DIST_DIR=dist/mac-validation AIDESK_INSTALLER_TEST=1 npm run package:installer
AIDESK_DIST_DIR=dist/mac-validation npm run smoke:packaged
AIDESK_DIST_DIR=dist/mac-validation node --import tsx tests/aidesk-desktop/mac-update-smoke.mjs
```

更新验收模拟旧版版本号和应用目录，实际下载测试 DMG、验签、挂载、替换并启动新版，核对 Host 和隔离用户配置。可额外设置 `AIDESK_TEST_PREVIOUS_APP` 指向上次固定签名的 `.app`，脚本会复制旧应用并按旧版主程序和 Runtime 的签名要求验证新版。对照升级前后通过 Finder 启动的 Host 权限，避免把终端继承的权限当成应用授权。正式发布前还需验证 Apple 公证及真实 GitHub Release 的跨版本升级。

### Windows 真机验收记录（2026-12-30）

| 验收范围 | 结果 |
| --- | --- |
| 安装与升级 | 隔离安装 AIDeskTest 0.1.0，确认桌面和开始菜单快捷方式已创建。从本地签名源下载 0.1.1，执行升级后用户数据保留，回装 0.1.0 被拒绝。 |
| Host 与卸载 | 使用本地模拟设备注册服务复测，确认旧 Host 退出、新 Host 就绪。卸载后安装目录、卸载注册表项和快捷方式均已移除，用户数据仍在。测试结束后已清理隔离数据。 |
| 正式构建与服务 | 主仓库 `2ed06e1`，子模块 `17bccb4f`。正式版更新清单签名及安装包大小、SHA-256 校验通过。另用随包 Runtime 在真机重装 Helper，保留正在运行的用户 Host。 |

隔离安装禁用了服务变更和登录自启。此次未发布 GitHub Release，也未通过安装向导实测 UAC。服务重装步骤和锁屏帧率见 [Windows 锁屏远控服务](../aidesk-runtime/desktop-service-windows.md#锁屏真机验收)。
