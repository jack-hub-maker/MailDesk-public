import type { AttachmentStream } from 'mailparser';

export interface AttachmentInfo {key:string;name:string;size:number}
export function attachmentName(name:string|undefined|null) {
  return (name||'附件').replace(/[\u0000-\u001f\u007f/\\]/g,'_').trim() || '附件';
}
export function mimeInfo(part:AttachmentStream):AttachmentInfo {
  return {key:part.partId||'1',name:attachmentName(part.filename),size:part.size??0};
}
