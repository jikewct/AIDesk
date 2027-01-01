# AI 连接与通道生命周期

已受理的 AI 轮次由项目所在设备的 Runtime Host 独立执行。关闭对话页只释放订阅；即使前端 TCP 断开，只要目标 Host 仍运行，后台仍会执行并保存输出。

[打开交互流程图](connection-lifecycle.html)（在浏览器中打开，可切换执行中、关闭页面、断网、完成、取消和 Host 关停场景）。以下 Mermaid 图和说明便于直接在仓库内查阅。

## 1. 连接关系

```mermaid
flowchart TB
    subgraph Desktop[桌面应用]
        UI[Renderer 对话页面]
        SDK[Electron 主进程 / TypeScript SDK]
        UI <-->|Electron IPC| SDK
    end
    subgraph Host[目标 Runtime Host 独立进程]
        Conn[连接处理与订阅推送]
        Service[AIService 受理消息]
        subgraph Turn[每轮独立后台任务]
            Provider[provider::run / Stream 持有 tx]
            Queue[内存队列：容量 32]
            Writer[Task::run 持有 rx]
        end
        File[项目 .ai/sessions/session_id.jsonl]
        Conn -->|send 请求| Service
        Service -->|tokio::spawn| Provider
        Service -->|创建记录任务| Writer
        Provider -->|tx.send| Queue
        Queue -->|rx.recv| Writer
        Writer -->|先追加事件| File
        Writer -.->|再通知变化| Conn
    end
    SDK <-->|本机 TCP；远程时经本机 Host 转发| Conn
    CLI[提供方 CLI 子进程：Codex / Claude Code]
    Provider -->|stdin 管道：请求或提示词| CLI
    CLI -->|stdout 管道：结构化输出| Provider
    CLI <-->|CLI 自行管理的网络连接| Cloud[模型服务]
```

三类通信分别由不同对象持有，不共用生命周期：

| 资源 | 持有者 | 生命周期 |
| --- | --- | --- |
| 前端 TCP 连接 | SDK 与 Runtime 连接处理器 | 多个请求和订阅复用；取消单个订阅不主动断开 |
| Host 与 CLI 的 stdin/stdout 管道 | 提供方适配器及 Codex 进程池 | Codex 通常跨轮复用；Claude Code 每轮清理 |
| 每轮输出 tx/rx | 提供方 worker 持有 tx，记录任务持有 rx | 每轮创建，提供方收尾后释放；与前端订阅无关 |

图中的 tx/rx 是 `turn.rs` 创建的 `mpsc::channel(32)`。Codex 进程池内部另有请求队列和事件路由通道，不要将它们与这一对通道混淆。Host 不直接控制 CLI 到云端的连接。

## 2. 一轮正常执行与释放顺序

```mermaid
sequenceDiagram
    participant UI as UI / SDK
    participant H as Host / AIService
    participant P as 提供方 worker（tx）
    participant W as 记录任务（rx）
    participant F as JSONL 文件
    UI->>H: ai.session.send
    H->>F: 追加 turn.accepted 并 sync_data
    H->>H: 创建本轮 tx/rx，独立 spawn 后台任务
    H-->>UI: 返回 turn_id / starting
    loop 本轮输出
        P->>W: tx.send(Update)，rx.recv() 接收
        W->>F: 追加输出事件
        W-->>H: 通知变更
        H-->>UI: 存在订阅时推送更新
    end
    opt UI 关闭对话页（可发生在执行期间）
        UI->>H: ai.session.unsubscribe
        H->>H: 仅清理该订阅，不取消 AI 轮次
    end
    P->>P: 本轮结束，释放 Stream 及 tx
    W->>W: 耗尽队列，recv() 返回 None，drop(rx)
    W->>P: 等待 worker 完成收尾
    W->>F: 追加终态并 sync_data
    Note over P,W: Codex 进程通常保留；Claude Code 清理本轮进程
```

