# AIDesk Runtime 命令示例

Host、账号设备、项目、AI 和远控命令的执行路径见[总体架构与命令调用链](runtime-command-architecture.md)。
以下命令从仓库根目录执行。

远程桌面开发与排障见 [Viewer 连接流程与调试指南](viewer.md)，可从不同入口的流程图跳到对应源码。

后台 Host 日志目录、级别配置和跨端排查步骤见[结构化日志与调用追踪](logging.md)。

供 AIDesk 使用的账号和设备本地接口见 [Runtime IPC 协议](../protocols/aidesk-runtime/ipc/README.md)。
`host` 提供版本化 JSON API，兼容已有远控 IPC。

账号和设备 CLI、远控命令的设备码查询均通过本地 Host API 执行。
请先在一个终端运行 `adrt host`，再在另一个终端登录、管理设备或执行远控。
这些业务命令使用同一数据目录下 Host 的账号服务器、代理设置和凭据。
默认将登录令牌明文保存在数据目录内，详见[会话存储](#session-storage)。
`--server`、`--no-proxy` 只配置新启动的 Host，不覆盖已经运行的 Host。
大厅只连接已运行的 Host。当前需要手动启动 Host，没有自动启动或系统服务。
Host 未运行时明确报错，不自动启动临时账号服务或生成身份。
`identity` 仍可独立离线初始化身份。启用 `desktop` 后，CLI 的 `view <设备码>` 在当前进程打开 `viewer_node`，AIDesk Desktop 通过 SDK 启动托管子进程。Host 只提供身份和线路服务。

桌面宿主通过 `aidesk-rc::desktop_bridge::DesktopHost` 接入分屏窗口和终端按钮。
rc 不再硬编码 Runtime 的内部启动命令，具体职责和验收范围见[桌面会话桥接](session-bridge.md)。

## 编译与 adrt 别名

```bash
cargo build -p aidesk-runtime --locked
```

生成的可执行文件为 `target/debug/aidesk-runtime`，可直接运行，无需每次使用 cargo run。

下面的别名将 `adrt` 指向该二进制，并固定使用当前阿里云服务和直连方式：

```bash
alias adrt="$PWD/target/debug/aidesk-runtime --server https://47.122.109.66 --no-proxy"
adrt --help
```

`adrt` 是 shell 别名，二进制名称仍是 aidesk-runtime。别名只在当前终端生效。
如果希望新终端也能使用，可将下面这行加入 `~/.zshrc`，再执行 `source ~/.zshrc`：

```bash
alias adrt='"$HOME/Home/Repos/AIDesk/target/debug/aidesk-runtime" --server https://47.122.109.66 --no-proxy'
```

仓库位置变化时需相应修改路径。需要 release 版本时执行
`cargo build -p aidesk-runtime --release --locked`，并将别名中的 `target/debug` 改为 `target/release`。

## 本机身份与数据目录

Runtime 启动时由 DeviceService 自动准备本机身份：首次生成并持久化设备私钥，后续复用同一份。
不需要输入 `device.key`，注册和心跳也不再接受 `--key` 参数。
密钥初始化不需要网络或登录，可以先查看：

```bash
adrt identity
```

输出本机 `endpoint_id` 和 `key_path`，不会输出私钥内容。
默认文件位置为当前用户主目录下的 `~/.aidesk/aidesk/device.key`（Windows 为 `%USERPROFILE%\.aidesk\aidesk\device.key`）。
该位置已有密钥时直接复用，不自动用旧目录中的密钥覆盖。

CLI 和脚本按显式目录、`AIDESK_DATA_DIR`、默认目录的顺序选择。支持以 `~/` 开头的目录。修改 `~/.zshrc` 后需重新加载配置或打开新终端。旧身份仍在 `~/.aidesk` 时，可显式指定旧目录继续使用。

```bash
adrt --data-dir /absolute/path/aidesk-data identity
```

同一数据目录始终代表同一设备身份，不随账号、服务地址、退出登录或解绑而变化。
更换目录会生成新的身份。新建目录和密钥在 Unix 上分别使用 0700、0600 权限；
并发启动也只会保存一份完整密钥。已有文件损坏或不可读时直接报错，不会自动替换。
若旧版本曾通过 `--key` 使用外部密钥，可将 `--data-dir` 指向原 `device.key` 所在目录以沿用身份（文件名需为 device.key）；
程序不会自动搜索、导入或修改其他 rc 实例的密钥。

单独初始化身份不会访问服务器。Host 启动时凭本机密钥向服务器注册设备，无需登录。未取得有效的 10 位设备码时启动失败。主动登录时自动尝试绑定本机。

## 启动配置与诊断

| 命令 | 读取内容 | Host 未运行时 |
| --- | --- | --- |
| `config show` | 通过已认证的本机 IPC 查询当前 Host 在启动时保存的配置快照 | 报错并提示使用 `config preview`，不会自动启动 Host 或返回预览 |
| `config preview` | 按当前终端的环境、参数和本地设置解析下一次启动配置 | 正常工作，不创建目录、身份或日志，不连接 Host、中继或账号服务 |

```sh
./target/debug/aidesk-runtime config show
./target/debug/aidesk-runtime config show --data-dir ~/test-profile
./target/debug/aidesk-runtime config preview
./target/debug/aidesk-runtime config preview --server https://accounts.example.com --no-proxy
./target/debug/aidesk-runtime config preview --relay "https://relay.example.com:7843/"
```

Windows PowerShell 示例

```powershell
.\target\debug\aidesk-runtime.exe config show
.\target\debug\aidesk-runtime.exe config preview --session-store keyring
```

`show` 通过 `--data-dir`、`AIDESK_DATA_DIR` 或默认目录定位本机 Host，仅接受目录选择，不用查询进程的环境覆盖 Host。启动参数试算请用 `preview`。开发脚本和 SDK 可能把环境变量转为命令行参数，Host 会按收到的参数标记来源。

两个命令都在 `host.data_dir.value` 显示真实绝对路径。分享诊断输出前请检查路径中是否包含用户名。持久化日志及启动终端摘要使用 `host.data_dir_id`。设备授权、账号状态和实际中继连接仍会动态变化，`show` 保留启动时的值，当前网络路径请查 `relay.home_changed`。

每个字段分别按 `cli`（命令行）、`env`（环境变量）、`local`（已有本地偏好）、`builtin`（内置默认）依次取值。每项通过 `value` 表示生效值，通过 `from` 标记来源。未提供某种来源的配置项直接跳过该层。

配置分为 `host`、`server`、`network`、`logging`、`agent` 和 `security` 六组。除数据目录外，`config show` 与同一进程的 `config.loaded` 使用相同字段。以下为新设备的部分预览。

```json
{
  "network": {
    "relay_urls": {
      "value": ["https://47.122.109.66:7843/?rc-cert=438cuf4ppB1EkzSvQ2S6NgL4ietKacHa1o8LWMRqzAdW"],
      "from": "builtin"
    },
    "public_fallback": { "value": true, "from": "builtin" }
  }
}
```

`network.relay_urls.value` 始终为数组，按配置顺序列出各组中的地址。即使只有一个中继也无需拆分字符串。若本机已保存相同地址，来源为 `local`。启动终端按组逐行显示，方括号标记来源。配置预览、结构化日志和终端摘要保留完整、格式有效的公开证书指纹 `rc-cert`，省略账号密码、路径、片段和其他查询参数。该指纹只用于证书校验。

| 配置 | 输入和默认行为 |
| --- | --- |
| 数据目录 | `--data-dir`、`AIDESK_DATA_DIR`、`~/.aidesk/aidesk`。命令显示 `host.data_dir.value`，日志通过 `host.data_dir_id.value` 对照 Desktop |
| 账号服务 | `--server`、`AIDESK_SERVER_URL`、`https://47.122.109.66`。HTTP 超时 15 秒，`--no-proxy` 禁用环境代理 |
| 网络 | `--relay`、`AIDESK_RELAY_URL`、已有中继、内置中继。公共回退及首选策略见下文。Host 关闭局域网发现 |
| 日志 | `RUST_LOG` 默认 `info`。出口由 `AIDESK_LOG_STDERR` 控制，默认 `0`，开发脚本设为 `1`。轮转上限 25 MiB，保留 7 天、最多 7 个归档 |
| 会话存储和授权 | `--session-store` 默认 `file`，可选 `keyring`。目标 Host 按[当前授权规则](permission-service.md)校验同账号成员。 |
| Agent | 启动时记录 `AIDESK_CODEX_BIN`、`AIDESK_CLAUDE_BIN`、`AIDESK_REMOTE_CODEX_BIN`、`AIDESK_REMOTE_CLAUDE_BIN` 及 PATH 搜索目录。未指定本地程序时显示 `auto`，远程启动器未配置时显示 `unset` |
| 账号访问 | `AIDESK_ALLOW_ACCOUNT_CODEX` 和 `AIDESK_ALLOW_ACCOUNT_CLAUDE` 均默认 `1`。设为 `0` 可分别禁止同账号设备使用目标机对应的本地登录身份 |

[配置加载模块](../../aidesk-runtime/src/config/mod.rs) 在启动时解析并校验输入，将配置按职责交给各服务。布尔环境开关使用 `0` 或 `1`。启动参数、环境变量和已读取的文件内容不会在业务请求中重新加载。输入无效时，先检查启动终端的错误输出。配置解析失败时还没有初始化文件日志。

修改启动配置需重启对应进程。实际网络路径、设备授权、登录状态和可执行文件是否可用仍会变化。通过原生大厅主动修改的中继及其他偏好保留原有动态更新行为。排查中继切换时以 `relay.home_changed` 和 `relay.guest_sync` 为准。

## 前台通信节点

```bash
adrt host
# 使用独立的数据目录
adrt --data-dir /absolute/path/aidesk-data host
```

`host` 不需要登录或账号服务器在线，复用 DeviceService 准备的 `device.key`。
启动成功后输出 `AIDesk host ready` 和本机 endpoint ID，与 `adrt identity` 一致。
进程在前台持续运行；按 Ctrl-C（Unix 也支持 SIGTERM）停止节点并释放身份锁。
同一身份已有节点运行时，再次启动会报错；停止后可使用原身份重新启动。

节点读取数据目录中的 rc `settings.txt` 配置。本阶段关闭 LAN 发现，
已有 rc 设备和 relay 配置仍按 rc 原有逻辑读取。Runtime 无需登录即自动注册本机身份并发送设备心跳，
尚未接入操作系统后台服务。默认构建的 host 为 headless；
被控端需要执行桌面操作时，使用下面的 `desktop` 构建。

### Host 中继配置

`aidesk-runtime host` 按以下顺序选择自建中继，启动后改变环境变量需要重启 Host。

1. `host --relay "<HTTPS URL>"` 指定本次启动的中继。
2. 环境变量 `AIDESK_RELAY_URL`，适用于 CLI、Desktop 和 SDK 拉起的新 Host。
3. 当前数据目录 `settings.txt` 中已有的自建中继组及首选策略。
4. 内置地址 `https://47.122.109.66:7843/?rc-cert=438cuf4ppB1EkzSvQ2S6NgL4ietKacHa1o8LWMRqzAdW`。

```powershell
# Windows，在仓库根目录使用桌面版 Runtime
.\target\debug\aidesk-runtime.exe host
# 或仅为这次启动指定另一个有受信任证书的 HTTPS 中继
.\target\debug\aidesk-runtime.exe host --relay "https://relay.example.com:7843/"
```

```bash
AIDESK_RELAY_URL="https://relay.example.com:7843/" npm run dev
```

地址允许携带一个 `rc-cert` 证书指纹。显式地址无效时 Host 报错退出。命令行、环境变量和内置地址均只在本次启动生效。账号服务地址仍由 `--server` 或 `AIDESK_SERVER_URL` 设置。

`settings.txt` 由底层 remote-control 保存，包含设备名称、中继组（`relay=`）、首选策略、公共中继回退、局域网可见性及界面偏好。`relay_primary=1` 优先选择第一组，`0` 允许动态选择。`public_relays=0` 禁止公共回退。设备身份单独保存在 `device.key`，不要跨机器复制。

**首次接入自建中继**　地址和指纹用于定位服务并验证证书。成员权限需要单独取得。启动 Host 后，用相同数据目录运行桌面版 `adrt lobby`，在「设置 → 自建中转」粘贴管理员提供的中转码。显式加入后会持久化中继配置。没有成员权限的设备只能按中继的访客规则与授权成员通信。两台新设备仅配置相同地址，无法保证互相转发。

查看 `logs/runtime.log` 中的 `relay.configured`、`relay.home_changed` 和 `relay.guest_sync`。即使已选中目标 Home Relay，`reason=not_owner` 仍表示本机没有成员权限。临时指定或内置的中继同步失败且允许公共回退时，节点会加入公共候选以帮助发现和直连。公共中继不承载远程桌面视频。详见[日志说明](logging.md)。

## 按数据目录启动和停止 Host 与大厅

先在仓库根目录执行 `cargo build -p aidesk-runtime --features desktop --locked`。脚本使用 `target/debug` 下的桌面版本。启动时先用 `host-info` 验证本地 IPC，已有 Host 则直接复用，否则先启动 Host，等它就绪后再启动大厅。检查已有 Host 可离线完成，新启动 Host 需要连接设备注册服务。

两个脚本都使用 `runtime [目录] [start|stop]`，目录在前，操作在后。省略目录时优先读取 `AIDESK_DATA_DIR`，未设置时使用 `~/.aidesk/aidesk`，省略操作时执行 `start`。单独传入 `stop` 会停止默认目录的 Host 与大厅。

macOS 和 Linux 使用 [Bash 脚本](../../aidesk-runtime/scripts/runtime.sh)。

```bash
./aidesk-runtime/scripts/runtime.sh
./aidesk-runtime/scripts/runtime.sh stop
./aidesk-runtime/scripts/runtime.sh "$HOME/.aidesk-test" start
./aidesk-runtime/scripts/runtime.sh "$HOME/.aidesk-test" stop
```

Windows 使用 [PowerShell 脚本](../../aidesk-runtime/scripts/runtime.ps1)。

```powershell
.\aidesk-runtime\scripts\runtime.ps1
.\aidesk-runtime\scripts\runtime.ps1 stop
.\aidesk-runtime\scripts\runtime.ps1 "$HOME\.aidesk-test" start
.\aidesk-runtime\scripts\runtime.ps1 "$HOME\.aidesk-test" stop
```

脚本沿用仓库 `adrt` 的直连配置，默认账号服务为 `https://47.122.109.66`。启动新 Host 前可用环境变量 `AIDESK_SERVER_URL` 指定其他地址。已运行的 Host 保持原配置。

停止脚本会先请求退出由新版脚本启动的同目录大厅，再通过已认证的本机 IPC 停止该目录的 Host，包括启动时复用的 Host。停止会断开相关会话，保留密钥和配置。若大厅由旧脚本或其他命令启动，请从托盘退出。仅关闭大厅不会停止 Host。

也可以单独管理 Host，无需运行大厅或登录账号。

```bash
adrt --data-dir "$HOME/.aidesk-test" host-info
# 查询本机节点、账号、设备码与心跳的内存快照
adrt --data-dir "$HOME/.aidesk-test" status
adrt --data-dir "$HOME/.aidesk-test" host-stop
```

`host-stop` 等待 IPC 清理和节点锁释放，已停止时可重复执行。脚本不安装系统服务，也不配置开机自启。

### Desktop 开发托管

`npm run dev` 与 `npm run dev:isolated` 由[开发脚本](../../aidesk-desktop/scripts/dev.mjs)启动 `host --managed`。这是内部启动约定。托管模式保留 stdout 发送单行 `@host-ready`，RC 诊断转到 stderr。stdin 仅用于检测父进程存活，管道 EOF 会触发正常关闭。就绪通知或管道读取失败时，Host 清理资源并以错误退出。Host 进程最多等待异步清理 25 秒，超时可能中断在途操作。脚本退出时优先通过已认证的 `runtime.stop` 请求停止，等待进程结束，超时 30 秒才强制结束本次子进程。普通 `host`、SDK 自动启动和大厅的生命周期不变。详见[开发命令](../aidesk-desktop/README.md#启动)。

## 原生大厅

```bash
cargo build -p aidesk-runtime --features desktop --locked
# 终端一，保持运行
adrt host
# 终端二，使用同一数据目录
adrt lobby
```

大厅使用 DeviceService 的持久化身份、rc 本地连接状态、连接码和中继配置。
账号设备目录通过 Runtime IPC 的 `device.directory` 统一入口，调用宿主的
`DeviceService.list_devices()`，在同一请求内返回账号资料和设备列表。
大厅使用 host 配置的账号服务器，复用该 Host 的登录会话。每 15 秒自动刷新，也可在设备页手动刷新。
未登录、会话失效或网络异常时会显示提示，本地节点及本地 rc 设备列表仍可使用。
交互终端可直接运行 `adrt login` 并按提示输入用户名和密码，也可用 `adrt login --username alice`。登录或退出后，下次刷新会重新读取共享会话。

云端设备按 `endpoint_id` 与本地设备合并去重：本机在左侧显示账号名称和设备码，账号栏明确显示“本机设备号”，
其他账号设备即使离线也会显示设备卡片，卡片保留 10 位设备码和账号在线状态。
设备心跳与远控连接状态分别显示；设备在线不代表已经取得连接路由或控制授权。
开发期同账号设备自动互信。两端启动普通 `adrt host`，登录并绑定到同一账号即可。目标 Host 按连接认证的 endpoint_id 校验双方是否都在账号设备目录中且账号在线。详见[账号与设备状态](account-presence.md)。通过校验后，桌面、终端、命令、文件、远程管理、全部项目和 AI 会话（含正文、执行、取消）均免确认。系统权限、锁屏策略和会话占用检查继续生效。
账号互信只保存在内存中。登录、绑定和解绑后触发刷新，平时每 30 秒刷新，也可在目标机执行 `adrt devices` 立即刷新。目标端退出登录、换号或确认撤权时结束相关会话。核验失败仅暂停新操作，保留已有会话。详见[账号与在线状态](account-presence.md)。已保存的 rc 自动接受记录不能继续授权。控制端退出登录不等于解绑，移除丢失或不再信任的设备应从账号解绑。
账号设备卡片提供复制设备码，尚未接入云端重命名、分组和解绑；本机设置页修改的仍是本地 rc 名称。
遇到退出登录、会话撤销或刷新失败时会清除云端显示缓存，避免继续显示旧账号设备。

大厅未登录时也会在提示栏显示本机设备号；服务器暂不可达时显示获取状态并自动重试。
当前大厅不提供账号登录表单；如需绑定和管理账号设备，可在宿主启动后通过 CLI 登录。
设备心跳由拥有节点的 Runtime 自动管理，附着已有 host 的大厅不会重复启动心跳。

如果指定 `--data-dir`，两个终端使用相同的目录。大厅校验本机身份、IPC 凭据和协议版本，
不会创建或停止节点。Host 未运行时，大厅会提示先运行 `adrt host`。Host 重启后请重新打开大厅。
重复运行 `adrt lobby` 会唤醒已有窗口。关闭窗口隐藏到托盘，退出大厅后 Host 继续运行。
不同目录的大厅互相独立，不共用设备身份。

AIDesk 大厅不启动查看器。需要远程桌面时请使用 AIDesk Desktop 或 `adrt view <设备码>`。
终端使用 `__rc-shell`。数据目录可以包含空格，启动子进程不依赖 `adrt` shell 别名。
两端仍需有效路由。Host 根据账号设备目录授权，无需打开大厅。

首期保留设备、连接码、会话、本机名称、主题、语言、快捷键、文件传输和中继配置。
LAN 发现保持关闭；插件、驱动、系统服务、自启动、rc 更新及 rc 专用网络修复入口暂不接入。
平台权限和远程桌面要求与下文的 `view` 相同，接收桌面操作的节点需启用 `desktop`。

<a id="rust-remote"></a>
## 项目和 AI 会话

启动 Host 后即可在大厅展开“项目与 AI 会话”，或用以下命令管理项目。目录须已存在，不要求 Git。项目和会话 ID 均取自上一条命令返回的 JSON。

```powershell
adrt project open "E:\work\demo"
adrt project list
adrt project rename <项目ID> "演示"
adrt project session create <项目ID> --title "检查启动流程"
adrt project session list <项目ID>
adrt project session get <项目ID> <会话ID>
adrt project session rename <项目ID> <会话ID> "启动流程"
adrt project session remove <项目ID> <会话ID>
adrt project remove <项目ID>
```

移除项目只隐藏索引。重新打开目录会恢复项目及未移除的会话。创建会话不会调用模型，首次发送消息时选择提供方。

Host 在 `<data-dir>/projects.db` 中用 SQLite 保存项目和会话元数据。新会话的正文文件位于 `<项目目录>/.ai/sessions/<session_id>.jsonl`，初始为空。移除会话会隐藏索引，保留正文。远程项目的数据库和正文都在目标设备上。备份时需要同时保留数据库和各项目的 `.ai` 目录，分享项目时请留意其中的对话内容。

升级后首次调用项目接口会自动导入旧版 `projects.json`。导入成功后保留旧文件作为备份，后续只读写 SQLite 索引。旧版没有保存聊天正文，迁移时不会向旧项目目录批量写入空文件。

远程项目与会话摘要覆盖目标 Host 下全部项目。两端须绑定同一账号，目标 Host 须已登录并完成设备目录刷新。控制端通过设备码选择目标。

```bash
adrt project --device 0123456789 open /srv/demo
adrt project --device 0123456789 list
adrt project --device 0123456789 session list <项目ID>
```

Rust 使用 `client.projects(None)` 或 `client.projects(Some("0123456789"))`。恢复已保存的远程选择时可追加 `.expect_endpoint(&endpoint_id)` 校验目标。详见 [ProjectService](project-service.md) 和 [IPC](../protocols/aidesk-runtime/ipc/README.md)。

## AI 对话

在项目所在设备安装 Codex 或 Claude Code，并以运行 Host 的用户完成该 CLI 的登录。启动 Host 后可从大厅的“项目与 AI 会话”打开会话，选择提供方，发送消息或停止生成。发出请求可能产生提供方费用。

```powershell
adrt ai providers
adrt ai models --provider codex
adrt ai models --provider claude_code --refresh
$p = adrt project open "E:\work\demo" | ConvertFrom-Json
$s = adrt project session create $p.id --title "项目结构" | ConvertFrom-Json
# 从模型列表中选择支持 high 的模型。也可跳过配置，沿用提供方默认值。
$list = adrt ai models --provider codex | ConvertFrom-Json
$m = $list.models | Where-Object { $_.reasoning_efforts -contains 'high' } | Select-Object -First 1
if ($m) { adrt ai configure $p.id $s.id --model $m.id --reasoning-effort high }
$turn = adrt ai send $p.id $s.id --provider codex "从哪里启动？" | ConvertFrom-Json
# 单轮覆盖可在 send 后加 --reasoning-effort low（需模型支持）
# 清除默认值可用 adrt ai configure $p.id $s.id --clear-model --clear-reasoning-effort
adrt ai status $p.id $s.id
adrt ai history $p.id $s.id --limit 10
adrt ai cancel $p.id $s.id $turn.turn_id
```

Claude Code 首次发送使用 `--provider claude_code`。续聊省略 `--provider`。切换提供方请新建会话。发送支持 `--model` 和 `--turn-id <UUID>`，也可省略末尾文本并通过标准输入传入。要避免消息进入命令历史，优先使用标准输入。

`send` 返回受理结果。用 `status` 查看进度，用 `history` 回看，向前翻页时将 `page.before_cursor` 传给 `--before`。连接失败时先查询状态，重试相同请求须复用原轮次 ID。每台 Host 同时最多执行四轮，每个会话最多一轮。关闭窗口不会中止任务。

Host 从绝对 PATH 目录查找本机 CLI，也可在启动前设置 `AIDESK_CODEX_BIN` 或 `AIDESK_CLAUDE_BIN` 指向可信可执行文件的绝对路径。Windows 使用原生 exe，支持常见 npm 原生二进制目录。版本探测不触发登录，`auth_state=unknown` 表示未核验登录。只在可信项目内使用，提供方本身可能在用户目录保留上下文。

### 远程访问

同账号已绑定设备可访问全部项目的对话正文、发送和取消操作。恢复已保存的设备可加 `--expected-endpoint-id`。例如 `adrt ai --device 0123456789 status <项目ID> <会话ID>`。

目标 Host 每次校验同账号身份。通过后，远程设备默认可以使用目标机已安装并登录的 Codex 和 Claude Code，消耗目标机账号的额度。仅在信任账号下全部设备时保留默认值。只读问答仍可能读取敏感内容，工具限制不提供系统级隔离。macOS 会在 PATH 之后查找 `~/.local/bin`、`/opt/homebrew/bin` 和 `/usr/local/bin`。

在目标机设置 `AIDESK_ALLOW_ACCOUNT_CODEX=0` 或 `AIDESK_ALLOW_ACCOUNT_CLAUDE=0` 并重启 Host，可分别禁止借用本地身份，不影响本机使用。若未配置对应的隔离启动器，远程发送将返回 `forbidden`。

如需隔离，可配置 `AIDESK_REMOTE_CODEX_BIN` 或 `AIDESK_REMOTE_CLAUDE_BIN`。无论上述开关取值如何，已配置的远程启动器始终优先，路径无效或启动失败时不会回退到本地身份。启动器须兼容官方 CLI 参数和标准输入输出协议，保留连续调用的用户上下文，并限制工作区外读取、写入、命令、hooks 和外部工具。部署方负责提供并验证隔离。

详见 [AIService](ai-service.md) 和 [IPC 协议](../protocols/aidesk-runtime/ipc/README.md)。

## Rust 远控接口

从 `RuntimeClient::connect_to_local_host` 连接本机 Host，再用 `client.remote()` 按设备码操作目标。下表中的方法都需要 `.await`，返回值省略了外层 `anyhow::Result`。

| 任务 | 调用 | 成功返回 |
| --- | --- | --- |
| [查询目标](#remote-start) | `remote.resolve(code)` | `RemoteTarget`，含设备码、名称和 endpoint ID |
| [执行命令](#remote-start) | `remote.exec(code, command, options)` | `ExecResult`，含退出码、输出和超时标记 |
| [交互终端](#remote-shell) | `remote.shell(code)` | `i32` 退出码 |
| [上传](#remote-copy) | `remote.upload(code, local, remote_path, options)` | `CopyResult` |
| [下载](#remote-copy) | `remote.download(code, remote_path, local, options)` | `CopyResult` |
| [枚举窗口](#remote-desktop) | `remote.windows(code, filter, wait_secs)` | `WindowList` |
| [截图](#remote-desktop) | `remote.screenshot(code, options)` | `Screenshot`，含编码后的图片字节 |
| [查询或操作控件](#remote-desktop) | `remote.ui_action(code, action)` | `UiResult::Tree(nodes)` 或 `UiResult::Done` |
| [打开查看器](#remote-viewer) | `remote.open_view(code, options)` | `SessionHandle`，限 `desktop` 构建 |

<a id="remote-start"></a>
### 连接并执行第一条命令

1. 在被控端运行 `adrt host` 并登录同一账号。需要截图、控件操作或远程桌面时，被控端要运行桌面版 Host。
2. 在控制端运行 `adrt host` 并保持运行。在另一个终端用 `adrt login --username <用户名>` 登录，运行 `adrt devices` 找到已绑定的目标设备。两端使用同一账号服务。设备码用十位字符串表示，保留前导零。
3. 在调用项目的 `Cargo.toml` 中加入依赖。以下路径假设调用项目和 `aidesk-runtime` 位于同一父目录。只在使用 Viewer 时需要给调用方启用 `desktop`。

```toml
[dependencies]
aidesk-runtime = { path = "../aidesk-runtime", features = ["desktop"] }
anyhow = "1"
tokio = { version = "1", features = ["macros", "rt-multi-thread", "time"] }
```

将以下内容放入 `src/main.rs`，替换设备码后运行 `cargo run`。如果 Host 用 `--data-dir` 指定了目录，将 `None` 换成 `Some(std::path::Path::new("实际目录"))`。

```rust
use aidesk_runtime::{ExecOptions, RuntimeClient};
use anyhow::{Result, ensure};

#[tokio::main]
async fn main() -> Result<()> {
    let client = RuntimeClient::connect_to_local_host(None).await?;
    let status = client.get_runtime_status().await?;
    ensure!(status.node_running, "本机节点未运行");
    ensure!(status.user.is_some(), "请在控制端登录");

    let code = "0123456789";
    let remote = client.remote();
    let result = remote.exec(code, "hostname", ExecOptions {
        timeout_secs: 10,
        ..Default::default()
    }).await?;
    print!("{}", result.stdout);
    eprint!("{}", result.stderr);
    ensure!(!result.timed_out, "远端命令超时");
    ensure!(result.exit_code == 0, "远端退出码 {}", result.exit_code);
    Ok(())
}
```

只查询目标时用 `let target = remote.resolve(code).await?;`。其他方法会自行解析一次设备码并由对端授权，无需预先调用 `resolve`。命令非零退出和超时仍会返回 `ExecResult`。可用 `result.truncated` 判断输出是否被截断，默认 stdout 和 stderr 各保留最多 1 MiB。

下面各段是独立的辅助函数。将所需函数放在 `main` 外，按示例说明在 `main` 的 `Ok(())` 前调用。

<a id="remote-shell"></a>
### 第 4 步 · 交互终端

在当前终端调用 `interactive(&client, code).await?;`。标准输入和输出都必须连接终端，同一进程同时只能打开一个交互 shell。

```rust
async fn interactive(client: &RuntimeClient, code: &str) -> Result<()> {
    let exit_code = client.remote().shell(code).await?;
    println!("远端 shell 退出码 {exit_code}");
    Ok(())
}
```

输入 `exit` 后返回退出码。断线时返回错误，两种情况都会恢复终端模式。应等待调用结束，丢弃 future 不会终止后台的阻塞调用。

<a id="remote-copy"></a>
### 第 5 步 · 上传与下载

在当前目录准备 `report.txt`。目标是 Windows 时调用 `copy_report(&client, code, r"C:\Temp\report.txt").await?;`，Linux 或 macOS 可用 `copy_report(&client, code, "/tmp/report.txt").await?;`。请选用可写的目标目录，已有同名文件会被覆盖。

```rust
async fn copy_report(client: &RuntimeClient, code: &str, remote_path: &str) -> Result<()> {
    use aidesk_runtime::CopyOptions;

    let remote = client.remote();
    let dir = std::env::current_dir()?;
    let options = CopyOptions {
        excludes: vec!["*.tmp".into()],
        max_bytes: 20 * 1024 * 1024,
        admin: false,
    };
    let up = remote.upload(code, dir.join("report.txt"), remote_path, options.clone()).await?;
    println!("上传 {} 个文件，{} 字节，耗时 {} ms", up.files, up.bytes, up.duration_ms);

    let down = remote.download(code, remote_path, dir.join("returned.txt"), options).await?;
    println!("下载 {} 个文件，{} 字节，耗时 {} ms", down.files, down.bytes, down.duration_ms);
    Ok(())
}
```

两个方向都是源路径在前、目标路径在后。两端均需绝对路径，Rust 的远端路径不加 CLI 的 `设备码:` 前缀。目录递归复制，`max_bytes` 限制本次传输总字节数，0 表示不限。超限、源文件缺失或权限不足会返回错误，已写入的文件可能保留。

<a id="remote-desktop"></a>
### 第 6 步 · 枚举窗口、截图和操作控件

调用 `inspect_window(&client, code, "记事本").await?;`，把筛选词替换成目标窗口标题或应用名的一部分。示例只在匹配到一个窗口时继续，避免选错窗口。`windows(code, None, 0.0)` 会立即列出所有可见窗口和显示器。

```rust
async fn inspect_window(client: &RuntimeClient, code: &str, filter: &str) -> Result<()> {
    use aidesk_runtime::{ScreenshotOptions, UiAction, UiResult};

    let remote = client.remote();
    let list = remote.windows(code, Some(filter), 2.0).await?;
    for window in &list.windows {
        println!("{} {}", window.hwnd, window.title);
    }
    ensure!(list.windows.len() == 1, "请调整筛选词，确保只匹配一个窗口");
    let hwnd = Some(list.windows[0].hwnd);
    let shot = remote.screenshot(code, ScreenshotOptions {
        hwnd,
        format: Some("png".into()),
        ..Default::default()
    }).await?;
    let path = format!("window.{}", shot.format);
    std::fs::write(&path, &shot.bytes)?;
    println!("已保存 {path}，{} × {}", shot.width, shot.height);

    if let UiResult::Tree(nodes) = remote.ui_action(code, UiAction::tree(hwnd)).await? {
        for node in nodes {
            println!("{} {} {}", node.control_type, node.name, node.auto_id);
        }
    }
    Ok(())
}
```

截图也可指定 `monitor: Some(0)` 或 `region: Some([x, y, width, height])`，默认最大宽度为 1280，格式为 JPG，质量为 82。`UiAction::tree` 默认最多遍历 6 层、120 个节点。

确认上一步返回的窗口句柄和控件 `auto_id` 后，可调用 `invoke_control(&client, code, hwnd, "实际控件 ID").await?;`。这里的 `hwnd` 是 `u64`。窗口重开后应重新枚举。

```rust
async fn invoke_control(client: &RuntimeClient, code: &str, hwnd: u64, id: &str) -> Result<()> {
    use aidesk_runtime::{UiAction, UiResult};

    ensure!(!id.is_empty(), "请选择有 auto_id 的控件");
    let action = UiAction::Invoke {
        hwnd,
        auto_id: id.into(),
        name: String::new(),
        control_type: String::new(),
    };
    let result = client.remote().ui_action(code, action).await?;
    ensure!(matches!(result, UiResult::Done), "未收到操作完成响应");
    Ok(())
}
```

其他动作包括 `SetValue`、`Click`、`Type`、`Key`、`Scroll` 和 `Focus`，具体字段见 [UiAction](../../aidesk-runtime/src/remote_service/gui.rs)。如果连接在操作后中断，对端可能已经执行，先查询界面状态再决定是否重试。

<a id="remote-viewer"></a>
### 第 7 步 · 打开、观察和关闭 Viewer

先在仓库根目录运行 `cargo build -p aidesk-runtime --features desktop --locked`。调用 `preview(&client, code).await?;` 会打开只读窗口，15 秒后请求关闭。默认从调用程序所在目录查找 `aidesk-runtime`（Windows 为 `aidesk-runtime.exe`）。如果两者位于不同目录，在 `ViewOptions` 中设置 `executable: Some(桌面版可执行文件的绝对路径.into())`。

```rust
async fn preview(client: &RuntimeClient, code: &str) -> Result<()> {
    use aidesk_runtime::{SessionPhase, ViewOptions};
    use tokio::time::{Duration, sleep};

    let mut handle = client.remote().open_view(code, ViewOptions {
        view_only: true,
        ..Default::default()
    }).await?;
    let timer = sleep(Duration::from_secs(15));
    tokio::pin!(timer);
    let mut closing = false;
    loop {
        tokio::select! {
            _ = &mut timer, if !closing => {
                handle.close();
                closing = true;
            }
            event = handle.next_event() => {
                let event = event.ok_or_else(|| anyhow::anyhow!("未收到 Viewer 终态"))?;
                println!("会话 {} 目标 {} {:?}", event.local_id, event.target, event.phase);
                match event.phase {
                    SessionPhase::Closed | SessionPhase::Cancelled => return Ok(()),
                    SessionPhase::Failed => anyhow::bail!("Viewer 启动或连接失败"),
                    _ => {}
                }
            }
        }
    }
}
```

`open_view` 返回句柄表示本地已受理，收到 `Connected` 才表示已连接。`Waiting` 表示等待授权，`Paused` 表示暂停。`close()` 可以重复调用，收到终态后才完成回收。每个调用进程对同一目标只允许一个受管窗口。只需监听时，可用 `handle.on_session_event(|event| println!("{:?}", event.phase)).await;` 代替事件循环。

更多参数和验收项见 [Runtime 设计文档](runtime-design.md#remote)。

## 远程执行和交互终端

两端启动 Host 并登录同一账号后即可执行命令。

```bash
# 被控端（同账号）
adrt host

# 控制端终端一：保持本地节点运行
adrt host

# 控制端终端二：替换为当前账号下目标设备的 10 位 device_code
adrt exec 0123456789 --shell sh 'printf "hello\\n"; exit 7'
adrt exec 0123456789 --json --timeout 10 'uname -a'
adrt exec 0123456789 --stdin < script.sh
adrt exec 0123456789 --file script.sh
adrt shell 0123456789
```

`exec` 和 `shell` 会查询当前账号的设备码，转换为 endpoint ID，然后通过本地 Node
建立连接。目标 Host 按已认证的设备身份验证同账号成员。旧配对记录可用于连接，不能授予操作权限。

两端还需要可用的直连地址或 relay 路径；设备资料和设备心跳不保证远程连接可用。
内网直连也要求目标端能定期核验账号设备目录。

控制端所有命令必须使用同一个 `--data-dir`。本地 IPC 只监听回环地址，
连接信息和随机凭据保存在该目录的 `node-ipc.json`（Unix 权限 0600），
正常停止时删除；不要分享该文件。

`exec` 保留远端退出码，超时返回 124，本地或连接失败返回 255。
支持 `--cwd`、`--shell`、`--stdin`、`--file`、`--timeout`、`--detach`、
`--admin`、`--max-output` 和 `--json`，具体能力仍取决于被控端版本和平台。
`shell` 必须在真实终端中运行；它复用 rc 的交互、窗口大小同步和终端恢复逻辑。

### 同一台 Mac 上测试两个节点

如果目标设备码对应当前控制端 host 的身份，`exec` 会报
`Connecting to ourself is not supported`。rc Node 不支持连接自身；
同机测试需要使用不同数据目录，分别生成控制端和被控端身份。

终端一启动控制端。

```bash
adrt --data-dir ~/.aidesk-a identity
adrt --data-dir ~/.aidesk-a host
```

终端二用独立目录启动被控端。

```bash
adrt --data-dir ~/.aidesk-b host
```

终端三让两个 Host 分别登录同一测试账号。使用 B 的设备码从 A 发起连接。已有有效会话时可跳过对应的登录命令。

```bash
adrt --data-dir ~/.aidesk-a login --username alice
adrt --data-dir ~/.aidesk-b login --username alice
adrt --data-dir ~/.aidesk-b device-code
adrt --data-dir ~/.aidesk-a exec <B_device_code> --shell sh 'ls'
adrt --data-dir ~/.aidesk-a shell <B_device_code>
```

`--shell` 指定解释器，`ls` 是要执行的命令。三个终端使用同一个账号服务地址。默认文件模式下，两个数据目录分别保存独立令牌，退出一端不会退出另一端。
两端仍需有可用的直连或 relay 路径。测试被控端使用独立持久化身份，
不要把它的密钥复制到控制端目录，否则两者又会变成同一身份。

## 文件复制

```bash
# 上传文件或文件夹；远端使用 device_code:path
adrt cp './资料 with spaces' '0123456789:Documents'
adrt cp --exclude '*.tmp' --max-size 100 ./project '0123456789:Desktop'

# 下载，也可以指定新的本地文件名
adrt cp '0123456789:Documents/report.pdf' ./report-copy.pdf

# Windows 远端路径保留盘符
adrt cp ./report.pdf '0123456789:D:\Documents\report.pdf'
```

两台不同远端可直接复制，例如 `adrt cp '0123456789:D:\Documents' '0123456787:E:\Backup'`。双远端要求同账号在线，路径使用各自平台的绝对路径，不支持 `--admin`。控制端和源端需要支持 [文件任务协议](../protocols/aidesk-runtime/ipc/README.md#远端文件任务)。Ctrl+C 请求取消，CLI 直接写目标路径，失败或取消可能留下部分文件。Desktop 另有暂存、校验和回滚流程。

设备码、登录、本地 host 和被控端授权要求与 `exec` 相同。
已有目标目录会接收源文件名或源目录名；不存在的目标路径用作新的名称。
现有同名文件会覆盖，不执行删除其他文件的镜像同步。`--max-size` 单位为 MiB，
0 表示无限制，`--exclude` 可重复；上传和下载均沿用 rc 的过滤与大小检查。
路径沿用 rc 的 `device:path` 解析规则，单字符 Windows 盘符不视为远端；
其他包含冒号的本地路径暂不支持。

## 桌面操作

命令发送端可使用默认构建；**接收桌面操作的 host** 需要启用 `desktop`：

```bash
cargo build -p aidesk-runtime --features desktop --locked
# 重新启动被控端 host
adrt host
```

macOS host 会请求屏幕录制和辅助功能权限，并在主线程运行 AppKit 事件循环。
需要在「系统设置 → 隐私与安全性」中允许相应权限；修改权限后按系统提示重启 host。
缺少权限、没有活动桌面或目标平台不支持时，命令会报告错误。

```bash
adrt desktop windows 0123456789 --json
adrt desktop shot 0123456789 --out ./screen.png --format png --max-width 1280 --json
adrt desktop shot 0123456789 --out ./window.jpg --hwnd 12345
adrt desktop ui 0123456789 tree --hwnd 12345 --json
adrt desktop ui 0123456789 focus 12345
adrt desktop ui 0123456789 click 100 80 --hwnd 12345
adrt desktop ui 0123456789 type 'Hello' --hwnd 12345
adrt desktop ui 0123456789 key 'cmd+a' --hwnd 12345
adrt desktop ui 0123456789 scroll 500 400 -120
```

`windows` 返回的 `hwnd` 是 rc 的跨平台窗口标识。`click --hwnd` 的坐标相对于该窗口，
不带窗口标识时使用桌面坐标。`ui` 还提供 `invoke` 和 `set-value`；
UI 树和操作能力按 rc 对应平台实现执行。截图保存到控制端，不会修改被控端文件。
本阶段不启用虚拟显示管理，虚拟显示和后台点击等参数受上游平台能力限制。

## 远程桌面查看器

控制端和被控端均需使用 `desktop` 构建。控制端保持本地 host 运行、登录账号，
被控端对同账号设备自动授权，要求与 `exec` 相同：

```bash
cargo build -p aidesk-runtime --features desktop --locked
adrt view 0123456789
# 同一台 Mac 上用两个独立身份测试时必须禁用输入，避免输入回环
adrt view 0123456789 --view-only
# 已知直连地址可显式指定；自动关闭参数用于验证
adrt view 0123456789 --addr 192.168.0.110:21118 --view-only --seconds 10
```

目标地址必须是被控端实际监听的地址和端口，不是账号服务器的 HTTP 端口。
正常连接会先用设备码查询 endpoint ID，再从同一数据目录的本地 Node 获取路由。
`view` 还支持 `--no-public`、`--display`、`--fps` 和 `--mbps`，窗口在主线程运行。
关闭窗口会结束查看器进程和会话，本地常驻 host 保持运行。

画质和音频偏好分别位于控制端数据目录的 `quality.txt` 和 `audio.txt`。
查看器的分屏副窗和终端按钮使用内部命令继承设备身份，无需再次查询云端设备码。
内部命令不是公开 CLI，原有 rc 安装服务、helper、更新和虚拟显示管理不在此阶段接入。
macOS 的真实画面和输入仍要求被控端的屏幕录制及辅助功能权限；
仅能连接成功并不代表已经收到或显示画面。

## TODO：消除节点启动时的重复密钥读取

- [ ] 为 RC 增加使用已有设备身份启动的接口。由 `DeviceService` 加载或创建一次密钥，RC 直接使用该身份，外部身份模式下不再读取或生成密钥。保留路径用于定位配置和身份锁。

当前 `DeviceService` 初始化、[启动前校验](../../aidesk-runtime/crates/aidesk-rc/src/lib.rs) 和 RC 节点启动各读取一次 `device.key`。RC 读取失败时会尝试生成新密钥，且校验后文件仍可能被替换。接口迁移前保留启动前校验和启动后节点 ID 核对，迁移后验证身份一致、密钥不会被覆盖、同一身份仍不能重复启动。

## TODO：系统服务、helper 与更新（独立规划）

暂缓实施，后续单独推进：

- [ ] 系统服务：安装、卸载、启动、停止、状态查询及开机自启。
- [ ] 用户会话 helper：在登录用户会话中处理屏幕、输入和剪贴板，适配服务与桌面会话之间的通信。
- [ ] 生命周期管理：协调前台 host、系统服务和 helper，避免同一身份重复启动，处理登录、注销、重启和正常退出。
- [ ] 更新：下载并验证更新包，停止旧进程、替换程序并重新启动，提供失败恢复路径。
- [ ] 分平台接入：Windows 服务与用户会话、macOS LaunchAgent／必要 helper、Linux systemd 与图形会话。

实施前先明确优先平台、服务运行身份、数据目录和凭据存储访问方式，
以及账号退出、设备解绑后已有连接和持久化授权的处理规则。
复用 rc 实现时，需要适配 adrt 的程序路径、设备身份和内部命令入口，不能直接照搬安装命令。

## 账号注册与登录

首次使用先注册账号；已有账号直接登录：

```bash
adrt register-account --username jikewct
adrt login --username jikewct
adrt me
```

用户名为 3～32 个 ASCII 字母、数字、下划线、点或连字符，首尾空白会去除并转成小写。
注册密码要求 12～128 个字符，最多 512 字节。密码在终端隐藏输入，不会显示在屏幕上。
注册不会自动登录。注册、登录前会输出实际使用的 `Account server` 地址。

## 获取设备码和绑定本机

运行 `adrt device-code` 获取本机的 10 位数字码。首次通过密钥挑战获取，之后直接返回进程内的设备码。
该操作无需登录。私钥只保存在本机，同一服务端和密钥对应稳定的设备码。

主动登录时尝试绑定本机。结果中的 `user` 为登录用户，`device_bound` 表示绑定是否成功。
绑定冲突或网络错误会保留登录状态，详情见 `binding_error`。解决问题后运行 `adrt bind-device` 重试。

## 查询、重命名和解绑

下面的 `0123456789` 只是示例，需替换为注册返回的实际 device_code，保留前导零。

```bash
# 当前账号所有设备
adrt devices

# 设备详情
adrt show-device 0123456789

# 重命名
adrt rename-device 0123456789 --name "开发工作站"

# 解除当前账号与设备的绑定
adrt unbind-device 0123456789
```

解绑不会删除本机密钥或服务端设备身份记录。重新绑定可执行 `adrt bind-device` 或再次主动登录。

## 心跳与在线状态

`host` 取得设备码并发布 IPC 后立即在后台发送心跳，
成功后每 30 秒续期，不要求账号登录或系统凭据存储可用。默认名称按平台使用 Mac、Windows PC 或 Linux PC。
登录状态和账号成员关系另行检查；退出登录、会话过期或解绑均不影响设备码和设备心跳。
Host 独立刷新账号成员关系。恢复会话、重启和心跳均不会重新绑定已解绑设备。
网络、限流和服务端异常按 5、10、20、40、60 秒退避重试，后台遇到服务繁忙时 5 秒后重试。
停止 host 会结束调度并等待已开始的上报完成；服务端在线状态在 90 秒窗口到期后自然失效。

可通过 [Runtime 状态快照](runtime-design.md#events) 或 Runtime IPC 的 `device.heartbeat.status` 或 `runtime.info` 的 `heartbeat` 字段
查看调度状态、最近成功时间和错误摘要；大厅仍以服务端返回的账号在线状态为准。

运行 `adrt heartbeat` 可立即发送一次本机心跳。
服务端最近 90 秒收到有效设备心跳时，设备显示在线，与账号会话无关。
设备列表返回 `last_seen_at` 和 `extends`。同账号操作要求双方的 `extends.device_online` 和 `extends.account_logged_in` 都为真。
在线表示心跳进程最近报到，不保证 rc Node 已启动或远程连接可用。

## 退出与会话

```bash
adrt logout
```

<a id="session-storage"></a>
## 会话存储

```bash
adrt host                       # 默认文件模式
adrt host --session-store file  # 显式文件模式
adrt host --session-store keyring
```

只需在启动 Host 时选择一种模式。脚本新建 Host 默认使用文件，复用已运行的 Host 时沿用原配置。切换模式需要先停止 Host。两种存储互不迁移，也不在读写失败后自动切换。升级后首次使用文件模式需要重新登录，原系统凭据仍保留。

- **文件模式** 在 `<data-dir>/sessions/<SHA-256(server_origin)>.json` 原子写入用户资料、到期时间和明文访问令牌。哈希只用于文件名。请使用当前用户的私有目录，避免共享、同步或提交会话文件。macOS/Linux 目录权限为 0700，文件为 0600，Windows 使用仅限所有者的访问控制。文件模式不访问系统凭据服务。
- **Keyring 模式** 沿用系统凭据存储。同一系统用户、同一服务地址的不同数据目录共享登录状态。需要系统保护时可选择此模式。

注册只创建账号，登录成功后才保存会话，不保存密码。重启 Host 后自动验证会话。切换账号前先执行 `adrt logout`。主动退出先删除本地会话，再后台尝试撤销令牌。服务器不可达时无法保证令牌立即失效。过期或收到 401 时清理会话。存储数据损坏会返回 `credential_store_error`，可显式退出后重新登录。损坏的会话无法用于服务端撤销，退出只能清理本地记录。

### 双客户端集成测试

使用独立的本机测试账号服务和临时 MySQL 数据库。测试启动两个真实 Host，创建测试账号和设备，重启控制端并执行远程命令。需要非回环 IPv4 地址。测试结束后可销毁测试库。

```bash
AIDESK_TEST_SERVER_URL=http://127.0.0.1:8080 cargo test --locked -p aidesk-runtime \
  --features desktop --test remote_flow two_hosts_isolate_file_sessions -- --ignored
```

## 服务地址与代理排查

上面的 adrt 别名已固定阿里云地址和 `--no-proxy`。不使用别名时，也可以显式指定：

```bash
./target/debug/aidesk-runtime \
  --server https://47.122.109.66 \
  --no-proxy \
  login --username jikewct
```

或者使用环境变量配置地址：

```bash
export AIDESK_SERVER_URL='https://47.122.109.66'
./target/debug/aidesk-runtime --no-proxy login --username jikewct
```

`--server` 优先于环境变量；两者均未设置时，默认访问 `https://47.122.109.66`。
`--server` 应放在子命令前。环境变量只对当前终端及其子进程生效，新窗口需要重新设置。
不传 `--no-proxy` 时会使用 HTTP_PROXY、HTTPS_PROXY、ALL_PROXY 等环境代理设置。
切换 adrt 的目标服务时，需要修改别名中固定的地址。


| 提示                      | 检查方式                                                                 |
| ----------------------- | -------------------------------------------------------------------- |
| 注册输入错误 / HTTP 400       | 检查用户名格式及密码长度；新版本会在请求前提示不符合的注册要求                                      |
| 登录 HTTP 401             | 检查账号是否已注册、密码是否正确、账号是否启用                                              |
| 已有有效会话                  | 使用 `adrt me`；需切换账号时先 logout                                          |
| HTTP 502 (`http_error`) | 检查实际 Account server 地址和代理；错误请求本机地址经代理可产生 502，可显式指定云端地址并使用 --no-proxy |
| 密钥读取失败                  | 检查默认目录或 --data-dir / AIDESK\_DATA\_DIR 指定目录及已有文件，不要通过删除密钥来重试         |


服务端及网页后台维护见 [部署说明](../aidesk-server/deployment.md)，客户端库接口见
[aidesk-device 说明](device-client.md)。
