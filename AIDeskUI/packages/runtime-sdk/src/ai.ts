import {check,object,arrayOf} from './protocol.js'
export type AIProvider='codex'|'claude_code'
export type AISend={turnId:string;text:string;provider?:AIProvider;model?:string}
export type AIEvent={
 seq:number;ts:number;turnId:string;type:string;text?:string;provider?:AIProvider;model?:string;tool?:string;errorCode?:string
}
function provider(v:unknown):AIProvider{check(v==='codex'||v==='claude_code');return v}
function str(v:unknown){check(typeof v==='string');return v}
function optional(v:unknown){return v==null?undefined:str(v)}
function num(v:unknown){check(typeof v==='number'&&Number.isSafeInteger(v)&&v>=0);return v}
function info(value:unknown){
 const d=object(value)
 check(typeof d.installed==='boolean')
 return {provider:provider(d.provider),installed:d.installed,version:optional(d.version),authState:str(d.auth_state),capabilities:arrayOf(str)(d.capabilities)}
}
export type AIProviderInfo=ReturnType<typeof info>
function turn(value:unknown){
 const d=object(value)
 return {turnId:str(d.turn_id),provider:provider(d.provider),state:str(d.state)}
}
function status(value:unknown){
 const d=object(value)
 return {provider:d.provider==null?undefined:provider(d.provider),state:str(d.state),activeTurnId:optional(d.active_turn_id),lastTurnId:optional(d.last_turn_id),lastSeq:num(d.last_seq),errorCode:optional(d.error_code)}
}
function event(value:unknown):AIEvent{
 const d=object(value)
 check(d.v===1)
 return {seq:num(d.seq),ts:num(d.ts),turnId:str(d.turn_id),type:str(d.type),text:optional(d.text),tool:optional(d.tool),model:optional(d.model),provider:d.provider==null?undefined:provider(d.provider),errorCode:optional(d.error_code)}
}
function page(value:unknown){
 const d=object(value)
 check(typeof d.has_more==='boolean')
 return {events:arrayOf(event)(d.events),nextSeq:num(d.next_seq),hasMore:d.has_more}
}
export function aiClient(call:<T>(method:string,decode:(v:unknown)=>T,params:object,read?:boolean)=>Promise<T>){
 return {
  providers:()=>call('ai.providers',arrayOf(info),{},true),
  session(projectId:string,sessionId:string){
    const ids={project_id:projectId,session_id:sessionId}
    return {
     send:({text,turnId,provider,model}:AISend)=>call('ai.send',turn,{...ids,text,turn_id:turnId,provider,model}),
     status:()=>call('ai.status',status,ids,true),
     cancel:(turnId:string)=>call('ai.cancel',turn,{...ids,turn_id:turnId}),
     events:({afterSeq=0,waitMs=0,limit=100}={})=>call('ai.events',page,{...ids,after_seq:afterSeq,wait_ms:waitMs,limit},true)
    }
  }
 }
}
export type AIChat=ReturnType<ReturnType<typeof aiClient>['session']>
