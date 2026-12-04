import type { FastifyInstance } from 'fastify';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { db } from './storage.js';
import { automaticReceipt } from './mail-reply.js';
import { hasDraft, transaction, visibleMail, visibleSent } from './inbox-store.js';
import { parseCursor } from './mail-cursor.js';

const joins = ' JOIN inbox_messages m ON m.id=r.message_id JOIN mail_accounts a ON a.id=m.account_id';
const drafts = ' FROM mail_drafts d JOIN inbox_messages m ON m.id=d.message_id JOIN mail_accounts a ON a.id=m.account_id WHERE a.user_id=? AND d.user_id=a.user_id AND '+hasDraft;
const sent = ' FROM mail_replies r'+joins+" WHERE a.user_id=? AND r.state='sent'";
function composed(isDraft:boolean) {
  return ' FROM composed_mail c JOIN mail_accounts a ON a.id=c.account_id WHERE c.user_id=? AND a.user_id=c.user_id AND '+
    (isDraft?"c.state<>'sent' AND (c.subject<>'' OR c.body<>'' OR c.recipients<>'')":"c.state='sent'");
}
// Keep local receipts immediately after sending and for SMTP providers that never save a copy.
// Exchange SendAndSaveCopy makes Sent Items authoritative once a later sync has covered the submission.
function localOnly(request:string,time:string) {
  return ` AND NOT EXISTS(SELECT 1 FROM inbox_messages copy JOIN inbox_folders sf
      ON sf.account_id=copy.account_id AND sf.folder=copy.folder AND sf.visible_generation=copy.generation
      WHERE copy.account_id=a.id AND copy.sent_request_id=${request})
    AND (a.provider<>'ews' OR NOT EXISTS(SELECT 1 FROM inbox_sync sync JOIN inbox_folders sf
      ON sf.account_id=sync.account_id AND sf.folder='SENT' AND sf.visible_generation=sf.generation AND sf.initial_since IS NULL
      WHERE sync.account_id=a.id AND sync.covered_from>=${time}))`;
}
const kindSuffix=['','/compose','/remote'];
const accountId = {type:'integer',minimum:1};
type Folder = 'drafts'|'sent';

