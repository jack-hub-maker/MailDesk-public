import { htmlField, cleanOutgoingHtml } from './outgoing-html.js';
import type { FastifyInstance } from 'fastify';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { db } from './storage.js';
import { connectionCredential, transaction, type CredentialAccount } from './inbox-store.js';
import { mailAddress, ReplyProblem, submitMail } from './mail-reply.js';

interface Fields {html?:string|null;accountId:number; subject:string; recipients:string; text:string; version:number}
interface Letter extends RowDataPacket, Fields {
  state:'draft'|'sending'|'unknown'|'failed'|'sent'; requestId:string|null; detail:string;
}
type Params={key:string};
const params={type:'object',properties:{key:{type:'string',format:'uuid'}}};
const version={type:'integer',minimum:0,maximum:4294967294};
const editable=(row:Letter)=>row.state==='draft'||row.state==='failed';
const conflict=()=>new ReplyProblem(409,'草稿或发送状态已更新，请重新打开核对。');

export async function migrateCompose() {
  await db.query(`CREATE TABLE IF NOT EXISTS composed_mail (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, user_id INT UNSIGNED NOT NULL, account_id INT UNSIGNED NOT NULL,
    draft_key CHAR(36) CHARACTER SET ascii NOT NULL, version INT UNSIGNED NOT NULL,
    subject VARCHAR(255) NOT NULL, recipients TEXT NOT NULL, body MEDIUMTEXT NOT NULL,
    state ENUM('draft','sending','unknown','failed','sent') NOT NULL DEFAULT 'draft', detail VARCHAR(200) NOT NULL DEFAULT '',
    request_id CHAR(36) CHARACTER SET ascii, updated_at DATETIME(3) NOT NULL,
    UNIQUE(user_id,draft_key), INDEX(user_id,state,updated_at,id),
    FOREIGN KEY(account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
}
async function lookup(conn:PoolConnection,user:number,key:string,lock=false) {
  const [[row]]=await conn.execute<Letter[]>(`SELECT account_id accountId,subject,recipients,body text,body_html html,version,
    IF(state='sending' AND updated_at<UTC_TIMESTAMP(3)-INTERVAL 3 MINUTE,'unknown',state) state, request_id requestId,detail
    FROM composed_mail WHERE user_id=? AND draft_key=?`+(lock?' FOR UPDATE':''),[user,key]);
  return row;
}
export async function composeRoutes(api:FastifyInstance) {
  api.setErrorHandler((error,_req,reply)=>{
    if (error instanceof ReplyProblem) return reply.code(error.statusCode).send({error:error.message});
    throw error;
  });
  const path='/compose/:key';
  api.get<{Params:Params}>(path,{schema:{params}},async(req,reply)=>
    await transaction(conn=>lookup(conn,req.owner!.id,req.params.key))??reply.code(404).send({error:'邮件不存在'}));
  api.post<{Params:Params;Body:Fields}>(path,{bodyLimit:850000,schema:{params,body:{type:'object',additionalProperties:false,
    required:['accountId','subject','recipients','text','version'],properties:{accountId:{type:'integer',minimum:1},version,html:htmlField,
      subject:{type:'string',maxLength:255,pattern:'^[^\\r\\n]*$'},recipients:{type:'string',maxLength:12000},text:{type:'string',maxLength:20000}}}}},
    req=>transaction(async conn=>{
      const user=req.owner!.id,key=req.params.key,b=req.body;
      const [[account]]=await conn.execute<RowDataPacket[]>('SELECT id FROM mail_accounts WHERE id=? AND user_id=? FOR SHARE',[b.accountId,user]);
      if (!account) throw new ReplyProblem(404,'邮箱不存在');
      const row=await lookup(conn,user,key,true);
      if (row && !editable(row)) throw conflict();
      const html=cleanOutgoingHtml(b.html);
      if (row && row.html===html && row.accountId===b.accountId && row.subject===b.subject && row.recipients===b.recipients && row.text===b.text) return row;
      if ((row?.version??0)!==b.version) throw conflict();
      const fields=[b.accountId,b.subject,b.recipients,b.text,html];
      if (row) await conn.execute(`UPDATE composed_mail SET account_id=?,subject=?,recipients=?,body=?,body_html=?,version=version+1,
        updated_at=UTC_TIMESTAMP(3),state='draft',detail='' WHERE user_id=? AND draft_key=?`,[...fields,user,key]);
      else await conn.execute(`INSERT INTO composed_mail(account_id,subject,recipients,body,body_html,user_id,draft_key,version,updated_at)
        VALUES (?,?,?,?,?,?,?,1,UTC_TIMESTAMP(3))`,[...fields,user,key]);
      return {...b,html,version:b.version+1,state:'draft',detail:''};
    }));
  api.delete<{Params:Params;Querystring:{version:number}}>(path,{schema:{params,querystring:{type:'object',required:['version'],properties:{version}}}},
    req=>transaction(async conn=>{
      const row=await lookup(conn,req.owner!.id,req.params.key,true);
      if (row && (row.version!==req.query.version || !editable(row))) throw conflict();
      await conn.execute('DELETE FROM composed_mail WHERE user_id=? AND draft_key=?',[req.owner!.id,req.params.key]);
      return {removed:true};
    }));
  api.post<{Params:Params;Body:{version:number;requestId:string}}>(path+'/send',{
    config:{rateLimit:{max:20,timeWindow:'1 minute'}},schema:{params,body:{type:'object',required:['version','requestId'],
      properties:{version,requestId:{type:'string',format:'uuid'}}}}},async req=>{
    const user=req.owner!,key=req.params.key,{version,requestId}=req.body;
    const job=await transaction(async conn=>{
      const row=await lookup(conn,user.id,key,true);
      if (!row) throw new ReplyProblem(404,'草稿不存在');
      if (row.requestId===requestId && row.state!=='draft') return {existing:row};
      if (row.version!==version || !editable(row)) throw conflict();
      const to=[...new Set(row.recipients.split(/[,，;；]/).map(s=>s.trim()).filter(Boolean))];
      if (!to.length || to.length>100 || to.some(address=>!mailAddress(address)))
        throw new ReplyProblem(422,'请输入有效的收件邮箱，最多 100 个。');
      if (!row.subject.trim() || !row.text.trim()) throw new ReplyProblem(422,'请填写主题和正文。');
      const [[account]]=await conn.execute<CredentialAccount[]>(`SELECT a.*,s.state,s.credential,s.credential_source FROM mail_accounts a
        LEFT JOIN inbox_sync s ON s.account_id=a.id WHERE a.id=? AND a.user_id=?`,[row.accountId,user.id]);
      const password=account && connectionCredential(user.username,account);
      if (!password) throw new ReplyProblem(409,'请先在工作台授权发件邮箱。');
      await conn.execute(`UPDATE composed_mail SET state='sending',request_id=?,version=version+1,updated_at=UTC_TIMESTAMP(3),
        detail='正在提交，请稍后核对发送记录。' WHERE user_id=? AND draft_key=?`,[requestId,user.id,key]);
      return {mail:{...account,subject:row.subject},to,password,text:row.text,html:row.html};
    });
    if (job.existing) return job.existing;
    const {state,detail}=await submitMail(job.mail,job.to,job.password,{requestId,text:job.text,html:job.html});
    await db.execute('UPDATE composed_mail SET state=?,detail=?,updated_at=UTC_TIMESTAMP(3) WHERE user_id=? AND draft_key=? AND request_id=?',
      [state,detail,user.id,key,requestId]);
    return {state,detail};
  });
}
