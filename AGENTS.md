# 工作原则

- 先用已有信息，只读取和检索必要内容。自主处理常规细节，关键歧义或高风险操作再询问。
- 保持改动聚焦，执行与风险相称的验证。简短汇报结果、验证情况和必要提醒。
- Electron 和 TypeScript SDK 位于 AIDeskUI，Rust 工作区位于 AIDeskRuntime。涉及通信协议时同步检查两端和相关测试。
- 从根目录运行 npm test。跨端联调用 npm run smoke，使用隔离的数据目录，避免中断现有 Host。
- remote-control 是独立子模块。提交前分别核对主仓库与子模块的状态。
