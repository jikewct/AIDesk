# AIService V2 订阅与恢复

[总览](README.md) · [RPC 接口](api.md) · [数据字典](data-model.md) · [外层 Runtime IPC](../../protocols/aidesk-runtime/ipc/README.md)

## 1. 连接与交付顺序

复用本机回环 TCP、32 字节认证 token、4 字节大端长度前缀和 UTF-8 JSON。请求正文上限 64 KiB，服务端单帧上限 4 MiB。外层 Runtime IPC 仍使用 version 1，首帧 ai.connect 指定 protocol 2。远程由本机 Host 经 QUIC 转发。连接只选择一个目标，允许多个请求和多个独立订阅同时存在。

握手双方必须支持 snapshot、batch、reset。text_append 允许文本追加，list_watch 允许列表首屏监听。仅在服务端 methods 中声明的业务方法可用。每次重连重新确认目标身份及权限。不得将某个账号或目标的缓存交给另一个账号或目标。

每个订阅的首个结果在 RPC 响应中返回，后续推送必须在该响应之后。其他请求与推送可交错。订阅 ID 在同一连接上不复用。服务端在同一会话一致性边界内捕获快照位置并登记后续变化，按该位置读取固定版本的摘要，发送期间不持有会话锁。快照生成期间的变化必须能补发。缓冲溢出且不能补发时重新捕获快照或终止该订阅。

## 2. 三种订阅结果

| 请求 | mode | 响应携带的数据 | 客户端动作 |
| --- | --- | --- | --- |
| 不带游标 | snapshot | subscription_id、cursor、snapshot | 安装最近若干轮及其同步位置 |
| 带可续传的 resume_cursor | resume | subscription_id、cursor、session、current_requests | 保留已有正文，按起点核对元数据，随后接收缺失的批次 |
| 带无法续传的合法游标，或 force_reset 为 true | reset | subscription_id、cursor、reason、snapshot | 用新快照替换旧缓存，丢弃过期分页状态 |

snapshot 和 reset 的 cursor 必须等于 snapshot.sync_cursor。默认 initial_turns 为 10。resume 的 cursor 是确认的原起点，session 和 current_requests 对应该起点，不得用最新状态的 last_seq 跳过尚未应用的变化。若无法重建该边界，返回 reset。空会话也有有效的同步位置。

正常打开优先使用一次 subscribe，完整示例见[接口参考](api.md)。已有历史尾页时，也可携带该页 sync_cursor 续订，使用 resume 的元数据补全首屏。客户端只有游标而没有对应正文缓存时必须重取快照。

以下示例为断线后续传，旧缓存已完整提交至 c0。

```jsonl
{"type":"request","id":"resume1","method":"ai.session.subscribe","params":{"session_id":"s1","resume_cursor":"c0","initial_turns":10}}
{"type":"response","id":"resume1","result":{"subscription_id":"sub2","mode":"resume","cursor":"c0","session":{"session_id":"s1","project_id":"p1","title":"讨论","provider":"codex","config":{"model":null,"reasoning_effort":null},"state":"idle","active_turn_id":null,"last_turn_id":null,"last_seq":0,"created_at":null,"updated_at":1798329600000,"error_code":null},"current_requests":[]}}
{"type":"event","subscription_id":"sub2","kind":"batch","from_cursor":"c0","cursor":"c1","data":{"changes":[{"op":"session.updated","fields":{"title":"新标题","updated_at":1798329601000}}]}}
```

## 3. 实时增量

正文订阅在首次响应后使用 kind=batch 承载有序变化。每个 batch 至少包含一个操作。下例假定本地消息 i7 已有文本“我先来”，revision 为 2。

```json
{
  "type": "event",
  "subscription_id": "sub3",
  "kind": "batch",
  "from_cursor": "c100",
  "cursor": "c101",
  "data": {
    "changes": [
      {"op":"item.delta","item_id":"i7","base_revision":2,"revision":3,"from":3,"text":"分析一下"},
      {"op":"item.updated","item_id":"i7","base_revision":3,"revision":4,"fields":{"state":"completed"}}
    ]
  }
}
```

