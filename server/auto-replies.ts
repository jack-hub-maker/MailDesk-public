import { randomUUID } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { db } from './storage.js';
import { hasDraft, transaction, visibleMail } from './inbox-store.js';
import { recordSubmission, replyPassword, ReplyProblem, source, submitReply } from './mail-reply.js';
import { routingReason, type Incoming } from './auto-reply-policy.js';

export async function migrateAutoReplies() {
  await db.query(`CREATE TABLE IF NOT EXISTS auto_reply_rules (
    account_id INT UNSIGNED PRIMARY KEY, version INT UNSIGNED NOT NULL, enabled BOOLEAN NOT NULL,
    audience ENUM('important','all') NOT NULL, body TEXT NOT NULL, starts DATETIME(3) NOT NULL,
    ends DATETIME(3), notice VARCHAR(150) NOT NULL DEFAULT '',
    FOREIGN KEY(account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS auto_reply_events (
    message_id BIGINT UNSIGNED PRIMARY KEY, account_id INT UNSIGNED NOT NULL, version INT UNSIGNED NOT NULL,
    state ENUM('pending','skipped','submitted') NOT NULL DEFAULT 'pending', detail VARCHAR(150) NOT NULL DEFAULT '',
    target VARCHAR(254), request_id CHAR(36) CHARACTER SET ascii UNIQUE, reserved DATETIME(3),
    updated DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), INDEX(state,message_id),
    INDEX(account_id,target,reserved), INDEX(account_id,reserved), INDEX(account_id,updated),
    FOREIGN KEY(message_id) REFERENCES inbox_messages(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
}

// Called in the transaction that advances the incremental inbox cursor, never during backfill.
export async function queueAutoReply(conn:PoolConnection,account:number,generation:string|number,uid:number|string) {
  await conn.execute(`INSERT INTO auto_reply_events(message_id,account_id,version)
    SELECT m.id,m.account_id,r.version FROM inbox_messages m JOIN auto_reply_rules r ON r.account_id=m.account_id
    WHERE m.account_id=? AND m.folder='INBOX' AND m.generation=? AND m.uid=? AND r.enabled=1
    AND m.received_at>=r.starts AND (r.ends IS NULL OR m.received_at<r.ends)
    ON DUPLICATE KEY UPDATE message_id=auto_reply_events.message_id`,[account,generation,uid]);
}

export async function completeAutoBaseline(conn:PoolConnection,account:number) {
  await conn.execute('UPDATE auto_reply_rules SET starts=GREATEST(starts,UTC_TIMESTAMP(3)) WHERE enabled=1 AND account_id=?',[account]);
}

export async function pauseAutoReply(conn:PoolConnection,account:number,version?:number) {
  await conn.execute(`UPDATE auto_reply_rules SET enabled=0,version=version+1,notice='邮箱授权失效，重新授权后可再次启用'
    WHERE account_id=? AND enabled=1`+(version===undefined?'':' AND version=?'),version===undefined?[account]:[account,version]);
}

export interface Candidate extends RowDataPacket {
  headers:Incoming; address:string; received:Date; clock:Date; userId:number; accountId:number;
  draft:number; planned:number; replied:number;
}
export async function candidate(conn:PoolConnection,user:number,account:number,id:string,lock=false) {
  const [[row]]=await conn.execute<Candidate[]>(`SELECT m.headers_json headers,a.address,a.user_id userId,a.id accountId,
    m.received_at received,UTC_TIMESTAMP(3) clock,
    EXISTS(SELECT 1 FROM mail_drafts d WHERE d.message_id=m.id AND d.user_id=a.user_id AND ${hasDraft}) draft,
    EXISTS(SELECT 1 FROM scheduled_replies p WHERE p.message_id=m.id AND p.active_slot=1) planned,
    EXISTS(SELECT 1 FROM mail_replies r WHERE r.message_id=m.id AND r.state IN ('sent','sending','unknown')) replied`
    +visibleMail+' AND a.id=? AND m.id=?'+(lock?' AND f.generation=f.visible_generation AND f.initial_since IS NULL':'')+(lock?' FOR UPDATE OF m':''),[user,account,id]);
  return row;
}
export async function evaluate(conn:PoolConnection,mail:Candidate,audience:'important'|'all') {
  const {headers}=mail;
  const target=headers.auto?.target??null;
  const routing=routingReason(headers,mail.address);
  if (routing) return routing;
  const from=headers.from!.address!.trim().toLowerCase();
  const to=target!.toLowerCase();
  const [[flags]]=await conn.execute<RowDataPacket[]>(`SELECT
    EXISTS(SELECT 1 FROM mail_accounts WHERE user_id=? AND LOWER(address) IN (?,?)) ownAddress,
    (SELECT COUNT(*) FROM important_contacts WHERE user_id=? AND address IN (?,?)) trusted,
    EXISTS(SELECT 1 FROM auto_reply_events WHERE account_id=? AND target=? AND reserved>UTC_TIMESTAMP(3)-INTERVAL 24 HOUR) recent,
    (SELECT COUNT(*) FROM auto_reply_events WHERE account_id=? AND reserved>UTC_TIMESTAMP(3)-INTERVAL 24 HOUR) mailboxCount`,
    [mail.userId,from,to,mail.userId,from,to,mail.accountId,to,mail.accountId]);
  if (flags.ownAddress) return '自己的邮箱';
  if (audience==='important' && flags.trusted!==(from===to?1:2)) return '不在重要联系人范围';
  if (mail.planned) return '已有定时回复';
  if (mail.draft) return '已有回复草稿';
  if (mail.replied) return '已有发送记录';
  if (flags.recent) return '24 小时内已向该地址提交过回复';
  if (flags.mailboxCount>=100) return '本邮箱已达到 24 小时 100 封上限';
  return '';
}

export async function runAutoReply(send=submitReply) {
  const [[event]]=await db.query<RowDataPacket[]>(`SELECT CAST(message_id AS CHAR) id,account_id account
    FROM auto_reply_events WHERE state='pending' ORDER BY message_id LIMIT 1`);
  if (!event) return false;
  const job=await transaction(async conn=>{
    // Match the mailbox removal lock order. The rule lock serializes recipient reservations.
    const [[account]]=await conn.execute<RowDataPacket[]>('SELECT user_id FROM mail_accounts WHERE id=? FOR SHARE',[event.account]);
    if (!account) return;
    const [[rule]]=await conn.execute<RowDataPacket[]>('SELECT * FROM auto_reply_rules WHERE account_id=? FOR UPDATE',[event.account]);
    const [[pending]]=await conn.execute<RowDataPacket[]>("SELECT version FROM auto_reply_events WHERE message_id=? AND state='pending' FOR UPDATE",[event.id]);
    if (!pending) return;
    async function skip(reason:string,target:string|null=null) {
      await conn.execute("UPDATE auto_reply_events SET state='skipped',detail=?,target=?,updated=UTC_TIMESTAMP(3) WHERE message_id=?",
        [reason,target && target.length<=254?target:null,event.id]);
    }
    if (!rule?.enabled || rule.version!==pending.version) return skip(rule?.enabled?'规则已修改':'规则已停用');
    const mail=await candidate(conn,account.user_id,event.account,event.id,true);
    if (!mail) return skip('原信已移出收件箱');
    const target=mail.headers.auto?.target??null;
    if (rule.ends && mail.clock>=rule.ends) return skip('规则已到期',target);
    if (mail.received<rule.starts || mail.received>mail.clock || +mail.clock-+mail.received>15*60_000) return skip('来信已过期或收件时间异常',target);
    const reason=await evaluate(conn,mail,rule.audience);
    if (reason) return skip(reason,target);
    const original=await source(conn,account.user_id,event.id);
    const [[owner]]=await conn.execute<RowDataPacket[]>('SELECT COALESCE(username,email) username FROM user WHERE id=?',[account.user_id]);
    let password:string;
    try {password=await replyPassword(conn,owner.username,original);}
    catch(e) {
      if (!(e instanceof ReplyProblem)) throw e;
      if (e.statusCode===409) await pauseAutoReply(conn,event.account,rule.version);
      return skip(e.message,target);
    }
    const body={requestId:randomUUID(),text:rule.body as string,automatic:true};
    const to=[target!];
    await recordSubmission(conn,event.id,original,to,body);
    await conn.execute("UPDATE auto_reply_events SET state='submitted',target=?,request_id=?,reserved=UTC_TIMESTAMP(3),updated=UTC_TIMESTAMP(3) WHERE message_id=?",
      [target,body.requestId,event.id]);
    return {original,to,body,password,version:rule.version};
  },'READ COMMITTED');
  if (job) {
    const result=await send(job.original,job.to,job.password,job.body);
    await transaction(async conn=>{
      if (result.needsAuthorization) await pauseAutoReply(conn,event.account,job.version);
      await conn.execute('UPDATE mail_replies SET state=?,detail=? WHERE message_id=? AND request_id=?',
        [result.state,result.detail,event.id,job.body.requestId]);
      await conn.execute("UPDATE auto_reply_events SET updated=UTC_TIMESTAMP(3),reserved=IF(?='failed',NULL,UTC_TIMESTAMP(3)) WHERE message_id=?",
        [result.state,event.id]);
    });
  }
  return true;
}
