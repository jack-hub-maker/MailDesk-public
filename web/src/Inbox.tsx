import { Inbox as InboxIcon, FilePenLine, Send, Clock, ListTodo, Star, Sparkles, MessageCircle } from 'lucide-react';
import { SenderStar, useImportantContacts, type ContactStars } from './ImportantContact';
import { ReplyFolder, folderNames, type Folder } from './ReplyFolder';
import { useFolderRevision } from './folder-updates';
import { SummaryBatches, type SourceMail } from './SummaryBatches';
import { ScheduledFolder } from './ScheduledFolder';
import { scheduledLink,formatScheduled } from './ScheduleTime';
import { MailCompose, MailReply } from './MailEditors';
import { AuthorizationHelp, MailDataNotice, MailRegistration } from './MailRegistration';
import { MailTasks } from './MailTasks';
import { MailAttachments, type Attachment } from './MailAttachments';
import { MailChat } from './MailChat';
import { request } from './inbox-request';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { MailProvider, MailSettings } from '../../server/mail-providers';
import { MailServerFields, readMailServerFields } from './MailServerFields';
import './inbox.css';

type SyncState = 'unconfigured'|'queued'|'syncing'|'idle'|'retry_wait'|'reauth_required';
export interface InboxAccount {
  autoStatus?:string; id:number; address:string; provider:MailProvider; settings:MailSettings|null; hasTestCode:boolean; canTestWithCredential:boolean;
  sync:{historyPending?:boolean;sentUnavailable?:boolean;state:SyncState; lastSuccessAt:string|null; retryAt:string|null};
}
interface Address {name:string;address:string}
interface Item {
  id:string; accountId:number; accountAddress:string; from:Address; subject:string;
  preview:string; receivedAt:string; unread:boolean;
}
interface Message extends Item {scheduled?:{id:string;at:string;zone:string};attachments?:Attachment[];to:Address[];cc:Address[];replyTo:Address[];bodyText:string;bodyHtml:string|null}
interface Counts {total:number;unread:number}
interface MailboxCounts extends Counts {accountId:string;keyword:string;important:boolean}
interface Page {items:Item[];nextCursor:string|null;counts?:Counts}
type SessionProps = {onExpired:()=>void};
const batchLimit = 100;
type SetMailSelection = (ids:string[], selected:boolean)=>void;

const labels:Record<SyncState,string> = {unconfigured:'等待邮箱授权',queued:'等待同步',syncing:'正在同步',
  idle:'同步完成',retry_wait:'等待重试',reauth_required:'需要重新授权'};
const formatTime = (v:string) => new Date(v).toLocaleString('zh-CN',{hour12:false});
const readable = (a:Address) => a.name && a.address ? a.name+' <'+a.address+'>' : a.address || a.name || '未知发件人';

function syncTime(value:string) {
  const date=new Date(value),today=new Date();
  const hour=date.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
  const day=date.toDateString()===today.toDateString()?'今天':date.toLocaleDateString('zh-CN',{
    ...(date.getFullYear()!==today.getFullYear()?{year:'numeric' as const}:{}),month:'numeric',day:'numeric'
  });
  return <time dateTime={value} title={formatTime(value)}>{day} {hour}</time>;
}
export function SyncStatus({sync,compact=false}:{sync:InboxAccount['sync'];compact?:boolean}) {
  const stateLabel=sync.historyPending && sync.state==='idle'?'正在补齐历史邮件':labels[sync.state];
  const sentNotice=sync.sentUnavailable?'服务商未提供可识别的已发送文件夹':'';
  if (compact) return <small className="account-sync-status" role="status">
    <span className="account-sync-state" data-state={sync.state}>{stateLabel}</span>
    {sync.lastSuccessAt && <span>{sync.state==='idle'?'':'上次成功 '}{syncTime(sync.lastSuccessAt)}</span>}
    {sentNotice && <span>{sentNotice}</span>}
    {sync.retryAt && <span>下次重试 {syncTime(sync.retryAt)}</span>}
    {!sync.lastSuccessAt && (sync.state==='queued'||sync.state==='syncing') && <span>正在读取邮箱历史邮件</span>}
  </small>;

  return <small role="status">{stateLabel}{(sync.state==='queued'||sync.state==='syncing') && !sync.lastSuccessAt && ' · 正在读取邮箱历史邮件'}
      {sync.lastSuccessAt && ' · 上次成功 '+formatTime(sync.lastSuccessAt)}
      {sentNotice && ' · '+sentNotice}
      {sync.retryAt && ' · '+formatTime(sync.retryAt)+' 重试'}</small>;
}

