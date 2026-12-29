# @aidesk/runtime-sdk

在 Node.js 或 Electron 主进程中连接本机 aidesk-runtime Host。仓库根目录执行 `npm run build:sdk` 生成 ESM 和类型声明。

```ts
import { AIDeskClient } from '@aidesk/runtime-sdk'

const client = new AIDeskClient({ executable: '/path/to/aidesk-runtime', autoStart: true })
await client.connect()
try {
  const status = await client.runtime.status()
  const session = await client.auth.restore()
  if (session.authenticated) {
    const { user, devices } = await client.devices.directory()
  }
} finally {
  client.disconnect()
}
```

- 默认仅附着已有 Host。启用 autoStart 后，发现文件不存在或连接被拒绝时启动 Host。dataDir 默认依次读取 AIDESK_DATA_DIR 和 ~/.aidesk/aidesk。可指定 server、noProxy、endpointId、timeoutMs（默认 60000）和 startupTimeoutMs（默认 15000）。
- `await client.runtime.config()` 通过本机 IPC 读取运行中的 Host 启动快照。即使启用 `autoStart` 也不会为查询启动 Host。返回值保留协议字段名，`host.data_dir.value` 是实际绝对目录，避免将完整结果写入日志。旧 Host 返回 `method_not_found`。
- runtime 还提供 info、status、stop。disconnect 释放连接缓存，后续调用可重新连接。stop 明确请求关闭共享 Host，返回表示已受理。
- auth 提供 register、login、restore、me、logout。注册和登录接收 { username, password }。登录结果中的 deviceBound 和 bindingError 表示本机绑定结果。
- devices 提供 identity、code、bind、list、directory、get、rename、unbind、heartbeat、heartbeatStatus。get 和 unbind 接收十位字符串设备码，rename 另接收新名称。用 endpointId 关联本地项目。
- `await client.devices.connections()` 通过本机 IPC 读取 Remote Control 的 `peek` 快照，返回有已知路径的在线节点。每项包含 `endpointId`、`route`（`direct`、`relay` 或 `public`）、`lan` 和可选的 `rttMs`。按账号展示时，请用当前设备目录的 `endpointId` 过滤结果。
- RuntimeError 保留 code、message 和可选的 HTTP status。断线后只对只读查询重连重试一次。写操作超时或断线时先查询结果，避免重复提交。
- `npm run test:sdk` 运行协议测试。根目录 `npm run test:host` 构建 Runtime 并使用临时目录和本机模拟账号服务运行真实 Host 测试。
- 项目和 AI 请求检查 runtime.info.methods，目标 Host 不支持时返回 method_not_found。共享协议样例见 [v1.json](../protocols/aidesk-runtime/ipc/v1.json)。

## 诊断回调

可选的 `ClientOptions.onDiagnostic(event: Diagnostic)` 同步接收 Host 连接、远程 AI 握手、AI 请求和远程命令事件。回调应快速返回。SDK 不写日志文件，Desktop 按[事件对照表](logging.md)脱敏后异步写入。回调中的 `endpointId`、`connectionId` 和 `requestId` 是原始标识，落盘前应取摘要。不要直接转储整个事件。`client.device(code, endpointId?)` 的第二个参数仅用于关联远程命令诊断，不改变连接目标或授权。

## 远程设备

在主进程构造客户端时传入 `spawnPty: spawn`（来自 node-pty）以支持交互终端。账号 IPC 和远程 CLI 共用 executable 与 dataDir。目标设备需要已配对并允许访问。

```ts
const remote = client.device(device.deviceCode)
const root = await remote.files.inspectDirectory(projectPath)
const tree = await remote.files.list(root.path)
const terminal = await remote.terminal.open({ cols: 100, rows: 30, cwd: root.path })
await terminal.ready
```

- `files.listDirectory(path?)`、`createDirectory(parent, name)` 用于目录选择。`files.list(root, relativePath?, showHidden?)`、`read(root, relativePath)` 和 `create(root, relativePath, name, kind)` 用于项目树和预览。
- `exec(script, { shell, cwd, timeoutSeconds })` 通过标准输入发送脚本。检查 exitCode、timedOut 和 truncated。连接错误会抛出 RuntimeError。不要将任意命令执行接口暴露给渲染进程。
- `remote.dispose()` 取消执行中的命令并阻止新请求。已打开的交互终端由调用方通过 `terminal.kill()` 关闭。

## 项目和会话索引

`client.projects()` 访问本机。远程使用 `client.projects({deviceCode, expectedEndpointId})`，由本机 Host 校验账号、设备身份并转发。目标 Host 需要单独授权项目访问。

```ts
const projects = client.projects()
const project = await projects.open(path)
const sessions = await projects.sessions.list(project.id)
```

项目支持 list、open、get、rename、remove。会话支持 list、create、get、rename、remove，首个参数为项目 ID。会话只返回摘要。移除项目会隐藏记录，文件及会话保留。写请求超时先刷新列表确认结果。

## AI 会话

```ts
const ai = client.ai() // 远端传入 { deviceCode, expectedEndpointId }
const catalog = await ai.models('codex')
const session = await ai.create(project.id, { provider: 'codex', title: '项目分析' })
const chat = ai.session(session.session_id)
const feed = chat.subscribe(handleSnapshotOrBatch, console.error)
await chat.update({ config: { model: catalog.default_model } })
await chat.send({ turnId: crypto.randomUUID(), text: '解释项目结构' })
// 需要重新同步时调用 feed.reset()，视图销毁时调用 feed.stop()
```

每个目标复用一条 V2 长连接。首个回调为 snapshot、resume 或 reset，之后按顺序交付 batch 或 reset。SDK 自动恢复订阅，不重发写请求。桌面端合并逻辑见 [runtime-events.ts](../../aidesk-desktop/src/renderer/src/components/chat/runtime-events.ts)。更多参数见 [V2 接口](ai-service/api.md)。
