import type {ProjectSession} from '@aidesk/runtime-sdk'
import type {AIContext} from '../../../shared/ai'
import {useDesk,type Task} from './workspace'
import {create} from 'zustand'

export function aiContext(task:Task,scope=useDesk.getState().account?.scope):AIContext{
 if(!task.endpointId||!task.projectId)throw Error('请先刷新项目列表。')
 return {machineId:task.machineId,endpointId:task.endpointId,projectId:task.projectId,scope:task.machineId==='local'?undefined:scope}
}
export function stillCurrent(c:AIContext){
 const s=useDesk.getState()
 return (c.machineId==='local'||s.account?.scope===c.scope)&&s.tasks.some(t=>t.endpointId===c.endpointId&&t.projectId===c.projectId)
}
const latest=new Map<string,symbol>()
export async function refreshSessions(task:Task){
 const c=aiContext(task)
 const key=task.id
 const token=Symbol()
 latest.set(key,token)
 try{
  const sessions=await window.desk.ai.list(c)
  if(latest.get(key)===token&&stillCurrent(c))useDesk.setState(state=>({
    tasks:state.tasks.map(t=>t.id===key?{...t,sessions}:t),
    tabs:state.tabs.map(tab=>{
      if(tab.taskId!==key||!tab.sessionId)return tab
      const item=sessions.find(v=>v.id===tab.sessionId)
      return item&&item.title!==tab.title?{...tab,title:item.title}:tab
    })
  }))
  return sessions
 }finally{if(latest.get(key)===token)latest.delete(key)}
}
export function bindSession(tabId:string,item:ProjectSession){
 useDesk.setState(state=>({tabs:state.tabs.map(tab=>tab.id===tabId?{...tab,sessionId:item.id,title:item.title}:tab)}))
}
export const useRunStates=create<Record<string,string>>(()=>({}))
export function runKey(task:Task,id:string){
 return JSON.stringify([task.machineId==='local'?'':useDesk.getState().account?.scope,task.id,id])
}
export function recordRun(task:Task,id:string,state:string){
 const key=runKey(task,id)
 if(useRunStates.getState()[key]!==state)useRunStates.setState({[key]:state})
}
