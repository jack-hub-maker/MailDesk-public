import { useEffect, useRef, useState } from 'react';
import { foldersChanged } from './folder-updates';
import { request } from './inbox-request';

export interface Draft {text:string;html?:string|null;recipients:string|null;version:number}
export const draftHeaders={'Content-Type':'application/json','X-MailDesk-Request':'web'};
type Fields=Pick<Draft,'text'|'html'|'recipients'>;
const empty:Fields={text:'',html:null,recipients:null};

export function useReplyDraft(path:string,onExpired:()=>void) {
  return useDraftFields(path,onExpired,empty);
}

export function useDraftFields<T extends Fields>(path:string,onExpired:()=>void,initial:T) {
  type Stored=T & {version:number};
  function equal(a:T,b:T) {
    return (Object.keys(initial) as (keyof T)[]).every(key=>a[key]===b[key]);
  }
  const saved=useRef<Stored|null>(null),current=useRef<T>(initial);
  const pending=useRef<Promise<Stored>|null>(null), conflictRef=useRef(false);
  const [fields,setFields]=useState<T>(initial),[notice,setNotice]=useState('');
  const [conflict,setConflict]=useState(false);
  function initialize(draft:Stored) {
    conflictRef.current=false;setConflict(false);setNotice('');
    saved.current=draft;current.current=draft;setFields(draft);
  }
  async function write():Promise<Stored> {
    if (!saved.current || conflictRef.current) throw new Error('请先核对草稿版本。');
    while (!equal(current.current,saved.current)) {
      const data:Stored={...current.current,version:saved.current.version};
      setNotice('正在保存草稿…');
      try {
        const result=await request<Stored>(path,onExpired,{method:'POST',headers:draftHeaders,body:JSON.stringify(data)});
        saved.current={...data,version:result.version};
        foldersChanged();
      } catch(e) {
        const message=e instanceof Error?e.message:'草稿保存失败';
        if ((e as {status?:number}).status===409) {conflictRef.current=true;setConflict(true);}
        setNotice(message);throw e;
      }
    }
    setNotice('草稿已保存');
    return saved.current;
  }
  function flush() {
    if (!pending.current) pending.current=write().finally(()=>{pending.current=null;});
    return pending.current;
  }
  function edit(update:Partial<T>) {
    current.current={...current.current,...update};
    setFields(current.current);
    void flush().catch(()=>{});
  }
  async function resolve(keep:boolean) {
    try {
      const remote=await request<Stored>(path,onExpired);
      saved.current=remote;
      if (!keep) {current.current=remote;setFields(remote);}
      conflictRef.current=false;setConflict(false);
      await flush();
    } catch(e) {setNotice(e instanceof Error?e.message:'读取草稿失败');}
  }
  useEffect(()=>{
    function beforeUnload(event:BeforeUnloadEvent) {
      if (saved.current && !equal(current.current,saved.current)) {event.preventDefault();event.returnValue='';}
    }
    window.addEventListener('beforeunload',beforeUnload);
    return ()=>window.removeEventListener('beforeunload',beforeUnload);
  },[]);
  return {fields,notice,conflict,initialize,edit,flush,resolve};
}
