import { useEffect, useState } from 'react';
import { request } from './inbox-request';

interface Original {subject:string;from:{name:string;address:string};receivedAt:string;bodyText:string;bodyHtml:string|null}

export function OriginalMail({id,onExpired}:{id:string;onExpired:()=>void}) {
  const [mail,setMail]=useState<Original|null>(null),[error,setError]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    request<{message:Original}>('messages/'+id,onExpired,{signal:controller.signal})
      .then(result=>{if (!controller.signal.aborted) setMail(result.message);})
      .catch(e=>{if (!controller.signal.aborted) setError(e.message);});
    return ()=>controller.abort();
  },[id,onExpired]);
  if (!mail) return <p role="status">{error||'正在读取原信…'}</p>;
  return <section className="original-preview" aria-label="原信">
    <strong>{mail.subject||'无主题'}</strong>
    <small>{[mail.from.name,mail.from.address].filter(Boolean).join(' · ')} · {new Date(mail.receivedAt).toLocaleString('zh-CN',{hour12:false})}</small>
    {mail.bodyHtml?<div className="mail-body" dangerouslySetInnerHTML={{__html:mail.bodyHtml}}/>:
      <div className="mail-text">{mail.bodyText||'此邮件没有可显示的正文。'}</div>}
  </section>;
}
