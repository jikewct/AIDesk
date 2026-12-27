import {useRef,useState} from 'react'
import {Check,ChevronDown,MessageSquare} from 'lucide-react'
import {FloatingPopup} from '../ui/FloatingPopup'
import type {useRuntimeChat} from './useRuntimeChat'
export const providerName=(p:string)=>p==='claude_code'?'Claude Code':'Codex'
export function ProviderPicker({chat,disabled}:{chat:ReturnType<typeof useRuntimeChat>;disabled:boolean}){
 const anchor=useRef<HTMLButtonElement>(null)
 const [open,setOpen]=useState(false)
 const [model,setModel]=useState('')
 const provider=chat.provider
 return <>
 <button className="chat-model-trigger ai-provider" ref={anchor} disabled={disabled} title="选择 AI 和模型" aria-expanded={open} onClick={()=>{setModel(chat.model);setOpen(!open)}}>
 <MessageSquare/><span>{providerName(provider)} · {chat.model||chat.view.model||'默认模型'}</span><ChevronDown/>
 </button>
 {open&&<FloatingPopup label="选择 AI 和模型" role="dialog" placement="top-start" width={294} anchor={anchor.current} className="ai-picker" onClose={()=>setOpen(false)}>
 <header>在 {chat.device?.name} 上运行</header>
 {(['codex','claude_code'] as const).map(p=>{
 const item=chat.providers.find(t=>t.provider===p)
 return <button key={p} disabled={!item?.installed||!!chat.view.provider&&provider!==p} onClick={()=>{if(provider!==p){chat.select(p);setModel('')}}}>
 {providerName(p)}<small>{!item?.installed?'不可用':item.version}</small>{p===provider&&<Check/>}</button>
 })}
 {chat.view.provider&&<p>切换 AI 提供方需新建会话</p>}
 <form onSubmit={e=>{e.preventDefault();chat.setModel(model.trim());setOpen(false)}}>
 <input aria-label="模型 ID" maxLength={128} placeholder="模型 ID，留空使用默认模型" value={model} onChange={e=>setModel(e.target.value)}/>
 <button type="submit">应用</button>
 </form>
 </FloatingPopup>}
 </>
}
