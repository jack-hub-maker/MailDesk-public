import type { RowDataPacket } from 'mysql2/promise';
import { db } from './storage.js';
import { connectionCredential, visibleMail, type CredentialAccount } from './inbox-store.js';
import { exchangeClient } from './exchange.js';
import { exchangeSettings } from './mail-login.js';
import { automaticReceipt } from './mail-reply.js';
import { mailBodyText } from './mail-body.js';

interface LinkRow extends RowDataPacket {
  id:string; time:Date; messageId:string|null; refs:string[]|null; inReplyTo:string|null; conversationId:string|null;
}
interface SentRow extends RowDataPacket { id:string; parent:string; requestId:string; sender:string; time:Date }
interface Event {id:string;direction:'incoming'|'sent';time:Date;sourceId:string|null}
interface Entry extends Event {automatic?:boolean;from:string;to:string[];subject:string;body:string;remoteId?:string}

function chronological(a:Event,b:Event) {
  return a.time.getTime()-b.time.getTime() || a.id.localeCompare(b.id,'en',{numeric:true});
}

// Read only linking headers across the mailbox, then load content for the selected events.
export async function localHistory(user:number,account:number,id:string,contextLimit?:number):Promise<Entry[]> {
  const [inbox]=await db.execute<LinkRow[]>(`SELECT CAST(m.id AS CHAR) id,m.received_at time,
    m.headers_json->>'$.messageId' messageId,m.headers_json->'$.references' refs,
    m.headers_json->>'$.inReplyTo' inReplyTo,JSON_VALUE(m.headers_json,'$.conversationId') conversationId`+
    visibleMail+' AND a.id=?',[user,account]);
  const [sent]=await db.execute<SentRow[]>(`SELECT CAST(r.id AS CHAR) id,CAST(m.id AS CHAR) parent,
    r.request_id requestId,r.sender,r.started time FROM mail_replies r JOIN inbox_messages m ON r.message_id=m.id
    JOIN mail_accounts a ON a.id=m.account_id WHERE a.user_id=? AND a.id=? AND r.state='sent'`,[user,account]);

  const graph=new Map<string,Set<string>>();
  function connect(a:string,b:string) {
    if (!graph.has(a)) graph.set(a,new Set());
    if (!graph.has(b)) graph.set(b,new Set());
    graph.get(a)!.add(b); graph.get(b)!.add(a);
  }
  for (const row of inbox) {
    const key='in:'+row.id;
    for (const ref of [row.messageId,row.inReplyTo,...(row.refs??[])]) {
      for (const token of ref?.match(/<[^<>\s]+>/g)??[]) connect(key,token);
    }
    if (row.conversationId) connect(key,'ews:'+row.conversationId);
  }
  const sentIds=new Map<string,string>();
  for (const row of sent) {
    const messageId='<'+row.requestId+'@'+row.sender.split('@').at(-1)+'>';
    connect('out:'+row.id,'in:'+row.parent);
    connect('out:'+row.id,messageId);
    sentIds.set(messageId,row.id);
  }
  const queue=['in:'+id], seen=new Set(queue);
  for (const key of queue) for (const adjacent of graph.get(key)??[]) {
    if (!seen.has(adjacent)) {seen.add(adjacent);queue.push(adjacent);}
  }
  let events:Event[]=[];
  const copies=new Map<string,string>();
  for (const row of inbox) {
    if (!seen.has('in:'+row.id)) continue;
    const sentId=row.messageId && sentIds.get(row.messageId);
    if (sentId) {
      if (row.id===id || !copies.has(sentId)) copies.set(sentId,row.id);
    } else events.push({id:'in:'+row.id,sourceId:row.id,direction:'incoming',time:row.time});
  }
  for (const row of sent) {
    if (seen.has('out:'+row.id))
      events.push({id:'out:'+row.id,sourceId:copies.get(row.id)??null,direction:'sent',time:row.time});
  }
  events.sort(chronological);
  if (contextLimit) events=events.filter(e=>e.sourceId!==id).slice(-contextLimit);
  const entries=new Map<string,Entry>();
  const inbound=events.flatMap(e=>e.sourceId?[e.sourceId]:[]);
  if (inbound.length) {
    const [rows]=await db.query<RowDataPacket[]>(`SELECT CAST(m.id AS CHAR) id,m.headers_json->'$.from' sender,
      m.headers_json->'$.to' recipients,m.subject,IF(m.id=?, '',m.body_text) body_text,IF(m.id=?,NULL,m.body_html) body_html,
      (SELECT CONVERT(e.remote_id USING utf8mb4) FROM ews_items e WHERE a.provider='ews' AND e.account_id=a.id AND e.uid=m.uid) remoteId`+
      visibleMail+' AND a.id=? AND m.id IN (?)',[id,id,user,account,inbound]);
    const byId=new Map(rows.map(row=>[row.id,row]));
    for (const event of events) {
      const row=byId.get(event.sourceId);
      if (row) entries.set(event.id,{...event,from:row.sender?.name||row.sender?.address||'',
        to:(row.recipients??[]).map((a:{name:string;address:string})=>a.name||a.address),
        subject:row.subject,body:mailBodyText(row.body_text,row.body_html),remoteId:row.remoteId});
    }
  }
  const outbound=events.filter(e=>e.direction==='sent').map(e=>e.id.slice(4));
  if (outbound.length) {
    const [rows]=await db.query<RowDataPacket[]>(`SELECT CAST(r.id AS CHAR) id,r.sender,r.recipients,r.body,m.subject,${automaticReceipt} automatic
      FROM mail_replies r JOIN inbox_messages m ON m.id=r.message_id JOIN mail_accounts a ON a.id=m.account_id
      WHERE a.user_id=? AND a.id=? AND r.id IN (?) AND r.state='sent'`,[user,account,outbound]);
    const byId=new Map(rows.map(row=>['out:'+row.id,row]));
    for (const event of events) {
      const row=byId.get(event.id);
      if (row) entries.set(event.id,{...event,automatic:Boolean(row.automatic),from:row.sender,to:row.recipients,subject:row.subject,body:row.body,remoteId:entries.get(event.id)?.remoteId});
    }
  }
  return events.flatMap(e=>entries.get(e.id)??[]);
}

