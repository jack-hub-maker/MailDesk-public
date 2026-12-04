import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import type { RowDataPacket } from 'mysql2/promise';
import { db } from './storage.js';
import { transaction, visibleMail } from './inbox-store.js';
import { localHistory } from './mail-thread.js';
import { lockSource, readPlan, type Plan } from './scheduled-replies.js';
import { recordSubmission, replyPassword, ReplyProblem, submitReply } from './mail-reply.js';

interface Task {id:string;version:number}
export function submissionWindow(at:Date,now:Date) {
  const delay=now.getTime()-at.getTime();
  if (delay<0) return 'early';
  return delay<=15*60_000?'due':'missed';
}
const pending=" WHERE id=? AND version=? AND state='pending'";
async function pause(task:Task,reason:string,newMailId:string|null=null) {
  await db.execute("UPDATE scheduled_replies SET state='paused',detail=?,new_mail=?,version=version+1"+pending,
    [reason,newMailId,task.id,task.version]);
}

// Let the existing sync worker cover the scheduled instant before comparing the thread.
async function checkReplies(p:Plan,now:Date) {
  const [[sync]]=await db.execute<RowDataPacket[]>('SELECT state,covered_from FROM inbox_sync WHERE account_id=?',[p.accountId]);
  if (!sync || ['reauth_required','retry_wait'].includes(sync.state)) {
    await pause(p,'无法核查新来信，请检查邮箱连接后重新安排。');
    return false;
  }
  if (!sync.covered_from || sync.covered_from<p.at) {
    if (p.checkStarted && +now-+p.checkStarted>90_000) {
      await pause(p,'收信检查超时，请核对原会话后重新安排。');
      return false;
    }
    await db.execute("UPDATE inbox_sync SET state='queued',due=UTC_TIMESTAMP(3) WHERE account_id=? AND state='idle'",[p.accountId]);
    await db.execute("UPDATE scheduled_replies SET check_started=COALESCE(check_started,UTC_TIMESTAMP(3)),dispatch_at=UTC_TIMESTAMP(3)+INTERVAL 2 SECOND,detail='正在核查新来信'"+pending,[p.id,p.version]);
    return false;
  }
  const [[visible]]=await db.execute<RowDataPacket[]>('SELECT m.id'+visibleMail+' AND m.id=?',[p.userId,p.messageId]);
  if (!visible) {await pause(p,'原信已移出收件箱，无法核查会话。');return false;}
  const thread=await localHistory(p.userId,p.accountId,p.messageId);
  // IMAP INTERNALDATE may only resolve seconds. A newly synchronized message
  // in the confirmation second can have a timestamp just before watchSince.
  const firstSecond=Math.floor(+p.watchSince/1000)*1000;
  const ids=thread.filter(e=>e.direction==='incoming' && e.sourceId && e.sourceId!==p.messageId &&
    (+e.time>+p.watchSince || (+e.time>=firstSecond && BigInt(e.sourceId)>BigInt(p.watchAfterId)))).map(e=>e.sourceId);
  if (ids.length) {
    const [[reply]]=await db.query<RowDataPacket[]>(`SELECT CAST(id AS CHAR) id FROM inbox_messages WHERE id IN (?)
      AND LOWER(COALESCE(JSON_VALUE(headers_json,'$.from.address'),''))<>LOWER(?) ORDER BY received_at DESC,id DESC LIMIT 1`,[ids,p.sender]);
    if (reply) {await pause(p,'此会话收到新回复，发送已暂停。',reply.id);return false;}
  }
  return true;
}

