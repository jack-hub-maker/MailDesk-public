import { useEffect, useRef, useState } from 'react';
import { ArrowUp, Sparkles, X } from 'lucide-react';
import { request } from './inbox-request';

import type { Inspection } from '../../server/mail-inspection';
import type { MailCitation, ResponseMeta } from '../../server/mail-chat-response';
import { OriginalMail } from './OriginalMail';
import { ChatAnswer } from './ChatAnswer';
import { TaskSelection, type Candidate } from './MailTasks';

const taskPrompt='请列出这封邮件中我需要处理的事项。';
interface Turn {response:ResponseMeta|null;taskMode:boolean;candidates:Candidate[];id:string;requestId:string;question:string;answer:string|null;error:string|null;state:'queued'|'running'|'done'|'failed'}
interface History {turns:Turn[];hasEarlier:boolean}
const draftPrompt='请帮我拟一段简短的回复。';
interface Props {initialDraftRequest?:string;message:{id:string;subject:string}|null;onExpired:()=>void;onClose:()=>void;onReply:(answer:string)=>void}

function postQuestion(path:string,onExpired:()=>void,prompt:{question:string;requestId:string;taskMode?:boolean;inspectionTurn?:string},signal?:AbortSignal) {
  return request(path,onExpired,{method:'POST',signal,headers:{'Content-Type':'application/json','X-MailDesk-Request':'web'},
    body:JSON.stringify(prompt)});
}

function DraftCitation({source,onExpired}:{source:MailCitation;onExpired:()=>void}) {
  const [open,setOpen]=useState(false);
  return <div className="draft-citation"><button type="button" aria-expanded={open} onClick={()=>setOpen(!open)}>
    {open?'收起原信':'查看原信'} · {source.from} · {source.subject||'无主题'} · {new Date(source.time).toLocaleString('zh-CN',{hour12:false})}
  </button>{open && <OriginalMail id={source.id} onExpired={onExpired}/>}</div>;
}

function InspectionCard({report,onDraft,disabled}:{report:Inspection;onDraft?:(runId:string)=>void;disabled:boolean}) {
  return <section className="chat-inspection" aria-label="只读复查结果"><strong>只读复查结果</strong>
    <small>测试编号 {report.runId}</small>
    <ul>{report.folders.map(row=><li key={row.address+row.folder}>
      <strong>{row.address} · {row.folder}</strong>{row.path && <small>{row.path}</small>}
      <span>{row.count===null?'未能核实':row.count===0?'暂未查到副本':'查到 '+row.count+' 封副本'}</span>
      <time dateTime={row.checkedAt}>{new Date(row.checkedAt).toLocaleString('zh-CN',{hour12:false})}</time>
    </li>)}</ul>
    {onDraft && <button type="button" disabled={disabled} onClick={()=>onDraft(report.runId)}>据此拟稿</button>}
  </section>;
}

