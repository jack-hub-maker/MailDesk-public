import { nextScheduleHour } from './schedule-time.js';
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { db } from './storage.js';
import { transaction } from './inbox-store.js';
import { receipt, replyAddresses, replyPassword, ReplyProblem, source, type Submission } from './mail-reply.js';

export async function migrateScheduledReplies() {
  await db.query(`CREATE TABLE IF NOT EXISTS scheduled_replies (
    id CHAR(36) CHARACTER SET ascii PRIMARY KEY, fingerprint CHAR(64) CHARACTER SET ascii NOT NULL,
    user_id INT UNSIGNED NOT NULL, account_id INT UNSIGNED NOT NULL, message_id BIGINT UNSIGNED NOT NULL,
    sender VARCHAR(254) NOT NULL, recipients JSON NOT NULL, body MEDIUMTEXT NOT NULL,
    draft_version INT UNSIGNED NOT NULL, version INT UNSIGNED NOT NULL DEFAULT 1,
    scheduled_at DATETIME(3) NOT NULL, zone VARCHAR(100) NOT NULL, pause_on_reply BOOLEAN NOT NULL,
    watch_since DATETIME(3) NOT NULL, watch_after_id BIGINT UNSIGNED NOT NULL DEFAULT 0, check_started DATETIME(3), new_mail BIGINT UNSIGNED,
    state ENUM('pending','paused','sending','sent','unknown','failed','cancelled','saved_copy') NOT NULL DEFAULT 'pending',
    detail VARCHAR(200) NOT NULL DEFAULT '', dispatch_at DATETIME(3) NOT NULL, queued BOOLEAN NOT NULL DEFAULT FALSE,
    submission CHAR(36) CHARACTER SET ascii NOT NULL, started DATETIME(3),
    active_slot TINYINT GENERATED ALWAYS AS (IF(state IN ('pending','paused','sending','unknown','failed'),1,NULL)) STORED,
    UNIQUE(message_id,active_slot), INDEX(state,dispatch_at), INDEX(user_id,account_id,state,scheduled_at),
    FOREIGN KEY(message_id) REFERENCES inbox_messages(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  const [markers]=await db.query<RowDataPacket[]>("SHOW COLUMNS FROM scheduled_replies LIKE 'watch_after_id'");
  if (!markers.length) {
    try {await db.query('ALTER TABLE scheduled_replies ADD watch_after_id BIGINT UNSIGNED NOT NULL DEFAULT 0');}
    catch(e) {if ((e as {code?:string}).code!=='ER_DUP_FIELDNAME') throw e;}
  }
  const [columns]=await db.query<RowDataPacket[]>("SHOW COLUMNS FROM inbox_sync LIKE 'covered_from'");
  if (!columns.length) {
    try {await db.query('ALTER TABLE inbox_sync ADD sync_started DATETIME(3), ADD covered_from DATETIME(3)');}
    catch(e) {if ((e as {code?:string}).code!=='ER_DUP_FIELDNAME') throw e;}
  }
}

export interface Plan extends RowDataPacket {
  id:string; messageId:string; accountId:number; userId:number; version:number; sender:string; to:string[]; text:string; html:string|null;
  at:Date; zone:string; pauseOnReply:number; state:string; detail:string; queued:number; submission:string;
  watchSince:Date; watchAfterId:string; checkStarted:Date|null; draftVersion:number; fingerprint:string; subject:string; newMailId:string|null;
}
const fields=`p.id,p.user_id userId,p.account_id accountId,CAST(p.message_id AS CHAR) messageId,
  p.sender,p.recipients AS \`to\`,p.scheduled_at AS \`at\`,p.zone,p.pause_on_reply pauseOnReply,
  p.version,p.state,p.detail,p.queued,p.started,p.submission,p.fingerprint,p.watch_since watchSince,CAST(p.watch_after_id AS CHAR) watchAfterId,
  p.check_started checkStarted,p.draft_version draftVersion,CAST(p.new_mail AS CHAR) newMailId,m.subject`;
const joins=' FROM scheduled_replies p JOIN inbox_messages m ON m.id=p.message_id';
function view(p:Plan) {
  const {id,messageId,accountId,sender,to,text,html,at,zone,pauseOnReply,version,state,detail,queued,subject,started,newMailId}=p;
  return {id,messageId,accountId,sender,to,text,html,at,zone,pauseOnReply:Boolean(pauseOnReply),version,state,detail,queued:Boolean(queued),subject,started,newMailId};
}
export async function readPlan(conn:PoolConnection,id:string,user?:number,lock=false) {
  const [[row]]=await conn.execute<Plan[]>('SELECT '+fields+',p.body text,p.body_html html'+joins+' WHERE p.id=?'+(user===undefined?'':' AND p.user_id=?')+(lock?' FOR UPDATE OF p':''),
    user===undefined?[id]:[id,user]);
  return row;
}
export async function lockSource(conn:PoolConnection,plan:Plan) {
  await conn.execute('SELECT id FROM mail_accounts WHERE id=? AND user_id=? FOR SHARE',[plan.accountId,plan.userId]);
  return source(conn,plan.userId,plan.messageId,true);
}
const uuid={type:'string',format:'uuid'};
const timeProps={at:{type:'string',format:'date-time'},zone:{type:'string',minLength:1,maxLength:100}};
const messageParams={type:'object',properties:{id:{type:'string',pattern:'^[1-9][0-9]{0,19}$'}}};
const planParams={type:'object',properties:{id:uuid}};
function future(at:string,zone:string) {
  const value=new Date(at);
  let earliest:number;
  try {earliest=nextScheduleHour(Date.now(),zone);} catch {throw new ReplyProblem(422,'发送时区无效。');}
  if (!Number.isFinite(+value) || +value<earliest) {
    const label=new Intl.DateTimeFormat('zh-CN',{timeZone:zone,month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}).format(earliest);
    throw new ReplyProblem(422,'最早可安排在'+label+'发送，请重新选择。');
  }
  return value;
}
type Create=Submission & {at:string;zone:string;pauseOnReply:boolean;draftVersion:number};
interface Action {version:number;action:'reschedule'|'now'|'cancel'|'dismiss';at?:string;zone?:string;checked?:boolean}
export async function scheduledRoutes(api:FastifyInstance) {
  api.setErrorHandler((err,_req,res)=>{
    if (err instanceof ReplyProblem) return res.code(err.statusCode).send({error:err.message});
    throw err;
  });
  api.get<{Querystring:{accountId?:number;messageId?:string;limit?:number;offset?:number}}>('/scheduled',{schema:{querystring:{type:'object',properties:{
    accountId:{type:'integer',minimum:1},messageId:messageParams.properties.id,limit:{type:'integer',minimum:1,maximum:100},offset:{type:'integer',minimum:0}}}}},async req=>{
    const {accountId,messageId}=req.query;
    const limit=req.query.limit??50;
    const [rows]=await db.query<Plan[]>('SELECT '+fields+joins+" WHERE p.user_id=? AND p.state NOT IN ('sent','cancelled')"+
      (accountId?' AND p.account_id=?':'')+(messageId?' AND p.active_slot=1 AND p.message_id=?':'')+
      " ORDER BY p.state IN ('paused','unknown','failed','saved_copy') DESC,p.scheduled_at,p.id LIMIT ? OFFSET ?",
      [req.owner!.id,...(accountId?[accountId]:[]),...(messageId?[messageId]:[]),limit+1,req.query.offset??0]);
    return {items:rows.slice(0,limit).map(view),hasMore:rows.length>limit};
  });
  api.get<{Params:{id:string}}>('/scheduled/:id',{schema:{params:planParams}},async req=>transaction(async conn=>{
    const p=await readPlan(conn,req.params.id,req.owner!.id);
    if (!p) throw new ReplyProblem(404,'未找到定时回复');
    return view(p);
  }));
  api.post<{Params:{id:string};Body:Create}>('/messages/:id/scheduled',{bodyLimit:150000,schema:{params:messageParams,body:{
    type:'object',additionalProperties:false,required:['requestId','previous','draftVersion','text','to','at','zone','pauseOnReply'],
    properties:{requestId:uuid,previous:{anyOf:[uuid,{type:'null'}]},draftVersion:{type:'integer',minimum:0},
      text:{type:'string',minLength:1,maxLength:20000,pattern:'\\S'},to:{type:'array',minItems:1,maxItems:100,items:{type:'string',maxLength:512}},
      ...timeProps,pauseOnReply:{type:'boolean'}}}}},async req=>transaction(async conn=>{
    const owner=req.owner!,id=req.params.id,b=req.body;
    const fingerprint=createHash('sha256').update(JSON.stringify([id,b.text,b.to,b.at,b.zone,b.pauseOnReply,b.draftVersion,b.previous])).digest('hex');
    // Serialize creation with mailbox removal before taking the message lock.
    await conn.execute('SELECT a.id FROM mail_accounts a JOIN inbox_messages m ON m.account_id=a.id WHERE a.user_id=? AND m.id=? FOR SHARE OF a',[owner.id,id]);
    const mail=await source(conn,owner.id,id,true);
    const replay=await readPlan(conn,b.requestId,owner.id,true);
    if (replay) {
      if (replay.fingerprint!==fingerprint) throw new ReplyProblem(409,'本次安排内容已改变，请重新确认。');
      return view(replay);
    }
    const at=future(b.at,b.zone),to=replyAddresses(mail,b.to);
    const [[active]]=await conn.execute<RowDataPacket[]>('SELECT id FROM scheduled_replies WHERE active_slot=1 AND message_id=? FOR UPDATE',[id]);
    if (active) throw new ReplyProblem(409,'已有定时回复，请前往「定时发送」核对。');
    const latest=await receipt(conn,id);
    if ((latest?.requestId??null)!==b.previous || latest?.state==='sending')
      throw new ReplyProblem(409,'发送记录已更新，请重新核对。');
    await replyPassword(conn,owner.username,mail);
    const [[draft]]=await conn.execute<RowDataPacket[]>('SELECT version,body,body_html,recipients FROM mail_drafts WHERE user_id=? AND message_id=? FOR UPDATE',[owner.id,id]);
    const savedTo=draft?.recipients==null?undefined:String(draft.recipients).split(/[,，;；]/).map(x=>x.trim()).filter(Boolean);
    const defaults=mail.headers.replyTo?.length?mail.headers.replyTo:[mail.headers.from];
    const actual=replyAddresses(mail,savedTo??defaults.map(a=>a.address));
    if (!draft || draft.version!==b.draftVersion || draft.body!==b.text || JSON.stringify(actual)!==JSON.stringify(to))
      throw new ReplyProblem(409,'草稿已更新，请核对正文和收件人。');
    const [[marker]]=await conn.execute<RowDataPacket[]>('SELECT CAST(COALESCE(MAX(id),0) AS CHAR) boundary FROM inbox_messages WHERE account_id=?',[mail.id]);
    await conn.execute(`INSERT INTO scheduled_replies(id,fingerprint,user_id,account_id,message_id,sender,recipients,body,body_html,draft_version,
      scheduled_at,zone,pause_on_reply,watch_since,watch_after_id,dispatch_at,submission) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3),?,UTC_TIMESTAMP(3),?)`,
      [b.requestId,fingerprint,owner.id,mail.id,id,mail.address,JSON.stringify(to),b.text,draft.body_html,b.draftVersion,at,b.zone,b.pauseOnReply,marker.boundary,randomUUID()]);
    await conn.execute("UPDATE mail_drafts SET version=version+1,body='',body_html=NULL,recipients=NULL WHERE user_id=? AND message_id=?",[owner.id,id]);
    return view(await readPlan(conn,b.requestId,owner.id));
  },'READ COMMITTED'));
  api.post<{Params:{id:string};Body:Action}>('/scheduled/:id',{schema:{params:planParams,body:{type:'object',additionalProperties:false,
    required:['version','action'],properties:{version:{type:'integer',minimum:1},action:{enum:['reschedule','now','cancel','dismiss']},
      ...timeProps,checked:{type:'boolean'}}}}},async req=>transaction(async conn=>{
    const owner=req.owner!,b=req.body;
    const initial=await readPlan(conn,req.params.id,owner.id);
    if (!initial) throw new ReplyProblem(404,'未找到定时回复');
    await lockSource(conn,initial);
    const p=await readPlan(conn,initial.id,owner.id,true);
    if (!p || p.version!==b.version || ['sending','sent','cancelled'].includes(p.state))
      throw new ReplyProblem(409,'计划已变更或已开始发送，请核对最新状态。');
    if (p.state==='unknown' && !(b.action==='cancel' && b.checked))
      throw new ReplyProblem(409,'请先核对发件邮箱中的发送结果。');
    if (p.state==='saved_copy' && b.action!=='dismiss') throw new ReplyProblem(409,'请先核对草稿副本。');
    if (b.action==='dismiss') {
      if (p.state!=='saved_copy') throw new ReplyProblem(409,'请先撤回到草稿。');
      await conn.execute("UPDATE scheduled_replies SET state='cancelled',version=version+1 WHERE id=?",[p.id]);
    } else if (b.action==='cancel') {
      const [[d]]=await conn.execute<RowDataPacket[]>('SELECT version,body,body_html,recipients FROM mail_drafts WHERE user_id=? AND message_id=? FOR UPDATE',[owner.id,p.messageId]);
      const conflict=Boolean(d && (d.body || d.recipients));
      if (!conflict) await conn.execute(`INSERT INTO mail_drafts(user_id,message_id,version,body,body_html,recipients,edited_at)
        VALUES (?,?,1,?,?,?,UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE version=version+1,body=VALUES(body),body_html=VALUES(body_html),recipients=VALUES(recipients),edited_at=VALUES(edited_at)`,
        [owner.id,p.messageId,p.text,p.html,p.to.join(', ')]);
      await conn.execute('UPDATE scheduled_replies SET state=?,detail=?,version=version+1 WHERE id=?',
        [conflict?'saved_copy':'cancelled',conflict?'计划已取消。已有较新草稿，定时版本保留在此供核对。':'已撤回到草稿',p.id]);
    } else {
      if (!['pending','paused','failed'].includes(p.state)) throw new ReplyProblem(409,'当前状态无法发送。');
      const now=b.action==='now';
      if (!now && (!b.at || !b.zone)) throw new ReplyProblem(422,'请选择发送时间和时区。');
      const at=now?new Date():future(b.at!,b.zone!);
      // Resuming a reviewed pause starts a fresh observation window.
      await conn.execute(`UPDATE scheduled_replies SET watch_after_id=IF(state='paused',
        (SELECT COALESCE(MAX(id),0) FROM inbox_messages WHERE account_id=?),watch_after_id),watch_since=IF(state='paused',UTC_TIMESTAMP(3),watch_since),
        scheduled_at=?,zone=?,state='pending',queued=0,check_started=NULL,new_mail=NULL,detail='',dispatch_at=UTC_TIMESTAMP(3),
        submission=?,started=NULL,version=version+1 WHERE id=?`,[p.accountId,at,b.zone??p.zone,randomUUID(),p.id]);
    }
    return view(await readPlan(conn,p.id,owner.id));
  },'READ COMMITTED'));
}
