import { useEffect, useRef, useState } from 'react';
import { MailEditor } from './MailEditor';
import { Send } from 'lucide-react';
import { request } from './inbox-request';
import { draftHeaders, useDraftFields } from './useReplyDraft';
import { foldersChanged } from './folder-updates';

type State='draft'|'sending'|'sent'|'failed'|'unknown';
interface Fields {accountId:number;recipients:string;subject:string;text:string;html:string|null}
interface Letter extends Fields {state:State;detail:string;version:number}
interface Props {
  letterKey:string;existing:boolean;initialAccount:number;accounts:{id:number;address:string}[];
  onClose:(sent:boolean)=>void;onExpired:()=>void;
}
export function MailCompose({letterKey,existing,initialAccount,accounts,onClose,onExpired}:Props) {
  const path='compose/'+letterKey;
  const initial={accountId:initialAccount,recipients:'',subject:'',text:'',html:null};
  const draft=useDraftFields<Fields>(path,onExpired,initial);
  const {fields}=draft;
  const dialog=useRef<HTMLDialogElement>(null);
  const [ready,setReady]=useState(false),[state,setState]=useState<State>('draft');
  const [error,setError]=useState(''),[detail,setDetail]=useState('');
  const [busy,setBusy]=useState(false),[discarding,setDiscarding]=useState(false);
  const [revision,setRevision]=useState(0),[closeFailed,setCloseFailed]=useState(false);
  const locked=state==='sent'||state==='unknown'||state==='sending';
  useEffect(()=>{
    const modal=dialog.current!;
    modal.showModal();
    return ()=>modal.close();
  },[]);
  useEffect(()=>{
    const controller=new AbortController();
    async function load() {
      try {
        const row=existing||revision?await request<Letter>(path,onExpired,{signal:controller.signal}):null;
        if (controller.signal.aborted) return;
        const {accountId,recipients,subject,text,html,version}=row??{...initial,version:0};
        draft.initialize({accountId,recipients,subject,text,html:html??null,version});
        setCloseFailed(false);
        setState(row?.state??'draft');setDetail(row?.detail??'');setReady(true);
      } catch(e) {if (!controller.signal.aborted) setError((e as Error).message);}
    }
    void load();
    return ()=>controller.abort();
  },[path,existing,revision,onExpired]);
  async function close() {
    if (busy) return;
    setBusy(true);
    try {
      if (ready && !locked) await draft.flush();
      onClose(state==='sent');
    } catch(e) {setCloseFailed(true);setError((e as Error).message);}
    finally {setBusy(false);}
  }
  async function act(action:'send'|'discard') {
    if (busy||locked||!ready) return;
    setBusy(true);setError('');
    let submitted=false;
    try {
      const {version}=await draft.flush();
      if (action==='discard') {
        if (version) await request(path+'?version='+version,onExpired,{method:'DELETE',headers:{'X-MailDesk-Request':'web'}});
        foldersChanged();onClose(false);return;
      }
      submitted=true;
      const result=await request<{state:State;detail:string}>(path+'/send',onExpired,{method:'POST',headers:draftHeaders,
        body:JSON.stringify({version,requestId:crypto.randomUUID()})});
      foldersChanged();
      if (result.state==='sent') {onClose(true);return;}
      setReady(false);setRevision(n=>n+1);
    } catch(e) {
      setError((e as Error).message);
      if (submitted) {setReady(false);setRevision(n=>n+1);}
    } finally {setBusy(false);}
  }
  const disabled=busy||!ready||locked;
  return <dialog className="card reply-dialog compose-dialog" ref={dialog} aria-labelledby="compose-title"
    onCancel={e=>{e.preventDefault();void close();}}>
    <form onSubmit={e=>{e.preventDefault();void act('send');}}>
      <header className="summary-heading"><h2 id="compose-title">写邮件</h2>
        <button type="button" disabled={busy} onClick={()=>void close()}>关闭</button></header>
      <label>发件邮箱<select value={fields.accountId} disabled={disabled} onChange={e=>draft.edit({accountId:Number(e.target.value)})}>
        {accounts.map(account=><option key={account.id} value={account.id}>{account.address}</option>)}</select></label>
      <label>收件人<input autoFocus value={fields.recipients} placeholder="多个邮箱地址可用逗号分隔" maxLength={12000}
        disabled={disabled} onChange={e=>draft.edit({recipients:e.target.value})}/></label>
      <label>主题<input value={fields.subject} maxLength={255} disabled={disabled} onChange={e=>draft.edit({subject:e.target.value})}/></label>
      <MailEditor label="正文" text={fields.text} html={fields.html} disabled={disabled} onChange={draft.edit}/>
      <small role="status">{locked?(state==='unknown'?'发送结果待确认，请到发件邮箱核对。':detail):(!ready && !error?'正在读取草稿…':draft.notice||detail)}</small>
      {error && <p role="alert">{error}</p>}
      {closeFailed && <button type="button" disabled={busy} onClick={()=>onClose(false)}>放弃未保存的修改并关闭</button>}
      {(locked||draft.conflict||(!ready && error)) && <button type="button" disabled={busy}
        onClick={()=>{setReady(false);setError('');setRevision(n=>n+1);}}>重新读取邮件</button>}
      {!locked && <div className="compose-actions">
        {discarding?<><span>丢弃这封草稿？</span>
          <button type="button" disabled={disabled} onClick={()=>void act('discard')}>确认丢弃</button>
          <button type="button" disabled={busy} onClick={()=>setDiscarding(false)}>保留草稿</button></>:
          <><button type="button" className="quiet" disabled={disabled} onClick={()=>setDiscarding(true)}>丢弃草稿</button>
          <button type="submit" className="primary" disabled={disabled||draft.conflict||!fields.subject.trim()||!fields.text.trim()||!fields.recipients.trim()}>
            <Send size={15} aria-hidden="true"/>{busy?'处理中…':'确认发送'}</button></>}
      </div>}
    </form>
  </dialog>;
}
