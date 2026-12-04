import { useState } from 'react';
import type { FormEvent } from 'react';
import { mailProviders } from '../../server/mail-providers';
import type { MailProvider } from '../../server/mail-providers';
import type { InboxAccount } from './Inbox';
import { MailServerFields, readMailServerFields } from './MailServerFields';

const guides = {
  qq: {name:'QQ 邮箱', url:'https://help.mail.qq.com/detail/106/985'},
  '163': {name:'网易 163 邮箱', url:'https://mail.163.com/'},
  '126': {name:'网易 126 邮箱', url:'https://mail.126.com/'}
};

export function MailDataNotice() {
  return <>
    <small>连接后，邮件副本会保存在本服务的数据库里，收发凭据会加密保存。你可以在工作台移除邮箱并删除副本。</small>
    <small>如果本服务启用了 DeepSeek，打开邮件时可能会自动把主题和正文发给它生成摘要。问答和拟回复可能用到相关邮件，跨邮箱问答还可能用到附件摘录。</small>
  </>;
}

export function AuthorizationHelp({provider}:{provider:MailProvider}) {
  if (provider!=='qq' && provider!=='163' && provider!=='126') return null;
  const guide=guides[provider];
  return <details className="authorization-help">
    <summary>如何获取{guide.name}授权码？</summary>
    <ol>
      <li><a href={guide.url} target="_blank" rel="noreferrer">{provider==='qq'?'查看 QQ 邮箱官方指引':'打开'+guide.name+'网页版'} ↗</a></li>
      <li>在邮箱设置中开启 IMAP/SMTP 服务，按页面提示获取客户端授权码。</li>
      <li>复制授权码，回到这里粘贴。</li>
    </ol>
  </details>;
}

function detectProvider(address:string):MailProvider|'' {
  const domain=address.split('@')[1]?.toLowerCase();
  for (const id of ['qq','163','126','gmail'] as const) {
    if (domain===mailProviders[id].domain) return id;
  }
  return location.hash==='#ews-check'?'ews':'';
}

interface Props {
  username:string;
  accounts:InboxAccount[];
  reload:()=>Promise<void>;
}

