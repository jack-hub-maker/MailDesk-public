import { useEffect, useState } from 'react';

export function foldersChanged() {
  window.dispatchEvent(new Event('maildesk-folders-changed'));
}

export function useFolderRevision() {
  const [revision,setRevision]=useState(0);
  useEffect(()=>{
    let timer:number;
    function refresh() {
      window.clearTimeout(timer);
      timer=window.setTimeout(()=>setRevision(n=>n+1),300);
    }
    window.addEventListener('maildesk-folders-changed',refresh);
    window.addEventListener('focus',refresh);
    return ()=>{
      window.clearTimeout(timer);
      window.removeEventListener('maildesk-folders-changed',refresh);
      window.removeEventListener('focus',refresh);
    };
  },[]);
  return revision;
}
