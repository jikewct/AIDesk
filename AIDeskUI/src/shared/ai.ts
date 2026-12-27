import type {AIChat,AIProviderInfo,AISend,ProjectSession} from '@aidesk/runtime-sdk'
import type {ProjectOwner} from './api'
export type AIContext=ProjectOwner & {projectId:string}
export type ChatContext=AIContext & {sessionId:string}
export interface DesktopAI{
 providers(c:AIContext):Promise<AIProviderInfo[]>
 list(c:AIContext):Promise<ProjectSession[]>
 create(c:AIContext,title:string):Promise<ProjectSession>
 rename(c:ChatContext,title:string):Promise<ProjectSession>
 remove(c:ChatContext):Promise<void>
 send(c:ChatContext,options:AISend):ReturnType<AIChat['send']>
 status(c:ChatContext):ReturnType<AIChat['status']>
 events(c:ChatContext,after:number,wait:number):ReturnType<AIChat['events']>
 cancel(c:ChatContext,turnId:string):ReturnType<AIChat['cancel']>
}
export const aiErrors:Record<string,string>={
 provider_unavailable:'目标设备没有可用的 AI 程序，请检查安装及启动配置。',
 provider_auth_required:'请在目标设备登录对应的 AI 服务。',
 provider_mismatch:'此会话已绑定其他提供方，请新建对话。',
 resume_unavailable:'无法恢复原会话，请检查目标设备的登录状态和历史记录。',
 forbidden:'目标设备未授权 AI 访问或未配置远程 AI 启动器。',
 approval_required:'此操作需要审批，当前 Runtime 暂不支持交互审批。',
 network_error:'无法连接目标设备，请检查网络和 Runtime 状态。',
 busy:'会话或项目正在运行，请稍后重试。',
 conflict:'设备身份或请求内容已变化，请刷新确认。',
 not_found:'项目或会话已移除，请刷新列表。',
 path_unavailable:'项目目录不可用或无法写入会话记录。',
 transcript_error:'会话记录不可用，请检查项目中的 .ai 目录。',
 method_not_found:'请升级并重启目标设备上的 Runtime。',
 unsupported_version:'目标设备的 Runtime 尚不支持 AI 对话。',
 invalid_params:'请检查模型 ID、消息长度和会话参数。',
 provider_error:'AI 执行失败，请检查目标设备的 AI 登录与网络连接。',
 timeout:'请求超时，请重新连接确认执行状态。'
}
