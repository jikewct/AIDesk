import {useEffect,useRef,useState} from 'react'
import type {AIProvider,AIProviderInfo} from '@aidesk/runtime-sdk'
import {followEvents} from '@aidesk/runtime-sdk/stream'
import {useDesk,type Tab} from '../../store/workspace'
import {aiContext,bindSession,recordRun,refreshSessions,stillCurrent} from '../../store/sessions'
import {projectError} from '../../store/projects'
import {applyEvents,transcript} from './runtime-events'

export function useRuntimeChat(tab:Tab|undefined,visible:boolean){
 const task=useDesk(s=>s.tasks.find(t=>t.id===tab?.taskId))
 const device=useDesk(s=>s.machines.find(m=>m.id===task?.machineId))
 const scope=useDesk(s=>tab?.machineId==='local'?undefined:s.account?.scope)
 const [providers,setProviders]=useState<AIProviderInfo[]>([])
 const [choice,choose]=useState<AIProvider>('codex')
 const [model,setModel]=useState('')
 const [problem,setProblem]=useState('')
 const [probeError,setProbeError]=useState('')
 const [probing,setProbing]=useState(true)
 const [loading,setLoading]=useState(!!tab?.sessionId)
 const [revision,reload]=useState(0)
 const [probe,reprobe]=useState(0)
 const [view,setView]=useState(transcript)
 const cache=useRef(view)
 const id=tab?.sessionId
 const key='aidesk-provider-'+task?.endpointId
 const provider=view.provider??choice
 const info=providers.find(p=>p.provider===provider)
 const remote=tab?.machineId!=='local'
 const online=!remote||device?.status==='online'
 useEffect(()=>{
  if(!task?.projectId||!tab||!online)return
  let live=true
  setProbing(true)
  setProbeError('')
  void window.desk.ai.providers(aiContext(task,scope)).then(list=>{
   if(!live)return
   setProviders(list)
   const preferred=localStorage.getItem(key)
   choose(list.find(p=>p.installed&&p.provider===preferred)?.provider??list.find(p=>p.installed)?.provider??'codex')
  }).catch(e=>{if(live)setProbeError(projectError(e))}).finally(()=>{if(live)setProbing(false)})
  return ()=>{live=false}
 },[tab?.id,task?.projectId,scope,online,probe])
 useEffect(()=>{
  if(!tab||!task?.projectId||!id||!online)return
  const c={...aiContext(task,scope),sessionId:id}
  const controller=new AbortController()
  let timer:ReturnType<typeof setTimeout>
  async function sync(){
   try{
    const status=await window.desk.ai.status(c)
    if(controller.signal.aborted||!stillCurrent(c))return
    if(status.lastSeq<cache.current.seq)cache.current=transcript()
    const stream=followEvents({events:opts=>window.desk.ai.events(c,opts?.afterSeq??0,opts?.waitMs??0)},controller.signal,cache.current.seq)
    for await(const page of stream){
     if(controller.signal.aborted||!stillCurrent(c))return
     const next=applyEvents(cache.current,page.events)
     next.provider??=status.provider
     cache.current=next
     setView(next)
     setProblem('')
     if(page.hasMore)continue
     setLoading(false)
     recordRun(task!,c.sessionId,next.status)
     if(!next.turnId){
      if(page.events.length)void refreshSessions(task!).catch(()=>{})
      break
     }
    }
   }catch(e){
    if(controller.signal.aborted)return
    setProblem(projectError(e))
    setLoading(false)
    if(/连接|超时|网络|暂不可用/.test(projectError(e)))timer=setTimeout(sync,3500)
   }
  }
  void sync()
  return ()=>{controller.abort();clearTimeout(timer)}
 },[tab?.id,id,task?.projectId,scope,online,revision,visible])
 async function send(text:string){
  if(!task||!tab)return
  const owner=aiContext(task,scope)
  let sessionId=id
  if(!sessionId){
   const session=await window.desk.ai.create(owner,Array.from(text.trim().replace(/\s+/g,' ')).slice(0,42).join(''))
   if(!stillCurrent(owner))return
   bindSession(tab.id,session)
   sessionId=session.id
   void refreshSessions(task).catch(()=>{})
  }
  const c={...owner,sessionId}
  const turnId=crypto.randomUUID()
  setProblem('')
  try{
   await window.desk.ai.send(c,{text,turnId,provider,model:model.trim()||undefined})
  }catch(error){
   const status=await window.desk.ai.status(c).catch(()=>undefined)
   if(status?.lastTurnId!==turnId)throw error
  }finally{
   reload(n=>n+1)
  }
  recordRun(task,sessionId,'running')
  setLoading(true)
 }
 async function stop(){
  if(task&&id&&view.turnId)await window.desk.ai.cancel({...aiContext(task,scope),sessionId:id},view.turnId)
 }
 function retry(){setProblem('');reprobe(n=>n+1);reload(n=>n+1)}
 const remoteNotice=provider==='codex'
  ?'远程 Codex 不可用。请检查目标设备的隔离启动器 AIDESK_REMOTE_CODEX_BIN。若信任同账号下的全部设备，也可设置 AIDESK_ALLOW_ACCOUNT_CODEX=1 并重启 Runtime，使用已登录的本机 Codex。'
  :'远程 Claude Code 不可用。请在目标设备上将 AIDESK_REMOTE_CLAUDE_BIN 指向可信的隔离启动器，重启 Runtime 后重试。'
 const notice=!online?'设备离线，恢复连接后将继续同步。':problem||probeError||(!probing&&!info?.installed?
  remote?remoteNotice:'本机未检测到此 AI 服务，请检查安装或切换提供方。':'')
 return {view,loading:online&&(loading||(!id&&probing)),ready:online&&!problem&&!probeError&&!!info?.installed&&!probing,notice,send,stop,retry,device,providers,provider,model,setModel,
  select:(p:AIProvider)=>{choose(p);localStorage.setItem(key,p);setModel('')}}
}
