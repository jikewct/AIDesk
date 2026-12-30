# Windows 锁屏远控服务

AIDesk 的用户 Host 继续持有设备身份、账号和网络连接。可选的 `AIDeskDesktop` 系统服务只启动和监督当前控制台会话中的 SYSTEM 桌面代理，不运行另一套 Node，也不接触用户账号凭据、文件、终端或 AI 配置。

## 安装与使用

在 Windows 仓库根目录运行以下命令。脚本以当前用户身份编译 Release 版桌面 Runtime，避开开发 Host 占用的 Debug 文件，构建成功后仅为安装步骤请求管理员授权。更新会短暂中断锁屏采集和特权输入。`npm run dev` 不触发安装。

```powershell
npm run helper:install
```

也可分两步执行。先编译带桌面功能的 Runtime。

```powershell
cargo build --locked -p aidesk-runtime --features desktop
```

在管理员 PowerShell 中运行：

```powershell
.\target\debug\aidesk-runtime.exe windows-service install
```

安装会把当前 Runtime 复制到系统 Program Files 下的 `AIDesk Desktop Service`，注册 LocalSystem 自动启动服务并立即启动。服务目录拒绝重解析点。之后以普通用户启动新版 Host 和 Desktop；Host 定期探测服务，支持服务停止和重启。更新特权代理时重新执行安装命令，服务不直接运行开发目录中的可写程序。

```powershell
.\target\debug\aidesk-runtime.exe windows-service status
.\target\debug\aidesk-runtime.exe windows-service stop
.\target\debug\aidesk-runtime.exe windows-service start
.\target\debug\aidesk-runtime.exe windows-service uninstall
```

安装、启动、停止和卸载遵循 Windows 服务权限；安装与卸载需要管理员授权。`status` 同时检查当前会话代理，显示桌面名称、鼠标坐标和调用者是否为 SYSTEM。服务日志位于受保护安装目录的 `logs/service.log` 和 `logs/helper.log`。卸载不会删除账号数据，也不强制删除仍可能占用的安装文件。

Host 启动时和运行期间探测当前会话的 v2 管道。仅在 v2 不可用时向通过身份校验的 v1 管道发送 Ping。确认旧版后，Host 日志提示升级，状态不变时不重复提示。`windows-service status` 返回 `helper_protocol`、`required_protocol` 和 `update_required`。未探测到代理时版本为 `null`，不会误报需要升级。更新后 Host 自动恢复 v2 连接。

## 更新是否需要再次授权

用户 Host 和 Viewer 使用启动时指定的 Runtime，系统服务运行的是安装时复制到 Program Files 的独立副本。只更新用户侧 Runtime / Desktop 时，不需要重新安装或授权服务。桌面分辨率功能由用户 Host 执行，不依赖新版服务代理；安全桌面图像传输现已升级为 v2 二进制协议，这次需要同步更新服务代理。

如需更新服务或代理本身，当前没有服务代执行的自动更新机制，可运行 `npm run helper:install`，也可在管理员终端运行新版 `aidesk-runtime.exe windows-service install`。该命令停止旧服务、复制新版并重新启动；从普通权限进程启动安装器时通常需要再次确认 UAC。已有服务不会自动给新安装器提权。

## 用发布包重装并核对 Helper

日常更新直接执行 `install` 即可。需要验证从卸载到重新注册的完整流程时，先准备好新版和可回退的旧版 Runtime。服务停用期间，锁屏采集和特权输入会中断，建议保留独立管理通道。无需退出用户 Host 或删除账号数据。

1. 在仓库根目录用普通 PowerShell 构建。指定独立输出目录，避免覆盖正在运行的免安装版。

   ```powershell
   $env:AIDESK_DIST_DIR = 'dist/service-reinstall'
   npm run package:installer
   ```

2. 构建成功后，在仓库根目录打开管理员 PowerShell。先记录原服务状态，再卸载服务。已提升权限的终端通常不会再次弹出 UAC。

   ```powershell
   $runtime = (Resolve-Path '.\dist\service-reinstall\win-x64\AIDesk\runtime\aidesk-runtime.exe').Path
   & $runtime windows-service status
   & $runtime windows-service uninstall
   if ($LASTEXITCODE -ne 0) { throw '卸载失败' }
   Get-Service AIDeskDesktop -ErrorAction SilentlyContinue
   ```

3. 确认服务已从 Windows 服务列表消失，旧服务和代理进程均已退出。卸载默认保留程序文件，重装时会覆盖。若要复现本次清除旧程序的测试，先备份并核对旧文件，再仅移走服务目录中的 `aidesk-runtime.exe`，保留日志。不要结束用户 Host。

   ```powershell
   & $runtime windows-service install
   if ($LASTEXITCODE -ne 0) { throw '安装失败，请用备份的 Runtime 重新执行 install' }
   Get-CimInstance Win32_Service -Filter "Name='AIDeskDesktop'" |
     Select-Object State, StartMode, StartName, PathName
   $installed = Join-Path $env:ProgramFiles 'AIDesk Desktop Service\aidesk-runtime.exe'
   (Get-FileHash $runtime).Hash -eq (Get-FileHash $installed).Hash
   ```

4. 服务应为 `Running`、`Auto`、`LocalSystem`，文件摘要比较应返回 `True`。在登录用户的交互会话中执行随包 Runtime 的 `windows-service status`，确认协议版本匹配、`update_required=false`、`helper_error=null`，并能查询桌面、光标和统计信息。仅检查服务进程无法确认当前会话代理可用。

