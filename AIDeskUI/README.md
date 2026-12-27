# AIDesk

Electron、TypeScript 和 React 实现的远程终端工作台。首版在 macOS 上开发和验证。

## 启动

使用 Node 22.12+（推荐 Node 22 LTS）和 npm。确保目标机器已配对并允许终端访问。AIDesk 通过 SDK 连接本机 AIDeskRuntime，优先复用已有 Host。可通过 AIDESK_RUNTIME_BIN 指定程序，通过 AIDESK_DATA_DIR 和 AIDESK_SERVER_URL 配置数据目录及账号服务。开发环境自动查找当前工作区下 AIDeskRuntime/target/debug 或 AIDeskRuntime/target/release。退出应用时保留 Runtime Host。

远程功能要求目标设备已绑定、在线且允许本机访问。账号绑定与通信授权相互独立，首次连接前需在 Runtime 完成配对。远程命令和交互终端均使用同一个 Runtime 数据目录。

```sh
nvm use
npm ci
npm run dev
```

开发模式会监听主进程和 preload 的改动。主进程重启或页面重载会结束当前终端会话。需要长时间运行命令时，可用 `npm run build && npm start` 打开不监听源码变化的版本。

也可指定 Runtime 可执行文件。

```sh
AIDESK_RUNTIME_BIN=/absolute/path/to/aidesk-runtime npm run dev
```