`tx` 通过所有权移动交给 `provider::run()`，再存入 `Stream`。本轮没有另外保留用于持续发送的 tx 副本。正常返回或错误返回都会释放相应局部变量，因此不要求显式写 `drop(tx)`。

最后一个发送端释放后，rx 不会丢弃队列中已有的输出：它继续接收，直到队列为空才返回 `None`。记录任务随后释放 rx、等待 worker、保存终态。Claude Code 路径先 `drop(stream)`，再等待子进程退出，所以 rx 耗尽时，worker 仍可能在清理进程。

## 3. 关闭页面与 TCP 断开

前端清理依次经过 `useRuntimeChat` 的 `release()`、preload 的 `ai:unsubscribe`、主进程保存的订阅停止函数，最后进入 SDK 的 `Channel.drop()`：

```ts
drop(id: string) {
  this.feeds.delete(id)
  return this.rpc('ai.session.unsubscribe', { subscription_id: id })
    .catch(() => undefined)
}
```

此处没有调用 `socket.end()` 或 `socket.destroy()`。当连接上没有请求和订阅时，SDK 调用 `socket.unref()`；它只允许进程在没有其他活动资源时退出，不代表关闭 TCP。

服务端处理 unsubscribe 时，从当前连接的订阅表取出令牌并取消，结束该订阅的推送任务。TCP 真正断开时，连接内的请求和订阅任务会清理；AI 轮次已经由 AIService 单独 spawn，不属于连接内部的 `JoinSet`。

AI 轮次的令牌来自服务关停令牌，而不是订阅令牌：

```rust
let cancel = self.shutdown.child_token();
state.active = Some((*turn_id, cancel.clone()));
// 将 cancel 放入提供方输入，将文件与租约放入任务后：
tokio::spawn(task.run(input).instrument(span));
```

这些结论要求消息已被 Host 受理并启动后台任务。受理前断线不能保证消息已经提交；应重连后查询状态，避免直接重复发送。

## 4. Host 与提供方管道什么时候关闭

### Codex：进程池跨轮复用

Host 使用 `codex app-server` 的 stdin/stdout 交换 JSON-RPC。实例按账户目录和认证代次隔离；账户通知独立于线程路由，账户使用租约覆盖轮次与模型/额度探测。重登和注销需取得独占租约，停止旧实例并等待退出。登录任务由 Host 持有，视图断线不取消；停机先取消登录和轮次，再等待子进程退出。一轮完成后释放本轮事件路由和内部 tx/rx，池中仍持有进程实例，通常保留进程及管道供后续轮次使用。

以下情况会回收实例，释放管道并清理进程组：

- Host 正常关停，等待活跃轮次结束后清空进程池。
- 进程池达到容量，需要淘汰可回收的空闲实例。
- 进程退出、管道故障或触发实例回收的通信超时。
- 本轮未正常结束时发送 `turn/interrupt`，3 秒内未确认对应 `turn/completed`，触发 `server.stop.cancel()`。

正常取消并确认轮次结束后，可以保留共享实例。强制回收共享实例可能影响使用该实例的其他轮次。

空闲 15 分钟的检查在没有调用方使用实例、没有待处理请求时，发送 `thread/unsubscribe` 释放已加载线程；这不等于关闭 Codex 进程或管道。

### Claude Code：每轮启动与清理

每轮启动独立 CLI。提示词写入 stdin 后立即释放 stdin，让 CLI 收到输入结束；此时仍继续读取 stdout，并不表示轮次结束。

正常完成、取消、错误或 30 分钟执行超时后，提供方包装函数依次：

1. `drop(wire)`，释放管道句柄。
2. `drop(stream)`，释放内部输出 tx。
3. 正常成功且未取消时，最多等待 5 秒让子进程正常退出并核对退出码。
4. 清理进程组，并调用 `child.kill().await` 收尾。

Unix 通过独立进程组回收子进程；Windows 使用关闭时终止进程的 Job Object。

## 5. 保存顺序、异常与场景对照