| changes[].op | 必填载荷 | 应用规则 |
| --- | --- | --- |
| session.updated | fields | 当前 Session 的变化字段，省略保留，显式 null 清空。包含配置时传完整 config |
| turn.started | turn | 完整 Turn，首次受理时按 turn_id 建立，按 turn_no 排序 |
| turn.updated | turn | 完整替换对应轮次的元数据，保留已加载 Item |
| turn.completed | turn | 完整终态，state 可为 completed、cancelled、failed 或 interrupted。同步清空活跃轮次，保持订阅 |
| item.created | item | 完整 Item。可补建快照窗口之外或被淘汰的消息 |
| item.delta | item_id、base_revision、revision、from、text | 仅协商 text_append 后使用。from 是追加前 content.text 的 UTF-16 代码单元数，A😀 长度为 3 |
| item.updated | item_id、base_revision、revision、fields | 合并字段，content 若出现则整体替换。禁止修改主键和 order |
| item.replaced | item | 完整校正或替换，未协商文本追加时也用此操作 |
| item.removed | item_id、revision | 移除并记住删除版本，防止旧分页复活消息 |
| request.updated | request | 完整 Interaction。仅保留 pending 请求，终态从待处理列表移除 |

客户端只在整个批次原子应用成功后提交新 cursor。重复收到已提交批次可忽略。其他批次要求 from_cursor 等于最后提交值。追加和局部更新要求基础版本匹配、revision 递增，追加还要检查文本长度。没有基础内容时服务端须下发完整对象或摘要。遇到游标缺口、版本冲突、缺少基础或偏移不符时，回滚整个批次，按下节恢复，禁止跳过单条变化后推进游标。

服务端可合并同一 Item 相邻文本，不能跨工具或轮次边界。若正文超过帧预算，改发有 has_detail 的摘要。未知且可能改变状态的 op 应停止应用并报告 unsupported_version，不无限重置。同一会话的终态、活跃轮次和相关请求收尾应在同一批内保持一致。

## 4. 游标与重新同步

同步游标对客户端是不透明字符串，只能比较相等性。服务端校验其目标、可见范围、会话、历史代际 generation 以及已提交的变化位置。该位置覆盖正文和元数据。普通重启不改变代际。例：旧历史 A 已到 1000，回滚后新历史 B 已到 1200，即使数值更大也不能从 A 的 1000 继续读取。

| 故障或操作 | 处理 |
| --- | --- |
| 短暂断线、客户端落后 | 以最后已提交的 resume_cursor 建立新订阅，按序补发 |
| 重复帧 | 按连接、订阅 ID 和已提交游标去重 |
| 批次缺口、局部版本或偏移不匹配 | 暂停旧流，从最后一致位置尝试一次续传。同一位置再次失败或缓存本身不可信时强制重置 |
| 同范围游标超前、已过期、历史代际改变、缺失可回放记录 | 服务端返回 reset，reason 分别为 cursor_ahead、cursor_expired、generation_changed、replay_unavailable |
| 本地缓存损坏、用户强制刷新 | 新订阅传 force_reset:true，不带 resume_cursor，返回 reset，reason 为 client_requested |
| 分页游标失效 | 仅重取相应分页窗口，不移动实时游标。若代际已改变，正文流另行 reset |
| 畸形、跨会话、跨目标或混用的游标 | invalid_cursor，不返回其他范围的快照 |
| 会话删除、授权撤销、设备身份变化 | 终止访问，清除不可访问缓存，不续传、不推送重置快照 |

**客户端主动重置**　SDK 的 resync() 优先续传，resync({force:true}) 强制获取新快照。它们是本地便捷方法。下例使用旧数据允许的短 ID 表示一个空会话。

```jsonl
{"type":"request","id":"refresh","method":"ai.session.subscribe","params":{"session_id":"s1","force_reset":true,"initial_turns":10}}
{"type":"response","id":"refresh","result":{"subscription_id":"sub4","mode":"reset","reason":"client_requested","cursor":"d0","snapshot":{"session":{"session_id":"s1","project_id":"p1","title":"讨论","provider":"codex","config":{"model":null,"reasoning_effort":null},"state":"idle","active_turn_id":null,"last_turn_id":null,"last_seq":0,"created_at":null,"updated_at":1798329600000,"error_code":null},"turns":[],"page":{"has_before":false,"before_cursor":null,"has_after":false,"after_cursor":null},"current_requests":[],"sync_cursor":"d0"}}}
```

**服务端主动重置**　连接仍可用但历史连续性丢失时，先停止发送该订阅的旧批次，丢弃旧队列，沿用订阅 ID 推送一帧 reset。下一批 from_cursor 必须等于新快照位置。

```json
{
  "type":"event","subscription_id":"sub4","kind":"reset","cursor":"e0",
  "data":{
    "reason":"generation_changed",
    "snapshot":{
      "session":{"session_id":"s1","project_id":"p1","title":"讨论","provider":"codex","config":{"model":null,"reasoning_effort":null},"state":"idle","active_turn_id":null,"last_turn_id":null,"last_seq":0,"created_at":null,"updated_at":1798329600000,"error_code":null},
      "turns":[],"page":{"has_before":false,"before_cursor":null,"has_after":false,"after_cursor":null},
      "current_requests":[],"sync_cursor":"e0"
    }
  }
}
```

