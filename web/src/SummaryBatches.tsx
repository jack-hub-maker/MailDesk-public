import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, CheckCircle2, Clock3, History, ListChecks, Mail, RefreshCw, Sparkles, X } from 'lucide-react';
import { request } from './inbox-request';

const states={queued:'排队中',running:'正在生成',retry_wait:'等待重试',done:'已完成',failed:'生成失败'};
export interface SourceMail {id:string;subject:string;accountId:number;unread:boolean}
interface Item extends SourceMail {
  sender:{name?:string;address?:string}|null;receivedAt:string;
  state:keyof typeof states;error:string|null;text:string|null;
}
interface Batch {id:string;items:Item[]}
interface Entry {id:string;created:string;total:number}
interface Props {checked:string[];clear:()=>void;onExpired:()=>void;onRead:(mail:SourceMail)=>void}
const headers={'Content-Type':'application/json','X-MailDesk-Request':'web'};
function dateLabel(value:string) {
  const date=new Date(value);
  const today=new Date();
  const day=date.toDateString()===today.toDateString()?'今天':date.toLocaleDateString('zh-CN',{
    month:'long',day:'numeric',...(date.getFullYear()!==today.getFullYear()?{year:'numeric' as const}:{})});
  return day+' '+date.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
}

export function SummaryBatches({checked,clear,onExpired,onRead}:Props) {
  const [entries,setEntries]=useState<Entry[]>([]),[id,setId]=useState('');
  const [open,setOpen]=useState(false),[view,setView]=useState<Batch|null>(null);
  const [actionError,setActionError]=useState(''),[loadError,setLoadError]=useState('');
  const [action,setAction]=useState<string|null>(null),[revision,setRevision]=useState(0);
  const busy=action!==null;
  const [follow,setFollow]=useState(false);
  const dialog=useRef<HTMLDialogElement>(null),historyButton=useRef<HTMLButtonElement>(null);
  const intent=useRef<{selection:string;id:string}|null>(null);
  useEffect(()=>{
    const el=dialog.current!;
    if (open && !el.open) el.showModal();
    else if (!open && el.open) {el.close();historyButton.current?.focus();}
  },[open]);
  useEffect(()=>{
    const controller=new AbortController();
    request<{batches:Entry[]}>('summary-batches',onExpired,{signal:controller.signal}).then(({batches})=>{
      if (controller.signal.aborted) return;
      setEntries(current=>[...current,...batches.filter(b=>!current.some(c=>c.id===b.id))].slice(0,50));
      setId(current=>current||batches[0]?.id||'');
    }).catch(e=>{if (!controller.signal.aborted) setActionError(e.message);});
    return ()=>controller.abort();
  },[onExpired,revision]);
  useEffect(()=>{
    if (!id || (!open && !follow)) return;
    const controller=new AbortController(); let timer:number;
    setLoadError('');
    async function read() {
      try {
        const batch=await request<Batch>('summary-batches/'+id,onExpired,{signal:controller.signal});
        if (controller.signal.aborted) return;
        setView(batch);
        if (batch.items.some(i=>i.state!=='done' && i.state!=='failed')) timer=window.setTimeout(read,2500);
      } catch(e) {if (!controller.signal.aborted) setLoadError(e instanceof Error?e.message:'读取摘要失败');}
    }
    void read();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[id,open,follow,revision,onExpired]);
  async function create() {
    if (!checked.length || busy) return;
    setAction('create');setActionError('');
    const selection=JSON.stringify(checked);
    if (intent.current?.selection!==selection) intent.current={selection,id:crypto.randomUUID()};
    try {
      const result=await request<{id:string}>('summary-batches',onExpired,{method:'POST',headers,
        body:JSON.stringify({requestId:intent.current.id,messageIds:checked})});
      setEntries(old=>[{id:result.id,created:new Date().toISOString(),total:checked.length},...old.filter(e=>e.id!==result.id)].slice(0,50));
      setId(result.id);setOpen(true);setFollow(true);clear();intent.current=null;
    } catch(e) {setActionError(e instanceof Error?e.message:'创建批次失败');}
    finally {setAction(null);}
  }
  async function retry(message:string) {
    setAction(message);setLoadError('');
    try {
      await request('summary-batches/'+id+'/items/'+message+'/retry',onExpired,{method:'POST',headers:{'X-MailDesk-Request':'web'}});
      setRevision(n=>n+1);
    } catch(e) {setLoadError(e instanceof Error?e.message:'重试失败');}
    finally {setAction(null);}
  }
  const batch=id===view?.id?view:null;
  const total=batch?.items.length??0;
  const done=batch?.items.filter(i=>i.state==='done').length??0;
  const failed=batch?.items.filter(i=>i.state==='failed').length??0;
  const pending=total-done-failed;
  const entry=entries.find(e=>e.id===id);
  const status=pending?'正在生成摘要':failed?'部分摘要未完成':'摘要已就绪';
  return <div className="batch-controls">
    <div className="inbox-toolbar">
      <button aria-busy={action==='create'} disabled={!checked.length||busy} onClick={()=>void create()}><Sparkles size={15} aria-hidden="true"/>{action==='create'?'正在提交…':'批量摘要'}{checked.length?'（'+checked.length+'）':''}</button>
      {checked.length>0 && <button disabled={busy} onClick={clear}>清除勾选</button>}
      {entries.length>0 && <button ref={historyButton} aria-haspopup="dialog" onClick={()=>setOpen(true)}>
        <History size={15} aria-hidden="true"/>摘要记录{follow && batch && <span className="digest-count">{done}/{total}</span>}
      </button>}
    </div>
    {actionError && <p role="alert">{actionError} <button onClick={()=>{setActionError('');setRevision(n=>n+1);}}>刷新记录</button></p>}
    <dialog ref={dialog} className="digest-drawer" aria-labelledby="digest-title"
      onCancel={e=>{e.preventDefault();setOpen(false);}} onClick={e=>{if(e.target===dialog.current){
        const box=dialog.current!.getBoundingClientRect();
        if(e.clientX<box.left || e.clientX>box.right || e.clientY<box.top || e.clientY>box.bottom) setOpen(false);
      }}}>
      <header className="digest-header">
        <span className="digest-mark"><ListChecks size={23} aria-hidden="true"/></span>
        <h2 id="digest-title">摘要速览</h2>
        <button type="button" className="quiet digest-close" autoFocus aria-label="关闭摘要速览" onClick={()=>setOpen(false)}><X size={20}/></button>
      </header>
      {entry && <div className="digest-history"><History size={15} aria-hidden="true"/>
        {entries.length>1?<select aria-label="切换摘要记录" value={id} onChange={e=>{setId(e.target.value);setFollow(false);}}>
          {entries.map(b=><option key={b.id} value={b.id}>{dateLabel(b.created)} · {b.total} 封邮件</option>)}
        </select>:<span>{dateLabel(entry.created)} · {entry.total} 封邮件</span>}
      </div>}
      {loadError && <p role="alert">{loadError} <button onClick={()=>setRevision(n=>n+1)}>重新读取</button></p>}
      {!batch && !loadError && <p role="status" className="digest-empty">正在读取摘要…</p>}
      {batch && total===0 && <p className="digest-empty">本次记录中的邮件已移除。</p>}
      {batch && total>0 && <>
        <div className="digest-progress">
          <div role="status">{pending?<Clock3 size={16}/>:failed?<Mail size={16}/>:<CheckCircle2 size={16}/>}
            <strong>{status}</strong><span>{done} / {total} 封{failed>0 && ' · '+failed+' 封失败'}</span>
          </div>
          {pending>0 && <progress aria-label="批次处理进度" max={total} value={done+failed}/>}
        </div>
        <ol className="digest-items" key={id} aria-label="邮件摘要列表">{batch.items.map(i=><li key={i.id}>
          <div className="digest-byline"><span>{i.sender?.name||i.sender?.address||'未知发件人'}</span><time dateTime={i.receivedAt}>{dateLabel(i.receivedAt)}</time></div>
          <h3>{i.subject||'无主题'}</h3>
          {i.state==='done'?<p className="digest-text">{i.text}</p>:<p className={'digest-state '+(i.state==='failed'?'digest-failed':'')}>{states[i.state]}{i.error && ' · '+i.error}</p>}
          <div className="digest-actions">
            <button className="quiet" onClick={()=>{setOpen(false);onRead(i);}}>查看原文<ArrowUpRight size={14} aria-hidden="true"/></button>
            {i.state==='failed' && <button aria-busy={action===i.id} disabled={busy} onClick={()=>void retry(i.id)}><RefreshCw size={13}/>重试这封</button>}
          </div>
        </li>)}</ol>
      </>}
    </dialog>
  </div>;
}
