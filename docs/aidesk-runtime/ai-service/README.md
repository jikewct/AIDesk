# AIService V2

V2 面向多设备、多窗口的 Agent 会话。目标 Runtime 持有会话的权威状态。打开聊天时一次订阅即可取得最近 10 轮和后续变化，上翻时再查历史。断线可以续传，缓存不可信时可重取快照，整个过程不打断 Agent。

**状态**　Runtime、Rust 和 TypeScript 客户端统一使用 AI protocol 2。外层 [Runtime IPC](../../protocols/aidesk-runtime/ipc/README.md) 保持 version 1。已有会话 ID 和 JSONL 继续可读。

| 文档 | 适合查阅的内容 |
| --- | --- |
| [RPC 接口参考](api.md) | 方法用途、入参、返回值、错误及成对报文 |
| [资源与存储](data-model.md) | 数据类型、模型配置、会话归属、历史索引与恢复 |
| [订阅与恢复](streaming.md) | 连接、快照、批次、列表监听、重连、强制重置和验收 |
| [连接与通道生命周期](connection-lifecycle.md) | UI 断线、提供方管道、每轮 tx/rx、文件保存及交互流程图 |
| [提供方账户接口](accounts.md) | 已实现的账户方法、登录任务、能力协商、权限和 SDK 使用 |
| [Codex 多账户管理方案](multi-account-management.md) | 首阶段实现说明与验收边界；第二阶段为跨账户恢复 |

Codex 托管账户已接入独立登录、默认选择、会话绑定和执行隔离，接口见[提供方账户](accounts.md)。真实官方账户登录及跨平台验收状态见[方案](multi-account-management.md)。

## UI 调用顺序

| 用户操作 | SDK 向目标 Runtime 发出的请求 | UI 行为 |
| --- | --- | --- |
| 选择设备 | `ai.connect` → `ai.provider.list` → `ai.model.list` | 按实际可用性展示模型和可配置项。详情按需调用 `ai.provider.get`、`ai.model.get` |
| 打开项目 | `ai.session.list({project_id, watch:true})` | 只监听会话摘要首屏，不为每个会话加载正文 |
| 新建会话 | `ai.session.create({project_id, provider, config})` | 保存返回的会话 ID，首次发送时再启动原生会话 |
| 查看摘要或改配置 | `ai.session.get`、`ai.session.update` | 展示会话默认值。已受理轮次保留原配置 |
| 打开会话 | `ai.session.subscribe({session_id})` | 一次取得最近 10 轮和订阅 ID，按顺序应用后续批次 |
| 上翻、跳转 | `ai.session.history` | 按轮翻页或定位，保留滚动锚点和实时同步位置 |
| 展开长输出 | `ai.session.item.get` | 按版本和字节范围获取详情 |
| 发送、审批、停止 | `ai.session.send`、`ai.session.respond`、`ai.session.cancel` | 开始后持续展示变化，结束后仍保持订阅 |
| 断线、手动刷新 | 再次调用 `ai.session.subscribe`，分别传 `resume_cursor` 或 `force_reset:true` | 续传或原子替换最近几轮，保留未发送草稿 |
| 关闭窗口、移除会话 | `ai.session.unsubscribe`、`ai.session.remove` | 关闭只释放本视图订阅。移除需要独立权限 |

## 分层与范围

```text
Renderer → Electron 主进程 / TypeScript SDK → 本机 Runtime → 目标 Runtime（远程时）
                                                        ├─ ProjectService
                                                        ├─ AIService
                                                        └─ Runtime 订阅与会话适配器
```

- Renderer 只接触业务对象。主进程按账号、设备身份和访问范围复用连接，管理订阅、缓存、重连与窗口销毁。目标身份不符时停止转发。
- Runtime 负责认证、授权、远程路由、协议转换和跨服务协调。ProjectService 管理项目归属、会话记录和租约。AIService 管理活跃轮次、模型能力、配置合并和任务取消。服务通过 Runtime 注入的窄接口协作，遵循[项目结构优化方案](../../项目结构优化方案.md)。
- `aidesk-agent` 适配 Codex 与 Claude Code，`aidesk-storage` 负责索引、历史和详情，`aidesk-types` 提供共享类型。新增 Provider 不改变会话同步协议。
- 当前方法以握手返回的 methods 为准；支持 snapshot、batch、reset、可选 list_watch 和 provider_accounts。文本更新发送完整 item.replaced。text_append 和交互审批 respond 为预留能力，未在握手公布，审批请求仍按 approval_required 结束。
- 原生终端聊天记录、接管外部进程、永久删除和修改设备安全策略不在本版范围内。不保留 AI V1 回退。协商失败须明确提示，禁止因权限或身份错误自动切换协议。
