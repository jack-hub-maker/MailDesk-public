import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finished, pipeline } from 'node:stream/promises';
import { MailParser } from 'mailparser';
import type { FastifyInstance } from 'fastify';
import { connectionCredential, type CredentialAccount } from './inbox-store.js';
import { mailClients } from './mail-connection.js';
import { exchangeClient } from './exchange.js';
import { exchangeSettings } from './mail-login.js';
import { db } from './storage.js';
import { mimeInfo, type AttachmentInfo } from './attachment-info.js';

interface Source extends CredentialAccount {folder:string;generation:string;uid:string;remoteId:string|null}
const missing=()=>Object.assign(new Error('原信或附件已移除，请刷新邮件'),{statusCode:404});

async function attachmentSource(owner:{id:number;username:string},id:string) {
  const [[source]]=await db.execute<Source[]>(`SELECT a.*,m.uid,m.generation,COALESCE(f.remote_path,m.folder) folder,s.credential_source,s.credential,s.state,
    (SELECT CONVERT(e.remote_id USING utf8mb4) FROM ews_items e WHERE e.account_id=a.id AND e.uid=m.uid AND a.provider='ews') remoteId
    FROM inbox_messages m JOIN mail_accounts a ON a.id=m.account_id
    JOIN inbox_folders f ON f.account_id=a.id AND f.folder=m.folder AND f.visible_generation=m.generation
    LEFT JOIN inbox_sync s ON s.account_id=a.id WHERE a.user_id=? AND m.id=? AND m.present=1`,[owner.id,id]);
  if (!source) throw missing();
  const password=connectionCredential(owner.username,source);
  if (!password) throw Object.assign(new Error('请先重新授权此邮箱，再读取附件'),{statusCode:409});
  return {source,password};
}

async function fromImap(source:Source,password:string,key?:string,path?:string,collectPart?:(part:import('mailparser').AttachmentStream)=>Promise<void>) {
  const {imap,smtp}=await mailClients(source.provider,source.address,password,source.mail_settings);
  const items:AttachmentInfo[]=[];
  try {
    await imap.connect();
    const folder=await imap.mailboxOpen(source.folder,{readOnly:true});
    if (String(folder.uidValidity)!==String(source.generation)) throw missing();
    const file=await imap.download(String(source.uid),undefined,{uid:true,chunkSize:512*1024});
    if (!file.content) throw missing();
    const parser=new MailParser({skipImageLinks:true,skipTextToHtml:true});
    async function collect() {
      for await (const part of parser) {
        if (part.type!=='attachment') continue;
        try {
          if (collectPart) {
            await collectPart(part);
          } else if (path && mimeInfo(part).key===key) {
            await pipeline(part.content,createWriteStream(path,{flags:'wx',mode:0o600}));
          } else {
            const drained=finished(part.content);
            part.content.resume();
            await drained;
          }
          items.push(mimeInfo(part));
        } finally {part.release?.();}
      }
    }
    await Promise.all([pipeline(file.content,parser),collect()]);
    return items;
  } finally {imap.close();smtp.close();}
}

export async function attachmentRoutes(api:FastifyInstance) {
  const base='/messages/:id/attachments';
  for (const route of [base,base+'/:key']) {
    api.get<{Params:{id:string;key?:string}}>(route,{schema:{params:{type:'object',properties:{
      id:{type:'string',pattern:'^[1-9][0-9]{0,19}$'},key:{type:'string',pattern:'^[a-f0-9.]{1,128}$'}
    }}}},async(req,reply)=>{
      const {id,key}=req.params;
      const {source,password}=await attachmentSource(req.owner!,id);
      let directory:string|undefined;
      try {
        let attachment:AttachmentInfo;
        let content:Buffer|ReturnType<typeof createReadStream>;
        if (source.provider==='ews') {
          if (!source.remoteId) throw missing();
          const client=await exchangeClient(await exchangeSettings(source.id),password);
          const items=await client.attachments(source.remoteId);
          if (!key) return {items:items.map(({key,name,size})=>({key,name,size}))};
          const selected=items.find(item=>item.key===key);
          if (!selected) throw missing();
          attachment=selected;
          content=await client.downloadAttachment(selected);
        } else {
          if (key) directory=await mkdtemp(join(tmpdir(),'maildesk-attachment-'));
          const path=directory && join(directory,'download');
          const items=await fromImap(source,password,key,path);
          if (!key) return {items};
          const selected=items.find(item=>item.key===key);
          if (!selected || !path) throw missing();
          attachment=selected;
          const stream=createReadStream(path);
          content=stream;
          const cleanup=directory!;
          content.once('close',()=>{void rm(cleanup,{force:true,recursive:true}).catch(()=>{});});
          reply.raw.once('close',()=>stream.destroy());
          directory=undefined;
        }
        const filename=encodeURIComponent(attachment.name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16));
        return reply.type('application/octet-stream').header('X-Content-Type-Options','nosniff')
          .header('Content-Disposition',"attachment; filename*=UTF-8''"+filename).send(content);
      } catch(error) {
        const code=(error as {statusCode?:number}).statusCode;
        return reply.code(code && code>=400 && code<600?code:502).send({error:code?(error as Error).message:'附件读取失败，请检查邮箱连接后重试'});
      } finally {
        if (directory) await rm(directory,{force:true,recursive:true});
      }
    });
  }
}

export interface EvidenceFile extends AttachmentInfo {data?:Buffer;error?:string}
const fileLimit=8*1024*1024;
const documentFile=/\.(pdf|xlsx?|txt|csv|tsv|zip)$/i;
export async function evidenceFiles(owner:{id:number;username:string},id:string) {
  const {source,password}=await attachmentSource(owner,id);
  const files:EvidenceFile[]=[];
  let total=0;
  const issue=(item:AttachmentInfo)=>!documentFile.test(item.name)?'暂不支持此附件格式':
    files.length>=8 || item.size>fileLimit || total+item.size>fileLimit*2?'附件超出读取范围':undefined;
  if (source.provider==='ews') {
    if (!source.remoteId) throw missing();
    const client=await exchangeClient(await exchangeSettings(source.id),password);
    for (const item of await client.attachments(source.remoteId)) {
      const file:EvidenceFile={key:item.key,name:item.name,size:item.size,error:issue(item)};
      if (!file.error) {
        const bytes=await client.downloadAttachment(item);
        if(bytes.length>fileLimit || total+bytes.length>fileLimit*2) file.error='附件超出读取范围';
        else {file.data=bytes;total+=bytes.length;}
      }
      files.push(file);
    }
  } else {
    await fromImap(source,password,undefined,undefined,async part=>{
      const file:EvidenceFile=mimeInfo(part);
      file.error=issue(file);
      const chunks:Buffer[]=[];
      let size=0;
      for await (const chunk of part.content) {
        size+=chunk.length;
        if (size>fileLimit || total+size>fileLimit*2) file.error='附件超出读取范围';
        if (!file.error) chunks.push(chunk);
      }
      if (!file.error) {file.data=Buffer.concat(chunks);total+=size;}
      files.push(file);
    });
  }
  return files;
}
