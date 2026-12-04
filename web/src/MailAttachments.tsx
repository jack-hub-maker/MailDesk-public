import { useState } from 'react';
import { Download } from 'lucide-react';
import { request } from './inbox-request';

export interface Attachment {key:string;name:string;size:number}

function fileSize(bytes:number) {
  if (bytes<1000) return bytes+' B';
  if (bytes<1_000_000) return (bytes/1000).toLocaleString('zh-CN',{maximumFractionDigits:1})+' KB';
  return (bytes/1_000_000).toLocaleString('zh-CN',{maximumFractionDigits:1})+' MB';
}

export function MailAttachments({id,initial,onExpired}:{id:string;initial?:Attachment[];onExpired:()=>void}) {
  const [items,setItems]=useState(initial),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const path='messages/'+id+'/attachments';
  async function load() {
    setBusy(true);setError('');
    try {setItems((await request<{items:Attachment[]}>(path,onExpired)).items);}
    catch(e) {setError((e as Error).message);}
    finally {setBusy(false);}
  }
  if (initial?.length===0) return null;
  return <section className="mail-attachments" aria-label="邮件附件">
    {items===undefined?<button type="button" onClick={()=>void load()} aria-busy={busy} disabled={busy}>{busy?'正在读取附件…':'查看附件'}</button>:
      items.length?<><h3>附件（{items.length}）</h3><ul>{items.map(item=><li key={item.key}>
        <div className="attachment-info"><span>{item.name}</span><small title={item.size.toLocaleString()+' 字节'}>{fileSize(item.size)}</small></div>
        <a href={'/api/'+path+'/'+encodeURIComponent(item.key)} download={item.name} aria-label={'下载 '+item.name}><Download size={15} aria-hidden="true"/>下载</a>
      </li>)}</ul></>:<small>这封邮件没有附件</small>}
    {error && <small role="alert">{error}</small>}
  </section>;
}