export function SyncControl({account,reload,onExpired,showStatus=true}:{account:InboxAccount;reload:()=>Promise<void>;showStatus?:boolean}&SessionProps) {
  const [authorizing,setAuthorizing] = useState(()=>{const q=new URLSearchParams(location.search);return q.get('authorize')==='1' && q.get('account')===String(account.id);}), [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const {sync}=account;
  const needsCode = sync.state==='unconfigured' || sync.state==='reauth_required';
  const pending = sync.state==='queued' || sync.state==='syncing';
  async function submit(action:'sync'|'authorization',code?:string,settings?:MailSettings) {
    setBusy(true); setError('');
    try {
      await request('accounts/'+account.id+'/'+action,onExpired,{method:'POST',
        headers:{'Content-Type':'application/json','X-MailDesk-Request':'web'},body:JSON.stringify({code,settings})});
      setAuthorizing(false); await reload();
    } catch(e) { setError(e instanceof Error?e.message:'请求失败'); }
    finally { setBusy(false); }
  }
  function authorize(e:FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form=new FormData(e.currentTarget);
    const code=String(form.get('code')??'') || undefined;
    void submit('authorization',code,readMailServerFields(form));
  }
  return <div className="sync-control">
    {showStatus && <SyncStatus sync={sync}/>}
    {needsCode && !authorizing && <button type="button" onClick={()=>setAuthorizing(true)}>{sync.state==='reauth_required'?'重新授权':'连接邮箱'}</button>}
    {!needsCode && <button type="button" aria-busy={busy||pending} disabled={busy||pending} onClick={()=>void submit('sync')}>立即同步</button>}
    {authorizing && <form onSubmit={authorize}>
      <small>{account.address} 将每两分钟同步一次收件箱。{account.hasTestCode && '可直接使用本机测试授权码。'}</small>
      {account.provider==='custom' && <MailServerFields settings={account.settings}/>}
      <label>{['qq','163','126'].includes(account.provider)?'邮箱授权码':account.provider==='ews'?'邮箱密码':'邮箱密码 / 授权码'}{account.hasTestCode && '（可留空）'}<input name="code" type="password" required={!account.hasTestCode} autoComplete="off" maxLength={512}/></label>
      <AuthorizationHelp provider={account.provider}/>
      <MailDataNotice/>
      <button aria-busy={busy} disabled={busy} className="primary">{busy?'验证中…':'授权并同步'}</button>
      <button type="button" disabled={busy} onClick={()=>setAuthorizing(false)}>取消</button>
    </form>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

interface Summary {
  round:number;
  state:'empty'|'queued'|'running'|'retry_wait'|'done'|'failed';
  text:string|null; disabled:string|null; error:string|null;
}
type OpenAssistant = (intent:'ask'|'draft')=>void;
function SummaryPreview({text}:{text:string}) {
  const [expanded,setExpanded]=useState(false);
  const [overflows,setOverflows]=useState(false);
  const paragraph=useRef<HTMLParagraphElement>(null);
  const id=useId();
  useLayoutEffect(()=>{
    const element=paragraph.current!;
    function measure() {
      const lineHeight=parseFloat(getComputedStyle(element).lineHeight);
      const needsToggle=element.scrollHeight>3*lineHeight+1;
      setOverflows(needsToggle);
      if (!needsToggle) setExpanded(false);
    }
    measure();
    const observer=new ResizeObserver(measure);
    observer.observe(element);
    return ()=>observer.disconnect();
  },[text]);
  return <>
    <p ref={paragraph} id={id} className="summary-text summary-preview" data-expanded={expanded} aria-label="邮件摘要">{text}</p>
    {overflows && <button className="quiet" type="button" aria-controls={id} aria-expanded={expanded}
      onClick={()=>setExpanded(!expanded)}>{expanded?'收起摘要':'展开摘要'}</button>}
  </>;
}

function SummaryPanel({id,onExpired,onAssistant}:{id:string;onAssistant:OpenAssistant}&SessionProps) {
  const [summary,setSummary]=useState<Summary|null>(null);
  const [error,setError]=useState('');
  const [generation,setGeneration]=useState({afterRound:0});
  const [submitting,setSubmitting]=useState(true);
  const path='messages/'+id+'/summary';
  const pending=summary?.state==='queued' || summary?.state==='running' || summary?.state==='retry_wait';
  useEffect(()=>{
    const controller=new AbortController();
    let timer:number;
    async function load(start:boolean) {
      try {
        // Round zero only creates the first task. Reopening a message returns its current result.
        const result=await request<Summary>(path,onExpired,{
          signal:controller.signal,
          ...(start && {method:'POST',headers:{'Content-Type':'application/json','X-MailDesk-Request':'web'},
            body:JSON.stringify(generation)})
        });
        if (controller.signal.aborted) return;
        setSummary(result);
        if (['queued','running','retry_wait'].includes(result.state)) timer=window.setTimeout(()=>void load(false),1800);
      } catch(e) {
        if (!controller.signal.aborted) setError(e instanceof Error?e.message:'读取摘要失败');
      } finally {
        if (!controller.signal.aborted) setSubmitting(false);
      }
    }
    void load(true);
    return ()=>{controller.abort();window.clearTimeout(timer);};
  },[path,onExpired,generation]);
  function start(afterRound:number) {
    setError(''); setSubmitting(true); setGeneration({afterRound});
  }
  return <section className="mail-summary assistant-card" aria-label="AI 邮件助手">
    <div className="summary-heading"><h3 className="assistant-title"><Sparkles size={19} aria-hidden="true"/>AI 邮件助手</h3>
      {summary && <button type="button" onClick={()=>start(summary.round)} aria-busy={submitting||pending} disabled={Boolean(summary.disabled)||submitting||pending}>
        {pending||submitting?'生成中…':summary.state==='failed'?'重试生成':summary.text?'重新生成摘要':'生成摘要'}
      </button>}
    </div>
    {summary?.text && <SummaryPreview key={summary.text} text={summary.text}/>}
    <small role="status">{summary?.disabled || (summary?.state==='failed'?summary.error:
      summary?.state==='retry_wait'?'连接暂时失败，将自动重试。':pending?'DeepSeek 正在生成，可以继续阅读其他邮件。':
      !summary&&!error?'正在准备摘要…':'')}</small>
    {error && <p role="alert">{error} <button type="button" onClick={()=>start(generation.afterRound)}>重新读取</button></p>}
    <div className="assistant-actions">
      <button className="primary" type="button" onClick={()=>onAssistant('ask')}><MessageCircle size={15} aria-hidden="true"/>问这封邮件</button>
      <button type="button" onClick={()=>onAssistant('draft')}><FilePenLine size={15} aria-hidden="true"/>帮我拟回复</button>
    </div>
  </section>;
}

interface ThreadEntry {id:string;from:string;to:string[];subject:string;time:string;body:string}
interface TimelineEntry extends ThreadEntry {automatic?:boolean;direction:'incoming'|'sent';sourceId:string|null}
interface Thread {entries:TimelineEntry[];exchangeHistory:ThreadEntry[];currentBody:string|null;localOnly:boolean}

function Correspondence({message,onExpired}:{message:Message}&SessionProps) {
  const [thread,setThread]=useState<Thread|null>(null);
  const [error,setError]=useState(''),[attempt,setAttempt]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setError('');
    request<Thread>('messages/'+message.id+'/thread',onExpired,{signal:controller.signal})
      .then(result=>{if (!controller.signal.aborted) setThread(result);})
      .catch(e=>{if (!controller.signal.aborted) setError(e instanceof Error?e.message:'读取往来邮件失败');});
    return ()=>controller.abort();
  },[message.id,onExpired,attempt]);
  const original=message.bodyHtml ? <div className="mail-body" dangerouslySetInnerHTML={{__html:message.bodyHtml}}/> :
    <div className="mail-text">{message.bodyText||'此邮件没有可显示的正文。'}</div>;
  const excerpt=thread?.currentBody?.trim();
  return <>
    {excerpt && excerpt!==message.bodyText.trim() ? <>
      <div className="mail-text">{excerpt}</div><details className="mail-original"><summary>查看完整原文</summary>{original}</details>
    </> : original}
    {thread && thread.entries.length>0 && <section className="mail-thread" aria-label="邮件往来时间线">
      <h3>邮件往来时间线 · {thread.entries.length} 封</h3>
      <ol>{thread.entries.map(entry=>{
        const current=entry.sourceId===message.id;
        const label=<><b>{entry.automatic?'自动回复':entry.direction==='sent'?'已发送':'来信'}</b> <strong>{entry.from||'未知发件人'}</strong>
          <time dateTime={entry.time}>{formatTime(entry.time)}</time></>;
        return <li key={entry.id}>{current?<div aria-current="true">{label} <small>当前邮件</small></div>:
          <details><summary>{label}<span>{entry.subject||'无主题'}</span></summary>
            {entry.to.length>0 && <small>收件人　{entry.to.join('，')}</small>}
            <div className="mail-text">{entry.body||'此邮件没有可显示的正文。'}</div>
          </details>}</li>;
      })}</ol>
    </section>}
    {Boolean(thread?.exchangeHistory.length) && <details className="mail-original"><summary>查看 Exchange 服务器上的其他往来</summary>
      {thread!.exchangeHistory.map(entry=><section className="exchange-entry" key={entry.id}>
        <strong>{entry.from||'未知发件人'}</strong> <time dateTime={entry.time}>{formatTime(entry.time)}</time>
        <div>{entry.subject||'无主题'}</div><div className="mail-text">{entry.body}</div>
      </section>)}
    </details>}
    {(error || thread?.localOnly) && <small role="status">{error || '暂时只能查看本地往来。'} <button type="button"
      onClick={()=>setAttempt(n=>n+1)}>重新读取历史</button></small>}
  </>;
}

function Reader({id,onExpired,onReply,contacts,onAssistant}:{id:string;onReply:()=>void;contacts:ContactStars;onAssistant:OpenAssistant}&SessionProps) {
  const [message,setMessage]=useState<Message|null>(null),[error,setError]=useState('');
  const [attempt,setAttempt]=useState(0);
  const revision=useFolderRevision();
  useEffect(()=>{
    const controller=new AbortController();
    setError('');
    request<{message:Message}>('messages/'+id,onExpired,{signal:controller.signal})
      .then(r=>{if (!controller.signal.aborted) setMessage(r.message);})
      .catch(e=>{if (!controller.signal.aborted) setError(e.message);});
    return ()=>controller.abort();
  },[id,attempt,onExpired,revision]);
  if (error) return <p role="alert">{error} <button onClick={()=>setAttempt(a=>a+1)}>重试</button></p>;
  if (!message) return <p role="status">正在读取正文…</p>;
  return <article className="inbox-reader">
    <h2>{message.subject||'无主题'}</h2>
    <dl><dt>发件人</dt><dd className="sender-address">{readable(message.from)} <SenderStar contacts={contacts} id={id} address={message.from.address}/></dd><dt>收件人</dt><dd>{message.to.map(readable).join('，') || message.accountAddress}</dd>
      {message.cc.length>0 && <><dt>抄送</dt><dd>{message.cc.map(readable).join('，')}</dd></>}
      <dt>收件邮箱</dt><dd>{message.accountAddress}</dd><dt>收件时间</dt><dd>{formatTime(message.receivedAt)}</dd></dl>
     {message.scheduled?<a href={scheduledLink(message.scheduled.id,message.accountId)}>查看定时回复 · {formatScheduled(message.scheduled.at,message.scheduled.zone)}</a>:
      <button type="button" onClick={onReply}>回复邮件</button>}
    <SummaryPanel key={id} id={id} onExpired={onExpired} onAssistant={onAssistant}/>
    <MailAttachments id={id} initial={message.attachments} onExpired={onExpired}/>
    <Correspondence message={message} onExpired={onExpired}/>
  </article>;
}

function MessageList({contacts,important,checked,setMailSelection,accountId,unread,keyword,revision,syncing,onExpired,clear,selected,select,onCounts}:{contacts:ContactStars;important:boolean;checked:string[];setMailSelection:SetMailSelection;onCounts:(counts:MailboxCounts)=>void;selected:SourceMail|null;select:(item:SourceMail|null)=>void;accountId:string;unread:boolean;keyword:string;
  revision:string;syncing:boolean;clear:()=>void}&SessionProps) {
  const [reply,setReply]=useState<{id:string;answer?:string}|null>(null);
  const [sentNotice,setSentNotice]=useState<string|null>(null);
  const replySent=useCallback((_id:string,requestId:string)=>{
    setReply(null);
    setSentNotice(requestId);
  },[]);
  useEffect(()=>{
    if (!sentNotice) return;
    const timer=window.setTimeout(()=>setSentNotice(null),4000);
    return ()=>window.clearTimeout(timer);
  },[sentNotice]);
  function openReply(answer?:string) {
    if (!selected) return;
    setReply({id:selected.id,answer});
  }
  const [chatMail,setChatMail]=useState<{mail:SourceMail;draftRequest?:string}|null>(null);
  const chatOpen=Boolean(selected && chatMail?.mail===selected);
  const openAssistant:OpenAssistant=intent=>{
    if (selected) setChatMail({mail:selected,draftRequest:intent==='draft'?crypto.randomUUID():undefined});
  };
  const [items,setItems]=useState<Item[]>([]),[next,setNext]=useState<string|null>(null);
  const [error,setError]=useState(''),[busy,setBusy]=useState(true);
  const [attempt,setAttempt]=useState(0),[newMail,setNewMail]=useState(false);
  const pages=useRef(1),active=useRef<AbortController|null>(null),firstId=useRef('');
  const list=useRef<HTMLDivElement>(null);
  const loadButton=useRef<HTMLButtonElement>(null);
  const page=useCallback((cursor:string|null,signal:AbortSignal) => {
    const q=new URLSearchParams();
    if (accountId) q.set('accountId',accountId);
    if (unread) q.set('unread','true');
    if (important) q.set('important','true');
    if (keyword) q.set('q',keyword);
    if (cursor) q.set('cursor',cursor);
    return request<Page>('messages?'+q,onExpired,{signal});
  },[accountId,unread,keyword,important,onExpired]);
  const importantAddresses=important?contacts.addresses:null;
  useEffect(()=>{
    const controller=new AbortController(); active.current?.abort(); active.current=controller;
    setBusy(true); setError('');
    async function refresh() {
      const refreshed:Item[]=[]; let cursor:string|null=null;
      for (let i=0;i<pages.current;i++) {
        const result:Page=await page(cursor,controller.signal);
        if (controller.signal.aborted) return;
        if (i===0 && result.counts) onCounts({accountId,keyword,important,...result.counts});
        refreshed.push(...result.items); cursor=result.nextCursor;
        if (!cursor) break;
      }
      if (controller.signal.aborted) return;
      const top=refreshed[0]?.id??'';
      if (firstId.current && top && top!==firstId.current) setNewMail(true);
      firstId.current=top;
      setItems(refreshed); setNext(cursor);
    }
    refresh().catch(e=>{if (!controller.signal.aborted) setError(e.message);})
      .finally(()=>{if (active.current===controller) {active.current=null;setBusy(false);}});
    return ()=>{active.current?.abort();active.current=null;};
  },[accountId,keyword,important,importantAddresses,page,revision,attempt,onCounts]);
  const more=useCallback(async () => {
    if (!next || active.current) return;
    const controller=new AbortController(); active.current=controller; setBusy(true);setError('');
    try {
      const result=await page(next,controller.signal);
      if (!controller.signal.aborted) {
        setItems(v=>[...v,...result.items]);setNext(result.nextCursor);pages.current++;
        return result.items;
      }
    } catch(e) {if (!controller.signal.aborted) setError(e instanceof Error?e.message:'加载失败');}
    finally {if (active.current===controller) {active.current=null;setBusy(false);}}
  },[next,page]);
  useEffect(()=>{
    const target=loadButton.current, root=list.current;
    if (!next || busy || error || !target || !root || !window.IntersectionObserver) return;
    const observer=new IntersectionObserver(([entry])=>{
      if (entry.isIntersecting && !active.current) void more();
    },{root,rootMargin:'0px 0px 180px 0px'});
    observer.observe(target);
    return ()=>{observer.takeRecords();observer.disconnect();};
  },[next,busy,error,more]);
  const listedIds=items.map(item=>item.id);
  const combinedCount=new Set([...checked,...listedIds]).size;
  const allChecked=items.length>0 && !next && listedIds.every(id=>checked.includes(id));
  const atLimit=checked.length>=batchLimit;
  async function toggleAll() {
    if (allChecked) {
      setMailSelection(listedIds,false);
      return;
    }
    if (next && combinedCount<batchLimit) {
      const extra=await more();
      if (!extra) return;
      setMailSelection([...listedIds,...extra.map(item=>item.id)],true);
    } else {
      setMailSelection(listedIds,true);
    }
  }
  return <div className="inbox-columns" data-reading={Boolean(selected)}>
    <div className="reply-notice" role="status" aria-atomic="true">
      {sentNotice && <span key={sentNotice}>回复已发送</span>}
    </div>
    {selected && reply?.id===selected.id && <MailReply id={selected.id} subject={selected.subject} answer={reply.answer}
      onExpired={onExpired} onSent={replySent} onClose={()=>setReply(null)}/>}

    <section className="card inbox-list" aria-label="邮件列表">
    {important && <header className="folder-heading"><h2>重要联系人</h2></header>}
    <div className="inbox-toolbar mail-select-all">
      <button type="button" disabled={!items.length||busy||(!allChecked&&atLimit)} onClick={()=>void toggleAll()}>
        {allChecked?'取消全选':'全选'}
      </button>
      {(atLimit || next || combinedCount>batchLimit) && <small>每批最多 {batchLimit} 封</small>}
    </div>
    {error && <p role="alert">{error} <button onClick={()=>setAttempt(v=>v+1)}>重试</button></p>}
    {newMail && <button onClick={()=>{list.current?.scrollTo({top:0});setNewMail(false);}}>查看最新邮件</button>}
    <div className="inbox-scroll" ref={list}>{items.map(item=><div className="mail-pick" key={item.id}>
      <input type="checkbox" aria-label={'勾选 '+(item.subject||'无主题')} checked={checked.includes(item.id)}
        disabled={atLimit&&!checked.includes(item.id)} onChange={e=>setMailSelection([item.id],e.target.checked)}/>
      <span className="list-sender-star"><SenderStar id={item.id} address={item.from.address} contacts={contacts}/></span>
      <button type="button" aria-pressed={selected?.id===item.id}
      className="inbox-line" onClick={()=>select(item)}>
      <span>{item.from.name||item.from.address||'未知发件人'} · {formatTime(item.receivedAt)}</span>
      <strong className="mail-subject" data-unread={Boolean(item.unread)}>{item.unread && <em>未读 </em>}{item.subject||'无主题'}</strong>
      <span>{item.preview}</span>{!accountId && <small>{item.accountAddress}</small>}
    </button></div>)}
      {next && <button ref={loadButton} className="inbox-more" aria-busy={busy} disabled={busy} onClick={()=>void more()}>{busy?'正在加载…':'加载更多'}</button>}
    </div>
    {items.length===0 && !error && <p role="status">{busy?'正在读取邮件…':keyword?'没有找到匹配的邮件':important?'当前范围内没有重要联系人的来信。可在收件箱点发件人旁的星标。':syncing?'正在同步来信…':unread?'当前范围内没有未读邮件':accountId?'这个邮箱还没有已同步的来信':'暂无已同步来信'}</p>}
    {!busy && !items.length && !keyword && (accountId||unread) && <button onClick={clear}>清除筛选</button>}
  </section><section className="card inbox-detail" id="mail-reading-pane" tabIndex={-1} aria-label="邮件正文">
    {selected && <button type="button" className="inbox-back" onClick={()=>select(null)}>返回邮件列表</button>}
    {selected && chatOpen?<MailChat initialDraftRequest={chatMail?.draftRequest} onReply={openReply} key={selected.id} message={selected} onExpired={onExpired} onClose={()=>setChatMail(null)}/>:selected?<Reader contacts={contacts} onAssistant={openAssistant} onReply={()=>openReply()} key={selected.id} id={selected.id} onExpired={onExpired}/>:<div className="assistant-empty"><h3 className="assistant-title"><Sparkles size={20} aria-hidden="true"/>AI 邮件助手</h3>
      <p>选择一封邮件，即可阅读摘要、提问或拟写回复。</p></div>}
  </section></div>;
}

export function Inbox({username,accounts,reload,onExpired}:{username:string;accounts:InboxAccount[];reload:()=>Promise<void>}&SessionProps) {
  const [folder,setFolder]=useState<Folder>(()=>{
    const initial=new URLSearchParams(location.search).get('folder');
    return initial==='scheduled'||initial==='tasks'||initial==='drafts'||initial==='sent'||initial==='important'?initial:'inbox';
  });
  const [compose,setCompose]=useState<{key:string;existing:boolean}|null>(null);
  const [sentNotice,setSentNotice]=useState('');
  useEffect(()=>{
    if (!sentNotice) return;
    const timer=setTimeout(()=>setSentNotice(''),4000);
    return ()=>clearTimeout(timer);
  },[sentNotice]);
  const leaveEditor=useRef<null|(()=>Promise<boolean>)>(null);
  async function navigate(action:()=>void) {
    if (!leaveEditor.current || await leaveEditor.current()) action();
  }
  function chooseFolder(next:Folder) {
    if (next===folder) return;
    void navigate(()=>{
      setFolder(next);
      if (next==='important' || folder==='important') select(null);
      const url=new URL(location.href);
      url.searchParams.delete('plan');
      if (next==='inbox') url.searchParams.delete('folder');
      else url.searchParams.set('folder',next);
      history.replaceState(null,'',url);
    });
  }
  const contacts=useImportantContacts(onExpired);
  const important=folder==='important';
  const incoming=folder==='inbox' || important;
  const revision=useFolderRevision();
  const [badges,setBadges]=useState<{accountId:string;unread:number;drafts:number}|null>(null);
  const [counts,setCounts]=useState<MailboxCounts|null>(null);
  const [checked,setChecked]=useState<string[]>([]);
  const setMailSelection:SetMailSelection=(ids,selected)=>{
    const changed=new Set(ids);
    setChecked(current=>selected
      ? Array.from(new Set([...current,...changed])).slice(0,batchLimit)
      : current.filter(id=>!changed.has(id)));
  }
  const [searchInput,setSearchInput]=useState('');
  const [keyword,setKeyword]=useState('');
  const [chosenAccount,setChosenAccount]=useState<string|undefined>(()=>{
    const value=new URLSearchParams(location.search).get('account');
    return value==='all'?'':value??undefined;
  });
  function setAccount(id:string) {
    setChosenAccount(id);
    const url=new URL(location.href);
    url.searchParams.delete('plan');
    url.searchParams.set('account',id||'all');
    history.replaceState(null,'',url);
  }
  const [unread,setUnread]=useState(false);
  const firstAccountId = accounts[0]?.id.toString() ?? '';
  const accountId = chosenAccount === '' ? '' : accounts.find(a=>String(a.id)===chosenAccount)?.id.toString() ?? firstAccountId;
  const [selected,select]=useState<(SourceMail & {from?:Address})|null>(null);
  useEffect(()=>{
    if (important && selected?.from && contacts.addresses && !contacts.addresses.has(selected.from.address.trim().toLowerCase())) select(null);
  },[important,selected,contacts.addresses]);
  function applySearch(value:string) {
    const term=value.trim();
    setSearchInput(term);
    if (term!==keyword) {
      setKeyword(term);
      select(null);
    }
  }
  const currentCounts=counts?.accountId===accountId && counts.keyword===keyword && counts.important===important ? counts : null;
  const folderCounts:Partial<Record<Folder,number>>=badges?.accountId===accountId
    ? {inbox:badges.unread,drafts:badges.drafts} : {};
  function filter(id:string,onlyUnread:boolean) {
    if (selected && ((id && selected.accountId!==Number(id)) || (onlyUnread && !selected.unread))) select(null);
    setAccount(id); setUnread(onlyUnread);
  }
  const visible=accounts.filter(a=>!accountId || String(a.id)===accountId);
  const syncRevision=visible.map(a=>a.id+'@'+a.sync.lastSuccessAt).join('/');
  useEffect(()=>{
    if (!accounts.length) return;
    const controller=new AbortController();
    request<{unread:number;drafts:number}>('folders/counts?'+(accountId?'accountId='+accountId:''),onExpired,{signal:controller.signal})
      .then(result=>{if (!controller.signal.aborted) setBadges({accountId,...result});})
      .catch(()=>{if (!controller.signal.aborted) setBadges(null);});
    return ()=>controller.abort();
  },[accountId,accounts.length,syncRevision,onExpired,revision]);
  if (!accounts.length) return <main className="dashboard" aria-label="统一收件箱">
    <section className="card inbox-registration">
      <div className="card-heading"><h2>连接你的第一个邮箱</h2></div>
      <MailRegistration key={username} username={username} accounts={accounts} reload={reload}/>
    </section>
  </main>;
  return <main className="dashboard inbox" aria-label="统一收件箱">
    {compose && <MailCompose key={compose.key} letterKey={compose.key} existing={compose.existing}
      initialAccount={Number(accountId)||accounts[0].id} accounts={accounts} onExpired={onExpired}
      onClose={sent=>{if (sent) setSentNotice(compose.key);setCompose(null);}}/>}
    {sentNotice && <div className="reply-notice" role="status"><span>邮件已发送</span></div>}
    <section className="card inbox-controls" aria-label="邮箱筛选与同步">
    <div className="inbox-toolbar"><button type="button" className="primary compose-trigger"
        onClick={()=>void navigate(()=>setCompose({key:crypto.randomUUID(),existing:false}))}><FilePenLine size={16} aria-hidden="true"/>写邮件</button>
      <label className="account-picker">收件邮箱<select value={accountId} onChange={e=>{const id=e.target.value;void navigate(()=>filter(id,unread));}}>
      {accounts.map(a=><option key={a.id} value={a.id}>{a.address}</option>)}<option value="">全部邮箱</option></select></label>
      <label className="folder-menu">文件夹<select aria-label="文件夹" value={folder} onChange={e=>chooseFolder(e.target.value as Folder)}>
        {(Object.keys(folderNames) as Folder[]).map(id=><option key={id} value={id}>
          {folderNames[id]}{folderCounts[id] ? `（${folderCounts[id]}）` : ''}</option>)}</select></label>
      {incoming && <><label><input type="checkbox" checked={unread} onChange={e=>filter(accountId,e.target.checked)}/>只看未读</label>
      <form role="search" className="inbox-search" onSubmit={e=>{e.preventDefault();applySearch(searchInput);}}>
        <input type="search" aria-label="搜索已同步邮件" placeholder="主题、发件人姓名或地址" maxLength={254}
          value={searchInput} onChange={e=>{const value=e.target.value;setSearchInput(value);if (!value) applySearch('');}}/>
        <button type="submit">搜索</button>
        {keyword && <button type="button" onClick={()=>applySearch('')}>清除搜索</button>}
      </form>
      <span className="inbox-counts" aria-live="polite">{keyword?'匹配':'已同步'} <strong>{currentCounts?.total??'—'}</strong> 封 · 未读 <strong>{currentCounts?.unread??'—'}</strong> 封</span></>}
    </div>
    {incoming && <SummaryBatches checked={checked} clear={()=>setChecked([])} onExpired={onExpired} onRead={mail=>{
      if (important) chooseFolder('inbox');
      if (accountId && Number(accountId)!==mail.accountId) setAccount(String(mail.accountId));
      if (unread && !mail.unread) setUnread(false);
      select({...mail});
      requestAnimationFrame(()=>document.getElementById('mail-reading-pane')?.focus());
    }}/>}
    {incoming && contacts.error && <p role="alert">{contacts.error} <button onClick={()=>void contacts.reload()}>刷新星标</button></p>}
    {accountId && visible[0] && <SyncControl key={accountId} account={visible[0]} reload={reload} onExpired={onExpired}/>}
    {!accountId && visible.length>0 && <details className="account-sync-details">
      <summary>各邮箱同步状态</summary>
      {visible.map(a=><div className="inbox-account" key={a.id}><strong>{a.address}</strong><SyncControl account={a} reload={reload} onExpired={onExpired}/></div>)}
    </details>}
    </section>
    <div className="folder-layout">
    <nav className="card folder-nav" aria-label="邮件文件夹">
      {([['inbox',InboxIcon],['important',Star],['tasks',ListTodo],['drafts',FilePenLine],['scheduled',Clock],['sent',Send]] as const).map(([id,Icon])=>{
        const count=folderCounts[id]??0;
        return <button key={id} type="button" aria-current={id===folder?'page':undefined} onClick={()=>chooseFolder(id)}>
          <Icon size={17} aria-hidden="true"/>{folderNames[id]}{count>0 && <small>{count}</small>}</button>;
      })}
    </nav>
    {incoming?<MessageList contacts={contacts} important={important} checked={checked} setMailSelection={setMailSelection} key={folder+'-'+accountId+'-'+unread+'-'+keyword} keyword={keyword} accountId={accountId} unread={unread} onExpired={onExpired}
      revision={syncRevision} syncing={visible.some(a=>['queued','syncing'].includes(a.sync.state))}
      selected={visible.some(a=>a.id===selected?.accountId)?selected:null} select={select} onCounts={setCounts} clear={()=>filter('',false)}/>:folder==='tasks'?<MailTasks key={accountId} accountId={accountId} onExpired={onExpired}
      onInbox={()=>{select(null);chooseFolder('inbox');}} onRead={mail=>{
        chooseFolder('inbox');applySearch('');setUnread(false);select(mail);
        requestAnimationFrame(()=>document.getElementById('mail-reading-pane')?.focus());
      }}/>:folder==='scheduled'?<ScheduledFolder key={accountId} accountId={accountId} onExpired={onExpired} leaveEditor={leaveEditor} navigate={navigate}/>:<ReplyFolder key={folder+accountId} folder={folder} accountId={accountId}
        revision={revision+'/'+(folder==='sent'?syncRevision:'')} leaveEditor={leaveEditor} navigate={navigate} onExpired={onExpired} onCompose={key=>setCompose({key,existing:true})}/>}
    </div>
  </main>;
}
