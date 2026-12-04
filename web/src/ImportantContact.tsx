import { useCallback, useEffect, useRef, useState } from 'react';
import { Star } from 'lucide-react';
import { request } from './inbox-request';

export function useImportantContacts(onExpired:()=>void) {
  const [addresses,setAddresses]=useState<Set<string>|null>(null);
  const [pending,setPending]=useState(false),[error,setError]=useState('');
  const saving=useRef(false),readVersion=useRef(0);
  const reload=useCallback(async()=>{
    const version=++readVersion.current;
    try {
      const result=await request<{addresses:string[]}>('important-contacts',onExpired);
      if (version!==readVersion.current) return;
      setAddresses(current=>current && current.size===result.addresses.length && result.addresses.every(a=>current.has(a))
        ?current:new Set(result.addresses));
      setError('');
    } catch(e) {if (version===readVersion.current) setError(e instanceof Error?e.message:'读取星标失败');}
  },[onExpired]);
  useEffect(()=>{
    void reload();
    window.addEventListener('focus',reload);
    return ()=>{readVersion.current++;window.removeEventListener('focus',reload);};
  },[reload]);
  async function save(id:string,important:boolean) {
    if (saving.current) return;
    saving.current=true;setPending(true);setError('');
    try {
      const result=await request<{address:string}>('messages/'+id+'/important-contact',onExpired,{
        method:'POST',headers:{'Content-Type':'application/json','X-MailDesk-Request':'web'},body:JSON.stringify({important})
      });
      readVersion.current++;
      setAddresses(current=>{
        const next=new Set(current);
        if (important) next.add(result.address);else next.delete(result.address);
        return next;
      });
    } catch(e) {setError(e instanceof Error?e.message:'保存星标失败');}
    finally {saving.current=false;setPending(false);}
  }
  return {addresses,pending,error,reload,save};
}
export type ContactStars=ReturnType<typeof useImportantContacts>;

export function SenderStar({id,address,contacts}:{id:string;address:string;contacts:ContactStars}) {
  const key=address?.trim().toLowerCase();
  if (!key || [...key].length>512) return null;
  const active=Boolean(contacts.addresses?.has(key));
  const label=(active?'取消重要联系人':'设为重要联系人')+' · '+address;
  return <button className="sender-star" type="button" title={label} aria-label={label} aria-pressed={active}
    disabled={!contacts.addresses || contacts.pending} onClick={()=>void contacts.save(id,!active)}>
    <Star size={16} aria-hidden="true" fill={active?'currentColor':'none'}/>
  </button>;
}
