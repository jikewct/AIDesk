# AIService V2 RPC 接口参考

[总览](README.md) · [对象与字段](data-model.md) · [订阅、恢复与错误](streaming.md)

本文记录 V2 通信协议。当前 Host 使用完整消息替换，示例中的 text_append 和 ai.session.respond 为可选扩展。每节给出参数表、成功结果、关键错误和一组独立示例。每个 JSON 代码块表示一帧，换行仅为方便阅读。示例相互独立，生产环境必须使用握手实际公布的方法和限制。

## 通用约定

- JSON 字段使用 snake_case。参数表中 `?` 表示可省略。省略与显式 `null` 含义不同，仅允许在明确标注的字段传 `null`。无参数时发送 `{}`。拒绝未知请求字段、类型错误、越界值或互斥参数组合。响应可添加字段，客户端忽略不认识的非关键字段。
- `ai.connect` 使用 Runtime 的认证 IPC 首帧。握手后每个请求携带 `type:"request"`、连接内唯一的非空字符串 `id`、`method` 和 `params`。响应回显 `id`，仅含 `result` 或 `error` 之一。推送用 `subscription_id` 分流。不得依赖跨请求响应顺序。
- 一条连接绑定一个目标设备和授权上下文。除握手外不传设备路由。除创建、列表筛选外，通过 `session_id` 反查项目。所有读写和推送均受目标 Runtime 授权约束。
- 会话级调用可以额外传 project_id 以核对归属，不匹配返回 not_found。由项目索引创建且尚未绑定的会话首次 send 需指定 provider。时间为 Unix 毫秒。计数使用 JSON 安全整数。默认值和上限见下文，实际请求不得超过握手限制。嵌套对象的完整字段见[数据字典](data-model.md)。表中未列的通用失败见[错误处理](streaming.md)。

## 方法索引

