# AIDesk Desktop

Electron、TypeScript 和 React 实现的远程终端工作台。首版在 macOS 上开发和验证。

原始设计方案 · [项目、会话与文件视图及自由分栏](workspace-views-design.md)

[待办事项](TODO.md)

## 启动

以下启动命令在仓库根目录执行。使用 Node 22.12+（推荐 Node 22 LTS）和 npm。确保目标机器已配对并允许终端访问。可通过 `AIDESK_DATA_DIR` 和 `AIDESK_SERVER_URL` 配置数据目录及账号服务。新启动的 Host 继承 `AIDESK_RELAY_URL`，未设置时优先使用已保存的自建中继，再使用[内置中继](../aidesk-runtime/README.md#host-中继配置)。常规开发沿用已有的设备身份、项目和登录状态。

| 根目录命令 | Host 生命周期 |
| --- | --- |
| `npm run dev` | 编译 Runtime 和 SDK，启动专属 Host，确认就绪后再打开 Electron。发现同目录已有托盘或 Host 时退出并保留原进程 |
| `npm run dev -- --restart` 或 `npm run dev -- --restart-host` | 正常退出同一数据目录的安装版或免安装版托盘，再停止剩余的旧 Host，等待 IPC 和设备锁释放后启动本次构建。会中断旧连接和运行中的任务，先保存工作 |
| `npm run dev:isolated` | 使用临时数据目录和 Electron 配置，不影响原 Host。正常退出时清理临时目录，需保留的日志请提前复制 |
| `npm run dev:ui`、`npm start` | SDK 复用已有 Host 或自动启动后台 Host。关闭 UI 时保留 Host |

Windows 和 macOS 的新版托盘会在 Runtime 数据目录登记实例，即使 Host 暂时离线也能接收退出请求。开发会话结束后不会重新打开托盘，Windows SYSTEM Helper 保持运行。旧版托盘未登记实例，首次接管前请从托盘菜单选择“退出 AIDesk”。仅关闭主窗口会保留托盘。

正式版见[桌面端部署](deployment.md)。Windows 可运行单文件安装程序，选择是否安装 Helper，并从阿里云 ECS 和 GitHub Releases 获取更新。免安装版双击包根目录的 `AIDesk.exe`，关闭窗口后由系统托盘管理后台 Host。macOS 直接打开独立的 `AIDesk.app`，或从 DMG 拖入「应用程序」。关闭窗口后可从菜单栏恢复。

Windows 锁屏远控可安装可选的[桌面系统服务](../aidesk-runtime/desktop-service-windows.md)：正式包双击 `Install-Service.cmd`，通过 UAC 授权后保持用户 Host 运行；卸载使用 `Uninstall-Service.cmd`。该服务只承接特权桌面操作，不提升文件、终端和 AI 的权限。

前两种开发命令和隔离模式由开发脚本统一管理。关闭最后一个窗口、按 Ctrl+C 或 UI 启动失败都会结束本次 Host。Host 意外退出会结束开发 UI，避免 SDK 自动拉起另一版本。主进程热重载和页面刷新保留 Host。修改 Rust 后应结束开发进程并重新运行命令，重新编译才会生效。

远程功能要求目标设备已绑定、在线且允许本机访问。账号绑定与通信授权相互独立，首次连接前需在 Runtime 完成配对。远程命令和交互终端均使用同一个 Runtime 数据目录。

```sh
nvm use
npm run setup
npm run dev
```

若提示本机 Runtime 版本过旧，请先保存工作，再从根目录运行 `npm run upgrade:host`。命令会编译当前分支、重启旧版 Host 并验证 AI V2，保留设备身份、数据目录和账号服务器。重启会中断活动连接。远端版本过旧时，在对应设备上更新。

开发模式会监听主进程和 preload 的改动。主进程重启或页面重载会结束当前终端会话。需要长时间运行命令时，可用 `npm run build && npm start` 打开不监听源码变化的版本。

常规开发也可通过 `AIDESK_RUNTIME_BIN` 跳过 Rust 构建，指定的可执行文件需要支持 `host --managed`。

Rust 构建复用仓库的 `target/` 缓存；开发配置默认启用增量编译，未修改源码时 Cargo 只检查缓存。打包使用独立的 release 缓存，首次打包仍需编译。仅修改界面时可运行 `npm run build:ui`，无需构建 Rust。排查重复编译可运行 `cargo build --locked -p aidesk-runtime --features desktop -vv`，查看 `Dirty` 行给出的失效原因；不要为日常构建删除 `target/` 或运行 `cargo clean`。

```sh
AIDESK_RUNTIME_BIN=/absolute/path/to/aidesk-runtime npm run dev
```

若 Electron 下载超时，可在安装时使用 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm ci`。

## 启动配置

[Desktop 配置模块](../../aidesk-desktop/src/main/config.ts) 在 Electron 主进程启动时读取一次环境，生成只读配置。开发版依次查找 `AIDESK_RUNTIME_BIN`、工作区 debug 和 release 产物、PATH。Windows 托盘和 macOS 菜单栏负责拉起或复用用户 Host。查看器使用部署目录中的 Runtime。开发版支持 `AIDESK_ELECTRON_PROFILE`，托管开发模式使用 `AIDESK_MANAGED_HOST=1` 禁止 SDK 再次拉起 Host。

检查 `logs/desktop.log` 的 `desktop.config_loaded` 和 `logs/runtime.log` 的 `config.loaded`。两端的 `fields.host.data_dir_id.value` 应一致。每个配置项都含 `value` 和 `from`。未指定账号服务时，Desktop 的 `fields.server.url` 为 `{"value":null,"from":"host"}`，实际地址见 Runtime 的 `fields.server.url.value`。SDK 连接前检查显式指定的账号服务、数据目录与设备身份。已有 Host 的网络、Agent 和日志配置保持到 Host 重启。

Desktop 将配置按 `host`、`server`、`desktop`、`logging` 分组，启动终端按行显示生效值和来源。查看 `host.runtime_bin_id.from` 可区分环境变量、打包程序、工作区构建或 PATH。应用配置目录和程序路径仅展示摘要，渲染入口仅展示 `dev` 或 `file`。Relay 由 Host 解析。

用 `aidesk-runtime config show` 查看已连接 Host 的启动配置，`config preview` 预览下一次启动。两个命令都显示真实数据目录，日志仅显示摘要。配置优先级见 [Runtime 启动配置与诊断](../aidesk-runtime/README.md#启动配置与诊断)。日志按级别过滤，默认 INFO 可见配置事件。

## 使用

点击侧栏远程设备名称旁的远程桌面图标，直接在独立窗口控制该设备，连接时默认请求将 Windows 被控端桌面设为 1920×1080；显示器不支持时保留原设置，最后一个持有模式的连接断开后恢复原分辨率。离线时图标置灰，本机不显示。再次点击会切换到已有窗口。退出账号、解除绑定或退出 AIDesk 时会关闭对应查看器。查看器使用 `--managed` 模式，Electron 主进程异常退出时也会通过标准输入管道关闭。请同步更新控制端 Runtime 及其 remote-control 子模块，旧版查看器可能阻塞在连接阶段。两端 Runtime 均需支持桌面功能，可在 aidesk-runtime 目录执行 `cargo build --locked -p aidesk-runtime --features desktop`。Linux 控制端切换到已有窗口需要 wmctrl 支持。

1. 左侧可切换[项目、会话和文件视图](workspace-views.md)。项目视图按「设备 → 任务」展示。本地机器始终可用；左下角可注册、登录和管理账号，其他设备来自 Runtime 账号目录，每 15 秒刷新，也可以手动刷新。设备行悬停出现「＋」，用于创建该设备下的任务。创建任务时选择所属设备上的项目文件夹，名称默认取目录名，也可以自行修改。本地使用系统选择器并允许新建文件夹；远程使用应用内目录选择器，支持主目录、上级目录、盘符/根目录、路径跳转和新建文件夹。任务支持重命名、搜索和删除。
2. 点击设备查看其任务概览，点击任务激活对应标签。任务中的「打开终端」或顶部标签栏「+」菜单中的「新建终端」会在所属设备上启动终端。本地终端从项目目录启动，创建任务和启动终端时都会检查目录是否存在、是否为文件夹及是否可访问；目录失效时显示错误，不回退到默认目录。旧任务没有目录时继续使用本机主目录。远程目录通过 aidesk-runtime exec 读取和校验；远程终端连接后自动执行切换目录命令，收到成功回执后才允许输入，失败或超时会结束该连接并显示错误。旧版无目录的远程任务仍使用设备默认目录。旧版项目/工作区分组会自动迁移为任务。
3. 每个项目独立管理标签和分栏。会话视图和文件视图各自保留独立布局。文件视图中每台设备只有一个标签。拖动 Tab 可以排序、上下左右分屏或合并到其他分组；拖动分隔线调整比例。切换任务或设备不会关闭后台终端，返回后保留输出、激活标签和分屏。macOS 使用 Cmd+T 新建终端、Cmd+W 关闭当前终端；其他平台使用 Ctrl+Shift+T/W。
4. 关闭 Tab 会结束对应终端，任务仍保留。删除任务前会提示是否结束其运行中终端，不删除设备上的项目文件。终端退出后可通过标签栏新建连接。心跳超时或目录刷新失败时，暂停建立新连接，保留原有远程桌面、终端、在途操作和 AI 订阅。侧栏仍显示可用路径。明确退出或解绑时关闭对应的同账号连接。
5. 项目侧栏只显示当前窗口中该项目已打开的 AI 标签（含未发送的草稿），侧栏搜索范围相同。点击「N 个智能体」可收起为当前会话图标和其余数量，点击摘要可展开。关闭标签不会删除已保存的会话，可通过项目空白页或标签栏的「历史会话」重新打开。会话由项目所在设备的 Runtime 管理。可用的 AI 服务取决于目标设备安装的程序、登录状态和授权。
6. AI 会话通过 SDK 的 AI V2 接口管理。默认加载最近 10 轮，支持上翻、展开长消息和重新同步。模型菜单支持按名称、模型 ID 或智能体搜索，点击模型立即应用。底部滑杆和闪电按钮控制同一项推理强度，Fast 对应 low。档位由模型提供，已绑定智能体的会话只能选择该智能体的模型。关闭视图释放订阅，运行中的任务由 Host 管理。
7. 项目由目录所在设备的 Runtime 管理。AIDesk 在启动、设备上线、展开设备或手动刷新时读取项目。首次同步按路径导入旧任务，目录不可用时保留原记录。localStorage 保留按账号隔离的远程缓存、当前选择和界面偏好。关闭应用不恢复 Tab。移除项目仅隐藏记录，重新打开目录可恢复项目。
8. 需要支持 `project.list` 的 Runtime Host。远程管理要求两台设备绑定同一账号，目标 Host 已登录且完成成员刷新。

9. 右侧「项目文件」展示当前任务目录的文件树，本机与远程项目使用统一接口。按需展开文件夹，可刷新、折叠、显示隐藏文件、拖动边界调整宽度或收起面板；顶部右侧按钮可重新打开。面板宽度与显示设置会保留。切换任务会切换项目根目录，窗口重新获得焦点或本机 Codex 执行结束时会刷新已展开的目录。
10. 点击文本文件会在中间打开只读预览 Tab，重复点击复用同一个 Tab；文件预览与终端、对话可混合分屏。单个文件最多预览前 256 KB / 10000 行，二进制或非 UTF-8 文本仅显示说明。每层目录最多展示 1000 项。符号链接仅展示、不展开，不自动读取项目根目录之外的内容。文件 Tab 同样不跨启动恢复。

## 顶部标签与 AI 对话

点击最后一个标签旁的「+」可以新建终端或 AI 对话，也可以选择当前设备上的 Codex 或 Claude Code，再选择默认模型或指定模型。输入关键词可查找当前项目已打开的标签（包括文件）、历史会话和 AI 提供方。会话发送首条消息时才在 Runtime 创建。对话下方显示设备和项目路径，点击设备名可返回设备概览。

拖动顶部标签栏空白区移动窗口，拖动标签本身可以排序或分屏。点击对话中的 HTTP 或 HTTPS 链接会调用系统默认浏览器。

多轮会话右侧的刻度随滚动高亮当前轮次。悬停时，鼠标指向的刻度最长，弹窗预览对应的问题和回答，上下数字表示该轮之前和之后的轮次数。点击刻度即可跳转。搜索按钮暂未开放。已加载的会话可直接预览，旧版 Runtime 缺少目录接口时通过历史分页获取摘要。目录可向前、向后翻页，按 Esc 关闭。阅读旧消息时仍接收实时更新，点击「回到最新」恢复跟随。

每轮对话按用户请求、执行过程、最终答复排列。执行中实时计时，完成后自动收起过程，整轮失败默认展开。手动开合优先，切换标签后保留。普通问答完成后不保留空的过程栏。点击红色失败数量可展开并定位失败步骤，必要时自动加载该轮更早的记录。重试成功不会抹去先前失败的调用，已取消、中断和结果未知的步骤不计入失败数。旧记录缺少结果时无法补算。

单条命令直接展示命令预览、退出码和状态。相邻命令共用一个默认收起的区块，收起时只预览最后一条命令，展开后查看全部命令；命令预览保持单行，超出宽度显示省略号。命令行和工具步骤按动作显示对应图标：读取文件用眼睛、网页搜索用地球，目录、内容搜索、测试、构建、依赖安装、Git 状态/差异和文件修改各有图标；未识别的命令用终端图标，其他工具用扳手。收起的命令组使用最后一条命令的图标。遇到进度说明、搜索或其他工具时分组。点击失败数会打开对应区块并定位失败行。旧记录未保存的命令无法补录。点击其他步骤可查看文件名、搜索词等详情。只有收到开始事件才显示耗时。远程项目由目标设备的 Runtime 记录搜索词。旧记录缺失的搜索词无法补录。

AI 回复支持 Markdown 表格、引用、代码高亮和复制。使用 `mermaid` 围栏的图表会在围栏闭合后于本地绘制，点击图表可放大、缩小，按 Esc 关闭。可切换源码查看原文。未闭合、绘制失败或超过 50,000 个 UTF-16 代码单元的图表显示源码。图表和语法高亮按需加载，历史会话使用相同的渲染逻辑。

## 结构与验证

本节中的 npm 命令在 aidesk-desktop 目录执行。

桌面冒烟测试通过 `tests/aidesk-desktop/electron.cjs` 启动。开发版和打包版均响应 `AIDESK_TEST_SECONDARY_DISPLAY=1`，在第一块非主屏的工作区内创建可见窗口，测试入口会核对窗口所在显示器。单屏环境沿用默认窗口位置。测试使用原生焦点，多个显示器共享系统键盘焦点，运行时可能暂时切换当前应用。

- [runtime-sdk](../aidesk-runtime/typescript-sdk.md) 封装 Runtime 的账号 IPC、远程命令、文件操作和交互终端。主进程按 endpointId 查找当前账号的在线设备，使用十位设备码调用 Runtime。退出账号或解绑后关闭相关终端并取消进行中的文件请求。
- src/main/ipc 按账号、项目、AI、终端和查看器分开注册处理器；src/preload 仅暴露 src/shared/api.ts 定义的受限接口。chooseDirectory、listDirectory、createDirectory、inspectDirectory 和 open 均使用携带 machineId 的请求对象；open 另包含 sessionId、cwd、size 和可选 shell。
- src/main/device-backend.ts 通过 DeviceBackend 统一目录检查与终端启动。本地适配器使用文件系统和 node-pty；远程适配器使用 aidesk-runtime exec --stdin --json 执行固定目录脚本，支持 Windows PowerShell 和 macOS/Linux 的 POSIX Shell。远程路径由目标设备处理；Windows 路径以编码数据传入，POSIX 路径使用字面量转义。单次最多展示 1000 个子目录，超出时可以输入完整路径跳转。远程交互终端使用现有 shell 通道，连接后自动切换目录并验证回执。
- src/shared/project-files.ts 定义项目目录树、文件读取及新建文件/文件夹接口；本地通过文件系统、远程通过 exec --stdin 的固定脚本实现，按项目根目录校验访问范围。
- src/shared/ai.ts 定义窗口侧的会话和对话接口。src/main/ipc/ai.ts 校验设备与项目上下文，再调用 SDK。
- src/renderer/src 通过 Zustand 维护设备、任务和类型化标签；按项目分别挂载 Dockview，会话和文件视图各自独立挂载，每个终端单独挂载 xterm.js 和 FitAddon。
- `npm test` 验证本机项目文件操作。远程目录、文件脚本和终端回执测试随 SDK 运行。
- 构建后运行 npm run smoke，通过独立测试目录和模拟 CLI 验证本地目录选择（模拟系统选择结果、验证真实 IPC 与文件系统）、远程目录浏览/创建（模拟 CLI）、自动命名、取消选择、目录失效、真实本地终端工作目录、远程终端切换目录回执、任务创建/重命名/删除、同设备任务隔离、后台 PTY、真实拖动分屏、重载清空标签、IPC、输入、尺寸、标题栏拖动与退出。测试会在临时项目目录启动本机 Shell，执行 echo、pwd 等命令，模拟远端仅回显输入。TEST_REAL=1 npm run smoke 检查当前 Runtime 账号下的远程设备。
- `npm run smoke:files` 验证本机与模拟远端的目录树、懒加载、文本/二进制预览、文件标签复用、隐藏文件、刷新、任务隔离、面板缩放与收起设置，以及本机/远程右键新建文件和文件夹、同名保护。
- `npm run smoke:account` 使用独立模拟 Host 验证注册登录、设备管理、断网缓存和账号切换。

## 复用来源

Orca 版本 159c329dac0，保留 [MIT 声明](Orca-LICENSE)。沿用原目录中的 TabCloseGlyph、tab-strip-scroll-metrics、use-scrolled-under、terminal-xterm-overrides.css、scrollbar-sleek.css 和 shared/terminal-themes 下的 defaults、types。main.css 摘取侧栏与标签尺寸变量、符号字体声明。符号字体的 OFL 声明与字体同目录。侧栏、标签菜单和终端生命周期按 AIDesk 的设备模型重新实现。

窗口使用与 Orca 一致的 Electron 45.6.1，复用 window-title-bar-overlay.ts、title-bar-overlay-colors.ts 和标题栏 CSS。Windows 隐藏系统标题栏与应用菜单栏，将原生最小化、最大化和关闭按钮叠放在 36px 应用顶栏，保留原生窗口控制及 Snap Layouts；顶栏工具为窗口按钮预留空间。macOS 下由 preload 捕获标题栏拖动，主进程按屏幕坐标移动窗口。npm run smoke 会验证真实 BrowserWindow 坐标发生变化。

项目树支持右键目录、文件和空白区域新建文件/文件夹；右键文件时在其所属目录中创建。创建后自动刷新目录，新文件在中间打开只读预览。同名条目不会被覆盖。本机与远程共用 `createProjectEntry` 契约，远程通过 aidesk-runtime exec 执行。

## 真实 AI 界面测试

在仓库根目录运行 `npm run smoke:ai`。需要已登录的本机 Codex CLI 和可用的图形桌面。测试从模型目录选择首项，可用 `AIDESK_TEST_MODEL` 指定支持推理强度的模型。此命令会发送真实请求、使用账号额度，并可能在提供方留下测试会话。日常测试及 CI 不调用它。

测试使用临时空项目、独立 Runtime 数据目录和两个 Electron 用户目录。通过界面选择模型、验证多次流式更新、跨窗口修改推理强度和停止生成，再重置视图、重启测试 Host，核对草稿和续聊上下文。退出后清理临时目录。
