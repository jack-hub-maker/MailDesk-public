import { MailEditor } from './MailEditor';
import { markdownBody } from './mail-editor-format';
import { ChatAnswer } from './ChatAnswer';
import { ScheduleTime, scheduledLink, type Timing } from './ScheduleTime';
import { OriginalMail } from './OriginalMail';
import { ArrowRight, Clock3, Sparkles } from 'lucide-react';
import { MailChat } from './MailChat';
import { foldersChanged } from './folder-updates';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { request } from './inbox-request';

import { useReplyDraft, draftHeaders, type Draft } from './useReplyDraft';
interface Receipt {automatic?:boolean;html?:string|null;to:string[];requestId:string;text:string;state:'sending'|'sent'|'failed'|'unknown';detail:string}
interface PlanSummary {id:string;at:string;zone:string;accountId:number;queued?:boolean}
interface Preview {scheduled:PlanSummary|null;from:string;to:string[];latest:Receipt|null}
export type LeaveEditor = RefObject<null|(()=>Promise<boolean>)>;
interface Props {
  initialTime?:string;leaveEditor?:LeaveEditor;
  id:string; subject:string; answer?:string; onExpired:()=>void;
  onClose:()=>void; onSent:(id:string,requestId:string)=>void;
}
export function MailReply({id,subject,answer,onExpired,onClose,onSent,leaveEditor,initialTime}:Props) {
  const [preview,setPreview]=useState<Preview|null>(null);
  const draftPath='messages/'+id+'/draft';
  const draft=useReplyDraft(draftPath,onExpired);
  const {text,html,recipients}=draft.fields;
  const initialized=useRef(false);
  const [instruction,setInstruction]=useState(''),[rewriting,setRewriting]=useState(false);
  const [candidate,setCandidate]=useState<{text:string;base:string}|null>(null);
  const lifetime=useRef<AbortController|null>(null);
  useEffect(()=>{lifetime.current=new AbortController();return ()=>lifetime.current?.abort();},[]);
  const [action,setAction]=useState<'send'|'schedule'|'discard'|null>(null),[error,setError]=useState(''),[revision,setRevision]=useState(0);
  const busy=action!==null;
  const [picker,setPicker]=useState(false);
  const [savedPlan,setSavedPlan]=useState<PlanSummary|null>(null);
  const scheduleRequest=useRef<{key:string;id:string}|null>(null);
  const [finished,setFinished]=useState(false);
  const [showOriginal,setShowOriginal]=useState(false),[showChat,setShowChat]=useState(false);
  const [discarding,setDiscarding]=useState(false);
  const dialog=useRef<HTMLDialogElement>(null);
  const attempt=useRef<{requestId:string;text:string;to:string[];draftVersion:number}|null>(null);
  const finishedRef=useRef<string|null>(null);
  const inFlight=useRef(false);
  const path='messages/'+id+'/reply';
  useEffect(()=>{
    const modal=dialog.current;
    if (!modal) return;
    modal.showModal();
    return ()=>modal.close();
  },[]);
  useEffect(()=>{
    const controller=new AbortController();
    const options={signal:controller.signal};
    Promise.all([request<Preview>(path,onExpired,options),initialized.current?null:request<Draft>(draftPath,onExpired,options)]).then(([result,stored])=>{
      if (controller.signal.aborted) return;
      setPreview(result);
      const last=result.latest;
      if (stored && !initialized.current) {
        initialized.current=true;
        draft.initialize(stored);
        if (!result.scheduled && last?.state!=='unknown' && last?.state!=='sending') {
          if (answer && stored.text && answer!==stored.text) setCandidate({text:answer,base:stored.text});
          else if (answer) draft.edit(markdownBody(answer));
          else if (!stored.version && last?.state==='failed' && !last.automatic) draft.edit({text:last.text,html:last.html,recipients:last.to.join(', ')});
        }
      }
      if (last && (finishedRef.current===last.requestId||last.state==='unknown'||last.state==='sending'||attempt.current?.requestId===last.requestId)) {
        if (last.state==='sent') {
          foldersChanged();
          onSent(id,last.requestId);
          return;
        }
        setFinished(last.state!=='failed');
        if (last.state==='failed') attempt.current=null;
        finishedRef.current=last.requestId;
      }
    }).catch(e=>{if (!controller.signal.aborted) setError(e.message);});
    return ()=>controller.abort();
  },[path,id,onExpired,onSent,revision,answer,draftPath]);
  useEffect(()=>{
    if (preview?.latest?.state!=='sending' || busy || error) return;
    const timer=window.setTimeout(()=>setRevision(n=>n+1),1500);
    return ()=>window.clearTimeout(timer);
  },[preview,busy,error]);

  const addressField=finished && preview?.latest?preview.latest.to.join(', '):recipients??preview?.to.join(', ')??'';
  async function rewrite() {
    if (rewriting || !instruction.trim() || !text.trim()) return;
    setRewriting(true);setError('');setCandidate(null);
    try {
      const base=await draft.flush();
      const result=await request<{text:string;version:number}>(draftPath+'/rewrite',onExpired,{method:'POST',headers:draftHeaders,
        signal:lifetime.current?.signal,body:JSON.stringify({text:base.text,version:base.version,instruction})});
      setCandidate({text:result.text,base:base.text});
    } catch(e) {setError(e instanceof Error?e.message:'改写失败');}
    finally {setRewriting(false);}
  }
  const to=recipients===null?(preview?.to??[]):Array.from(new Set(recipients.split(/[,，;；]/).map(value=>value.trim()).filter(Boolean)));
  async function send() {
    if (!preview || !to.length || !text.trim() || inFlight.current || finished) return;
    inFlight.current=true;
    setAction('send');setError('');
    try {
      const stored=await draft.flush();
      if (!attempt.current || attempt.current.draftVersion!==stored.version || attempt.current.text!==text || JSON.stringify(attempt.current.to)!==JSON.stringify(to))
        attempt.current={requestId:crypto.randomUUID(),text,to,draftVersion:stored.version};
      const result=await request<Receipt>(path,onExpired,{method:'POST',
        headers:{'Content-Type':'application/json','X-MailDesk-Request':'web'},
        body:JSON.stringify({...attempt.current,previous:preview.latest?.requestId??null})});
      foldersChanged();
      if (result.state==='sent') {
        onSent(id,result.requestId);
        return;
      }
      setPreview({...preview,latest:result});
      if (result.state==='failed') attempt.current=null;
      else {finishedRef.current=result.requestId;setFinished(true);}
    } catch(e) {setError(e instanceof Error?e.message:'发送请求中断，请核对发送记录。');}
    finally {inFlight.current=false;setAction(null);}
  }
  async function schedule(timing:Timing) {
    if (!preview || !to.length || !text.trim() || inFlight.current || finished) return;
    inFlight.current=true;setAction('schedule');setError('');
    try {
      const stored=await draft.flush();
      const body={...timing,to,text,draftVersion:stored.version,previous:preview.latest?.requestId??null};
      const key=JSON.stringify(body);
      if (scheduleRequest.current?.key!==key) scheduleRequest.current={key,id:crypto.randomUUID()};
      const requestId=scheduleRequest.current.id;
      let plan:PlanSummary;
      try {
        plan=await request('messages/'+id+'/scheduled',onExpired,{method:'POST',headers:draftHeaders,body:JSON.stringify({...body,requestId})});
      } catch(e) {
        if ((e as {status?:number}).status) throw e;
        plan=await request<PlanSummary>('scheduled/'+requestId,onExpired).catch(()=>{throw e;});
      }
      setSavedPlan(plan);setPicker(false);foldersChanged();
    } catch(e) {setError(e instanceof Error?e.message:'安排未确认，请核对定时发送列表。');}
    finally {inFlight.current=false;setAction(null);}
  }
  async function canLeave() {
    if (inFlight.current) return false;
    if (!initialized.current || finished || savedPlan || preview?.scheduled) return true;
    inFlight.current=true;
    try {await draft.flush();return true;}
    catch(e) {setError(e instanceof Error?e.message:'草稿保存失败');return false;}
    finally {inFlight.current=false;}
  }
  useLayoutEffect(()=>{
    if (!leaveEditor) return;
    leaveEditor.current=canLeave;
    return ()=>{leaveEditor.current=null;};
  });
  async function close() {if (await canLeave()) onClose();}
  async function discard() {
    if (inFlight.current) return;
    inFlight.current=true;setAction('discard');
    try {
      const stored=await draft.flush();
      await request(draftPath,onExpired,{method:'POST',headers:draftHeaders,
        body:JSON.stringify({text:'',recipients:null,version:stored.version})});
      foldersChanged();
      onClose();
    } catch(e) {setError(e instanceof Error?e.message:'丢弃草稿失败');setDiscarding(false);}
    finally {inFlight.current=false;setAction(null);}
  }
  const plan=savedPlan??preview?.scheduled;
  const resultTitle=useRef<HTMLHeadingElement>(null);
  useEffect(()=>{if (plan) resultTitle.current?.focus();},[plan?.id]);
  const editor=plan?<section className="schedule-result">
    <header><span className="schedule-symbol"><Clock3 size={22} aria-hidden="true"/></span>
      <h2 id="reply-heading" tabIndex={-1} ref={resultTitle}>{savedPlan?'定时回复已保存':'定时回复'}</h2></header>
    <div className="schedule-stamp"><small>计划发送时间</small>
      <time dateTime={plan.at}><strong>{new Intl.DateTimeFormat('zh-CN',{timeZone:plan.zone,hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(plan.at))}</strong>
        <span>{new Intl.DateTimeFormat('zh-CN',{timeZone:plan.zone,year:'numeric',month:'long',day:'numeric'}).format(new Date(plan.at))}</span></time>
      <small>{plan.zone} · {new Intl.DateTimeFormat('zh-CN',{timeZone:plan.zone,timeZoneName:'shortOffset'}).formatToParts(new Date(plan.at)).find(part=>part.type==='timeZoneName')?.value}</small></div>
    <p role="status">{savedPlan?(savedPlan.queued?'已加入发送队列':'计划已保存，等待调度'):'这封邮件已有定时回复'}</p>
    <div className="schedule-actions"><button type="button" onClick={onClose}>关闭</button>
      <a className="primary schedule-link" href={scheduledLink(plan.id,plan.accountId)}>查看定时发送 <ArrowRight size={16} aria-hidden="true"/></a></div>
  </section>:<>
    <form onSubmit={e=>{e.preventDefault();if (!picker) void send();}}>
      <header className="summary-heading"><h2 id="reply-heading">{leaveEditor?'编辑草稿':'回复预览'}</h2><button type="button" disabled={busy} onClick={close}>关闭</button></header>
      <dl><dt>邮件主题</dt><dd>{/^re:/i.test(subject)?subject:'Re: '+(subject||'无主题')}</dd>
        {preview && <><dt>发件邮箱</dt><dd>{preview.from}</dd></>}</dl>
      <div className="editor-tools">
        <button type="button" aria-expanded={showOriginal} onClick={()=>setShowOriginal(!showOriginal)}>查看原信</button>
        <button type="button" className="assistant-trigger" aria-expanded={showChat} onClick={()=>setShowChat(!showChat)}><Sparkles size={16} aria-hidden="true"/>AI 邮件助手</button>
      </div>
      {showOriginal && <OriginalMail id={id} onExpired={onExpired}/>}
      <label>收件人<input type="text" inputMode="email" autoCapitalize="none" spellCheck={false} required
        placeholder="多个邮箱地址可用逗号分隔" value={addressField} disabled={busy||finished||!preview}
        maxLength={12000} onChange={e=>draft.edit({recipients:e.target.value})}/></label>
      <MailEditor label="回复正文" text={finished && preview?.latest?preview.latest.text:text}
        html={finished && preview?.latest?preview.latest.html:html} disabled={busy||finished||!preview} onChange={draft.edit}/>
      {!finished && preview && <>
        {draft.notice && <small role="status">{draft.notice}</small>}
        {draft.conflict && <div><button type="button" onClick={()=>void draft.resolve(false)}>载入最新草稿</button>
          <button type="button" onClick={()=>void draft.resolve(true)}>保留我的编辑</button></div>}
        <label>改写要求<input value={instruction} maxLength={1000} placeholder="例如：语气更简洁" onChange={e=>setInstruction(e.target.value)}
          onKeyDown={e=>{if (e.key==='Enter') {e.preventDefault();if (!e.nativeEvent.isComposing && !busy && !draft.conflict) void rewrite();}}}/></label>
        {candidate && <section><strong>{candidate.base!==text?'正文已更改，请核对候选稿':'候选回复'}</strong>
          <ChatAnswer text={candidate.text}/><button type="button" disabled={busy} onClick={()=>{draft.edit(markdownBody(candidate.text));setCandidate(null);}}>采用候选稿</button>
          <button type="button" onClick={()=>setCandidate(null)}>保留当前正文</button></section>}
      </>}
      {preview?.latest && <p role="status">{preview.latest.automatic?'上次自动回复：':finished?'':'上次回复：'}{preview.latest.detail}</p>}
      {error && <p role="alert">{error}</p>}
      {!preview && !error && <p role="status">正在读取回复地址…</p>}
      {(error||preview?.latest?.state==='unknown'||preview?.latest?.state==='sending') && <button type="button" disabled={busy}
        onClick={()=>{setError('');setPreview(null);setRevision(n=>n+1);}}>核对发送记录</button>}
      {finished && preview?.latest?.state==='unknown' && <button type="button" onClick={()=>{
        attempt.current=null;finishedRef.current=null;setFinished(false);
        if (preview.latest && !preview.latest.automatic) draft.edit({text:preview.latest.text,html:preview.latest.html,recipients:preview.latest.to.join(', ')});}}>已核对邮箱，重新编辑</button>}
      {leaveEditor && !finished && <div className="discard-actions">
        {discarding ? <><span>丢弃这份回复草稿？</span>
          <button type="button" aria-busy={action==='discard'} disabled={busy} onClick={()=>void discard()}>{action==='discard'?'丢弃中…':'确认丢弃'}</button>
          <button type="button" disabled={busy} onClick={()=>setDiscarding(false)}>保留草稿</button></> :
          <button type="button" disabled={busy||!preview||draft.conflict} onClick={()=>setDiscarding(true)}>丢弃草稿</button>}
      </div>}
      {!finished && <div className="reply-actions">
        {preview && <button type="button" aria-busy={rewriting} disabled={busy||rewriting||draft.conflict||!text.trim()||!instruction.trim()} onClick={()=>void rewrite()}>{rewriting?'改写中…':'改写草稿'}</button>}
        {!picker && <>
          <button type="button" disabled={busy||draft.conflict||!preview||!to.length||!text.trim()} onClick={()=>setPicker(true)}>定时发送</button>
          <button type="submit" className="primary" aria-busy={action==='send'} disabled={busy||draft.conflict||!preview||!to.some(Boolean)||!text.trim()}>
            {action==='send'?'发送中…':'确认发送'}</button>
        </>}
      </div>}
      {picker && <ScheduleTime initial={initialTime} allowPause busy={busy} onConfirm={t=>void schedule(t)} onClose={()=>setPicker(false)}/>}
    </form>
    {showChat && <MailChat message={{id,subject}} onExpired={onExpired} onClose={()=>setShowChat(false)} onReply={value=>{
      if (!preview || busy || finished) return;
      setCandidate({text:value,base:text});setShowChat(false);
    }}/>}
  </>;
  return leaveEditor?<section className="reply-dialog inline-editor" aria-labelledby="reply-heading">{editor}</section>:
    <dialog ref={dialog} className={'reply-dialog card'+(plan?' schedule-result-dialog':'')} aria-labelledby="reply-heading"
      onCancel={e=>{e.preventDefault();if (picker && !busy) setPicker(false);else void close();}}>{editor}</dialog>;
}