export async function folderRoutes(api:FastifyInstance) {
  api.get<{Querystring:{accountId?:number}}>('/folders/counts',{
    schema:{querystring:{type:'object',properties:{accountId}}}
  },async(req)=>{
    const args=[req.owner!.id];
    const scope=req.query.accountId ? ' AND a.id=?' : '';
    if (req.query.accountId) args.push(req.query.accountId);
    const [[row]]=await db.query<RowDataPacket[]>(`SELECT
      (SELECT COUNT(*) ${visibleMail} AND m.unread=1 ${scope}) AS unread,
      (SELECT COUNT(*) ${drafts} ${scope})+(SELECT COUNT(*) ${composed(true)} ${scope}) AS drafts`,[...args,...args,...args]);
    return row;
  });

  api.get<{Params:{folder:Folder};Querystring:{accountId?:number;cursor?:string}}>('/folders/:folder',{
    schema:{params:{type:'object',properties:{folder:{enum:['drafts','sent']}}},
      querystring:{type:'object',properties:{accountId,cursor:{type:'string',minLength:1,maxLength:512}}}}
  },async(req,reply)=>{
    const isDraft=req.params.folder==='drafts';
    const id=isDraft?'d.message_id':'r.id';
    const orderTime=isDraft?"COALESCE(d.edited_at,CAST('1970-01-01' AS DATETIME(3)))":'r.started';
    const fields=isDraft
      ? `a.address AS sender,d.edited_at AS time,d.recipients,m.headers_json AS headers,LEFT(d.body,140) AS preview,
         (SELECT IF(last.state='sending' AND last.started<UTC_TIMESTAMP(3)-INTERVAL 3 MINUTE,'unknown',last.state)
            FROM mail_replies last WHERE last.message_id=m.id ORDER BY last.id DESC LIMIT 1) AS lastState`
      : `r.sender,r.started AS time,r.recipients,LEFT(r.body,140) AS preview,${automaticReceipt} automatic`;
    const scope=[req.owner!.id,req.params.folder,req.query.accountId??'all'].join('/');
    const token=req.query.cursor;
    const cursorKind=token?kindSuffix.findIndex((suffix,index)=>(!isDraft || index<2) && parseCursor(token,scope+suffix)):-1;
    const cursor=token && cursorKind>=0?parseCursor(token,scope+kindSuffix[cursorKind]):null;
    if (token && !cursor) return reply.code(400).send({error:'分页位置无效，请刷新列表'});
    // The final key breaks ties between tables with the same numeric id and timestamp.
    function page(conn:PoolConnection,sql:string,time:string,rowId:string,kind:number) {
      const args:(number|string|Date)[]=[req.owner!.id];
      if (req.query.accountId) {sql+=' AND a.id=?';args.push(req.query.accountId);}
      if (cursor) {
        sql+=` AND (${time},${rowId})${kind<cursorKind?'<=':'<'}(?,?)`;
        args.push(cursor.date,cursor.id);
      }
      return conn.query<RowDataPacket[]>(sql+` ORDER BY ${time} DESC,${rowId} DESC LIMIT 51`,args);
    }
    const [[replies],[letters],[remote]]=await transaction(conn=>Promise.all([
      page(conn,`SELECT CAST(${id} AS CHAR) id,CAST(m.id AS CHAR) messageId,m.subject,${fields} ${isDraft?drafts:sent+localOnly('r.request_id','r.started')}`,orderTime,id,0),
      page(conn,`SELECT CAST(c.id AS CHAR) id,c.draft_key composeKey,c.subject,a.address sender,c.recipients,
        c.updated_at time,LEFT(c.body,140) preview,IF(c.state='draft',NULL,IF(c.state='sending' AND
        c.updated_at<UTC_TIMESTAMP(3)-INTERVAL 3 MINUTE,'unknown',c.state)) lastState ${composed(isDraft)+(isDraft?'':localOnly('c.request_id','c.updated_at'))}`,
        'c.updated_at','c.id',1),
      isDraft?[[] as RowDataPacket[]]:page(conn,`SELECT CAST(m.id AS CHAR) id,2 kind,m.subject,m.received_at time,m.preview,
        COALESCE(NULLIF(JSON_VALUE(m.headers_json,'$.from.address'),''),a.address) sender,m.headers_json->'$.to' recipients,
        EXISTS(SELECT 1 FROM auto_reply_events ar WHERE ar.account_id=a.id AND ar.request_id=m.sent_request_id) automatic
        ${visibleSent}`,'m.received_at','m.id',2)
    ]));
    const rows=[...replies,...letters,...remote].sort((a,b)=>{
      const time=(b.time?.getTime()??0)-(a.time?.getTime()??0);
      if (time) return time;
      if (a.id!==b.id) return BigInt(a.id)>BigInt(b.id)?-1:1;
      return (b.kind??Number(Boolean(b.composeKey)))-(a.kind??Number(Boolean(a.composeKey)));
    });
    const items=rows.slice(0,50).map(({headers,recipients,...row})=>{
      if (row.kind===2) return {...row,id:'remote-'+row.id,remoteId:row.id,
        to:(recipients??[]).map((entry:{address?:string;name?:string})=>entry.address||entry.name).filter(Boolean).join(', ')};
      if (row.composeKey) return {...row,id:'compose-'+row.composeKey,to:recipients};
      const defaults=headers?.replyTo?.length?headers.replyTo:[headers?.from];
      const to=isDraft?(recipients??defaults.map((entry:{address?:string})=>entry?.address).filter(Boolean).join(', ')):recipients.join(', ');
      return {...row,to};
    });
    const last=rows[49];
    const nextCursor=rows.length>50?Buffer.from(JSON.stringify([scope+kindSuffix[last.kind??Number(Boolean(last.composeKey))],last.time??new Date(0),last.id])).toString('base64url'):null;
    return {items,nextCursor};
  });

  api.get<{Params:{id:string}}>('/folders/sent/:id',{
    schema:{params:{type:'object',properties:{id:{type:'string',pattern:'^(remote-)?[1-9][0-9]{0,19}$'}}}}
  },async(req,reply)=>{
    if (req.params.id.startsWith('remote-')) {
      const [[row]]=await db.execute<RowDataPacket[]>(`SELECT m.body_text text,m.body_html html,m.headers_json->'$.attachments' attachments,
        m.headers_json->'$.cc' cc,m.headers_json->'$.bcc' bcc`+visibleSent+' AND m.id=?',[req.owner!.id,req.params.id.slice(7)]);
      return row??reply.code(404).send({error:'未找到已发送邮件'});
    }
    const [[row]]=await db.execute<RowDataPacket[]>('SELECT r.body AS text,r.body_html html'+sent+' AND r.id=?',[req.owner!.id,req.params.id]);
    return row??reply.code(404).send({error:'未找到已发送邮件'});
  });
}