若 Electron 下载超时，可在安装时使用 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm ci`。

## 使用

点击侧栏远程设备名称旁的远程桌面图标，可在独立窗口控制该设备。离线时图标置灰，本机不显示。再次点击会切换到已有窗口。退出账号、解除绑定或退出 AIDesk 时会关闭对应查看器。查看器使用 `--managed` 模式，Electron 主进程异常退出时也会通过标准输入管道关闭。请同步更新控制端 Runtime 及其 remote-control 子模块，旧版查看器可能阻塞在连接阶段。两端 Runtime 均需支持桌面功能，可在 AIDeskRuntime 目录执行 `cargo build --locked -p aidesk-runtime --features desktop`。Linux 控制端切换到已有窗口需要 wmctrl 支持。

1. 左侧按「设备 → 任务」展示。本地机器始终可用；左下角可注册、登录和管理账号，其他设备来自 Runtime 账号目录，每 15 秒刷新，也可以手动刷新。设备行悬停出现「＋」，用于创建该设备下的任务。创建任务时选择所属设备上的项目文件夹，名称默认取目录名，也可以自行修改。本地使用系统选择器并允许新建文件夹；远程使用应用内目录选择器，支持主目录、上级目录、盘符/根目录、路径跳转和新建文件夹。任务支持重命名、搜索和删除。
2. 点击设备查看其任务概览，点击任务进入独立工作区。任务中的「打开终端」或标签栏下拉菜单中的「新建终端」会在所属设备上启动终端。本地终端从项目目录启动，创建任务和启动终端时都会检查目录是否存在、是否为文件夹及是否可访问；目录失效时显示错误，不回退到默认目录。旧任务没有目录时继续使用本机主目录。远程目录通过 aidesk-runtime exec 读取和校验；远程终端连接后自动执行切换目录命令，收到成功回执后才允许输入，失败或超时会结束该连接并显示错误。旧版无目录的远程任务仍使用设备默认目录。本机项目可新建 Codex 对话；远程 Agent 暂未接入。旧版项目/工作区分组会自动迁移为任务。
3. 每个任务拥有独立的 Tab 和 Dockview 布局。拖动 Tab 可以排序、上下左右分屏或合并到其他分组；拖动分隔线调整比例。切换任务或设备不会关闭后台终端，返回后保留输出、激活标签和分屏。macOS 使用 Cmd+T 新建终端、Cmd+W 关闭当前终端；其他平台使用 Ctrl+Shift+T/W。
4. 关闭 Tab 会结束对应终端，任务仍保留。删除任务前会提示是否结束其运行中终端，不删除设备上的项目文件。终端退出后可通过标签栏新建连接。设备离线或目录刷新失败时，暂停建立新连接。
5. 任务内点击「新建 Codex 对话」，或在标签栏箭头菜单中选择该入口。需要本机已安装并登录 Codex CLI（可先在终端执行 `codex login`）。默认从 PATH、Homebrew 或 `/usr/local/bin` 查找，可通过 `AIDESK_CODEX_BIN` 指定可执行文件。对话沿用本机登录和模型配置，输入框底部可搜索并选择 Codex 实际返回的模型及其支持的推理强度，下一条消息生效并随会话保存。支持 Markdown、流式消息、多轮对话、停止、命令/文件修改记录，以及 Codex 发起的执行确认和提问。
6. Codex 会话资料保存在项目的 `.aidesk/codex/sessions/<sessionId>/` 下：`session.json` 保存标题、Codex threadId、模型和状态，`messages.jsonl` 追加可见消息与工具记录。不写入登录凭据和私有推理事件；Codex 原生线程状态继续由 CLI 管理。历史按钮可主动打开已保存的会话并续聊。关闭对话 Tab 会停止该会话，保留记录；切换任务不会中断对话。退出应用时会清理本地 Agent 进程并等待记录写入。可以自行将 `.aidesk/` 加入项目的 Git 忽略规则。
7. 项目由目录所在设备的 Runtime 管理。AIDesk 在启动、设备上线、展开设备或手动刷新时读取项目。首次同步按路径导入旧任务，目录不可用时保留原记录。localStorage 保留按账号隔离的远程缓存、当前选择和界面偏好。关闭应用不恢复 Tab。移除项目仅隐藏记录，重新打开目录可恢复项目。
8. 需要支持 `project.list` 的 Runtime Host。远程管理还需目标 Host 启动时指定 `--allow-projects <控制端 endpoint_id>`，授权涵盖该 Host 全部项目及会话摘要，重启后失效。当前 Codex 对话仍使用本机历史，不创建 Runtime 空会话。

9. 右侧「项目文件」展示当前任务目录的文件树，本机与远程项目使用统一接口。按需展开文件夹，可刷新、折叠、显示隐藏文件、拖动边界调整宽度或收起面板；顶部右侧按钮可重新打开。面板宽度与显示设置会保留。切换任务会切换项目根目录，窗口重新获得焦点或本机 Codex 执行结束时会刷新已展开的目录。
10. 点击文本文件会在中间打开只读预览 Tab，重复点击复用同一个 Tab；文件预览与终端、对话可混合分屏。单个文件最多预览前 256 KB / 10000 行，二进制或非 UTF-8 文本仅显示说明。每层目录最多展示 1000 项。符号链接仅展示、不展开，不自动读取项目根目录之外的内容。文件 Tab 同样不跨启动恢复。

## 结构与验证

- packages/runtime-sdk 封装 Runtime 的账号 IPC、远程命令、文件操作和交互终端。主进程按 endpointId 查找当前账号的在线设备，使用十位设备码调用 Runtime。退出账号或解绑后关闭相关终端并取消进行中的文件请求。
- src/main/ipc 管理终端生命周期与本地系统目录选择器；src/preload 仅暴露 src/shared/api.ts 定义的设备、目录和终端接口。chooseDirectory、listDirectory、createDirectory、inspectDirectory 和 open 均使用携带 machineId 的请求对象；open 另包含 sessionId、cwd、size 和可选 shell。
- src/main/device-backend.ts 通过 DeviceBackend 统一目录检查与终端启动。本地适配器使用文件系统和 node-pty；远程适配器使用 aidesk-runtime exec --stdin --json 执行固定目录脚本，支持 Windows PowerShell 和 macOS/Linux 的 POSIX Shell。远程路径由目标设备处理；Windows 路径以编码数据传入，POSIX 路径使用字面量转义。单次最多展示 1000 个子目录，超出时可以输入完整路径跳转。远程交互终端使用现有 shell 通道，连接后自动切换目录并验证回执。
- src/shared/project-files.ts 定义项目目录树、文件读取及新建文件/文件夹接口；本地通过文件系统、远程通过 exec --stdin 的固定脚本实现，按项目根目录校验访问范围。
- src/shared/agent.ts 定义与传输方式无关的 AgentBackend/AgentApi，以及统一的会话、可见消息和交互请求类型。src/main/agent 实现本机 Codex app-server stdio 客户端与项目会话存储，src/main/ipc/agent.ts 按设备路由调用；后续远程 daemon 可以实现同一契约。当前远程请求会明确返回尚未支持，不会在本机代执行。
- src/renderer/src 通过 Zustand 维护设备、任务和类型化标签；每个任务独立挂载 Dockview，每个终端单独挂载 xterm.js 和 FitAddon。
- npm test 运行设备解析、服务生命周期、真实 POSIX 目录脚本、终端切换目录回执，以及 Codex 会话、多轮消息、停止、执行确认、历史续聊和存储边界测试。npm run build 进行类型检查和构建，npm start 预览构建结果。
- 构建后运行 npm run smoke，通过独立测试目录和模拟 CLI 验证本地目录选择（模拟系统选择结果、验证真实 IPC 与文件系统）、远程目录浏览/创建（模拟 CLI）、自动命名、取消选择、目录失效、真实本地终端工作目录、远程终端切换目录回执、任务创建/重命名/删除、同设备任务隔离、后台 PTY、真实拖动分屏、重载清空标签、IPC、输入、尺寸、标题栏拖动与退出。测试会在临时项目目录启动本机 Shell，执行 echo、pwd 等命令，模拟远端仅回显输入。TEST_REAL=1 npm run smoke 检查当前 Runtime 账号下的远程设备。
- `npm run smoke:files` 验证本机与模拟远端的目录树、懒加载、文本/二进制预览、文件标签复用、隐藏文件、刷新、任务隔离、面板缩放与收起设置，以及本机/远程右键新建文件和文件夹、同名保护。
- `npm run smoke:agent` 使用模拟 Codex CLI 验证完整 Electron 对话界面：流式输出、多轮、停止、确认/提问、模型与推理强度传参、分屏标签菜单定位、终端与聊天混合分屏、项目历史续聊及重载不恢复 Tab，不消耗模型额度。
- `npm run smoke:account` 使用独立模拟 Host 验证注册登录、设备管理、断网缓存和账号切换。

## 复用来源

Orca 版本 159c329dac0，保留 [MIT 声明](docs/Orca-LICENSE)。沿用原目录中的 TabCloseGlyph、tab-strip-scroll-metrics、use-scrolled-under、terminal-xterm-overrides.css、scrollbar-sleek.css 和 shared/terminal-themes 下的 defaults、types。main.css 摘取侧栏与标签尺寸变量、符号字体声明。符号字体的 OFL 声明与字体同目录。侧栏、标签菜单和终端生命周期按 AIDesk 的设备模型重新实现。

窗口使用与 Orca 一致的 Electron 45.6.1，复用 window-title-bar-overlay.ts、title-bar-overlay-colors.ts 和标题栏 CSS，提取 macOS 的 fullWindowChromeOptions 配置。macOS 下由 preload 捕获标题栏拖动，主进程按屏幕坐标移动窗口。npm run smoke 会验证真实 BrowserWindow 坐标发生变化。

项目树支持右键目录、文件和空白区域新建文件/文件夹；右键文件时在其所属目录中创建。创建后自动刷新目录，新文件在中间打开只读预览。同名条目不会被覆盖。本机与远程共用 `createProjectEntry` 契约，远程通过 aidesk-runtime exec 执行。
