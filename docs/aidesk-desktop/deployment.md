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

安装版启动 15～30 秒后检查阿里云 ECS 和 GitHub Releases，没有更新时每 6 小时再检查。按目标架构后台下载 DMG，用户确认后校验摘要、只读挂载、复制到应用所在卷，检查代码签名、应用标识、版本与更新公钥。校验通过后退出旧程序并替换、重启。更新需要对应用所在目录有写权限。若当前目录只读，可把应用移到 `~/Applications` 后重试。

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
- 安装版从固定路径 `%LOCALAPPDATA%\Programs\AIDesk-Runtime\aidesk-runtime.exe` 启动 Host 和远控进程，测试版使用 `AIDeskTest-Runtime`。首次迁移时 Windows 防火墙可能再次询问，此后升级沿用同一路径，不修改防火墙规则。各版本目录保留随包副本，供校验、恢复和服务安装使用。免安装版仍使用包内 Runtime。
- 只有选择安装或更新 Helper 时请求 UAC。取消授权仍保留主程序。服务与随包 Runtime 一致时跳过重复安装。安装后也可从“设置 → 通用 → Windows 远程控制”查询服务状态和协议版本、安装、更新或卸载服务。
- 双击新版安装包可离线升级。安装器直接解压到独立的版本目录，若目录已存在则追加 `_2`、`_3` 等序号。解压成功后请求旧桌面端及其管理的 Host 退出，更新开始菜单、桌面快捷方式、登录启动项和卸载信息，保留用户数据。发现更高版本时拒绝降级。退出或升级会中断远控和终端连接。
- 在 Windows “已安装的应用”中卸载会移除安装目录、固定路径的 Runtime、快捷方式和该应用的启动项。账号、设备身份、项目、偏好及机器级 Helper 保留。若要移除 Helper，先在设置中卸载它。请勿把个人文件放在程序目录。

### 旧版清理

切换启动入口后，安装器只尝试清理上次登记的安装目录，包括早期的 `%LOCALAPPDATA%\Programs\AIDesk`。升级前无法停止旧程序或释放 Runtime 时中止升级。提交后清理旧目录时，遇到其他文件占用或权限限制则静默保留。新版安装仍然成功，不会回滚或安排重启删除。旧目录可能只剩部分文件。请勿运行其中的旧卸载程序。

### Windows 在线更新及恢复

在线更新通过 `/S /UPDATE` 启动安装器，跳过 Helper。手动升级使用相同的 Runtime 切换和回滚流程。安装器先解压新版本，等待旧程序和 Host 退出，核对新版 Runtime 的 SHA-256。原有固定路径文件备份到新目录的 `.runtime-backup`，校验备份后才写入 HKCU 的 `Software\AIDesk\PendingUpdate` 并登记 RunOnce。记录包含旧版本、目录、启动项、快捷方式和原 Runtime 摘要。安装器直接复制覆盖并回读校验，不重命名目录。内容相同时跳过覆盖。

新程序以 `--update-trial` 启动，逐项验证随包文件和固定路径 Runtime，连接本地 Host，等待 React 主界面挂载后写入新目录的 `.update-ready`。不要求账号服务器在线。确认成功后才切换启动入口并清除恢复记录和备份，最后清理旧目录。

覆盖或校验失败、60 秒内未收到确认、启动入口切换失败时，安装器尝试恢复旧 Runtime 和入口并重开旧版。首次迁移失败时移除新建的固定路径文件，旧版继续使用原目录。若临时备份损坏，只接受与原摘要一致的旧版随包副本。若文件仍被占用或没有可信副本，保留恢复记录和备份，退出码为 8。恢复不回退用户数据。

中断后下次登录由原安装包执行 `/S /RECOVER`，也可重新运行新版安装包先恢复再安装。恢复前请保留原安装包和两个版本目录。普通启动也会核对固定路径的 Runtime，避免启动写入不完整或与当前版本不匹配的文件。

## 双源更新

支持在线更新的安装版可在“设置 → 通用 → 软件更新”查看当前版本和检查更新。

