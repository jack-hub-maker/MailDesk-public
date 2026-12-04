import { parseCursor } from './mail-cursor.js';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { RowDataPacket } from 'mysql2/promise';
import { exchangeClient } from './exchange.js';
import { exchangeSettings } from './mail-login.js';
import { mailThread } from './mail-thread.js';
import { mailSummary } from './mail-summary.js';
import { db } from './storage.js';
import type { CredentialInput } from './mail-connection.js';
import { credentialBody, checkMailConnection, connectionFeedback, localTestCode } from './mail-connection.js';
import { editableMail, seal, syncStatus, transaction, visibleMail as visible } from './inbox-store.js';
import type { Account, SyncRow } from './inbox-store.js';

const accountParams = { type: 'object', required: ['id'], properties: {id: {type:'integer',minimum:1}} };
const notFound = {code:'NOT_FOUND',error:'未找到该记录'};
async function owned(owner: number, id: number) {
  const [rows] = await db.execute<Account[]>('SELECT id,user_id,provider,address,mail_settings FROM mail_accounts WHERE user_id=? AND id=?',[owner,id]);
  return rows[0];
}
async function readSync(id: number) {
  const [rows] = await db.execute<SyncRow[]>('SELECT state,last_success,due FROM inbox_sync WHERE account_id=?',[id]);
  return syncStatus(rows[0]);
}

const listFields = `CAST(m.id AS CHAR) AS id, m.account_id AS accountId, a.address AS accountAddress,
  m.received_at AS receivedAt,m.subject,m.preview,m.unread,m.headers_json AS headers`;
function listItem(row: RowDataPacket) {
  return {id:row.id, accountId:row.accountId, accountAddress:row.accountAddress, from:row.headers.from,
    subject:row.subject,preview:row.preview,unread:Boolean(row.unread),receivedAt:row.receivedAt};
}
const senderAddress = `CASE WHEN JSON_TYPE(m.headers_json->'$.from.address')='STRING'
  THEN LOWER(TRIM(m.headers_json->>'$.from.address')) END`;