1. [`ai.connect`](#1-aiconnect)
2. [`ai.provider.list`](#2-aiproviderlist)
3. [`ai.provider.get`](#3-aiproviderget) · [`ai.usage.get`](#设备额度-aiusageget)
4. [`ai.model.list`](#4-aimodellist)
5. [`ai.model.get`](#5-aimodelget)
6. [`ai.session.create`](#6-aisessioncreate)
7. [`ai.session.list`](#7-aisessionlist)
8. [`ai.session.get`](#8-aisessionget)
9. [`ai.session.update`](#9-aisessionupdate)
10. [`ai.session.remove`](#10-aisessionremove)
11. [`ai.session.history`](#11-aisessionhistory)
12. [`ai.session.item.get`](#12-aisessionitemget)
13. [`ai.session.subscribe`](#13-aisessionsubscribe)
14. [`ai.session.unsubscribe`](#14-aisessionunsubscribe)
15. [`ai.session.send`](#15-aisessionsend)
16. [`ai.session.cancel`](#16-aisessioncancel)
17. [`ai.session.respond`](#17-aisessionrespond)
18. [`ai.session.outline`](#18-aisessionoutline)

账户扩展通过 `provider_accounts` 特性协商，新增账户方法及现有方法的 `account` 字段见[提供方账户接口](accounts.md)。旧的基础握手不能调用账户方法或发送账户选择。

## 1. `ai.connect`

在本机 IPC 上协商 V2 并选定目标。选择远端时由本机 Host 解析设备码并校验身份。版本不兼容返回 unsupported_version，身份变化返回 conflict，未获授权返回 forbidden。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `protocol` | `integer` | 固定为 2。外层 Runtime IPC version 仍为 1。 |
| `device_code?` | `string` | 省略表示本机，远端为 10 位数字字符串。 |
| `expected_endpoint_id?` | `string` | 仅远端可传。恢复已知设备时必须传上次确认的身份。类型错误返回 `invalid_params`，身份不符返回 `conflict`。 |
| `features?` | `string[]` | 客户端支持的特性，缺省仅 snapshot、batch、reset。显式提供时必须含三项基础能力。 |

**返回值**　`{protocol, endpoint_id, methods, features, limits}`。methods 是本连接允许调用的业务方法名数组，features 为协商结果，limits 为请求、帧、轮次页、列表页、轮内消息页及详情分段上限。握手成功后才能发送业务请求。

**请求示例**

```json
{
  "version": 1,
  "id": "r1",
  "method": "ai.connect",
  "params": {
    "protocol": 2,
    "features": [
      "snapshot",
      "batch",
      "reset",
      "text_append",
      "list_watch"
    ]
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r1",
  "result": {
    "protocol": 2,
    "endpoint_id": "endpoint-A",
    "features": [
      "snapshot",
      "batch",
      "reset",
      "text_append",
      "list_watch"
    ],
    "limits": {
      "max_request_bytes": 65536,
      "max_frame_bytes": 4194304,
      "max_turns": 50,
      "max_sessions": 100,
      "max_items": 100,
      "max_detail_bytes": 262144
    },
    "methods": [
      "ai.provider.list",
      "ai.provider.get",
      "ai.usage.get",
      "ai.model.list",
      "ai.model.get",
      "ai.session.create",
      "ai.session.list",
      "ai.session.get",
      "ai.session.update",
      "ai.session.remove",
      "ai.session.history",
      "ai.session.outline",
      "ai.session.item.get",
      "ai.session.subscribe",
      "ai.session.unsubscribe",
      "ai.session.send",
      "ai.session.cancel",
      "ai.session.respond"
    ]
  }
}
```

## 2. `ai.provider.list`

列出目标环境可探测的 Agent，包括未安装或未认证的提供方。不得泄露凭据、原生进程参数或可执行文件路径。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `refresh?` | `boolean` | 默认 false。true 绕过目录缓存并重新探测，不修改会话。 |

**返回值**　`{providers: Provider[]}`。无可见提供方返回空数组。installed 表示已安装，available 表示当前访问上下文允许尝试启动。

**请求示例**

```json
{
  "type": "request",
  "id": "r2",
  "method": "ai.provider.list",
  "params": {}
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r2",
  "result": {
    "providers": [
      {
        "id": "codex",
        "name": "Codex",
        "installed": true,
        "available": true,
        "auth_state": "authenticated",
        "version": "example",
        "capabilities": [
          "models",
          "streaming",
          "resume",
          "cancel",
          "respond"
        ]
      }
    ]
  }
}
```

## 3. `ai.provider.get`

查询一个提供方的版本、认证状态和能力。未知 ID 返回 not_found，已知但不可用时返回状态。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `provider` | `string` | 提供方 ID，由 provider.list 返回，如 codex 或 claude_code。 |
| `refresh?` | `boolean` | 默认 false。true 绕过目录缓存并重新探测，不修改会话。 |

**返回值**　`Provider`。与列表元素同构，按单个提供方刷新。

**请求示例**

```json
{
  "type": "request",
  "id": "r3",
  "method": "ai.provider.get",
  "params": {
    "provider": "codex"
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r3",
  "result": {
    "id": "codex",
    "name": "Codex",
    "installed": true,
    "available": true,
    "auth_state": "authenticated",
    "version": "example",
    "capabilities": [
      "models",
      "streaming",
      "resume",
      "cancel",
      "respond"
    ]
  }
}
```

## 设备额度 `ai.usage.get`

按连接的目标设备和必填的 `provider` 查询，与项目、会话无关。需要 AI 历史读取权限，远程调用还要通过目标设备的启动器授权。查询不发送提示词。

```json
{"id":"usage","type":"request","method":"ai.usage.get","params":{"provider":"codex"}}
```

```json
{"id":"usage","type":"response","result":{"provider":"codex","account":"t***@example.org","plan":"plus","limits":[{"id":"codex","model":null,"windows":[{"used_percent":12,"duration_minutes":300,"resets_at":1900000000000},{"used_percent":2,"duration_minutes":10080,"resets_at":null}]}],"ordinary_usage_allowed":true}}
```

目标设备在返回前脱敏邮箱。账号、套餐、常规额度可用性、模型、周期分钟数和重置时间（Unix 毫秒）未知时为 `null`。每个额度分组可有多个周期，百分比表示已用。没有可用周期时不推断剩余额度，也不据此阻止发送。

当前只接入 Codex。未实现的智能体可返回 `usage_unsupported`，未登录返回 `provider_auth_required`。执行失败时 `usage_limit_exceeded` 表示额度耗尽，`rate_limited` 表示请求限流。

## 4. `ai.model.list`

查询目标设备上选定提供方的模型。UI 用此结果生成选择器和参数控件，无需逐项调用 get。缺少启动器或登录时分别返回 provider_unavailable、provider_auth_required。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `provider` | `string` | 提供方 ID，由 provider.list 返回，如 codex 或 claude_code。 |
| `refresh?` | `boolean` | 默认 false。true 绕过目录缓存并重新探测，不修改会话。 |

**返回值**　`{provider, default_model: string|null, source, cached: boolean, models: Model[]}`。source 为 provider 或 builtin。空列表不代表已授权任意模型。

**请求示例**

```json
{
  "type": "request",
  "id": "r4",
  "method": "ai.model.list",
  "params": {
    "provider": "codex"
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r4",
  "result": {
    "provider": "codex",
    "default_model": "model-a",
    "source": "provider",
    "cached": false,
    "models": [
      {
        "id": "model-a",
        "name": "Model A",
        "description": null,
        "is_default": true,
        "capabilities": {
          "image_input": false,
          "tool_call": true,
          "reasoning": true,
          "context_window": 128000
        },
        "settings": {
          "reasoning_effort": {
            "type": "enum",
            "values": [
              "low",
              "medium",
              "high"
            ],
            "default": "medium"
          }
        }
      }
    ]
  }
}
```

## 5. `ai.model.get`

查询一个模型的能力和设置范围。按提供方及模型 ID 精确匹配，未找到返回 not_found。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `provider` | `string` | 提供方 ID，由 provider.list 返回，如 codex 或 claude_code。 |
| `model` | `string` | 对应 Model.id，不能传展示名称。 |
| `refresh?` | `boolean` | 默认 false。true 绕过目录缓存并重新探测，不修改会话。 |

**返回值**　`{provider, source, cached: boolean, model: Model}`。模型能力只读，可设置参数由 settings 声明。

**请求示例**

```json
{
  "type": "request",
  "id": "r5",
  "method": "ai.model.get",
  "params": {
    "provider": "codex",
    "model": "model-a"
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r5",
  "result": {
    "provider": "codex",
    "source": "provider",
    "cached": true,
    "model": {
      "id": "model-a",
      "name": "Model A",
      "description": null,
      "is_default": true,
      "capabilities": {
        "image_input": false,
        "tool_call": true,
        "reasoning": true,
        "context_window": 128000
      },
      "settings": {
        "reasoning_effort": {
          "type": "enum",
          "values": [
            "low",
            "medium",
            "high"
          ],
          "default": "medium"
        }
      }
    }
  }
}
```

## 6. `ai.session.create`

创建项目下的会话记录。目标 Host 分配 ID，第一次发送时才启动原生线程。项目不在索引中返回 `not_found`。目录和会话文件异常见[项目错误码](../../protocols/aidesk-runtime/ipc/README.md)。请求结果未知时先核对列表，不自动重复创建。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `project_id` | `string` | 所属项目 ID。 |
| `provider?` | `string` | 默认 codex。会话创建后固定，切换提供方需新建会话。 |
| `title?` | `string` | 去首尾空白后 1～1024 个 UTF-8 字节，无控制字符，默认“新会话”。 |
| `config?` | `Config` | 默认使用提供方默认值。仅接受该提供方声明支持的参数。 |

**返回值**　`Session`。初始 state 为 idle，活跃轮次和最近轮次均为 null。

**请求示例**

```json
{
  "type": "request",
  "id": "r6",
  "method": "ai.session.create",
  "params": {
    "project_id": "01941f29-7c72-7b31-8d43-9ee5837f28c2",
    "provider": "codex",
    "title": "项目结构",
    "config": {
      "model": "model-a",
      "reasoning_effort": "medium"
    }
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r6",
  "result": {
    "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
    "project_id": "01941f29-7c72-7b31-8d43-9ee5837f28c2",
    "title": "项目结构",
    "provider": "codex",
    "config": {
      "model": "model-a",
      "reasoning_effort": "medium"
    },
    "state": "idle",
    "active_turn_id": null,
    "last_turn_id": null,
    "last_seq": 0,
    "created_at": 1798329600000,
    "updated_at": 1798329600000,
    "error_code": null
  }
}
```

## 7. `ai.session.list`

读取有权查看的会话摘要。按 updated_at 倒序，同时间按 session_id 升序。没有正文。watch 需要 list_watch 能力。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `project_id?` | `string` | 仅查询指定项目，缺省为目标设备全部可见项目。 |
| `state?` | `string` | 按一个 Session.state 筛选，默认不限。 |
| `keyword?` | `string` | 非空标题子串，默认不限。 |
| `limit?` | `integer` | 默认 30，范围 1～100。 |
| `before?` | `string` | 取更早一页，须沿用原筛选条件。不能与 watch:true 同传。 |
| `watch?` | `boolean` | 默认 false。true 只监听匹配条件的首屏，重连后重取首屏。 |

**返回值**　`{sessions: Session[], page: {has_before, before_cursor}, subscription_id?: string}`。仅监听时返回订阅 ID。列表更新使用 list.snapshot，取消使用同一 unsubscribe。

**请求示例**

```json
{
  "type": "request",
  "id": "r7",
  "method": "ai.session.list",
  "params": {
    "project_id": "01941f29-7c72-7b31-8d43-9ee5837f28c2",
    "watch": true
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r7",
  "result": {
    "sessions": [
      {
        "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
        "project_id": "01941f29-7c72-7b31-8d43-9ee5837f28c2",
        "title": "项目结构",
        "provider": "codex",
        "config": {
          "model": "model-a",
          "reasoning_effort": "medium"
        },
        "state": "idle",
        "active_turn_id": null,
        "last_turn_id": null,
        "last_seq": 0,
        "created_at": 1798329600000,
        "updated_at": 1798329600000,
        "error_code": null
      }
    ],
    "page": {
      "has_before": false,
      "before_cursor": null
    },
    "subscription_id": "list1"
  }
}
```

## 8. `ai.session.get`

查询标题、项目归属、提供方、默认配置和执行状态。不会创建订阅或读取历史正文。查询指定轮次用 history。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `session_id` | `string` | 目标设备内的会话 ID，须可见且有权访问。 |

**返回值**　`Session`。last_seq 用于诊断，不能充当同步游标。

**请求示例**

```json
{
  "type": "request",
  "id": "r8",
  "method": "ai.session.get",
  "params": {
    "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1"
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r8",
  "result": {
    "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
    "project_id": "01941f29-7c72-7b31-8d43-9ee5837f28c2",
    "title": "项目结构",
    "provider": "codex",
    "config": {
      "model": "model-a",
      "reasoning_effort": "medium"
    },
    "state": "idle",
    "active_turn_id": null,
    "last_turn_id": null,
    "last_seq": 0,
    "created_at": 1798329600000,
    "updated_at": 1798329600000,
    "error_code": null
  }
}
```

## 9. `ai.session.update`

原子更新标题和会话默认配置。校验整个补丁后再提交，任一项无效返回 invalid_params，所有字段保持原值。不能修改提供方或项目。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `session_id` | `string` | 目标设备内的会话 ID，须可见且有权访问。 |
| `patch` | `object` | 必填，至少包含 title 或 config 之一。 |
| `patch.title?` | `string` | 与创建规则相同，不能为 null。 |
| `patch.config?` | `ConfigPatch` | 非空，按叶子合并。省略保留，显式 null 清除对应默认值。 |

**返回值**　更新后的完整 `Session`。运行中的轮次仍使用受理时的配置，后续轮次使用新默认值。

**请求示例**

```json
{
  "type": "request",
  "id": "r9",
  "method": "ai.session.update",
  "params": {
    "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
    "patch": {
      "config": {
        "reasoning_effort": null
      }
    }
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r9",
  "result": {
    "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
    "project_id": "01941f29-7c72-7b31-8d43-9ee5837f28c2",
    "title": "项目结构",
    "provider": "codex",
    "config": {
      "model": "model-a",
      "reasoning_effort": null
    },
    "state": "idle",
    "active_turn_id": null,
    "last_turn_id": null,
    "last_seq": 0,
    "created_at": 1798329600000,
    "updated_at": 1798329600001,
    "error_code": null
  }
}
```

## 10. `ai.session.remove`

隐藏会话，保留项目、原生记录和历史文件。存在活跃租约时返回 busy。成功后终止正文订阅并更新列表，已隐藏的会话按 not_found 处理。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `session_id` | `string` | 目标设备内的会话 ID，须可见且有权访问。 |

**返回值**　`{removed: true}`。不取消任务，不永久删除文件。

**请求示例**

```json
{
  "type": "request",
  "id": "r10",
  "method": "ai.session.remove",
  "params": {
    "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1"
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r10",
  "result": {
    "removed": true
  }
}
```

## 11. `ai.session.history`

一次性读取结构化历史，默认取最近 10 轮，包含进行中的轮次。按 turn_no 正序返回。定位字段最多传一个。目标不存在返回 not_found，过期或跨范围的分页游标返回 invalid_cursor。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `session_id` | `string` | 目标设备内的会话 ID，须可见且有权访问。 |
| `limit?` | `integer` | 默认 10，范围 1～50，单位为轮。精确查询单轮或轮内分页时省略。 |
| `before?` | `string` | 使用 page.before_cursor，读取边界之前相邻的较早轮次。 |
| `after?` | `string` | 使用 page.after_cursor，读取边界之后相邻的较晚轮次。 |
| `around_turn?` | `integer` | 从 1 开始的轮次编号。以该轮为中心取上下文。 |
| `around_item?` | `string` | 以该消息所属轮为中心，确保目标消息在返回窗口内。 |
| `turn_id?` | `UUID` | 精确读取一轮，适用于核对发送结果。 |
| `turn_no?` | `integer` | 从 1 开始，精确读取一轮。 |
| `items_before?` | `string` | 读取同一轮较早的消息，使用 items_page.before_cursor，游标已绑定轮次。 |
| `items_after?` | `string` | 读取同一轮较晚的消息，使用 items_page.after_cursor，游标已绑定轮次。 |
| `item_limit?` | `integer` | 每轮最多返回的 Item 数，默认 50，范围 1～100。 |

**返回值**　`{session_id, turns: TurnWithItems[], page: Page, sync_cursor: string|null}`。只有默认尾页可返回用于续订的同步位置，其他定位和翻页返回 null。历史翻页不得改变已有订阅位置。空会话返回空数组。窗口边界、裁切和索引见[历史规则](data-model.md)。

**请求示例**

```json
{
  "type": "request",
  "id": "r11",
  "method": "ai.session.history",
  "params": {
    "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
    "limit": 10
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r11",
  "result": {
    "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
    "turns": [
      {
        "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
        "turn_id": "1c218e55-666e-4775-bd54-f67e08284517",
        "turn_no": 1,
        "state": "starting",
        "model": "model-a",
        "reasoning_effort": "high",
        "started_at": null,
        "finished_at": null,
        "usage": null,
        "error_code": null,
        "items": [
          {
            "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
            "turn_id": "1c218e55-666e-4775-bd54-f67e08284517",
            "item_id": "i1",
            "type": "user_message",
            "state": "completed",
            "order": 1,
            "revision": 1,
            "created_at": 1798329600001,
            "updated_at": 1798329600001,
            "content": {
              "format": "text",
              "text": "分析项目"
            },
            "has_detail": false
          }
        ],
        "items_page": {
          "has_before": false,
          "before_cursor": null,
          "has_after": false,
          "after_cursor": null
        }
      }
    ],
    "page": {
      "has_before": false,
      "before_cursor": null,
      "has_after": false,
      "after_cursor": null
    },
    "sync_cursor": "c1"
  }
}
```

**翻页与定位示例**　以下仅展示 params。每行是一次独立调用，p991、p1000 和 i90 分别取自对应的分页结果，客户端不得从轮次编号推算游标。

```jsonl
{"session_id":"s1","before":"p991","limit":10}
{"session_id":"s1","after":"p1000","limit":10}
{"session_id":"s1","around_turn":300,"limit":10}
{"session_id":"s1","around_item":"msg17","limit":5}
{"session_id":"s1","items_before":"i90","item_limit":30}
```

## 12. `ai.session.item.get`

按稳定 ID 查询单条消息，可选读取命令输出、文件变更或超长正文。服务端校验详情访问权限并脱敏。ID 不属于会话返回 not_found，版本不一致返回 conflict。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `session_id` | `string` | 目标设备内的会话 ID，须可见且有权访问。 |
| `item_id` | `string` | 会话内消息 ID。 |
| `include_detail?` | `boolean` | 默认 false，只返回 Item。true 时同时读取详情。 |
| `offset?` | `integer` | 默认 0，UTF-8 字节偏移，须为字符边界，续读使用返回的 next_offset。 |
| `limit?` | `integer` | 默认 65536，范围 4～262144，单位为字节，不能切断字符。 |
| `revision?` | `integer` | 正整数，指定期望的消息版本。offset 大于 0 时必填。 |

**返回值**　`{item: Item, detail: DetailChunk|null}`。offset、limit 仅在 include_detail 为 true 时有效。无详情返回 null。越界返回 invalid_params，恰好到末尾返回空分段。

**请求示例**

```json
{
  "type": "request",
  "id": "r12",
  "method": "ai.session.item.get",
  "params": {
    "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
    "item_id": "i3",
    "include_detail": true,
    "limit": 65536
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r12",
  "result": {
    "item": {
      "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
      "turn_id": "1c218e55-666e-4775-bd54-f67e08284517",
      "item_id": "i3",
      "type": "command_execution",
      "state": "completed",
      "order": 3,
      "revision": 2,
      "created_at": 1798329600001,
      "updated_at": 1798329600001,
      "content": {
        "command": "npm test",
        "exit_code": 0,
        "output_size": 5
      },
      "has_detail": true
    },
    "detail": {
      "format": "text",
      "revision": 2,
      "offset": 0,
      "text": "PASS\n",
      "total_bytes": 5,
      "next_offset": null
    }
  }
}
```

## 13. `ai.session.subscribe`

建立持续订阅。首次读取最近几轮，重连时传已提交游标。目标 Host 校验权限和会话归属后再判断能否续传。支持在没有活跃轮次时继续监听。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `session_id` | `string` | 目标设备内的会话 ID，须可见且有权访问。 |
| `initial_turns?` | `integer` | 初始或重置快照的轮数，默认 10，范围 1～50。正常续传不重发快照。 |
| `resume_cursor?` | `string` | 本会话最后成功提交的同步位置。需要对应的本地缓存，禁止传分页游标。 |
| `force_reset?` | `boolean` | 默认 false。true 时忽略本地缓存，要求新快照，不能同时传 resume_cursor。 |

**返回值**　`{subscription_id, mode, cursor, snapshot?, reason?, session?, current_requests?}`。snapshot 和 reset 模式含完整 Snapshot，cursor 等于 snapshot.sync_cursor。resume 模式返回起点对应的 session 和 current_requests，不重发正文，缺失变化随后按序推送。仅 reset 携带 reason。详见[状态机](streaming.md)。

**请求示例**

```json
{
  "type": "request",
  "id": "r13",
  "method": "ai.session.subscribe",
  "params": {
    "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
    "initial_turns": 10
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r13",
  "result": {
    "subscription_id": "sub1",
    "mode": "snapshot",
    "cursor": "c1",
    "snapshot": {
      "session": {
        "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
        "project_id": "01941f29-7c72-7b31-8d43-9ee5837f28c2",
        "title": "项目结构",
        "provider": "codex",
        "config": {
          "model": "model-a",
          "reasoning_effort": "medium"
        },
        "state": "starting",
        "active_turn_id": "1c218e55-666e-4775-bd54-f67e08284517",
        "last_turn_id": "1c218e55-666e-4775-bd54-f67e08284517",
        "last_seq": 1,
        "created_at": 1798329600000,
        "updated_at": 1798329600001,
        "error_code": null
      },
      "turns": [
        {
          "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
          "turn_id": "1c218e55-666e-4775-bd54-f67e08284517",
          "turn_no": 1,
          "state": "starting",
          "model": "model-a",
          "reasoning_effort": "high",
          "started_at": null,
          "finished_at": null,
          "usage": null,
          "error_code": null,
          "items": [
            {
              "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
              "turn_id": "1c218e55-666e-4775-bd54-f67e08284517",
              "item_id": "i1",
              "type": "user_message",
              "state": "completed",
              "order": 1,
              "revision": 1,
              "created_at": 1798329600001,
              "updated_at": 1798329600001,
              "content": {
                "format": "text",
                "text": "分析项目"
              },
              "has_detail": false
            }
          ],
          "items_page": {
            "has_before": false,
            "before_cursor": null,
            "has_after": false,
            "after_cursor": null
          }
        }
      ],
      "page": {
        "has_before": false,
        "before_cursor": null,
        "has_after": false,
        "after_cursor": null
      },
      "current_requests": [],
      "sync_cursor": "c1"
    }
  }
}
```

## 14. `ai.session.unsubscribe`

释放本连接上的会话订阅或列表监听。响应后不得产生新推送，客户端丢弃已在途的旧帧。连接关闭自动释放全部订阅。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `subscription_id` | `string` | 由本连接的 subscribe 或 list 返回。 |

**返回值**　`{unsubscribed: boolean}`。true 表示刚释放，重复取消或未知 ID 返回 false。其他窗口、已受理任务和原生上下文不受影响。

**请求示例**

```json
{
  "type": "request",
  "id": "r14",
  "method": "ai.session.unsubscribe",
  "params": {
    "subscription_id": "sub1"
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r14",
  "result": {
    "unsubscribed": true
  }
}
```

## 15. `ai.session.send`

提交新一轮任务。先按 session_id 和 turn_id 查重，再合并配置并获取租约。另一轮正在执行返回 busy。原生上下文无法恢复时返回 resume_unavailable，不自动新建线程。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `session_id` | `string` | 目标设备内的会话 ID，须可见且有权访问。 |
| `turn_id` | `UUID` | 客户端为新一轮生成非零 UUID。网络结果未知时保留原值。 |
| `input` | `object` | 首版仅支持文本对象。 |
| `input.text` | `string` | 去空白后非空。保留原始内容，整个请求受握手帧上限约束。 |
| `options?` | `Config` | 单轮覆盖，不写回会话。不传则使用会话和提供方默认值。 |

**返回值**　`Turn`，表示已受理或同一轮次的最新状态，不代表执行完成。相同 ID、原始输入和选项返回已有轮次，不重复执行。内容不同返回 conflict。推送可以先于本响应到达。

**请求示例**

```json
{
  "type": "request",
  "id": "r15",
  "method": "ai.session.send",
  "params": {
    "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
    "turn_id": "1c218e55-666e-4775-bd54-f67e08284517",
    "input": {
      "text": "分析项目"
    },
    "options": {
      "reasoning_effort": "high"
    }
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r15",
  "result": {
    "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
    "turn_id": "1c218e55-666e-4775-bd54-f67e08284517",
    "turn_no": 1,
    "state": "starting",
    "model": "model-a",
    "reasoning_effort": "high",
    "started_at": null,
    "finished_at": null,
    "usage": null,
    "error_code": null
  }
}
```

## 16. `ai.session.cancel`

请求停止指定轮次。只影响该轮，不能据会话当前状态误取消新任务。取消与完成并发时以持久化终态为准。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `session_id` | `string` | 目标设备内的会话 ID，须可见且有权访问。 |
| `turn_id` | `UUID` | 要取消的轮次，须属于当前会话。 |

**返回值**　`Turn`。通常先返回 cancelling，实际停止后推送终态。已结束则返回已有终态，未知轮次返回 not_found。

**请求示例**

```json
{
  "type": "request",
  "id": "r16",
  "method": "ai.session.cancel",
  "params": {
    "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
    "turn_id": "1c218e55-666e-4775-bd54-f67e08284517"
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r16",
  "result": {
    "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
    "turn_id": "1c218e55-666e-4775-bd54-f67e08284517",
    "turn_no": 1,
    "state": "cancelling",
    "model": "model-a",
    "reasoning_effort": "high",
    "started_at": 1798329600002,
    "finished_at": null,
    "usage": null,
    "error_code": null
  }
}
```

## 17. `ai.session.respond`

当前适配器未开放交互审批。下方是扩展契约，未协商时调用返回 unsupported_method。

可选交互能力。仅处理当前有权响应且未过期的审批或输入请求。目标 Host 重新校验执行策略，用户同意不能越过设备授权。

| 入参 | 类型 | 约束与默认值 |
| --- | --- | --- |
| `session_id` | `string` | 目标设备内的会话 ID，须可见且有权访问。 |
| `turn_id` | `UUID` | 请求所属轮次。 |
| `request_id` | `string` | 从 current_requests 或 request.updated 取得，不能使用 RPC id。 |
| `answer` | `object` | 仅允许与请求类型匹配的一个字段。 |
| `answer.choice?` | `string` | 审批时必填，必须来自该请求的 choices，不能传任意权限规则。 |
| `answer.text?` | `string` | 输入请求时必填，非空文本。 |

**返回值**　`{request_id, state:"answered", turn_id}`。相同请求和答案幂等返回，答案不同、已过期或已取消返回 conflict，无权操作返回 forbidden。后续执行状态通过订阅获取。

**请求示例**

```json
{
  "type": "request",
  "id": "r17",
  "method": "ai.session.respond",
  "params": {
    "session_id": "01941f29-7c72-7b31-8d43-9ee5837f28c1",
    "turn_id": "1c218e55-666e-4775-bd54-f67e08284517",
    "request_id": "q1",
    "answer": {
      "choice": "deny"
    }
  }
}
```

**响应示例**

```json
{
  "type": "response",
  "id": "r17",
  "result": {
    "request_id": "q1",
    "state": "answered",
    "turn_id": "1c218e55-666e-4775-bd54-f67e08284517"
  }
}
```

## 18. `ai.session.outline`

按轮次升序读取当前会话的目录，沿用历史读取权限。必填 `session_id`，可选 `limit` 为 1 至 100，默认 100。默认返回最近一页。`around_turn`（从 1 开始的轮次号）、`before`、`after` 三选一或均省略。翻页使用上次响应中对应方向的游标，跨设备、会话、索引代次或混用历史消息游标返回 `invalid_cursor`。

问题最多 100 字，回答预览最多 200 字，可能为空。目录不含工具详情。点击条目时将 `turn_no` 作为 `ai.session.history` 的 `around_turn` 读取正文。

```json
{"type":"request","id":"q18","method":"ai.session.outline","params":{"session_id":"s1","around_turn":1}}
```

```json
{"type":"response","id":"q18","result":{"session_id":"s1","total":1,"turns":[{"turn_id":"t1","turn_no":1,"question":"如何查看报表？","answer_preview":"打开项目中的报表文件。","state":"completed","failed":0,"started_at":1700000000000,"finished_at":1700000001000}],"page":{"before_cursor":null,"after_cursor":null,"has_before":false,"has_after":false}}}
```