## 连接期间的桌面分辨率

从 Desktop 打开新的远程桌面时直接连接，默认请求 `1920×1080`，不显示分辨率选择弹窗。改变的是 Windows 实际桌面模式，物理显示器也会同步变化，与 Viewer「画面」菜单的视频编码尺寸上限独立。

CLI 可使用 `aidesk-runtime view <设备码> --desktop-resolution 1920x1080`；省略参数保持原设置。仅 Windows 被控端的「我的设备」非只读连接允许修改。虚拟显示器继续使用原有显示器规格设置。

Host 保存连接前的模式（包括刷新率），同一显示器的连接可共享同一目标尺寸，冲突尺寸会被拒绝。最后一个持有此模式的连接断开后恢复；设置失败会回滚。锁屏或驱动切换期间若恢复被 Windows 拒绝，Host 保留基线并每 5 秒重试，直到恢复成功。需要保持用户 Host 运行；强制终止 Host 或机器断电不能保证执行恢复。

所选尺寸必须是显示驱动实际支持的模式；失败提示保留在 Viewer 的显示器菜单中。旧版或非 Windows Host 不会收到新请求，保持原模式并提示不支持。连接重建会为新连接重新请求所选尺寸。

## 数据和权限边界

- 正常桌面保留原有 WGC、GPU 编码和 QUIC 链路。普通输入在用户权限下执行，遇到 UIPI 拒绝时才请求代理。
- 锁屏或 UAC 安全桌面由代理跟随输入桌面并注入鼠标键盘。用户 Host 不切换为 SYSTEM。
- 安全桌面由代理使用 GDI 采集，经本地管道传回 24 字节头部和原始 BGRA8 像素，再由原 Host 上传 GPU、编码和传输。图像不再经过 PNG、十六进制或 JSON 序列化。Host 按视频流当前有效目标帧率发起截图，采集和传输耗时计入帧间隔，超时后不额外等待。目标帧率是调度上限，实际结果见[锁屏真机验收](#锁屏真机验收)。详见 [本地协议 v2](../protocols/aidesk-runtime/desktop-service/README.md)。
- 管道拒绝网络客户端，使用现有的会话/用户访问检查；Host 在发送请求前核对管道所有者为 SYSTEM 或管理员组，并核对服务端 PID 属于 SCM 登记的服务或其直属代理。管道按会话授权，未对同一会话内的应用逐一鉴权，部署时应将本机会话内的进程纳入信任范围。请求仅包括状态、受限尺寸的截图、限量输入及安全注意序列，不提供任意命令或文件执行接口。
- 服务监督目标会话并通过 Job Object 回收代理。服务崩溃时代理也由内核回收；服务重启后 Host 重新探测。
- Ctrl+Alt+Del 经代理请求系统服务，仍受 Windows 的软件 SAS 策略约束。安装不修改 UAC 或系统 SAS 策略。

第一阶段要求用户 Host 仍在运行，支持该会话锁屏后的远控。注销后 Host 退出、开机无人登录、不同用户之间持续接管，以及远程会话中的触摸/笔输入不属于这次接入范围。切换控制台用户后，旧会话不能通过管道操作新用户桌面。

## 验证

从仓库根目录运行 `npm test` 和 `npm run smoke`。Windows 另外运行：

```powershell
cargo test --manifest-path third_party/remote-control/Cargo.toml --locked -p remote-control --no-default-features --features desktop,embedded --lib desktop_broker --target-dir target
```

真机测试包括：普通桌面操作；已连接时锁屏；锁屏状态新建连接；鼠标移动/点击与键盘输入；解锁后恢复 WGC；UAC；停止/重启服务；检查文件、终端和 AI 仍以用户身份运行。不要将登录密码写入脚本、命令行或日志。

## 锁屏真机验收

2026-12-30 在 Windows x64 上用主仓库 `2ed06e1`、子模块 `17bccb4f` 的 Release 包重装服务。原用户 Host 保持运行，原版和新版 Runtime 均能查询会话代理，协议均为 v2。Mac 查看器通过局域网直连，视频为 1920×1080、HEVC，目标 60 fps、20 Mbps。

| 阶段 | Helper 采集计数增量 | 采样时长 | 平均采集帧率 | 画面与输入 |
| --- | ---: | ---: | ---: | --- |
| 锁屏壁纸 `LockedDefault` | 319 帧 | 20.35 秒 | 15.7 fps | 壁纸正常，按空格进入登录页 |
| 密码输入页 `Winlogon` | 328 帧 | 20.32 秒 | 16.1 fps | 模糊背景正常，输入 3 个测试字符显示 3 个掩码圆点，退格后确认已清空 |

复测时保持一个查看器连接，在同一桌面阶段读取两次 `windows-service status` 的 `statistics.captured_frames`，用计数差除以实际间隔秒数。跨桌面切换、代理重启后应重新采样。密码页查看器另取 20 条每秒日志，平均接收 **16.7 fps**。两组采样窗口略有不同，不应将接收帧率或 Host 的 `tx` 直接当作采集帧率。

本次未复现登录背景发黑，采集仍未达到 60 fps。测试只用临时字符，未提交登录，结束时 Windows 保持锁定。实际密码认证、解锁后切回 WGC 和 UAC 输入仍需单独验收。
