import { useEffect, useRef, useState } from 'react';
import { request } from './inbox-request';
import { MoreHorizontal, Trash2 } from 'lucide-react';
import type { InboxAccount } from './Inbox';

export function RemoveMailbox({account,onRemoved,onExpired}:{
  account:InboxAccount; onRemoved:()=>void; onExpired:()=>void;
}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const actions=useRef<HTMLDivElement>(null);
  const trigger=useRef<HTMLButtonElement>(null);
  const [open,setOpen]=useState(false);
  useEffect(()=>{
    if (!open) return;
    const dismiss=(event:PointerEvent)=>{
      if (event.target instanceof Node && !actions.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown',dismiss);
    return ()=>document.removeEventListener('pointerdown',dismiss);
  },[open]);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [impact,setImpact]=useState<{total:number;uncertain:number}|null>(null);
  async function confirmRemoval() {
    setOpen(false);setError('');setImpact(null);dialog.current?.showModal();
    try {setImpact(await request('accounts/'+account.id+'/removal-impact',onExpired));}
    catch(e) {setError(e instanceof Error?e.message:'读取定时回复数量失败');}
  }
  async function remove() {
    if (!impact) return;
    setBusy(true); setError('');
    try {
      const response=await fetch('/api/accounts/'+account.id+'?scheduled='+impact.total+'&uncertain='+impact.uncertain,{
        method:'DELETE',headers:{'X-MailDesk-Request':'web'}
      });
      if (response.status===401) {onExpired(); return;}
      if (!response.ok) throw new Error((await response.json()).error);
      dialog.current?.close();
      onRemoved();
    } catch(e) {setError(e instanceof Error?e.message:'移除请求未能确认，请重试。');}
    finally {setBusy(false);}
  }
  return <>
    <div className="mailbox-more" ref={actions}
      onBlur={event=>{if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);}}
      onKeyDown={event=>{if (event.key==='Escape' && open) {setOpen(false);trigger.current?.focus();}}}>
      <button type="button" className="quiet" ref={trigger} aria-label={account.address+' 的更多操作'} title="更多操作"
        aria-controls={'mailbox-actions-'+account.id} aria-expanded={open} onClick={()=>setOpen(!open)}>
        <MoreHorizontal size={18} aria-hidden="true"/>
      </button>
      <div id={'mailbox-actions-'+account.id} className="mailbox-options" hidden={!open}>
        <button type="button" className="remove-mailbox" aria-label={'移除 '+account.address}
          onClick={()=>void confirmRemoval()}><Trash2 size={15} aria-hidden="true"/>移除邮箱</button>
      </div>
    </div>
    <dialog ref={dialog} className="remove-dialog" aria-labelledby={'remove-title-'+account.id}
      aria-describedby={'remove-info-'+account.id} onClose={()=>trigger.current?.focus()} onCancel={event=>{if (busy) event.preventDefault();}}>
      <h2 id={'remove-title-'+account.id}>从 MailDesk 移除邮箱？</h2>
      <p id={'remove-info-'+account.id}><strong>{account.address}</strong> 将停止同步。此邮箱在 MailDesk 中保存的登录凭据、邮件副本、摘要、对话和相关测试记录将被清除。原邮箱中的邮件会保留。</p>
      {impact && impact.total>0 && <p>将一并移除 {impact.total} 条定时回复。{impact.uncertain>0 && '其中 '+impact.uncertain+' 条可能已提交，请先核对发件邮箱。'}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="remove-dialog-actions">
        <button type="button" autoFocus disabled={busy} onClick={()=>dialog.current?.close()}>取消</button>
        <button type="button" className="confirm-remove" aria-busy={busy} disabled={busy||!impact} onClick={()=>void remove()}>{busy?'正在移除…':'确认移除'}</button>
      </div>
    </dialog>
  </>;
}
