import {useEffect,useRef,useState} from 'react';
import {ArrowUp,MessagesSquare,Search,SquarePen} from 'lucide-react';
import {ChatAnswer} from './ChatAnswer';
import {OriginalMail} from './OriginalMail';
import {request} from './inbox-request';
import './mailbox-ask.css';

interface Source {id:string;account:string;subject:string;date:string}
interface Evidence {source:string;name:string;key?:string}
interface Result {
  id:string;answer:string;sources:Source[];
  scope:{accounts:string[];groups:string[][];from:string;through:string;basis:string;truncated:boolean};
  rows:(Evidence & {number:string;month:string;currency:string;amount:string;quote:string})[];
  issues:(Evidence & {reason:string})[];duplicates:number;outside:number;
}
interface Turn {question:string;result:Result}
function SourceButton({source,onRead}:{source?:Source;onRead:(s:Source)=>void}) {
  return source?<button className="ask-citation" type="button" onClick={()=>onRead(source)}>{source.subject||'无主题邮件'}</button>:null;
}
function AttachmentLink({refItem}:{refItem:Evidence}){
  return refItem.key?<a href={'/api/messages/'+refItem.source+'/attachments/'+encodeURIComponent(refItem.key)} download>{refItem.name}</a>:null;
}
function Answer({result,onRead}:{result:Result;onRead:(s:Source)=>void}){
  const {scope,rows,issues,sources}=result;
  const lookup=new Map(sources.map(s=>[s.id,s]));
  return <div className="ask-answer">
    <ChatAnswer text={result.answer}/>
    <p className="ask-scope">{scope.accounts.join('、')||'尚未绑定邮箱'} · {scope.basis==='settlement'?'结算期间':'收件时间'} {scope.from||scope.through?(scope.from||'不限')+(scope.from===scope.through?'':' 至 '+(scope.through||'不限')):'不限'} · {scope.truncated?'已检查前':'匹配 '}{sources.length} 封</p>
    {scope.groups.length>0 && <small>检索词 · {scope.groups.map(g=>g.join(' / ')).join(' ＋ ')}</small>}
    {rows.length>0 && <details open><summary>结算明细（{rows.length} 笔）</summary><div className="ask-table"><table>
      <thead><tr><th>结算期间</th><th>单号</th><th>金额</th><th>依据</th></tr></thead>
      <tbody>{rows.map((r,i)=><tr key={i}><td>{r.month||'未注明'}</td><td>{r.number||'未注明'}</td><td className="ask-value">{r.currency} {r.amount}</td>
        <td><SourceButton source={lookup.get(r.source)} onRead={onRead}/><AttachmentLink refItem={r}/><small>{r.quote}</small></td></tr>)}</tbody></table></div></details>}
    {(result.duplicates>0||result.outside>0)&&<small>已合并 {result.duplicates} 条重复记录，排除 {result.outside} 笔其他期间的结算。</small>}
    {issues.length>0 && <details open><summary>待核对（{issues.length} 项）</summary><ul>{issues.map((r,i)=><li key={i}>{r.reason} · <SourceButton source={lookup.get(r.source)} onRead={onRead}/><AttachmentLink refItem={r}/></li>)}</ul></details>}
    {sources.length>0 && <details><summary>查看匹配邮件（{sources.length} 封）</summary><ul>{sources.map(s=><li key={s.id}><SourceButton source={s} onRead={onRead}/><small>{s.account} · {new Date(s.date).toLocaleDateString('zh-CN')}</small></li>)}</ul></details>}
  </div>;
}
export function MailboxAsk({onExpired}:{onExpired:()=>void}){
  const [turns,setTurns]=useState<Turn[]>([]),[question,setQuestion]=useState(''),[pending,setPending]=useState(''),[error,setError]=useState('');
  const [source,setSource]=useState<Source|null>(null);
  const modal=useRef<HTMLDialogElement>(null),current=useRef<AbortController|null>(null),latest=useRef<HTMLElement>(null);
  useEffect(()=>()=>current.current?.abort(),[]);
  useEffect(()=>{if(source)modal.current?.showModal();},[source]);
  useEffect(()=>{if(turns.length)latest.current?.scrollIntoView({block:'start'});},[turns.length]);
  async function send(value:string){
    const prompt=value.trim();
    if(!prompt||current.current)return;
    const controller=new AbortController();current.current=controller;
    setQuestion('');setError('');setPending(prompt);
    try{
      const result=await request<Result>('mailbox-ask',onExpired,{method:'POST',headers:{'Content-Type':'application/json','X-MailDesk-Request':'web'},signal:controller.signal,body:JSON.stringify({question:prompt,parent:turns.at(-1)?.result.id})});
      setTurns(t=>[...t,{question:prompt,result}]);
    }catch(e){if(!controller.signal.aborted){setError(e instanceof Error?e.message:'查询失败');setQuestion(prompt);}}
    finally{current.current=null;setPending('');}
  }
  return <main className="dashboard ask-page"><section className="card ask-panel">
    <header><h1><MessagesSquare aria-hidden="true"/>问邮箱</h1>{turns.length>0&&<button type="button" disabled={!!pending} onClick={()=>{setTurns([]);setError('');setQuestion('');}}><SquarePen size={15}/>新对话</button>}</header>
    {!turns.length&&!pending&&<div className="ask-intro"><p>想从邮件里查什么？</p><button type="button" onClick={()=>void send('上个月的结算邮件，一共结算了多少钱？')}>上个月一共结算了多少钱？</button></div>}
    {turns.map((t,i)=><article ref={i===turns.length-1?latest:undefined} key={t.result.id} className="ask-turn"><h2>{t.question}</h2><Answer result={t.result} onRead={setSource}/></article>)}
    {pending&&<div className="ask-turn" role="status"><h2>{pending}</h2><p><Search size={15}/> 正在查找邮件、核对正文与附件…</p></div>}
    {error&&<p role="alert">{error}</p>}
    <form className="ask-compose" onSubmit={e=>{e.preventDefault();void send(question);}}>
      <textarea aria-label="向邮箱提问" placeholder={turns.length?'继续追问，例如「按月份拆开」':'向已同步的邮箱提问…'} value={question} maxLength={1500} rows={2} disabled={!!pending}
        onChange={e=>setQuestion(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing&&e.keyCode!==229){e.preventDefault();void send(question);}}}/>
      <button className="primary" disabled={!!pending||!question.trim()} aria-label="发送问题"><ArrowUp size={18}/></button>
    </form>
    {source&&<dialog className="card reply-dialog ask-original" ref={modal} onClose={()=>setSource(null)} aria-label="来源邮件"><button type="button" onClick={()=>modal.current?.close()}>关闭</button><OriginalMail id={source.id} onExpired={onExpired}/></dialog>}
  </section></main>;
}