1. Windows 本地第一次构建安装版会在 `%USERPROFILE%\.aidesk-build\AIDesk-release.pem` 生成 Ed25519 发布私钥。妥善离线备份，严禁提交或随包分发。换机或在 CI 发布时通过 `AIDESK_UPDATE_KEY` 指向同一私钥文件。更换密钥后，旧客户端只接受由旧密钥签名的更新，需手动重新安装才能改信新密钥。
2. 提升 `aidesk-desktop/package.json` 的三段数字版本并同步锁文件，运行 `npm run package:installer`。仅使用 ECS 时直接按下文“仅发布到 ECS”操作。若也要手动发布到 GitHub，在 `jikewct/AIDesk` 创建标签为 `v<版本>` 的稳定版 Release，将相同版本的各平台产物上传到同一个 Release，设为 Latest。Windows 上传 Setup EXE 和 `latest-win-x64.json`，Mac 上传各自的 DMG 和 `latest-mac-arm64.json` 或 `latest-mac-x64.json`。每个平台和架构必须沿用其旧版信任的密钥。不要改名或修改 EXE。构建命令不会自动发布。
3. 构建前可设置 `AIDESK_RELEASE_NOTES`（最多 1000 字符），说明随清单签名。将同一批产物放到 ECS 的 `~/aidesk-deploy/updates/releases/`。先上传 `download/v<版本>/<安装包>`，核对摘要，再用同目录临时文件重命名的方式发布 `latest/download/latest-<目标>.json`。不要覆盖历史安装包。仅支持 GitHub 的旧客户端无法发现 ECS 更新，需要手动安装一次支持 ECS 的版本。
4. 客户端启动后 15～30 秒并行获取两份清单，分别验签后选择最高版本。同版本摘要冲突时停止下载。优先从 ECS 下载，失败或校验不通过则从 GitHub 重新下载。清单超时 8 秒，下载连续 30 秒无数据时切换。无更新时每 6 小时检查，失败时 30 分钟后重试。托盘和设置可查看进度。下载完成后弹窗一次，选择稍后可从托盘或设置直接安装。缓存存放在用户配置目录的 `updates`，重启后重新验签并校验本地安装包。清单签名不替代 Windows Authenticode。
5. Windows 隔离测试设置 `AIDESK_INSTALLER_TEST=1` 和独立的 `AIDESK_DIST_DIR`，生成 AIDeskTest 安装包，使用单独的密钥、安装目录和用户配置，禁用自启与服务变更。测试源 `AIDESK_TEST_FEED=http://127.0.0.1:<端口>/` 需提供 `latest/download/latest-win-x64.json` 和 `download/v<版本>/<文件名>`。多个回环源以英文逗号分隔。正式版忽略测试源。

### 仅发布到 ECS

在 Windows x64 或 Mac 构建机上配置好 SSH 别名 `ali_66` 和 scp，使用原有发布密钥。从仓库根目录执行 `npm run release -- patch`，自动更新桌面版本和根锁文件，构建正式安装包并仅发布当前平台到 ECS。不创建 Git 提交或标签。

| 参数（任选一个） | 当前版本 0.1.0 时的结果 |
| --- | --- |
| `patch` | 0.1.1 |
| `minor` | 0.2.0 |
| `major` | 1.0.0 |
| `0.1.5` | 0.1.5，指定版本须高于当前版本 |

构建失败会恢复版本文件。若发布失败，保留版本和原安装包，解决问题后只运行 `npm run release:ecs` 重试。其他平台要发同一个版本时，同步版本文件后在目标机器上执行以下两条命令，无需再次升版。

```sh
npm run package:installer
npm run release:ecs
```

第二条命令只上传本机平台已经构建的正式安装包和签名清单，不访问 GitHub，不要求 Git 登录或提交，也不修改其他平台。默认读取 `dist/<平台>/`，可用 `AIDESK_DIST_DIR` 指定产物根目录。跨机发布时可用 `AIDESK_UPDATE_PUBLIC_KEY` 指定对应公钥 PEM，无需复制签名私钥。

可显式选择 `npm run release:ecs -- win-x64`、`npm run release:ecs -- mac-arm64` 或 `npm run release:ecs -- mac-x64`。三端产物齐全时可用 `npm run release:ecs -- all`。仅检查不上传用 `npm run release:check -- win-x64` 等。

脚本在本地验签，上传后在 ECS 校验完整摘要并验证公网安装包地址，再切换对应清单并回读验证。失败时可用原文件重试，已发布内容改变时需升版本。客户端仍按双源规则检查更新。

### 一键发布

以下双源发布使用同一提交生成的 Windows x64、macOS arm64 和 macOS x64 安装包及签名清单。先更新 `aidesk-desktop/package.json` 和根锁文件中的版本号，推送到 `main`。GitHub 仓库的 Release 附件需可匿名下载。不要将签名私钥、P12 或 SSH 私钥放入仓库、产物或日志。

**GitHub Actions** 打开 `Desktop release`，填写与 main 一致的版本和可选更新说明。默认仅执行验收、正式构建和验签。勾选发布后才会写入 GitHub Releases 和 ECS。配置 GitHub CLI 后，也可以从仓库根目录运行 `npm run release:ci` 直接触发正式流程，使用远程 main 的代码和本机 package.json 的版本号，可用 `AIDESK_RELEASE_NOTES` 传入说明。命令提交后在 Actions 查看结果。建议限制以下两个环境仅允许 main 部署。