`Task::record()` 先追加事件，再发变更通知：

```rust
state.journal.append(&mut self.file, e)?;
self.slot.changed.send_replace(());
```

保存不等待 UI 接收确认，也不要求存在订阅者。正文保存在执行设备的 `<项目目录>/.ai/sessions/<session_id>.jsonl`。普通增量调用 `write_all()`；受理事件和终态额外调用 `sync_data()`，不是每个增量都强制同步。突然断电仍可能丢失尚未同步的增量。

写文件失败时，记录任务保存错误信息、取消本轮令牌、退出接收循环并 `drop(rx)`。发送端继续发送会返回错误；记录任务等待 worker 收尾，再尝试写失败终态。磁盘等故障持续存在时，不能保证终态保存成功。

| 场景 | 前端连接与订阅 | 提供方与内部 tx/rx | 文件保存 |
| --- | --- | --- | --- |
| 关闭对话页 | 释放该视图订阅，不主动关闭 TCP | 已受理任务继续 | 持续保存 |
| 退出 UI 或网络断开 | TCP 关闭，清理连接任务 | 目标 Host 存活则继续 | 在目标设备持续保存 |
| 一轮正常完成 | 订阅和 TCP 可继续保留 | tx 释放，rx 耗尽后释放；Codex 进程通常保留，Claude 清理 | 追加完成终态并同步 |
| 点击停止 | 不要求断开连接或释放订阅 | 取消匹配轮次，提供方收尾后释放 tx/rx | 保留已记录内容；无其他错误时写取消终态 |
| Host 正常停止 | 连接读写退出 | 取消轮次，等待收尾，清理进程池 | 正常路径写终态 |
| Host 被强杀或突然断电 | 连接中断 | 无法保证完整收尾 | 保留已落盘内容；重启访问时修复缺少终态的轮次为 interrupted |

## 6. 代码入口

以下为当前实现的主要入口；示例片段省略了校验、日志和无关字段。

| 文件 | 查阅位置 |
| --- | --- |
| [useRuntimeChat.ts](../../../aidesk-desktop/src/renderer/src/components/chat/useRuntimeChat.ts) | 视图订阅及 effect 清理 |
| [preload/index.ts](../../../aidesk-desktop/src/preload/index.ts) | `watch` 返回的取消订阅函数 |
| [ipc/ai.ts](../../../aidesk-desktop/src/main/ipc/ai.ts) | `release`、窗口关闭清理与 `feed.stop` |
| [SDK stream.ts](../../../sdk/aidesk-runtime/typescript/src/stream.ts) | `Channel.drop`、`watch`、socket 生命周期 |
| [ai_stream.rs](../../../aidesk-runtime/src/runtime/transport/ai_stream.rs) | 连接任务表、unsubscribe、连接退出 |
| [ai_service/mod.rs](../../../aidesk-runtime/src/ai_service/mod.rs) | `Operation::Send`、`Operation::Cancel`、关停等待 |
| [ai_service/turn.rs](../../../aidesk-runtime/src/ai_service/turn.rs) | 每轮 tx/rx、`Task::run`、`record`、`finish` |
| [provider.rs](../../../aidesk-runtime/crates/aidesk-agent/src/provider.rs) | `Stream`、`Wire`、提供方 `run` 与 Claude 收尾 |
| [codex.rs](../../../aidesk-runtime/crates/aidesk-agent/src/codex.rs) | 本轮事件路由、中断及 3 秒确认 |
| [codex_pool.rs](../../../aidesk-runtime/crates/aidesk-agent/src/codex_pool.rs) | 池化进程、空闲线程释放与实例回收 |
| [process.rs](../../../aidesk-runtime/crates/aidesk-agent/src/process.rs) | 子进程管道、进程组与 Job Object |
| [transcript.rs](../../../aidesk-runtime/crates/aidesk-storage/src/transcript.rs) | JSONL 路径、`Journal::append` 与同步 |
