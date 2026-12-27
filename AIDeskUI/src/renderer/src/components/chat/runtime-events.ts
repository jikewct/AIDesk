import type {AIEvent,AIProvider} from '@aidesk/runtime-sdk'
type AgentItem={id:string;kind:'user'|'assistant'|'tool';text:string;title?:string;timestamp:number;state:'completed'|'failed'|'running'|'interrupted'}
import {aiErrors} from '../../../../shared/ai'

export type Transcript={items:AgentItem[];provider?:AIProvider;model?:string;turnId?:string;status:'idle'|'running'|'error'|'interrupted';error?:string;seq:number}
export function transcript():Transcript{return {items:[],seq:0,status:'idle'}}
export function applyEvents(previous:Transcript,events:AIEvent[]){
 const view={...previous,items:[...previous.items]}
 for(const e of events){
  if(e.seq<=view.seq)continue
  view.seq=e.seq
  const item={id:String(e.seq),text:e.text??'',timestamp:e.ts*1000}
  switch(e.type){
   case 'turn.accepted':
    view.provider=e.provider;view.model=e.model;view.turnId=e.turnId;view.error=undefined;view.status='running'
    view.items.push({...item,kind:'user',state:'completed'})
    break
   case 'turn.started':view.model=e.model??view.model;break
   case 'assistant.delta':{
    const last=view.items.at(-1)
    if(last?.kind==='assistant'&&last.state==='running')view.items[view.items.length-1]={...last,text:last.text+item.text}
    else view.items.push({...item,kind:'assistant',state:'running'})
    break
   }
   case 'tool.started':view.items.push({...item,kind:'tool',title:e.tool||'调用工具',state:'running'});break
   case 'tool.finished':{
    const i=view.items.findLastIndex(t=>t.kind==='tool'&&t.state==='running'&&(!e.tool||e.tool===t.title))
    if(i>=0)view.items[i]={...view.items[i],state:'completed'}
    break
   }
   case 'turn.completed':case 'turn.cancelled':case 'turn.interrupted':case 'turn.failed':{
    const state=e.type==='turn.completed'?'completed':e.type==='turn.failed'?'failed':'interrupted'
    view.status=state==='completed'?'idle':state==='failed'?'error':'interrupted'
    view.turnId=undefined
    view.error=state==='failed'?(aiErrors[e.errorCode??'']??'执行失败，请检查目标设备。'):undefined
    view.items=view.items.map(t=>t.state==='running'?{...t,state}:t)
   }
  }
 }
 return view
}