export function MailChat({message,onExpired,onClose,onReply,initialDraftRequest}:Props) {
  const [history,setHistory]=useState<History|null>(null), [input,setInput]=useState('');
  const [taskMode,setTaskMode]=useState(false);
  const [sending,setSending]=useState(false), [error,setError]=useState(''), [refresh,setRefresh]=useState(0);
  const submitted=useRef<{question:string;requestId:string;taskMode?:boolean;inspectionTurn?:string}|null>(null);
  const awaitingConfirmation=useRef<string|null>(null);
  const scroll=useRef<HTMLDivElement>(null), editor=useRef<HTMLTextAreaElement>(null);
  const firstDraft=useRef(initialDraftRequest);
  const id=message?.id;
  const path='messages/'+id+'/chat';
  const last=history?.turns.at(-1);
  const lastModel=history?.turns.filter(t=>t.state==='done').at(-1)?.response?.model;
  const pending=last?.state==='queued'||last?.state==='running';
  const disabled=!id || !history || sending || pending;

  useEffect(()=>{
    if (!id) return;
    const controller=new AbortController();
    let timer:number;
    async function load() {
      try {
        const result=await request<History>(path,onExpired,{signal:controller.signal});
        if (controller.signal.aborted) return;
        setHistory(result);
        if (result.turns.some(t=>t.state==='queued'||t.state==='running')) timer=window.setTimeout(load,1400);
      } catch(e) {
        if (!controller.signal.aborted) setError(e instanceof Error?e.message:'对话读取失败');
      }
    }
    async function start() {
      const requestId=firstDraft.current;
      if (requestId) {
        const prompt={question:draftPrompt,requestId};
        try {
          await postQuestion(path,onExpired,prompt,controller.signal);
        } catch(e) {
          if (controller.signal.aborted) return;
          setError(e instanceof Error?e.message:'拟稿失败');setInput(draftPrompt);
          submitted.current=prompt;
        }
        if (controller.signal.aborted) return;
        firstDraft.current=undefined;
      }
      await load();
    }
    void start();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[id,path,onExpired,refresh]);
  useEffect(()=>{
    const el=scroll.current;
    if (el) el.scrollTop=el.scrollHeight;
  },[last?.id,last?.state]);
  useEffect(()=>{
    if (!last?.answer || awaitingConfirmation.current!==last.requestId) return;
    awaitingConfirmation.current=null;
    if (last.response?.kind==='draft' && last.response.openPreview) onReply(last.answer);
  },[last,onReply]);
  async function send(prompt=input,extract=taskMode,inspectionTurn?:string) {
    const question=prompt.trim();
    if (disabled || !question) return;
    setError('');setSending(true);
    if (submitted.current?.question!==question || Boolean(submitted.current.taskMode)!==extract || submitted.current.inspectionTurn!==inspectionTurn) submitted.current={question,taskMode:extract,inspectionTurn,requestId:crypto.randomUUID()};
    try {
      await postQuestion(path,onExpired,submitted.current);
      awaitingConfirmation.current=submitted.current.requestId;
      if (question===input.trim()) {setInput('');setTaskMode(false);}
      submitted.current=null;
      setHistory(null);
    } catch(e) {setError(e instanceof Error?e.message:'提问失败');}
    finally {setSending(false);setRefresh(v=>v+1);}
  }
  function prepare(question:string,extract=false) {setTaskMode(extract);setInput(question);editor.current?.focus();}
  return <aside className="card mail-chat" aria-label="AI 邮件助手">
    <header className="chat-heading"><Sparkles size={18} aria-hidden="true"/><h2>AI 邮件助手</h2>
      <button className="chat-close quiet" type="button" onClick={onClose} aria-label="返回阅读"><X size={17}/></button>
    </header>
    {message && <div className="chat-subject" title={message.subject}>{message.subject||'无主题'}</div>}
    <div className="chat-history" ref={scroll} role="log" aria-label="对话记录" aria-live="polite">
      {!message && <p className="chat-empty">选择一封邮件，开始对话。</p>}
      {message && history?.turns.length===0 && <div className="chat-starters">
        <p>想了解这封邮件的哪些内容？</p>
        <button type="button" onClick={()=>prepare(taskPrompt,true)}>提取待办</button>
        <button type="button" disabled={disabled} onClick={()=>void send(draftPrompt,false)}>拟写回复</button>
        <button type="button" onClick={()=>prepare('请复查这封邮件对应的双向收发测试。')}>复查收发测试</button>
      </div>}
      {history?.hasEarlier && <small>显示最近 50 轮对话</small>}
      {history?.turns.map(t=><div key={t.id} className="chat-turn">
        <p className="chat-question">{t.question}</p>
        {t.response?.kind==='inspection' && <InspectionCard report={t.response.report} disabled={disabled}
          onDraft={runId=>void send('请根据测试 '+runId+' 的这次复查结果拟稿。',false,t.id)}/>}
        {t.answer && t.response?.kind!=='inspection' && (t.response?.kind==='draft'?<>
          {t.response.report && <InspectionCard report={t.response.report} disabled={disabled}/>}
          {t.response.note && <ChatAnswer text={t.response.note}/>}
          <section className="chat-draft" aria-label="回复草稿"><strong>回复草稿</strong>
            <ChatAnswer text={t.answer}/>
            {t.response.sources?.map(source=><DraftCitation key={source.id} source={source} onExpired={onExpired}/>)}
            {t.response.contextSources && <details><summary>本次拟稿可参考的来信</summary>
              {t.response.contextSources.map(source=><DraftCitation key={source.id} source={source} onExpired={onExpired}/>)}
            </details>}
            <button className="use-reply" type="button" onClick={()=>onReply(t.answer!)}>用作回复</button>
          </section></>:<>
          {t.candidates?.length>0 ? <TaskSelection turn={t.id} items={t.candidates} onExpired={onExpired}/> :
            <ChatAnswer text={t.answer}/>}
        </>)}
        {t.state==='failed' && <div role="alert">{t.error} <button type="button" onClick={()=>prepare(t.question,Boolean(t.taskMode))}>再次提问</button></div>}
        {(t.state==='running'||t.state==='queued') && <small role="status">正在回答…</small>}
      </div>)}
      {message && !history && !error && <small role="status">正在读取对话…</small>}
    </div>
    {error && <div role="alert">{error} <button type="button" onClick={()=>{setError('');setRefresh(v=>v+1);}}>刷新对话</button></div>}
    <form className="chat-compose" onSubmit={e=>{e.preventDefault();void send();}}>
      <textarea autoFocus={!initialDraftRequest} aria-label="向邮件助手提问" placeholder="针对这封邮件提问…" rows={2}
        ref={editor} value={input} maxLength={2000} disabled={!id||sending} onChange={e=>{setInput(e.target.value);if (!e.target.value) setTaskMode(false);}}
        onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing && e.keyCode!==229){e.preventDefault();void send();}}}/>
      <div>{taskMode?<button type="button" onClick={()=>setTaskMode(false)}>退出待办提取</button>:Boolean(history?.turns.length) && <button type="button" disabled={disabled} onClick={()=>prepare(taskPrompt,true)}>提取待办</button>}{lastModel && <small>上次回答 · {lastModel}</small>}<button type="submit" className="primary" aria-label="发送问题" aria-busy={sending||pending} disabled={disabled||!input.trim()}><ArrowUp size={17}/></button></div>
    </form>
  </aside>;
}
