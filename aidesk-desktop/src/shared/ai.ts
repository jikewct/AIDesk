import type {
  ProviderUsage,
  AccountSelection,
  AccountAction,
  AIChat,
  AIConfig,
  AIHistoryQuery,
  AIOutlineQuery,
  AIOutline,
  AIMessage,
  AIModel,
  AIProvider,
  AISession,
  AIProviderInfo,
  AISend,
  ProjectSession
} from '@aidesk/runtime-sdk'
import type { ProjectOwner } from './api'
export type AIContext = ProjectOwner & { projectId: string }
export type ChatContext = AIContext & { sessionId: string }
export interface DesktopAI {
  accountRequest<T>(
    owner: ProjectOwner,
    action: AccountAction,
    params?: Record<string, unknown>
  ): Promise<T>
  openAccountLogin(owner: ProjectOwner, loginId: string): Promise<void>
  usage(
    owner: ProjectOwner,
    provider: AIProvider,
    account?: AccountSelection
  ): Promise<ProviderUsage>
  opened(c: AIContext & { sessionId?: string }): Promise<void>
  providers(c: AIContext): Promise<AIProviderInfo[]>
  list(c: AIContext): Promise<ProjectSession[]>
  create(
    c: AIContext,
    title: string,
    provider?: AIProvider,
    config?: { model?: string; reasoning_effort?: string },
    account?: AccountSelection
  ): Promise<ProjectSession>
  rename(c: ChatContext, title: string): Promise<ProjectSession>
  remove(c: ChatContext): Promise<void>
  send(c: ChatContext, options: AISend): ReturnType<AIChat['send']>
  models(
    c: AIContext,
    provider: AIProvider,
    refresh?: boolean,
    account?: AccountSelection
  ): Promise<AIModel[]>
  configure(c: ChatContext, config: AIConfig): Promise<AISession>
  outline(c: ChatContext, q: AIOutlineQuery): Promise<AIOutline | null>
  history(c: ChatContext, q: AIHistoryQuery): ReturnType<AIChat['history']>
  item(c: ChatContext, id: string, revision: number, offset: number): ReturnType<AIChat['item']>
  subscribe(
    c: ChatContext,
    receive: (message: AIMessage) => void,
    error: (msg: string) => void,
    force: boolean
  ): () => void
  watch(
    c: AIContext,
    receive: (sessions: AISession[]) => void,
    error: (msg: string) => void
  ): () => void
  cancel(c: ChatContext, turnId: string): ReturnType<AIChat['cancel']>
}
export const projectPathErrors = {
  project_dir_missing:
    '找不到项目目录。若目录已移动或改名，请在「新建项目」中选择新位置。若要继续原会话，请恢复原目录及其中的 .ai 文件夹。',
  project_not_directory: '项目路径指向文件，或上级路径中有一项不是文件夹。请选择有效的项目目录。',
  project_access_denied: '没有权限读取项目目录。请在项目所在设备上允许 AIDesk 访问该文件夹。',
  transcript_dir_invalid:
    '无法创建会话。.ai 和 .ai/sessions 必须是普通文件夹，不能是文件或符号链接。',
  transcript_create_failed:
    '无法在项目的 .ai/sessions 中创建会话记录。请检查目录写入权限和磁盘剩余空间。',
  path_unavailable:
    '无法访问项目目录或写入会话记录。请检查目录是否存在，以及 .ai/sessions 是否可写。'
}

export const aiErrors: Record<string, string> = {
  account_not_found: '目标设备上找不到此 Codex 账户。',
  account_deleted: '此账户已删除，原会话保留，不能自动换账户续聊。',
  account_locked: '已有原生会话，首版不支持更换账户。请新建聊天。',
  account_identity_mismatch: '登录的账户或工作区不一致，原凭据已保留。请添加为新账户。',
  account_scope_mismatch: '此执行环境不支持使用指定的托管账户。',
  account_unavailable: '账户目录或凭据状态不可用，请检查执行设备。',
  account_login_failed: 'Codex 登录未完成，请重新发起。',
  account_login_timeout: '登录或确认已超时，请重新发起。',
  account_login_cancelled: '登录已取消。',
  usage_limit_exceeded: '当前 AI 账号的使用额度已用尽。请查看下方额度和重置时间，或切换智能体。',
  rate_limited: '当前请求过于频繁，请稍后重试。',
  context_limit_exceeded: '对话上下文已超出模型限制，请新建对话。',
  model_unavailable: '当前模型不可用，请选择其他模型。',
  usage_unsupported: '该智能体暂不支持查询额度。',
  provider_unavailable: '目标设备没有可用的 AI 程序，请检查安装及启动配置。',
  provider_auth_required: '请在目标设备登录对应的 AI 服务。',
  provider_mismatch: '此会话已绑定其他提供方，请新建对话。',
  resume_unavailable: '无法恢复原会话，请检查目标设备的登录状态和历史记录。',
  forbidden: '目标设备未授权 AI 访问或未配置远程 AI 启动器。',
  approval_required: '此操作需要审批，当前 Runtime 暂不支持交互审批。',
  disconnected: 'AI 连接已断开，请检查网络并确认两端 Runtime 都支持 AI V2。',
  network_error: '无法连接目标设备，请检查网络和 Runtime 状态。',
  busy: '会话或项目正在运行，请稍后重试。',
  conflict: '设备身份或请求内容已变化，请刷新确认。',
  not_found: '项目或会话已移除，请刷新列表。',
  ...projectPathErrors,
  transcript_error: '会话记录不可用，请检查项目中的 .ai 目录。',
  method_not_found: '请升级并重启目标设备上的 Runtime。',
  unsupported_version: 'AI 协议版本不兼容，请更新并重启目标设备的 Runtime。',
  unsupported_method: '目标设备缺少所需的 AI 接口，请更新并重启 Runtime。',
  invalid_params: '请检查模型 ID、消息长度和会话参数。',
  provider_error: 'AI 执行失败，请检查目标设备的 AI 登录与网络连接。',
  timeout: '请求超时，请重新连接确认执行状态。'
}