export async function runScheduled(task:Task,send=submitReply) {
  const p=await transaction(conn=>readPlan(conn,task.id));
  if (!p || p.version!==task.version || p.state!=='pending') return;
  const [[clock]]=await db.query<RowDataPacket[]>('SELECT UTC_TIMESTAMP(3) AS clock');
  const window=submissionWindow(p.at,clock.clock);
  if (window==='early') return;
  if (window==='missed') {await pause(p,'已错过发送时间，请改期或立即发送。');return;}
  if (p.pauseOnReply && !await checkReplies(p,clock.clock)) return;
  const job=await transaction(async conn=>{
    const mail=await lockSource(conn,p);
    const current=await readPlan(conn,p.id,p.userId,true);
    if (!current || current.version!==task.version || current.state!=='pending') return;
    const [[timing]]=await conn.query<RowDataPacket[]>('SELECT UTC_TIMESTAMP(3) AS clock');
    const window=submissionWindow(current.at,timing.clock);
    if (window==='early') return;
    if (window==='missed') {
      await conn.execute("UPDATE scheduled_replies SET state='paused',version=version+1,detail='已错过发送时间，请重新安排。' WHERE id=?",[p.id]);
      return;
    }
    const [[user]]=await conn.execute<RowDataPacket[]>('SELECT COALESCE(username,email) AS username FROM user WHERE id=?',[p.userId]);
    let password;
    try {password=await replyPassword(conn,user.username,mail);}
    catch(e) {
      if (!(e instanceof ReplyProblem)) throw e;
      await conn.execute("UPDATE scheduled_replies SET state='paused',version=version+1,detail=? WHERE id=?",[e.message,p.id]);
      return;
    }
    const body={requestId:current.submission,text:current.text,html:current.html};
    await recordSubmission(conn,p.messageId,mail,current.to,body);
    await conn.execute("UPDATE scheduled_replies SET state='sending',version=version+1,started=UTC_TIMESTAMP(3),detail='正在发送，已无法取消' WHERE id=?",[p.id]);
    return {mail,to:current.to,body,password};
  },'READ COMMITTED');
  if (!job) return;
  const {state,detail,retryable,needsAuthorization}=await send(job.mail,job.to,job.password,job.body);
  await transaction(async conn=>{
    await conn.execute('UPDATE mail_replies SET state=?,detail=? WHERE message_id=? AND request_id=?',[state,detail,p.messageId,p.submission]);
    if (retryable) {
      // Only a proven rejection can return to pending. Keep the receipt for the previous attempt.
      await conn.execute(`UPDATE scheduled_replies SET state='pending',detail='暂未提交，等待重试',queued=0,submission=?,
        started=NULL,version=version+1,dispatch_at=UTC_TIMESTAMP(3)+INTERVAL 10 SECOND WHERE id=? AND submission=? AND state='sending'`,
        [randomUUID(),p.id,p.submission]);
    } else {
      await conn.execute("UPDATE scheduled_replies SET state=?,detail=?,version=version+1 WHERE id=? AND submission=? AND state IN ('sending','unknown')",
        [needsAuthorization?'paused':state,needsAuthorization?'邮箱授权失效，请重新授权后确认发送时间。':detail,p.id,p.submission]);
    }
  });
}

export function startScheduledQueue() {
  const connection={host:process.env.REDIS_HOST??'127.0.0.1',port:Number(process.env.REDIS_PORT??6379)};
  const name='maildesk-scheduled-replies';
  const queue=new Queue<Task>(name,{connection:{...connection,enableOfflineQueue:false}});
  const worker=new Worker<Task>(name,job=>runScheduled(job.data),{connection,concurrency:2});
  queue.on('error',()=>console.error('定时发送队列连接中断'));
  worker.on('error',()=>console.error('定时发送消费者连接中断'));
  async function dispatch() {
    await db.query(`UPDATE scheduled_replies p JOIN mail_replies r ON r.message_id=p.message_id AND r.request_id=p.submission
      SET p.state='unknown',p.detail='发送结果待核对，请先检查发件邮箱。',p.version=p.version+1,r.state='unknown'
      WHERE p.state='sending' AND r.state='sending' AND p.started<UTC_TIMESTAMP(3)-INTERVAL 3 MINUTE`);
    const [rows]=await db.query<RowDataPacket[]>(`SELECT id,version,GREATEST(0,TIMESTAMPDIFF(MICROSECOND,UTC_TIMESTAMP(3),scheduled_at) DIV 1000) delayMs
      FROM scheduled_replies WHERE state='pending' AND dispatch_at<=UTC_TIMESTAMP(3) ORDER BY dispatch_at LIMIT 64`);
    for (const row of rows) {
      const task={id:String(row.id),version:Number(row.version)};
      // Reconcile even previously queued rows, so Redis loss is recoverable. Due rows are revisited promptly.
      await queue.add('reply',task,{jobId:task.id+'-'+task.version,delay:Number(row.delayMs),removeOnComplete:true,removeOnFail:true});
      await db.execute(`UPDATE scheduled_replies SET queued=1,
        dispatch_at=IF(check_started IS NOT NULL,UTC_TIMESTAMP(3)+INTERVAL 2 SECOND,
          GREATEST(UTC_TIMESTAMP(3)+INTERVAL 2 SECOND,LEAST(scheduled_at,UTC_TIMESTAMP(3)+INTERVAL 1 MINUTE)))`+pending,[task.id,task.version]);
    }
    return rows.length===64;
  }
  return {dispatch,close:async()=>{await worker.close();await queue.close();}};
}
