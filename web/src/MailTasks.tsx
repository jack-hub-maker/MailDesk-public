import { useEffect, useState } from 'react';
import { CalendarDays, MailOpen } from 'lucide-react';
import { request } from './inbox-request';
import type { SourceMail } from './SummaryBatches';

export interface Candidate {id:string;title:string;dueDate:string|null;saved:boolean}
const headers={'Content-Type':'application/json','X-MailDesk-Request':'web'};

export function TaskSelection({turn,items,onExpired}:{turn:string;items:Candidate[];onExpired:()=>void}) {
  const [checked,setChecked]=useState<string[]>([]),[saved,setSaved]=useState<string[]>([]);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  async function save() {
    setBusy(true);setError('');
    try {
      await request('chat/'+turn+'/tasks',onExpired,{method:'POST',headers,body:JSON.stringify({ids:checked})});
      setSaved(previous=>[...previous,...checked]);setChecked([]);
    } catch(e) {setError((e as Error).message);}
    finally {setBusy(false);}
  }
  return <fieldset className="task-selection" disabled={busy}><legend>选择待办</legend>
    <div className="task-options">{items.map(item=>{
      const added=Boolean(item.saved)||saved.includes(item.id);
      return <label className="task-option" key={item.id}><input type="checkbox" disabled={added} checked={added||checked.includes(item.id)}
        onChange={e=>setChecked(e.target.checked?[...checked,item.id]:checked.filter(id=>id!==item.id))}/>
        <span className="task-copy">{item.title}
          {item.dueDate && <small><CalendarDays size={13} aria-hidden="true"/>截止 <time dateTime={item.dueDate}>{item.dueDate}</time></small>}
          {added && <small>已加入</small>}
        </span></label>;
    })}</div>
    <button type="button" className={checked.length?'primary':undefined} aria-busy={busy} disabled={!checked.length} onClick={()=>void save()}>
      {busy?'正在加入…':'确认加入我的待办'}{checked.length?'（'+checked.length+'）':''}
    </button>
    {error && <small role="alert">{error}</small>}
  </fieldset>;
}

interface Entry {id:string;title:string;dueDate:string|null;completed:boolean;messageId:string;subject:string;accountId:number;unread:boolean}
export function MailTasks({accountId,onRead,onExpired,onInbox}:{accountId:string;onRead:(source:SourceMail)=>void;onExpired:()=>void;onInbox:()=>void}) {
  const [items,setItems]=useState<Entry[]|null>(null),[error,setError]=useState(''),[attempt,setAttempt]=useState(0);
  const [busy,setBusy]=useState<string[]>([]);
  useEffect(()=>{
    const controller=new AbortController();
    setError('');
    request<{items:Entry[]}>('tasks'+(accountId?'?accountId='+accountId:''),onExpired,{signal:controller.signal})
      .then(result=>{if (!controller.signal.aborted) setItems(result.items);})
      .catch(e=>{if (!controller.signal.aborted) setError(e.message);});
    return ()=>controller.abort();
  },[accountId,onExpired,attempt]);
  async function update(id:string,change:Partial<Pick<Entry,'completed'|'dueDate'>>) {
    const previous=items?.find(row=>row.id===id);
    if (!previous || busy.includes(id)) return;
    setBusy(ids=>[...ids,id]);setError('');
    setItems(rows=>rows?.map(row=>row.id===id?{...row,...change}:row)??null);
    try {
      await request('tasks/'+id,onExpired,{method:'PATCH',headers,body:JSON.stringify(change)});
    } catch(e) {
      setItems(rows=>rows?.map(row=>row.id===id?previous:row)??null);setError((e as Error).message);
    }
    finally {setBusy(ids=>ids.filter(value=>value!==id));}
  }
  return <section className="card task-folder"><h2>我的待办</h2>
    {error && <p role="alert">{error} <button onClick={()=>setAttempt(n=>n+1)}>刷新</button></p>}
    {!error && !items && <p role="status">正在读取待办…</p>}
    {!error && items?.length===0 && <div className="task-empty">
      <h3>暂无待办</h3>
      <p>打开一封邮件，点「问这封邮件」。在助手中选择「提取待办」并发送问题，再勾选要跟进的事项，确认加入。</p>
      <button type="button" onClick={onInbox}>去收件箱</button>
    </div>}
    {items && items.length>0 && <ul className="saved-tasks">{items.map(item=><li key={item.id} className="task-row">
      <label className="task-title"><input type="checkbox" checked={Boolean(item.completed)} disabled={busy.includes(item.id)}
        onChange={e=>void update(item.id,{completed:e.target.checked})}/><span>{item.title}</span></label>
      <button type="button" className="task-source quiet" title={item.subject||'无主题'} onClick={()=>onRead({id:item.messageId,accountId:item.accountId,subject:item.subject,unread:Boolean(item.unread)})}>
        <MailOpen size={15} aria-hidden="true"/>打开原信<span>{item.subject||'无主题'}</span>
      </button>
      <label className="task-due">截止日期<input type="date" value={item.dueDate??''} disabled={busy.includes(item.id)}
        onChange={e=>void update(item.id,{dueDate:e.target.value||null})}/></label>
    </li>)}</ul>}
  </section>;
}
