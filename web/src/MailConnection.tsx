import { useState } from 'react';
import type { FormEvent } from 'react';
import type { InboxAccount } from './Inbox';
import { MailServerFields, readMailServerFields } from './MailServerFields';

export function MailConnection({account}: {account:InboxAccount}) {
  const [open,setOpen]=useState(false);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  async function verify(data?:FormData) {
    setBusy(true); setMessage('');
    try {
      const body=data ? {code:data.get('code'),settings:readMailServerFields(data)} : {};
      const response=await fetch('/api/accounts/'+account.id+'/check',{
        method:'POST',headers:{'Content-Type':'application/json','X-MailDesk-Request':'web'},body:JSON.stringify(body)
      });
      if (response.status===401) throw new Error('会话已结束，请重新登录');
      if (response.status===429) throw new Error('操作较频繁，请一分钟后重试');
      const result=await response.json();
      if (!response.ok) {
        if (result.code==='CREDENTIAL_REQUIRED') setOpen(true);
        throw new Error(result.message ?? result.error ?? '连接验证失败');
      }
      if (result.ews) {
        setMessage('EWS 连接成功，共 '+result.ews.total+' 项，未读 '+result.ews.unread+' 项。');
      } else {
        const hint=result.imap && result.smtp ? '' : '。请检查邮箱地址、登录凭据、服务开关和网络。';
        setMessage('IMAP 收件箱'+(result.imap?'可访问':'检查失败')+'，SMTP 登录'+(result.smtp?'成功':'失败')+hint);
      }
    } catch (error) { setMessage(error instanceof Error?error.message:'暂时无法连接'); }
    finally { setBusy(false); }
  }
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=event.currentTarget, data=new FormData(form);
    (form.elements.namedItem('code') as HTMLInputElement).value='';
    void verify(data);
  }
  return <div className="mail-check">
    <button type="button" aria-busy={busy && !open} disabled={busy} aria-expanded={open || !account.canTestWithCredential ? open : undefined}
      onClick={()=>{if (open || !account.canTestWithCredential) setOpen(!open); else void verify();}}>
      {busy?'正在验证…':open?'收起':'测试连接'}
    </button>
    {open && <form onSubmit={submit}>
      {account.provider==='custom' && <MailServerFields settings={account.settings}/>}
      <label>{account.provider==='qq'?'邮箱授权码':account.provider==='ews'?'邮箱密码':'邮箱密码 / 授权码'}<input name="code" type="password" autoComplete="off" required maxLength={512}/></label>
      <small>仅用于本次连接测试。</small>
      <button className="primary" aria-busy={busy} disabled={busy}>{account.provider==='ews'?'验证 EWS 收件箱':'验证 IMAP 和 SMTP'}</button>
    </form>}
    {message && <p role="status">{message}</p>}
  </div>;
}