**客户端提交顺序**

1. 为每个视图维护本地同步代数。主动重订或收到 reset 时递增代数，暂停旧增量，作废旧翻页和详情请求。接收回调时检查连接、订阅 ID、目标身份和本地代数。主动重订成功后释放原订阅；服务端原位 reset 不取消该订阅。
2. 校验快照归属及游标，在临时状态中建立会话、轮次、Item、待处理请求和分页位置。一次替换旧内容及同步游标，清空旧版本和详情缓存。新批次在快照安装后再按序应用。
3. 保留输入草稿、窗口偏好和结果未知的本地发送标识，禁止自动重发。重置不清空服务端历史、不改变模型设置、不重建 Agent、不取消正在执行的任务，不影响其他视图。
4. 获取失败时不提交候选游标。可保留仍有权限的旧视图并标记未同步。连续失败指数退避，达到 SDK 重试上限后提示手动重试。权限或身份错误立即停止并清理。

## 5. 列表、连接与错误

列表监听只推送筛选条件匹配的最新首屏。新增、重命名、状态改变、排序变化或移除后，用 list.snapshot 整页替换，更新分页边界，作废基于旧首屏的在途分页。旧页面可按新边界重新加载。列表重连重新获取首屏，不用正文游标。

```jsonl
{"type":"event","subscription_id":"list1","kind":"list.snapshot","data":{"sessions":[],"page":{"has_before":false,"before_cursor":null}}}
{"type":"event","subscription_id":"sub4","kind":"error","data":{"code":"forbidden","message":"访问权限已失效","retryable":false}}
{"type":"event","subscription_id":"sub4","kind":"end","data":{"reason":"forbidden"}}
{"type":"response","id":"r5","error":{"code":"busy","message":"会话已有活跃轮次","retryable":true}}
```

- 客户端每 15 秒发送 `{"type":"ping"}`，服务端回应 `{"type":"pong"}`。连续 45 秒未收到完整帧可关闭连接。重连建议 1～30 秒指数退避。每个订阅独立限制队列帧数和总字节，慢订阅可终止并续传，不阻塞其他订阅或 Agent。
- 请求受理前失败用 response.error。受理后执行失败写入 Turn 终态。流异常用 kind=error，终止时发 kind=end，断线可无结束帧。主动取消订阅以 RPC 响应为准。取消订阅、关闭窗口和切换设备均不停止任务。仅 ai.session.cancel 请求停止轮次。
- 错误固定包含 code、脱敏 message 和布尔 retryable。retryable 仅表示故障可能暂时存在。自动恢复只重建读取和订阅，不重发创建、发送、审批、更新、取消或移除。

| 错误码 | 客户端处理 |
| --- | --- |
| unsupported_version、unsupported_method | 检查协商能力和协议版本 |
| invalid_params、invalid_cursor | 修正参数或重取正确范围的游标 |
| forbidden、not_found | 停止访问对应资源，清理不可访问数据 |
| conflict、provider_mismatch | 核对设备、版本、幂等输入、审批状态或会话绑定 |
| busy、network_error | 检查状态，发送结果未知时按原 turn_id 查询该轮 |
| provider_unavailable、provider_auth_required、resume_unavailable | 检查目标设备的安装、登录及原生上下文 |
| provider_error、transcript_error、project_store_error | 区分执行、日志和索引故障，不覆盖损坏数据 |
| response_too_large | 缩小页或分段读取 |

## 6. 实施验收

- 1000 轮冷启动仅取 991～1000 轮，使用有效索引时不扫描全部日志。上翻期间收到第 1001 轮，列表无重复且滚动锚点不跳。
- 一轮含 5 MiB 输出时首屏只取摘要。按 UTF-8 分段还原含中文和表情的正文。版本变化时拒绝拼接旧段。
- 快照生成期间新增变化、重复批次、缺失批次、正文版本冲突、普通重启、同序号不同代际、游标超前、缓存损坏均可验证恢复结果。
- 活跃任务中强制刷新，旧帧、旧分页、旧详情迟到均无效。任务继续、草稿保留、未重复发送。两个窗口关闭其中一个，另一个继续接收。
- 空闲窗口可看到另一端启动的新轮次。权限撤销或设备换绑后不能通过重订、续传、详情或 reset 继续读取。