interface Source extends CredentialAccount {conversationId:string|null;remoteId:string|null}
type RemoteConversation=Awaited<ReturnType<Awaited<ReturnType<typeof exchangeClient>>['conversation']>>;
export async function mailThread(owner:{id:number;username:string},id:string) {
  const [[source]]=await db.execute<Source[]>(`SELECT a.*,JSON_VALUE(m.headers_json,'$.conversationId') conversationId,
    (SELECT CONVERT(e.remote_id USING utf8mb4) FROM ews_items e WHERE e.account_id=a.id AND e.uid=m.uid AND a.provider='ews') remoteId,
    s.credential_source,s.credential,s.state
    FROM inbox_messages m JOIN mail_accounts a ON a.id=m.account_id
    JOIN inbox_folders f ON f.account_id=a.id AND f.folder=m.folder AND f.visible_generation=m.generation
    LEFT JOIN inbox_sync s ON s.account_id=a.id WHERE a.user_id=? AND m.folder='INBOX' AND m.id=? AND m.present=1`,[owner.id,id]);
  if (!source) return null;
  const entries=await localHistory(owner.id,source.id,id);
  let remote:RemoteConversation=[];
  if (source.provider==='ews' && source.remoteId) {
    try {
      const password=connectionCredential(owner.username,source);
      if (password) {
        const client=await exchangeClient(await exchangeSettings(source.id),password);
        remote=await client.conversation(source.remoteId,source.conversationId??undefined);
      }
    } catch { /* The synchronized timeline is available while Exchange is offline. */ }
  }
  const current=remote.find(m=>m.current);
  const synchronized=new Map(entries.filter(e=>e.remoteId).map(e=>[e.remoteId,e]));
  const exchangeHistory:RemoteConversation=[];
  if (current) for (const mail of remote) {
    if (mail.current) continue;
    const local=mail.copyIds.map(copy=>copy && synchronized.get(copy)).find(entry=>entry);
    if (local) {
      if (mail.body.trim()) local.body=mail.body;
      continue;
    }
    const time=new Date(mail.time);
    if (/^[^@\s]+@[^@\s]+$/.test(mail.fromAddress) && mail.fromAddress.toLowerCase()!==source.address.toLowerCase() && Number.isFinite(time.getTime())) {
      entries.push({id:'exchange:'+mail.id,direction:'incoming',sourceId:null,time,from:mail.from,to:mail.to,subject:mail.subject,body:mail.body});
    } else {
      // Exchange can assign a different ID to a sent copy. Keep it inspectable without guessing which local send it represents.
      exchangeHistory.push(mail);
    }
  }
  entries.sort(chronological);
  exchangeHistory.sort((a,b)=>Date.parse(a.time)-Date.parse(b.time));
  return {entries:entries.map(({remoteId,...entry})=>entry),exchangeHistory,
    currentBody:current?.body??null,localOnly:source.provider==='ews'&&!current};
}