interface Filters { important?: boolean; accountId?: number; unread?: boolean; q?: string; cursor?: string; limit?: number }
function cursorKey(owner: number, query: Filters, keyword: string) {
  const scope = [owner,query.accountId ?? 'all',query.unread ?? 'all'].join('/');
  const filterScope = query.important ? scope+'/important' : scope;
  return keyword ? filterScope+'/'+createHash('sha256').update(keyword).digest('base64url') : filterScope;
}
export async function inboxRoutes(api: FastifyInstance) {
  api.post<{Params:{id:number}; Body:CredentialInput}>('/accounts/:id/authorization', {
    config:{rateLimit:{max:8,timeWindow:'1 minute'}},
    schema:{params:accountParams,body:credentialBody}
  }, async (req,reply) => {
    const account = await owned(req.owner!.id,req.params.id);
    if (!account) return reply.code(404).send(notFound);
    const supplied = req.body.code;
    const code = supplied ?? localTestCode(req.owner!.username,account);
    if (!code) return reply.code(409).send({code:'CODE_REQUIRED',error:'请输入邮箱密码或授权码'});
    const settings = req.body.settings ?? account.mail_settings;
    if (account.provider==='ews') {
      await (await exchangeClient(await exchangeSettings(account.id),code)).counts();
    } else {
      const check=await checkMailConnection(account.provider,account.address,code,settings);
      if (!check.imap || !check.smtp) {
        return check.authenticationFailed
          ? reply.code(422).send({code:'AUTH_FAILED',error:connectionFeedback(account.provider,check)})
          : reply.code(503).send({code:'CONNECTION_FAILED',error:connectionFeedback(account.provider,check)});
      }
    }
    const credential = supplied ? seal(account,code) : null;
    await transaction(async conn => {
      const [[current]]=await conn.execute<Account[]>('SELECT provider FROM mail_accounts WHERE id=? AND user_id=? FOR UPDATE',[account.id,req.owner!.id]);
      if (current?.provider!==account.provider) throw Object.assign(new Error('邮箱配置已更改，请刷新后重试'),{statusCode:409});
      if (account.provider==='custom') {
        await conn.execute('UPDATE mail_accounts SET mail_settings=? WHERE id=? AND user_id=?',
          [JSON.stringify(settings),account.id,req.owner!.id]);
      }
      await conn.execute(`INSERT INTO inbox_sync(account_id,credential_source,credential,state,due)
      VALUES (?,?,?,'queued',UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE credential_source=VALUES(credential_source),
      credential=VALUES(credential),state='queued',due=UTC_TIMESTAMP(3),lease=NULL,expires=NULL,failures=0`,
      [account.id,supplied?'encrypted':'local_test',credential]);
    });
    return {sync:await readSync(account.id)};
  });
  api.post<{Params:{id:number}}>('/accounts/:id/sync', {schema:{params:accountParams},
    config:{rateLimit:{max:30,timeWindow:'1 minute'}}}, async (req,reply) => {
    const account = await owned(req.owner!.id,req.params.id);
    if (!account) return reply.code(404).send(notFound);
    await db.execute(`UPDATE inbox_sync SET state='queued',due=UTC_TIMESTAMP(3)
      WHERE account_id=? AND state IN ('idle','retry_wait')`,[account.id]);
    const [rows] = await db.execute<SyncRow[]>('SELECT state,last_success,due FROM inbox_sync WHERE account_id=?',[account.id]);
    if (!rows.length || rows[0].state === 'reauth_required') {
      return reply.code(409).send({code:'AUTH_REQUIRED',error:'请先为这个邮箱提供有效登录凭据'});
    }
    return reply.code(202).send({sync:syncStatus(rows[0])});
  });
  api.get<{Querystring:Filters}>('/messages',{schema:{querystring:{type:'object',properties:{
    accountId:{type:'integer',minimum:1},unread:{type:'boolean'},cursor:{type:'string',minLength:1,maxLength:512},
    important:{type:'boolean'},q:{type:'string',maxLength:254},limit:{type:'integer',minimum:1,maximum:100,default:50}
  }}}}, async (req,reply) => {
    const q = req.query, owner = req.owner!.id;
    const args: (string|Date|number)[] = [owner];
    let where = visible;
    if (q.accountId) {
      if (!await owned(owner,q.accountId)) return reply.code(404).send(notFound);
      where += ' AND m.account_id=?'; args.push(q.accountId);
    }
    if (q.important) where += ` AND EXISTS(SELECT 1 FROM important_contacts c
      WHERE c.user_id=a.user_id AND c.address=${senderAddress} COLLATE utf8mb4_bin)`;
    const keyword = q.q?.trim() ?? '';
    if (keyword) {
      where += ` AND (LOCATE(?, m.subject COLLATE utf8mb4_0900_ai_ci) > 0
        OR LOCATE(?, (m.headers_json->>'$.from.name') COLLATE utf8mb4_0900_ai_ci) > 0
        OR LOCATE(?, (m.headers_json->>'$.from.address') COLLATE utf8mb4_0900_ai_ci) > 0)`;
      args.push(keyword, keyword, keyword);
    }
    const countScope = where;
    const countArgs = [...args];
    if (q.unread !== undefined) { where += ' AND m.unread=?'; args.push(Number(q.unread)); }
    const key = cursorKey(owner,q,keyword);
    if (q.cursor) {
      const cursor = parseCursor(q.cursor,key);
      if (!cursor) return reply.code(400).send({code:'INVALID_CURSOR',error:'分页位置无效，请刷新列表'});
      where += ' AND (m.received_at,m.id)<(?,?)'; args.push(cursor.date,cursor.id);
    }
    const limit = q.limit ?? 50;
    const sql = 'SELECT '+listFields+where+' ORDER BY m.received_at DESC,m.id DESC LIMIT ?';
    const pageArgs = [...args,limit+1];
    // The first page and its mailbox counts share one database snapshot.
    const {rows, counts} = q.cursor
      ? {rows: (await db.query<RowDataPacket[]>(sql,pageArgs))[0], counts: undefined}
      : await transaction(async conn => {
        const [rows] = await conn.query<RowDataPacket[]>(sql,pageArgs);
        const [[summary]] = await conn.query<RowDataPacket[]>(
          'SELECT COUNT(*) AS total, COUNT(CASE WHEN m.unread THEN 1 END) AS unread'+countScope, countArgs);
        return {rows, counts: {total: Number(summary.total), unread: Number(summary.unread)}};
      });
    const items = rows.slice(0,limit).map(listItem);
    const last = items.at(-1);
    const nextCursor = rows.length>limit && last ? Buffer.from(JSON.stringify([key,last.receivedAt,last.id])).toString('base64url') : null;
    return {items,nextCursor,counts};
  });
  const messageParams = {type:'object',properties:{id:{type:'string',pattern:'^[1-9][0-9]{0,19}$'}}};
  api.get('/important-contacts',async(req)=>{
    const [rows]=await db.execute<RowDataPacket[]>('SELECT address FROM important_contacts WHERE user_id=?',[req.owner!.id]);
    return {addresses:rows.map(row=>row.address)};
  });
  api.post<{Params:{id:string};Body:{important:boolean}}>('/messages/:id/important-contact',{
    schema:{params:messageParams,body:{type:'object',required:['important'],additionalProperties:false,
      properties:{important:{type:'boolean'}}}}
  },async(req,reply)=>{
    const user=req.owner!.id;
    const address=await transaction(async conn=>{
      const [[sender]]=await conn.execute<RowDataPacket[]>(`SELECT ${senderAddress} AS address`+editableMail+' AND m.id=? FOR UPDATE OF m',[user,req.params.id]);
      if (!sender) return null;
      if (!sender.address || [...sender.address].length>512) return '';
      if (req.body.important) {
        await conn.execute('INSERT INTO important_contacts(user_id,address) VALUES(?,?) ON DUPLICATE KEY UPDATE address=VALUES(address)',[user,sender.address]);
      } else {
        await conn.execute('DELETE FROM important_contacts WHERE user_id=? AND address=?',[user,sender.address]);
      }
      return sender.address as string;
    });
    if (address===null) return reply.code(404).send(notFound);
    if (!address) return reply.code(422).send({error:'这封邮件缺少可用的发件地址'});
    return {address,important:req.body.important};
  });
  api.get<{Params:{id:string}}>('/messages/:id/thread',{schema:{params:messageParams}},async (req,reply)=>{
    const thread=await mailThread(req.owner!,req.params.id);
    return thread ?? reply.code(404).send(notFound);
  });
  api.get<{Params:{id:string}}>('/messages/:id/summary',{schema:{params:messageParams}}, async (req,reply)=>{
    const summary=await mailSummary(req.owner!.id,req.params.id);
    return summary ?? reply.code(404).send(notFound);
  });
  api.post<{Params:{id:string};Body:{afterRound:number}}>('/messages/:id/summary',{
    schema:{params:messageParams,body:{type:'object',required:['afterRound'],additionalProperties:false,
      properties:{afterRound:{type:'integer',minimum:0,maximum:4294967294}}}}
  },async (req,reply)=>{
    const summary=await mailSummary(req.owner!.id,req.params.id,req.body.afterRound);
    if (!summary) return reply.code(404).send(notFound);
    return reply.code(summary.state==='queued'?202:200).send(summary);
  });
  api.get<{Params:{id:string}}>('/messages/:id',{schema:{params:messageParams}}, async (req,reply) => {
    const [rows] = await db.execute<RowDataPacket[]>('SELECT '+listFields+',m.body_text,m.body_html'+editableMail+' AND m.id=?',[req.owner!.id,req.params.id]);
    const row = rows[0];
    if (!row) return reply.code(404).send(notFound);
    const [[scheduled]]=await db.execute<RowDataPacket[]>('SELECT id,scheduled_at AS \`at\`,zone FROM scheduled_replies WHERE active_slot=1 AND message_id=? AND user_id=?',[req.params.id,req.owner!.id]);
    return {message:{...listItem(row),scheduled:scheduled??null,to:row.headers.to,cc:row.headers.cc,replyTo:row.headers.replyTo,
      attachments:row.headers.attachments,bodyText:row.body_text,bodyHtml:row.body_html}};
  });
}
