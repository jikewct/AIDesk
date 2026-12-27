import type {AIChat} from './ai.js'

// One outstanding poll per view. Abandoning a view never cancels the Host turn.
export async function* followEvents(chat:Pick<AIChat,'events'>,signal:AbortSignal,afterSeq=0){
 let waitMs=0
 while(!signal.aborted){
  const page=await chat.events({afterSeq,waitMs})
  if(signal.aborted)return
  const events=page.events.filter(event=>{
   if(event.seq<=afterSeq)return false
   if(event.seq!==afterSeq+1)throw Error('会话记录缺失，请重新打开会话。')
   afterSeq=event.seq
   return true
  })
  if(page.nextSeq!==afterSeq||(!events.length&&page.hasMore))throw Error('会话游标无效。')
  yield {...page,events}
  waitMs=page.hasMore?0:4000
 }
}
