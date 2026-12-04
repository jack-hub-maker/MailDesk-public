import { FormattedMail } from './FormattedMail';
import { useEffect, useState } from 'react';
import { request } from './inbox-request';
import { foldersChanged } from './folder-updates';
import { draftHeaders } from './useReplyDraft';
import { OriginalMail } from './OriginalMail';
import { MailReply, type LeaveEditor } from './MailEditors';
import { ScheduleTime, formatScheduled, type Timing } from './ScheduleTime';

interface Plan {
  id:string;messageId:string;accountId:number;subject:string;sender:string;to:string[];text:string;html?:string|null;
  at:string;zone:string;version:number;state:string;detail:string;queued:boolean;pauseOnReply:boolean;newMailId:string|null;started:string|null;
}
function status(p:Plan) {
  if (p.detail) return p.detail;
  if (p.state==='pending') return p.queued?'已安排':'计划已保存，等待调度';
  return p.state==='sent'?'已发送':'正在读取状态';
}
export function ScheduledFolder({accountId,onExpired,leaveEditor,navigate}:{accountId:string;onExpired:()=>void;
  leaveEditor:LeaveEditor;navigate:(action:()=>void)=>void}) {
  const [items,setItems]=useState<Plan[]>([]),[loaded,setLoaded]=useState(false);
  const [pages,setPages]=useState(1),[hasMore,setHasMore]=useState(false);
  const [id,setId]=useState<string|null>(()=>new URLSearchParams(location.search).get('plan'));
  const [last,setLast]=useState<Plan|null>(null),[revision,setRevision]=useState(0);
  const [error,setError]=useState(''),[actionError,setActionError]=useState(''),[busy,setBusy]=useState(false);
  const [picker,setPicker]=useState(false),[editing,setEditing]=useState<Plan|null>(null);
  const [showMail,setShowMail]=useState<string|null>(null);
  const [notice,setNotice]=useState('');
  useEffect(()=>{
    const ac=new AbortController();
    let timer:number;
    async function load() {
      try {
        const rows:Plan[]=[];
        let more=false;
        for (let page=0;page<pages;page++) {
          const query=new URLSearchParams({offset:String(page*50)});
          if (accountId) query.set('accountId',accountId);
          const result=await request<{items:Plan[];hasMore:boolean}>('scheduled?'+query,onExpired,{signal:ac.signal});
          rows.push(...result.items);more=result.hasMore;
          if (!more) break;
        }
        const result=id?await request<Plan>('scheduled/'+id,onExpired,{signal:ac.signal}):null;
        if (ac.signal.aborted) return;
        setItems(Array.from(new Map(rows.map(row=>[row.id,row])).values()));setHasMore(more);setError('');
        setLast(result && (!accountId || String(result.accountId)===accountId)?result:null);
      } catch(e) {if (!ac.signal.aborted) setError(e instanceof Error?e.message:'读取计划失败');}
      finally {if (!ac.signal.aborted) {setLoaded(true);timer=window.setTimeout(load,3000);}}
    }
    void load();
    return ()=>{ac.abort();window.clearTimeout(timer);};
  },[id,accountId,onExpired,revision,pages]);
  const selected=last?.id===id?last:null;
  function select(p:Plan|null) {
    setId(p?.id??null);setLast(null);setEditing(null);setPicker(false);setShowMail(null);setNotice('');setActionError('');
    const url=new URL(location.href);
    if (p) url.searchParams.set('plan',p.id);else url.searchParams.delete('plan');
    history.replaceState(null,'',url);
  }
  async function act(action:string,timing?:Timing,edit=false) {
    if (!selected || busy) return;
    setBusy(true);setActionError('');
    try {
      const p=await request<Plan>('scheduled/'+selected.id,onExpired,{method:'POST',headers:draftHeaders,
        body:JSON.stringify({action,version:selected.version,at:timing?.at,zone:timing?.zone,checked:selected.state==='unknown'})});
      setLast(p);setItems(rows=>rows.map(row=>row.id===p.id?p:row));setPicker(false);
      setNotice(action==='now'?'已请求立即发送':'');
      if (edit && p.state==='cancelled') setEditing(p);
      foldersChanged();
    } catch(e) {setActionError(e instanceof Error?e.message:'操作未确认，请核对计划状态');}
    finally {setBusy(false);setRevision(n=>n+1);}
  }
  const mutable=selected && ['pending','paused','failed'].includes(selected.state);
  return <div className="inbox-columns" data-reading={Boolean(id)}>
    <section className="card inbox-list" aria-label="定时发送列表"><h2>定时发送</h2>
      {error && <p role="alert">{error} <button onClick={()=>setRevision(n=>n+1)}>重试</button></p>}
      {!items.length && !error && <p>{loaded?'暂无待处理的定时回复':'正在读取…'}</p>}
      <div className="inbox-scroll">{items.map(p=><button className="inbox-line" key={p.id} aria-pressed={p.id===id}
        onClick={()=>navigate(()=>select(p))}><strong>{p.subject||'无主题'}</strong><span>{p.sender} → {p.to.join('，')}</span>
        <small>{formatScheduled(p.at,p.zone)} · {status(p)}</small></button>)}{hasMore && <button onClick={()=>setPages(n=>n+1)}>加载更多</button>}</div>
    </section>
    <section className="card inbox-detail" aria-label="定时回复详情">
      {id && <button className="inbox-back" onClick={()=>navigate(()=>select(null))}>返回列表</button>}
      {editing?<MailReply key={editing.id} id={editing.messageId} subject={editing.subject} initialTime={editing.at}
        onClose={()=>setEditing(null)} onSent={()=>{setEditing(null);setNotice('回复已发送');}} onExpired={onExpired} leaveEditor={leaveEditor}/>:
        selected?<article className="inbox-reader"><h2>{selected.subject||'无主题'}</h2>
          <dl><dt>发件邮箱</dt><dd>{selected.sender}</dd><dt>收件人</dt><dd>{selected.to.join('，')}</dd>
            <dt>计划时间</dt><dd>{formatScheduled(selected.at,selected.zone)} · {selected.zone}</dd>
            {selected.started && <><dt>提交时间</dt><dd>{formatScheduled(selected.started,selected.zone)}</dd></>}</dl>
          <p role="status">{status(selected)}</p>
          {selected.state==='paused' && /授权/.test(selected.detail) && <a href={'/inbox?folder=scheduled&account='+selected.accountId+'&plan='+selected.id+'&authorize=1'}>重新授权发件邮箱</a>}
          {selected.pauseOnReply && <small>已启用遇新回复暂停</small>}
          <FormattedMail text={selected.text} html={selected.html}/>
          <div className="editor-tools"><button onClick={()=>setShowMail(showMail===selected.messageId?null:selected.messageId)}>查看原信</button>
            {selected.newMailId && <button onClick={()=>setShowMail(selected.newMailId)}>查看新来信</button>}
            {mutable && <><button disabled={busy} onClick={()=>setPicker(true)}>改期</button>
              <button disabled={busy} onClick={()=>void act('cancel',undefined,true)}>撤回到草稿并编辑</button>
              <button disabled={busy} onClick={()=>void act('cancel')}>取消定时</button>
              <button disabled={busy} onClick={()=>void act('now')}>立即发送</button></>}
            {selected.state==='unknown' && <button disabled={busy} onClick={()=>void act('cancel',undefined,true)}>已核对发件邮箱，取回草稿</button>}
            {selected.state==='saved_copy' && <><button onClick={()=>setEditing(selected)}>打开现有草稿</button>
              <button disabled={busy} onClick={()=>void act('dismiss')}>已核对两份正文，收起副本</button></>}
          </div>
          {picker && mutable && <ScheduleTime initial={selected.at} allowPause={false} busy={busy} onConfirm={t=>void act('reschedule',t)} onClose={()=>setPicker(false)}/>}
          {showMail && <OriginalMail key={showMail} id={showMail} onExpired={onExpired}/>}
        </article>:<p>{id?'正在读取计划…':'选择一封定时回复，查看内容或调整时间。'}</p>}
      {actionError && <p role="alert">{actionError}</p>}{notice && (!selected || selected.state==='pending' || editing) && <p role="status">{notice}</p>}
    </section>
  </div>;
}