export function MailRegistration({username,accounts,reload}:Props) {
  const draftKey='maildesk-connect/'+username;
  const [draft]=useState(()=>{
    try {
      const saved=JSON.parse(sessionStorage.getItem(draftKey) || 'null');
      if (saved && typeof saved.address==='string' && (saved.provider==='' || Object.hasOwn(mailProviders,saved.provider))) {
        return {address:saved.address as string,provider:saved.provider as MailProvider|''};
      }
    } catch { /* Start fresh when tab storage is unavailable. */ }
    return null;
  });
  const [address,setAddress]=useState(draft?.address ?? (!accounts.length && username.includes('@')?username:''));
  const [confirmed,setConfirmed]=useState(Boolean(draft));
  const [provider,setProvider]=useState<MailProvider|''>(draft?.provider ?? '');
  const [manual,setManual]=useState(Boolean(draft && draft.provider!==detectProvider(draft.address)));
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const [message,setMessage]=useState('');
  const exchange=provider==='ews';
  function remember(value:string,service:MailProvider|''='') {
    try {
      if (value) sessionStorage.setItem(draftKey,JSON.stringify({address:value,provider:service}));
      else sessionStorage.removeItem(draftKey);
    } catch { /* Connecting also works without tab storage. */ }
  }
  function continueWithAddress(event:FormEvent) {
    event.preventDefault();
    const normalized=address.trim().toLowerCase();
    const existing=accounts.find(account=>account.address.toLowerCase()===normalized);
    if (existing) {
      const authorize=['unconfigured','reauth_required'].includes(existing.sync.state);
      remember('');
      location.assign('/inbox?account='+existing.id+(authorize?'&authorize=1':''));
      return;
    }
    const detected=detectProvider(normalized);
    setAddress(normalized);
    setProvider(detected);
    setManual(false);
    setConfirmed(true);
    setError('');
    setMessage('');
    remember(normalized,detected);
  }
  async function connect(form:HTMLFormElement,later:boolean) {
    if (!provider || busy) return;
    const data=new FormData(form);
    const body=later?{provider,address}:{provider,address,code:data.get('code'),settings:readMailServerFields(data),
      exchange:exchange?{url:String(data.get('url')).trim(),username:String(data.get('username')||'').trim()||address,auth:data.get('auth')}:undefined};
    setBusy(true);setError('');setMessage('');
    try {
      const response=await fetch(later?'/api/accounts':'/api/accounts/connect',{method:'POST',
        headers:{'Content-Type':'application/json','X-MailDesk-Request':'web'},body:JSON.stringify(body)});
      const result=await response.json();
      if (!response.ok) throw new Error(response.status===401?'请重新登录 MailDesk':response.status===429?'尝试次数较多，请稍后再试':result.message??result.error??'连接失败，请重试');
      remember('');
      if (!later) {location.assign('/inbox?account='+result.id);return;}
      setAddress('');setConfirmed(false);setMessage('已保存邮箱，可在邮箱列表中继续连接。');
      await reload();
    } catch(e) {setError(e instanceof TypeError?'暂时无法连接，请检查网络后重试。':e instanceof Error?e.message:'连接失败，请重试');}
    finally {setBusy(false);}
  }
  if (!confirmed) return <form className="register" onSubmit={continueWithAddress}>
    <label>你想收哪个邮箱的邮件？<input type="email" name="address" inputMode="email" autoComplete="email" autoCapitalize="none"
      spellCheck={false} required maxLength={254} value={address} onChange={e=>setAddress(e.target.value)} placeholder="输入完整邮箱地址"/></label>
    <button className="primary">继续</button>
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </form>;
  const known=detectProvider(address);
  return <form className="register" onSubmit={event=>{event.preventDefault();void connect(event.currentTarget,false);}}>
    <div className="connection-address"><strong>{address}</strong><button type="button" disabled={busy} onClick={()=>{remember('');setConfirmed(false);setError('');}}>更换邮箱</button></div>
    {known && !manual && <button type="button" className="quiet connection-provider" disabled={busy} onClick={()=>setManual(true)}>
      {mailProviders[known].label} · 更改邮箱服务</button>}
    {(!known || manual) && <label>这个邮箱使用哪种服务？<select required value={provider} disabled={busy}
      onChange={e=>{
        const service=e.target.value as MailProvider|'';
        setProvider(service);
        remember(address,service);
        setError('');
      }}>
      <option value="">请选择邮箱服务</option>{known && known!=='ews' && <option value={known}>{mailProviders[known].label}</option>}<option value="ews">企业 Exchange 邮箱</option><option value="custom">其他邮箱（IMAP / SMTP）</option>
    </select></label>}
    {!known && !provider && <small>如果不确定，可以向公司邮箱管理员询问服务类型和服务器设置。</small>}
    {exchange && <>
      <label>EWS 服务地址<input name="url" type="url" required placeholder="https://mail.example.com/EWS/Exchange.asmx"/></label>
      <label>登录名<input name="username" placeholder={address} maxLength={254}/></label>
      <label>服务器认证<select name="auth"><option value="ntlm">Windows（NTLM）</option><option value="basic">Basic（HTTPS）</option></select></label>
    </>}
    {provider==='custom' && <MailServerFields settings={null}/>}
    {provider && <>
      <label>{provider==='gmail'?'Gmail 应用密码':exchange?'企业邮箱密码':provider==='custom'?'邮箱密码或授权码':mailProviders[provider].label+'授权码'}
        <input key={provider} type="password" name="code" required maxLength={512} autoComplete="off"/></label>
      <AuthorizationHelp provider={provider}/>
      {provider==='gmail' && <small>使用 Google 账号生成的应用密码。<a target="_blank" rel="noreferrer" href="https://myaccount.google.com/apppasswords">打开应用密码设置 ↗</a></small>}
      <MailDataNotice/>
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={busy} aria-busy={busy}>{busy?'正在验证连接…':'连接邮箱'}</button>
      {!exchange && <button className="quiet" type="button" disabled={busy} onClick={e=>void connect(e.currentTarget.form!,true)}>仅保存地址，稍后连接</button>}
    </>}
  </form>;
}

export function AddMailbox(props:Props) {
  const [open,setOpen]=useState(()=>{
    try {return location.hash==='#ews-check' || Boolean(sessionStorage.getItem('maildesk-connect/'+props.username));}
    catch {return location.hash==='#ews-check';}
  });
  return <details className="add-mailbox" id="ews-check" open={open} onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>添加邮箱</summary>
    <MailRegistration {...props}/>
  </details>;
}
