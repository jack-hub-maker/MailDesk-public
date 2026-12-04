import nodemailer from 'nodemailer';
import type { FastifyInstance } from 'fastify';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { db } from './storage.js';
import { transaction, connectionCredential, editableMail, type Account, type CredentialAccount } from './inbox-store.js';
import { mailClients } from './mail-connection.js';
import { exchangeClient } from './exchange.js';
import { exchangeSettings } from './mail-login.js';

type State = 'sending'|'sent'|'failed'|'unknown';
interface Receipt extends RowDataPacket {
  requestId:string; text:string; to:string[]; state:State; detail:string;
}
export interface Source extends Account {
  subject:string; remoteId:string|null;
  headers:{from:{address:string}; replyTo?:{address:string}[]; messageId?:string; references?:string[]};
}
export class ReplyProblem extends Error {
  constructor(readonly statusCode:number,message:string) {super(message);}
}
export const automaticReceipt="EXISTS(SELECT 1 FROM auto_reply_events ar WHERE ar.message_id=r.message_id AND ar.request_id=r.request_id)";
const unknown='发送结果待确认，请先到发件邮箱核对。';
export async function migrateReplies() {
  await db.query(`CREATE TABLE IF NOT EXISTS mail_replies (
    id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT, message_id BIGINT UNSIGNED NOT NULL,
    request_id CHAR(36) CHARACTER SET ascii NOT NULL, sender VARCHAR(254) NOT NULL,
    recipients JSON NOT NULL, body MEDIUMTEXT NOT NULL, started DATETIME(3) NOT NULL, state ENUM('sending','sent','failed','unknown') NOT NULL,
    detail VARCHAR(200) NOT NULL, UNIQUE(message_id,request_id), INDEX(message_id,id),
    FOREIGN KEY(message_id) REFERENCES inbox_messages(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
}
export async function source(conn:PoolConnection,user:number,id:string,lock=false) {
  const [[mail]]=await conn.execute<Source[]>(`SELECT a.*,m.subject,m.headers_json AS headers,
    (SELECT CONVERT(e.remote_id USING utf8mb4) FROM ews_items e WHERE e.account_id=a.id AND e.uid=m.uid AND a.provider='ews') AS remoteId`+
    editableMail+' AND m.id=?'+(lock?' FOR UPDATE OF m':''),[user,id]);
  if (!mail) throw new ReplyProblem(404,'邮件不存在');
  return mail;
}
function recipients(mail:Source) {
  const {from,replyTo}=mail.headers;
  return [...new Set((replyTo?.length?replyTo:[from]).map(entry=>entry?.address?.trim()||''))];
}
export async function receipt(conn:PoolConnection,id:string,requestId?:string) {
  const [[record]]=await conn.execute<Receipt[]>(`SELECT ${automaticReceipt} automatic,request_id AS requestId,body AS text,body_html html,recipients AS \`to\`,
      IF(state='sending' AND started<UTC_TIMESTAMP(3)-INTERVAL 3 MINUTE,'unknown',state) AS state,
      IF(state='sending' AND started>=UTC_TIMESTAMP(3)-INTERVAL 3 MINUTE,'发送中，请稍后核对发送记录。',detail) AS detail
    FROM mail_replies r
    WHERE message_id=?`+(requestId?' AND request_id=?':'')+' ORDER BY id DESC LIMIT 1',requestId?[id,requestId]:[id]);
  return record??null;
}
export interface Submission {draftVersion?:number;text:string;requestId:string;previous:string|null;to:string[]}
interface Outgoing extends Account {subject:string}
type DeliveryBody=Pick<Submission,'requestId'|'text'> & {html?:string|null;automatic?:boolean};
async function deliver(mail:Outgoing,to:string[],password:string,body:DeliveryBody,reply?:Source) {
  if (mail.provider==='ews' && !body.automatic) {
    const client=await exchangeClient(await exchangeSettings(mail.id),password);
    if (!reply) return ()=>client.sendMessage(mail.subject,to,body.text,body.html);
    const submit=await client.prepareReply(reply.remoteId!,to);
    return ()=>submit(body.text,body.html);
  }
  const headerId=(id:unknown):id is string=>typeof id==='string' && /^<[^<>\s]+>$/.test(id);
  const parent=reply?.headers.messageId;
  const refs=(reply?.headers.references??[]).filter(headerId);
  if (headerId(parent)) refs.push(parent);
  const subject=mail.subject.replace(/[\r\n]+/g,' ');
  const messageId='<'+body.requestId+'@'+mail.address.split('@').at(-1)+'>';
  const message={
    from:{name:'',address:mail.address},to:to.map(address=>({name:'',address})),
    subject:reply && !/^re:/i.test(subject)?'Re: '+subject:subject,text:body.text,html:body.html||undefined,
    messageId,headers:{'X-MailDesk-Message-ID':messageId,...(body.automatic?{'Auto-Submitted':'auto-replied','X-Auto-Response-Suppress':'All'}:{})},
    inReplyTo:headerId(parent)?parent:undefined,references:refs,
    ...(body.automatic?{envelope:{from:mail.provider==='163'?mail.address:'',to}}:{})
  };
  if (mail.provider==='ews') {
    const client=await exchangeClient(await exchangeSettings(mail.id),password);
    const mime=await nodemailer.createTransport({streamTransport:true,buffer:true,newline:'windows'}).sendMail(message);
    const buffer=mime.message;
    if (!Buffer.isBuffer(buffer)) throw new Error('自动回复 MIME 生成失败');
    return ()=>client.sendMime(buffer);
  }
  const {smtp}=await mailClients(mail.provider,mail.address,password,mail.mail_settings);
  return async ()=>{
    try {
      const result=await smtp.sendMail(message);
      if (result.rejected.length) throw new Error('partial');
    } finally {smtp.close();}
  };
}
export function mailAddress(address:string) {
  return /^[^\s@<>,;:"\\]+@[^\s@<>,;:"\\]+$/.test(address) && address.length<=254 && !/[\x00-\x1f\x7f]/.test(address);
}
export function replyAddresses(mail:Source,addresses:string[]) {
  const defaults=recipients(mail);
  const to=[...new Set(addresses.map(address=>address.trim()))];
  if (addresses.some(address=>/[\x00-\x1f\x7f]/.test(address)) || to.some(address=>
    !mailAddress(address) && !(mail.provider==='ews' && /^\/o=/i.test(address) && defaults.includes(address))))
    throw new ReplyProblem(422,'请输入有效的收件人邮箱地址。');
  return to;
}
export async function replyPassword(conn:PoolConnection,username:string,mail:Source) {
  if (mail.provider==='ews' && !mail.remoteId) throw new ReplyProblem(422,'缺少 Exchange 原信标识，请同步后重试。');
  const [[sync]]=await conn.execute<(RowDataPacket & Pick<CredentialAccount,'state'|'credential'|'credential_source'>)[]>(
    'SELECT state,credential,credential_source FROM inbox_sync WHERE account_id=?',[mail.id]);
  let password:string|undefined;
  try {password=sync && connectionCredential(username,{...mail,...sync});}
  catch {throw new ReplyProblem(409,'邮箱凭据无法读取，请重新授权。');}
  if (!password) throw new ReplyProblem(409,'请先重新授权发件邮箱。');
  return password;
}
export async function recordSubmission(conn:PoolConnection,id:string,mail:Source,to:string[],body:DeliveryBody) {
  await conn.execute(`INSERT INTO mail_replies(message_id,request_id,sender,recipients,body,body_html,started,state,detail)
    VALUES (?,?,?,?,?,?,UTC_TIMESTAMP(3),'sending',?)`,[id,body.requestId,mail.address,JSON.stringify(to),body.text,body.html??null,unknown]);
}
export function submitReply(mail:Source,to:string[],password:string,body:DeliveryBody) {
  return submitMail(mail,to,password,body,mail);
}
export async function submitMail(mail:Outgoing,to:string[],password:string,body:DeliveryBody,reply?:Source) {
  let state:State='sent',detail='已发送，邮箱服务商已接受邮件。';
  let submitting=false,retryable=false,needsAuthorization=false;
  try {
    const submit=await deliver(mail,to,password,body,reply);
    submitting=true;
    await submit();
  } catch (error) {
    const e=error as {code?:string;command?:string;responseCode?:number;ewsCode?:string;authenticationFailed?:boolean};
    const rejected=!submitting || e.authenticationFailed || e.ewsCode || e.code==='EAUTH' ||
      e.code==='EDNS' || (e.responseCode??0)>=400 || ['AUTH','MAIL FROM','RCPT TO'].includes(e.command??'');
    state=rejected?'failed':'unknown';
    needsAuthorization=Boolean(e.authenticationFailed || e.code==='EAUTH');
    retryable=Boolean(rejected && !needsAuthorization && (e.code==='EDNS' || (!submitting && (e as {statusCode?:number}).statusCode===503)
      || ((e.responseCode??0)>=400 && (e.responseCode??0)<500)));
    detail=rejected?'发送失败，请检查邮箱授权、连接及收件地址后重试。':unknown;
    if (needsAuthorization) detail='服务商拒绝发信授权，请重新授权该邮箱。';
    else if (e.responseCode && e.responseCode>=400 && e.responseCode<600) {
      const stages:Record<string,string>={'MAIL FROM':'信封发件人','RCPT TO':'收件人',DATA:'邮件提交'};
      const stage=stages[e.command??'']??'发信请求';
      detail='SMTP '+e.responseCode+'：邮箱服务商拒绝了'+stage+'。';
    }
  }
  return {state,detail,retryable,needsAuthorization};
}
export async function replyRoutes(api:FastifyInstance) {
  api.setErrorHandler((error,req,reply)=>{
    if (error instanceof ReplyProblem)
      return reply.code(error.statusCode).send({error:error.message});
    throw error;
  });
  const path='/messages/:id/reply';
  const params={type:'object',properties:{id:{type:'string',pattern:'^[1-9][0-9]{0,19}$'}}};
  api.get<{Params:{id:string}}>(path,{schema:{params}},req=>transaction(async conn=>{
    const mail=await source(conn,req.owner!.id,req.params.id);
    const [[scheduled]]=await conn.execute<RowDataPacket[]>('SELECT id,account_id accountId,scheduled_at AS \`at\`,zone FROM scheduled_replies WHERE active_slot=1 AND message_id=?',[req.params.id]);
    return {from:mail.address,to:recipients(mail),latest:await receipt(conn,req.params.id),scheduled:scheduled??null};
  }));
  api.post<{Params:{id:string};Body:Submission}>(path,{bodyLimit:150000,config:{rateLimit:{max:20,timeWindow:'1 minute'}},
    schema:{params,body:{type:'object',additionalProperties:false,required:['text','requestId','previous','to'],properties:{
      draftVersion:{type:'integer',minimum:0},text:{type:'string',minLength:1,maxLength:20000,pattern:'\\S'},requestId:{type:'string',format:'uuid'},
      previous:{anyOf:[{type:'null'},{type:'string',format:'uuid'}]},to:{type:'array',minItems:1,maxItems:100,items:{type:'string',maxLength:512}}
    }}}},async req=>{
    const id=req.params.id,body=req.body;
    const job=await transaction(async conn=>{
      const mail=await source(conn,req.owner!.id,id,true);
      const to=replyAddresses(mail,body.to);
      const existing=await receipt(conn,id,body.requestId);
      if (existing) {
        if (existing.text!==body.text || JSON.stringify(existing.to)!==JSON.stringify(to))
          throw new ReplyProblem(409,'本次发送的收件人或正文已变更，请重新打开回复。');
        return {existing};
      }
      const [[plan]]=await conn.execute<RowDataPacket[]>("SELECT id FROM scheduled_replies WHERE active_slot=1 AND message_id=? FOR UPDATE",[id]);
      if (plan) throw new ReplyProblem(409,'这封邮件有定时回复，请前往「定时发送」处理。');
      let html:string|null=null;
      if (body.draftVersion!==undefined) {
        const [[draft]]=await conn.execute<RowDataPacket[]>('SELECT version,body,body_html FROM mail_drafts WHERE user_id=? AND message_id=?',[req.owner!.id,id]);
        if (draft?.version!==body.draftVersion || draft.body!==body.text)
          throw new ReplyProblem(409,'草稿已更新，请核对后再发送。');
        html=draft.body_html;
      }
      const latest=await receipt(conn,id);
      if ((latest?.requestId??null)!==body.previous) throw new ReplyProblem(409,'发送记录已更新，请重新打开回复核对。');
      if (latest?.state==='sending') throw new ReplyProblem(409,'上次回复正在发送，请稍后核对记录。');
      const password=await replyPassword(conn,req.owner!.username,mail);
      // Commit the immutable submission before contacting the provider. A crash leaves a checkable receipt.
      await recordSubmission(conn,id,mail,to,{...body,html});
      return {mail,to,password,html};
    });
    if ('existing' in job) return job.existing;
    const {state,detail}=await submitReply(job.mail,job.to,job.password,{...body,html:job.html});
    await transaction(async conn=>{
      await conn.execute('UPDATE mail_replies SET state=?,detail=? WHERE message_id=? AND request_id=?',[state,detail,id,body.requestId]);
      if (state==='sent' && body.draftVersion!==undefined) {
        await conn.execute("UPDATE mail_drafts SET version=version+1,body='',body_html=NULL,recipients=NULL WHERE user_id=? AND message_id=? AND version=?",
          [req.owner!.id,id,body.draftVersion]);
      }
    });
    return {requestId:body.requestId,text:body.text,html:job.html,to:job.to,state,detail};
  });
}