| GitHub 配置位置 | 配置项 | 用途 |
| --- | --- | --- |
| 仓库 Variables | `AIDESK_UPDATE_PUBLIC_KEY` | 已安装版本信任的 Ed25519 公钥 PEM，保留换行 |
| 仓库 Variables | `AIDESK_WINDOWS_UPDATE_PUBLIC_KEY` | Windows 使用独立密钥时填写对应公钥 |
| 环境 `desktop-signing` Secrets | `AIDESK_UPDATE_KEY` | Ed25519 私钥 PEM 内容，工作流写入临时文件，传给构建程序的是路径 |
| 环境 `desktop-signing` Secrets | `AIDESK_WINDOWS_UPDATE_KEY` | Windows 使用独立密钥时填写对应私钥 PEM |
| 环境 `desktop-signing` Secrets | `AIDESK_MAC_P12_BASE64`、`AIDESK_MAC_P12_PASSWORD` | 固定 Mac 签名身份（含私钥）的加密 P12 Base64 和密码 |
| 环境 `desktop-signing` Variables | `AIDESK_MAC_IDENTITY` | Developer ID 签名身份。使用原有 AIDesk Local Code Signing 时留空，CI 不自动生成新身份 |
| 环境 `desktop-production` Secrets | `AIDESK_ECS_SSH_KEY`、`AIDESK_ECS_KNOWN_HOSTS` | 专用 SSH 私钥和已核验的 47.122.109.66 主机公钥记录（known_hosts 格式） |

工作流仅给最终发布任务授予仓库写权限。若使用已有 Mac 自签名证书，仍仅适用于内部验证。该工作流不会自动取得 Apple 公证凭据，需公证时按上文在配置好 notarytool 的机器上构建后走本地发布。构建产物在 Actions 保留 7 天。

### 一键发布到ECS：

```bash
npm run release -- patch
```

自动完成升级版本号、打包、验签、发布到 ECS。

| 命令 | 版本变化 |
|---|---|
| `npm run release -- patch` | 0.1.0 → 0.1.1 |
| `npm run release -- minor` | 0.1.0 → 0.2.0 |
| `npm run release -- major` | 0.1.0 → 1.0.0 |
| `npm run release -- 0.1.5` | 指定为 0.1.5 |

- 打包失败自动恢复版本号。
- 上传失败保留安装包，执行 `npm run release:ecs` 即可重试。
- 仅发布当前平台，不涉及 GitHub。

全仓测试及隔离发版演练均通过。当前版本仍为 `0.1.0`，未实际发布。

**本地发布** 需要 GitHub CLI 登录、SSH 别名 `ali_66`、scp 和三个平台的正式产物。分别放在 `dist/win-x64/`、`dist/mac-arm64/` 和 `dist/mac-x64/`，也可用 `AIDESK_DIST_DIR` 替换 dist。默认从本机发布私钥推导验签公钥，可改用环境变量 `AIDESK_UPDATE_PUBLIC_KEY` 或按平台指定 `AIDESK_UPDATE_PUBLIC_KEY_WIN_X64`、`AIDESK_UPDATE_PUBLIC_KEY_MAC_ARM64` 和 `AIDESK_UPDATE_PUBLIC_KEY_MAC_X64`。在对应的已推送提交上运行以下命令。

```sh
npm run release:check -- mac-arm64
npm run release:check
npm run release:publish
```

前两条仅离线校验。最后一条先查 GitHub 提交、标签和版本，再将文件上传到 ECS 临时目录，由发布脚本通过 SSH 在 ECS 校验完整摘要并保存版本文件。公网探测成功后创建或复用 GitHub 草稿，校验全部附件摘要并发布为 Latest。确认 GitHub 匿名下载和清单可用后，才在 ECS 逐项原子替换清单并回读验证。两端无法同时原子切换，失败时保留已完成的步骤。在 Actions 重跑失败任务，或用**同一提交和原始文件**重跑本地发布。已上传的版本文件不可覆盖，若内容变化需升级版本号。不要删除已上线版本来重试。

**验收** 在根目录运行 `npm run test:publish`，使用 Python 3.9+ 和临时目录测试双源发布保护。Windows CI 先以 `AIDESK_INSTALLER_TEST=1` 构建，再运行 `node --import tsx tests/aidesk-desktop/update-win-smoke.mjs`。该脚本要求没有既有 AIDeskTest 数据或快捷方式，测试旧版安装、回环签名源升级、Host 就绪、快捷方式切换、旧目录文件占用、拒绝降级、无效程序回滚、登录恢复和用户数据保留。Mac 的独立验收命令见下文。

### ECS 下载服务

`ali_66` 使用独立 Compose 项目 `aidesk-updates`。将 `deploy/aidesk-desktop/updates/` 下的配置复制到 `~/aidesk-deploy/updates/`，保留线上证书和发布文件。开放 TCP 80（仅 ACME 验证）和 443。首次部署在该目录创建 Python 虚拟环境 `certbot` 并安装 `certbot==5.12.1`，执行 `./certificate.sh` 申请 IP 证书、校验配置并重载 Nginx。线上由 `/etc/cron.d/aidesk-updates` 每日 01:17 和 13:17 以部署用户再次运行，日志见 `logs/renew.log`。证书有效期短，需关注续签结果。

公网健康检查 `curl -I https://47.122.109.66/health` 应返回 204。仅允许读取指定名称的清单和安装包，禁止目录浏览。安装包支持 Range，默认最多同时 3 个下载，每连接 10 MiB/s，可按 ECS 实际出口带宽调整 `releases.conf`。检查已发布的清单可用 `curl -f https://47.122.109.66/releases/latest/download/latest-win-x64.json`。未发布时返回 404。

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
