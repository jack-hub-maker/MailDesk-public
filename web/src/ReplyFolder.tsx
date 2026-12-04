import { MailAttachments, type Attachment } from './MailAttachments';
import { FormattedMail } from './FormattedMail';
import { useCallback, useEffect, useState } from 'react';
import { MailReply, type LeaveEditor } from './MailEditors';
import { request } from './inbox-request';

export const folderNames={inbox:'收件箱',important:'重要联系人',tasks:'我的待办',drafts:'草稿箱',scheduled:'定时发送',sent:'已发送'};
export type Folder=keyof typeof folderNames;
interface Entry {
  remoteId?:string;automatic?:boolean;composeKey?:string;lastState?:'unknown'|'sending'|'failed'|'sent'|null;id:string;messageId:string;subject:string;sender:string;time:string|null;to:string;preview:string;
}
interface Page {items:Entry[];nextCursor:string|null}
interface Props {
  onCompose:(key:string)=>void;folder:'drafts'|'sent';accountId:string;revision:string;onExpired:()=>void;
  leaveEditor:LeaveEditor; navigate:(action:()=>void)=>void;
}
const formatTime=(value:string)=>new Date(value).toLocaleString('zh-CN',{hour12:false});
const title=(entry:Entry)=>(entry.composeKey||entry.remoteId)?(entry.subject||'无主题'):/^re:/i.test(entry.subject)?entry.subject:'Re: '+(entry.subject||'无主题');

export function ReplyFolder({onCompose,folder,accountId,revision,onExpired,leaveEditor,navigate}:Props) {
  const [items,setItems]=useState<Entry[]>([]),[hasMore,setHasMore]=useState(false);
  const [pages,setPages]=useState(1),[reload,setReload]=useState(0);
  const [loading,setLoading]=useState(true),[error,setError]=useState('');
  const [selected,setSelected]=useState<Entry|null>(null);
  const [sentNotice,setSentNotice]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    setLoading(true);setError('');
    async function load() {
      const params=new URLSearchParams();
      if (accountId) params.set('accountId',accountId);
      const entries:Entry[]=[];
      let cursor:string|null=null;
      for (let n=0;n<pages;n++) {
        if (cursor) params.set('cursor',cursor);
        const page:Page=await request('folders/'+folder+'?'+params,onExpired,{signal:controller.signal});
        entries.push(...page.items);cursor=page.nextCursor;
        if (!cursor) break;
      }
      if (!controller.signal.aborted) {
        setItems(entries);setHasMore(Boolean(cursor));
        if (folder==='sent') setSelected(current=>entries.find(row=>row.id===current?.id)??null);
      }
    }
    load().catch(e=>{if (!controller.signal.aborted) setError(e.message);})
      .finally(()=>{if (!controller.signal.aborted) setLoading(false);});
    return ()=>controller.abort();
  },[folder,accountId,onExpired,revision,pages,reload]);
  const onSent=useCallback((_id:string,requestId:string)=>{
    setSelected(null);setSentNotice(requestId);setReload(n=>n+1);
  },[]);
  useEffect(()=>{
    if (!sentNotice) return;
    const timer=setTimeout(()=>setSentNotice(''),4000);
    return ()=>clearTimeout(timer);
  },[sentNotice]);
  function close() {setSelected(null);setReload(n=>n+1);}
  return <div className="inbox-columns" data-reading={Boolean(selected)}>
    {sentNotice && <div className="reply-notice" role="status"><span>回复已发送</span></div>}
    <section className="card inbox-list" aria-label={folderNames[folder]+'列表'}>
      <header className="folder-heading"><h2>{folderNames[folder]}</h2>
        {folder==='sent' && <small>邮箱已发送邮件和 MailDesk 发送记录</small>}
      </header>
      {error && <p role="alert">{error} <button onClick={()=>setReload(n=>n+1)}>重试</button></p>}
      <div className="inbox-scroll">{items.map(row=><button type="button" className="inbox-line" key={row.id}
        aria-pressed={selected?.id===row.id} onClick={()=>navigate(()=>{
          if (folder==='drafts' && row.composeKey) onCompose(row.composeKey);
          else setSelected(row);
        })}>
        <span>收件人 · {row.to||'待填写'}</span><strong>{title(row)}</strong>
        <span>{row.preview}</span>
        {Boolean(row.automatic) && <small>自动回复</small>}
        {row.lastState && row.lastState!=='sent' && <small className="folder-receipt">{{unknown:'上次发送结果待确认',sending:'正在发送',failed:'上次发送失败'}[row.lastState]}</small>}
        <small>{row.sender} · {row.time?formatTime(row.time):'编辑时间未知'}</small>
      </button>)}
      {hasMore && <button className="inbox-more" aria-busy={loading} disabled={loading} onClick={()=>setPages(n=>n+1)}>加载更多</button>}</div>
      {!items.length && !error && <p role="status">{loading?'正在读取…':folder==='drafts'?'暂无保存的草稿':'暂无已发送邮件'}</p>}
    </section>
    <section className="card inbox-detail" aria-label={folder==='drafts'?'草稿编辑区':'已发送邮件正文'}>
      {selected && <button className="inbox-back" onClick={()=>navigate(close)}>返回邮件列表</button>}
      {!selected ? <p>{folder==='drafts'?'选择一份草稿继续编辑。':'选择一封已发送邮件阅读。'}</p> :
        folder==='drafts'?<MailReply key={selected.id} id={selected.messageId} subject={selected.subject}
          onExpired={onExpired} onClose={close} onSent={onSent} leaveEditor={leaveEditor}/>:
        <SentMessage key={selected.id} entry={selected} onExpired={onExpired}/>}
    </section>
  </div>;
}

interface SentBody {text:string;html?:string|null;attachments?:Attachment[];cc?:{address:string}[];bcc?:{address:string}[]}
function SentMessage({entry,onExpired}:{entry:Entry;onExpired:()=>void}) {
  const [body,setBody]=useState<SentBody|null>(null),[error,setError]=useState(''),[attempt,setAttempt]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setError('');
    request<SentBody>(entry.composeKey?'compose/'+entry.composeKey:'folders/sent/'+entry.id,onExpired,{signal:controller.signal})
      .then(result=>{if (!controller.signal.aborted) setBody(result);})
      .catch(e=>{if (!controller.signal.aborted) setError(e.message);});
    return ()=>controller.abort();
  },[entry,onExpired,attempt]);
  return <article className="inbox-reader"><h2>{title(entry)}</h2>
    <dl>{Boolean(entry.automatic) && <><dt>发送方式</dt><dd>自动回复</dd></>}<dt>发件邮箱</dt><dd>{entry.sender}</dd><dt>收件人</dt><dd>{entry.to}</dd>
        {body?.cc?.length ? <><dt>抄送</dt><dd>{body.cc.map(a=>a.address).join(', ')}</dd></>:null}
      {body?.bcc?.length ? <><dt>密送</dt><dd>{body.bcc.map(a=>a.address).join(', ')}</dd></>:null}
      <dt>发送时间</dt><dd>{entry.time && formatTime(entry.time)}</dd></dl>
    {entry.remoteId && body && <MailAttachments id={entry.remoteId} initial={body.attachments} onExpired={onExpired}/>}
    {error?<p role="alert">{error} <button onClick={()=>setAttempt(n=>n+1)}>重试</button></p>:
      body?<FormattedMail {...body}/>:<p>正在读取正文…</p>}
  </article>;
}
