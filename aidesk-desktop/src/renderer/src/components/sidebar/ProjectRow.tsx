import {useEffect,useRef,useState} from 'react'
import {ChevronRight,Folder,MessageSquare,Plus,Pencil,Trash2,SquareTerminal,Check,LoaderCircle,CircleAlert,Pause} from 'lucide-react'
import type {ProjectSession} from '@aidesk/runtime-sdk'
import {useDesk,type Task} from '../../store/workspace'
import {projectError} from '../../store/projects'
import {aiContext,recordRun,refreshSessions,runKey,stillCurrent,useRunStates} from '../../store/sessions'
import {FloatingPopup} from '../ui/FloatingPopup'

function Conversation({task,item,active,openMenu}:{task:Task;item:ProjectSession;active:boolean;openMenu:(e:React.MouseEvent<HTMLButtonElement>)=>void}){
 const state=useRunStates(s=>s[runKey(task,item.id)])
 const running=state==='running'
 const Icon=running?LoaderCircle:state==='error'?CircleAlert:state==='interrupted'?Pause:state==='idle'?Check:MessageSquare
 const label=running?'执行中':state==='error'?'失败':state==='interrupted'?'已停止':state==='idle'?'已完成':'会话'
 return <button className={'project-session '+(active?'current':'')} onContextMenu={openMenu} title={item.title} aria-current={active?'page':undefined} onClick={()=>useDesk.getState().createChat(task.id,item.id,item.title)}>
 <Icon aria-label={label} className={running?'spin':''}/><span>{item.title}</span><time>{new Date(item.updatedAt*1000).toLocaleDateString('zh-CN',{month:'numeric',day:'numeric'})}</time></button>
}
export function ProjectRow({task,online,query}:{task:Task;online:boolean;query:string}){
 const {target,activeByTask,tabs,select,editTask,createChat,create}=useDesk()
 const aiReady=useDesk(s=>online && !!task.endpointId &&
   s.machines.find(m=>m.id===task.machineId)?.endpointId===task.endpointId &&
   !s.machines.find(m=>m.id==='local')?.legacyAiHost)
 const scope=useDesk(s=>task.machineId==='local'?undefined:s.account?.scope)
 const selected=target.taskId===task.id
 const running=tabs.filter(t=>t.taskId===task.id&&t.kind==='terminal'&&!t.ended).length
 const key='aidesk-expanded-'+(task.machineId==='local'?'local':useDesk.getState().account?.scope)+'-'+task.id
 const [expanded,expand]=useState(()=>localStorage.getItem(key)==='1'||selected)
 const [all,showAll]=useState(false)
 const [error,setError]=useState('')
 const [menu,setMenu]=useState<{point:{x:number;y:number};anchor:HTMLElement;session?:ProjectSession}>()
 const [edit,setEdit]=useState<{item:ProjectSession;remove:boolean}>()
 const [busy,setBusy]=useState(false)
 const dialog=useRef<HTMLDialogElement>(null)
 const sessions=task.sessions??[]
 const filtered=query?sessions.filter(s=>s.title.toLowerCase().includes(query.toLowerCase())):sessions
 const shown=!!query||expanded
 // 收起项目后也要同步已打开标签的状态，避免后台会话结束后图标仍在旋转。
 const watchSessions=shown||tabs.some(t=>t.taskId===task.id&&t.kind==='ai'&&t.sessionId)
 const recent=(all||query?filtered:filtered.slice(0,5))
 const active=tabs.find(t=>t.id===activeByTask[task.id])?.sessionId
 function toggle(value:boolean){expand(value);localStorage.setItem(key,value?'1':'0')}
 useEffect(()=>{if(selected)toggle(true)},[selected])
 useEffect(()=>{
  setError('')
  if(!task.projectId||!aiReady)return
  let live=true
  void refreshSessions(task).catch(e=>{if(live)setError(projectError(e))})
  return ()=>{live=false}
 },[task.projectId,task.endpointId,scope,aiReady,expanded])
  useEffect(() => {
    if (!aiReady || !watchSessions || !task.projectId) return
    const owner = aiContext(task)
    return window.desk.ai.watch(
      owner,
      (items) => {
        if (!stillCurrent(owner)) return
        setError('')
        for (const item of items) {
          const state = item.active_turn_id
            ? 'running'
            : item.state === 'failed'
              ? 'error'
              : ['cancelled', 'interrupted'].includes(item.state)
                ? 'interrupted'
                : item.state === 'completed'
                  ? 'idle'
                  : 'new'
          recordRun(task, item.session_id, state)
        }
        const current = useDesk.getState().tasks.find((t) => t.id === task.id)?.sessions ?? []
        if (
          items.some((x, i) => x.session_id !== current[i]?.id || x.title !== current[i]?.title) ||
          (items.length < 100 && current.length !== items.length)
        )
          void refreshSessions(task).catch(() => {})
      },
      (e) => setError(projectError(e))
    )
  }, [task.projectId, task.endpointId, scope, watchSessions, aiReady])
 useEffect(()=>{if(edit)dialog.current?.showModal()},[edit])
 function openMenu(e:React.MouseEvent<HTMLButtonElement>,session?:ProjectSession){
  e.preventDefault()
  setMenu({point:{x:e.clientX,y:e.clientY},anchor:e.currentTarget,session})
 }
 function chat(){toggle(true);createChat(task.id);setMenu(undefined)}
 function projectAction(mode:'rename'|'delete'){setMenu(undefined);editTask({machineId:task.machineId,taskId:task.id,mode})}
 function sessionAction(remove:boolean){if(menu?.session){setError('');setEdit({item:menu.session,remove})}setMenu(undefined)}
 async function submit(e:React.FormEvent<HTMLFormElement>){
  e.preventDefault()
  if(!edit||busy)return
  setBusy(true);setError('')
  const {item,remove}=edit
  try{
   const c={...aiContext(task),sessionId:item.id}
   if(remove){
    await window.desk.ai.remove(c)
    if(!stillCurrent(c))return
    for(const tab of useDesk.getState().tabs)if(tab.taskId===task.id&&tab.sessionId===item.id)useDesk.getState().close(tab.id)
   }else{
    const title=String(new FormData(e.currentTarget).get('title')).trim()
    if(!title)throw Error('请输入会话名称。')
    await window.desk.ai.rename(c,title)
   }
   setEdit(undefined)
   await refreshSessions(task)
  }catch(e){setError(projectError(e))}finally{setBusy(false)}
 }
 return <>
 <div className={'task-row '+(selected?'selected':'')} data-task-id={task.id}>
 <button className="session-toggle" title={shown?'折叠项目':'展开项目'} aria-expanded={shown} onClick={()=>toggle(!expanded)}><ChevronRight className={shown?'expanded':''}/></button>
 <button className="task-select" aria-current={selected?'page':undefined} title={task.name} onContextMenu={e=>openMenu(e)} onClick={()=>{select({machineId:task.machineId,taskId:task.id});toggle(true)}}>
 <Folder/><span className="task-copy"><span>{task.name}</span><small>{sessions.length} 个 AI 会话 · {running} 个终端</small></span></button>
 <div className="task-actions">
 <button disabled={!task.projectId} title={'在 '+task.name+' 新建对话'} onClick={chat}><Plus/></button>
 <button title={'重命名 '+task.name} onClick={()=>projectAction('rename')}><Pencil/></button>
 <button title={'删除 '+task.name} onClick={()=>projectAction('delete')}><Trash2/></button>
 </div></div>
 {shown&&<>
 {recent.map(item=><Conversation key={item.id} task={task} item={item} active={selected&&active===item.id} openMenu={e=>openMenu(e,item)}/>)}
 {!query&&sessions.length>5&&<button className="more-sessions" onClick={()=>showAll(!all)}>{all?'收起':'查看全部 '+sessions.length+' 个会话'}</button>}
 {error&&!edit&&<div className="device-warning">{error}</div>}
 </>}
 {menu&&<FloatingPopup anchor={menu.anchor} point={menu.point} label={menu.session?'会话操作':'项目操作'} onClose={()=>setMenu(undefined)}>
 {menu.session?<><button role="menuitem" onClick={()=>sessionAction(false)}><Pencil/>重命名会话</button><button role="menuitem" onClick={()=>sessionAction(true)}><Trash2/>移除会话</button></>:<>
 <button role="menuitem" disabled={!task.projectId} onClick={chat}><MessageSquare/>新建 AI 对话</button>
 <button role="menuitem" disabled={!online} onClick={()=>{select({machineId:task.machineId,taskId:task.id});create(task.id);setMenu(undefined)}}><SquareTerminal/>新建终端</button>
 <button role="menuitem" onClick={()=>projectAction('rename')}><Pencil/>重命名项目</button>
 <button role="menuitem" onClick={()=>projectAction('delete')}><Trash2/>移除项目</button></>}
 </FloatingPopup>}
 {edit&&<dialog ref={dialog} className="task-dialog" aria-label={edit.remove?'移除会话':'重命名会话'} onCancel={e=>{if(busy)e.preventDefault();else setEdit(undefined)}}>
 <form onSubmit={submit}><header><strong>{edit.remove?'移除会话':'重命名会话'}</strong></header>
 {edit.remove?<p>从项目中移除「{edit.item.title}」？已保存的会话文件将保留。</p>:<label>会话名称<input name="title" required maxLength={80} autoFocus defaultValue={edit.item.title}/></label>}
 {error&&<p role="alert" className="form-error">{error}</p>}
 <footer><button type="button" disabled={busy} onClick={()=>setEdit(undefined)}>取消</button><button disabled={busy} className={edit.remove?'danger':'primary'}>{edit.remove?'移除':'保存'}</button></footer>
 </form></dialog>}
 </>
}
