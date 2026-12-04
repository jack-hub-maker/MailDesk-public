import { autoHeaders, type AutoHeaders } from './auto-reply-policy.js';
import { completeAutoBaseline, pauseAutoReply, queueAutoReply } from './auto-replies.js';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { ImapFlow, FetchMessageObject, MessageAddressObject } from 'imapflow';
import { mailBodyText } from './mail-body.js';
import { mimeInfo, type AttachmentInfo } from './attachment-info.js';
import { MailParser } from 'mailparser';
import type { AttachmentStream, MessageText } from 'mailparser';
import sanitizeHtml from 'sanitize-html';
import { db } from './storage.js';
import { localTestCode, mailClients } from './mail-connection.js';
import { sentFolderPath, sentRequestId } from './sent-folder.js';
import { syncExchange } from './exchange-sync.js';
import { transaction, unseal } from './inbox-store.js';
import type { Account } from './inbox-store.js';

interface Job extends Account {
  username: string; credential_source: string; credential: string; token: string;
}
interface Folder extends RowDataPacket { checkpoint: number; initial_since: Date|null }
class NeedsAuthorization extends Error {}
class LostLease extends Error {}

async function claim() {
  return transaction(async conn => {
    const [rows] = await conn.query<RowDataPacket[]>(`SELECT account_id FROM inbox_sync
      WHERE (state IN ('queued','idle','retry_wait') AND due<=UTC_TIMESTAMP(3))
      OR (state='syncing' AND expires<=UTC_TIMESTAMP(3))
      ORDER BY due,account_id LIMIT 1 FOR UPDATE SKIP LOCKED`);
    if (!rows.length) return;
    const token = randomUUID(), id = rows[0].account_id;
    await conn.execute(`UPDATE inbox_sync SET state='syncing',sync_started=UTC_TIMESTAMP(3),lease=?,expires=UTC_TIMESTAMP(3)+INTERVAL 90 SECOND
      WHERE account_id=?`,[token,id]);
    const [jobs] = await conn.execute<Job[]>(`SELECT a.*,s.credential_source,s.credential,COALESCE(u.username,u.email) AS username
      FROM mail_accounts a JOIN inbox_sync s ON s.account_id=a.id JOIN user u ON u.id=a.user_id WHERE a.id=?`,[id]);
    return {...jobs[0],token} as Job;
  });
}

async function commit<T>(job: Job, work: (conn: PoolConnection)=>Promise<T>) {
  return transaction(async conn => {
    const [rows] = await conn.execute<RowDataPacket[]>(`SELECT account_id FROM inbox_sync
      WHERE account_id=? AND lease=? AND expires>UTC_TIMESTAMP(3) FOR UPDATE`,[job.id,job.token]);
    if (!rows.length) throw new LostLease();
    return work(conn);
  });
}

function addresses(values?: MessageAddressObject[]) {
  return (values ?? []).map(a => ({name:a.name ?? '',address:a.address ?? ''}));
}

async function readMessage(imap: ImapFlow, meta: FetchMessageObject, provider:Account['provider']) {
  const file = await imap.download(String(meta.uid),undefined,{uid:true,chunkSize:512*1024});
  if (!file.content) throw new Error('邮件下载中断');
  const parser = new MailParser({skipImageLinks:true,skipTextToHtml:true});
  const attachments:AttachmentInfo[]=[];
  let bodyText = '', bodyHtml: string|null = null, references: string[] = [];
  let auto:AutoHeaders|undefined, submissionId:string|undefined;
  parser.on('headerLines',lines=>{
    const from=meta.envelope?.from;
    auto=autoHeaders(lines,{provider,from:from?.length===1?from[0].address??null:null});
  });
  parser.on('headers', headers => {
    const marker=headers.get('x-maildesk-message-id');
    if (typeof marker==='string') submissionId=marker;
    const value = headers.get('references');
    references = Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') :
      typeof value === 'string' ? value.split(/\s+/) : [];
  });
  parser.on('data',(part: AttachmentStream|MessageText) => {
    if (part.type === 'attachment') {
      part.content.once('end',() => {attachments.push(mimeInfo(part));part.release?.();});
      part.content.once('error',error => parser.destroy(error));
      part.content.resume();
    } else {
      try {
        bodyText = part.text ?? '';
        if (typeof part.html === 'string') {
          bodyHtml = sanitizeHtml(part.html, {
            allowedTags:['p','div','span','br','b','strong','i','em','u','blockquote','pre','code','ul','ol','li',
              'h1','h2','h3','h4','hr','table','thead','tbody','tr','td','th','a'],
            allowedAttributes:{a:['href','rel','target']}, allowedSchemes:['https','http','mailto'],
            allowProtocolRelative:false, transformTags:{a:sanitizeHtml.simpleTransform('a',{target:'_blank',rel:'noopener noreferrer nofollow'})},
            // Relative links in incoming mail would resolve against the application.
            exclusiveFilter: frame => frame.tag==='a' && !/^(https?:\/\/|mailto:)/i.test(frame.attribs.href ?? '') ? 'excludeTag' : false
          });
        }
      } catch (error) { parser.destroy(error instanceof Error ? error : new Error('正文解析失败')); }
    }
  });
  let retry = false;
  try { await pipeline(file.content,parser); }
  catch (error) {
    if (!imap.usable) throw error;
    // Keep a readable envelope while the worker retries this particular MIME body.
    retry = true; bodyHtml = null; bodyText = '正文暂时无法解析，稍后自动重试。';
  }
  bodyText = mailBodyText(bodyText, bodyHtml);
  const e = meta.envelope;
  return {bodyText,bodyHtml,retry,submissionId,preview:bodyText.replace(/\s+/g,' ').trim().slice(0,180),
    subject:e?.subject ?? '',headers:{auto:retry?undefined:auto,attachments:retry?undefined:attachments,from:addresses(e?.from)[0] ?? {name:'',address:''},to:addresses(e?.to),
      cc:addresses(e?.cc),bcc:addresses(e?.bcc),replyTo:addresses(e?.replyTo),messageId:e?.messageId ?? null,inReplyTo:e?.inReplyTo ?? null,references}};
}

async function retryBodies(job: Job, imap: ImapFlow, folder:string, generation: string) {
  const [rows] = await db.execute<RowDataPacket[]>(`SELECT CAST(m.id AS CHAR) AS id,m.uid FROM inbox_body_retries r
    JOIN inbox_messages m ON m.id=r.message_id WHERE m.account_id=? AND m.folder=? AND m.generation=? AND m.present=1
    AND r.retry_at<=UTC_TIMESTAMP(3) ORDER BY r.retry_at LIMIT 5`,[job.id,folder,generation]);
  for (const row of rows) {
    const meta = await imap.fetchOne(String(row.uid),{envelope:true},{uid:true});
    if (!meta) continue;
    const message = await readMessage(imap,meta,job.provider);
    await commit(job,async conn => {
      if (message.retry) {
        await conn.execute('UPDATE inbox_body_retries SET retry_at=UTC_TIMESTAMP(3)+INTERVAL 1 HOUR WHERE message_id=?',[row.id]);
      } else {
        await conn.execute('UPDATE inbox_messages SET body_text=?,body_html=?,preview=?,headers_json=? WHERE id=?',
          [message.bodyText,message.bodyHtml,message.preview,JSON.stringify(message.headers),row.id]);
        await conn.execute('DELETE FROM inbox_body_retries WHERE message_id=?',[row.id]);
      }
    });
  }
}

// UIDs are only comparable within one folder and UIDVALIDITY generation.
async function syncImapFolder(job:Job,imap:ImapFlow,folder:'INBOX'|'SENT',path:string,signal:AbortSignal) {
  const box=await imap.mailboxOpen(path,{readOnly:true});
  const generation=String(box.uidValidity);
  const progress=await commit(job,async conn=>{
    if (folder==='SENT') {
      // A different selectable mailbox may reuse the same UIDVALIDITY and UIDs.
      await conn.execute("DELETE FROM inbox_folders WHERE account_id=? AND folder='SENT' AND BINARY remote_path<>BINARY ?",[job.id,path]);
    }
    await conn.execute(`INSERT INTO inbox_folders(account_id,folder,generation,remote_path,initial_since)
      VALUES (?,?,?,?,UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE
      checkpoint=IF(generation=VALUES(generation),checkpoint,0),
      initial_since=IF(generation=VALUES(generation),initial_since,VALUES(initial_since)),generation=VALUES(generation),remote_path=VALUES(remote_path)`,
      [job.id,folder,generation,path]);
    const [[row]]=await conn.execute<Folder[]>('SELECT checkpoint,initial_since FROM inbox_folders WHERE account_id=? AND folder=?',[job.id,folder]);
    return row;
  });
  const scope=[job.id,folder,generation];
  const [rows]=await db.execute<RowDataPacket[]>('SELECT uid,unread FROM inbox_messages WHERE account_id=? AND folder=? AND generation=? AND present=1',scope);
  const known=new Map(rows.map(row=>[Number(row.uid),Boolean(row.unread)]));
  const remote=box.exists?imap.fetch('1:*',{uid:true,flags:true}):[];
  const toRead:number[]=[],history:number[]=[],read:number[]=[],unread:number[]=[];
  let upper=Number(progress.checkpoint);
  for await (const message of remote) {
    const uid=message.uid;
    upper=Math.max(upper,uid);
    if (!known.has(uid)) {
      if (!progress.initial_since && uid>progress.checkpoint) toRead.push(uid);
      else history.push(uid);
    } else if (message.flags) {
      const unseen=!message.flags.has('\\Seen');
      if (known.get(uid)!==unseen) (unseen?unread:read).push(uid);
    }
    known.delete(uid);
  }
  for (const [assignment,ids] of [['present=0',[...known.keys()]],['unread=0',read],['unread=1',unread]] as const) {
    for (let i=0;i<ids.length;i+=500) {
      await commit(job,conn=>conn.query('UPDATE inbox_messages SET '+assignment+' WHERE account_id=? AND folder=? AND generation=? AND uid IN (?)',
        [...scope,ids.slice(i,i+500)]));
    }
  }
  // Show recent messages first and give the other folder and accounts a turn during backfill.
  const batch=history.sort((a,b)=>b-a).slice(0,50);
  for (const uid of [...toRead,...batch]) {
    signal.throwIfAborted();
    const meta=await imap.fetchOne(String(uid),{flags:true,envelope:true,internalDate:true},{uid:true});
    if (!meta) continue;
    const date=(folder==='SENT' && meta.envelope?.date) || meta.internalDate;
    if (!date) throw new Error('邮件缺少时间');
    const m=await readMessage(imap,meta,job.provider);
    await commit(job,async conn=>{
      await conn.execute(`INSERT INTO inbox_messages(account_id,folder,generation,uid,received_at,unread,
        headers_json,subject,preview,body_text,body_html,sent_request_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON DUPLICATE KEY UPDATE present=1,unread=VALUES(unread)`,[...scope,uid,new Date(date),!meta.flags?.has('\\Seen'),
        JSON.stringify(m.headers),m.subject,m.preview,m.bodyText,m.bodyHtml,folder==='SENT'?(sentRequestId(m.headers.messageId,job.address)??sentRequestId(m.submissionId,job.address)):null]);
      if (folder==='INBOX' && !progress.initial_since && uid>progress.checkpoint) await queueAutoReply(conn,job.id,generation,uid);
      if (m.retry) await conn.execute(`INSERT IGNORE INTO inbox_body_retries(message_id,retry_at)
        SELECT id,UTC_TIMESTAMP(3)+INTERVAL 2 MINUTE FROM inbox_messages WHERE account_id=? AND folder=? AND generation=? AND uid=?`,[...scope,uid]);
    });
  }
  await retryBodies(job,imap,folder,generation);
  signal.throwIfAborted();
  const more=history.length>batch.length;
  await commit(job,async conn=>{
    if (folder==='INBOX' && progress.initial_since) await completeAutoBaseline(conn,job.id);
    await conn.execute(`UPDATE inbox_folders SET checkpoint=?,visible_generation=generation,initial_since=NULL,history_done=?
      WHERE account_id=? AND folder=?`,[upper,!more,job.id,folder]);
  });
  return more;
}

async function synchronize(job:Job,imap:ImapFlow,signal:AbortSignal) {
  await imap.connect();
  const inboxMore=await syncImapFolder(job,imap,'INBOX','INBOX',signal);
  const path=await sentFolderPath(imap);
  if (path) {
    const sentMore=await syncImapFolder(job,imap,'SENT',path,signal);
    return inboxMore || sentMore;
  }
  await commit(job,conn=>conn.execute(`INSERT INTO inbox_folders(account_id,folder,generation,history_done) VALUES (?,'SENT',0,1)
    ON DUPLICATE KEY UPDATE visible_generation=NULL,history_done=1,initial_since=NULL`,[job.id]));
  return inboxMore;
}

export async function syncOne(signal: AbortSignal) {
  const job = await claim();
  if (!job) return false;
  let imap: ImapFlow|undefined;
  const close = () => imap?.close();
  const renew = setInterval(async ()=>{
    try {
      const [r] = await db.execute<ResultSetHeader>(`UPDATE inbox_sync SET expires=UTC_TIMESTAMP(3)+INTERVAL 90 SECOND
        WHERE account_id=? AND lease=? AND expires>UTC_TIMESTAMP(3)`,[job.id,job.token]);
      if (!r.affectedRows) close();
    } catch { close(); }
  },25_000);
  signal.addEventListener('abort',close,{once:true});
  try {
    signal.throwIfAborted();
    const code = job.credential_source==='local_test' ? localTestCode(job.username,job) : unseal(job,job.credential);
    if (!code) throw new NeedsAuthorization();
    let more:boolean,inboxCovered=true;
    if (job.provider==='ews') {
      ({more,inboxCovered}=await syncExchange(job.id,code,work=>commit(job,work),signal));
    } else {
      imap=(await mailClients(job.provider,job.address,code,job.mail_settings)).imap;
      more=await synchronize(job,imap,signal);
    }
    await commit(job,conn=>conn.execute(`UPDATE inbox_sync SET state='idle',covered_from=IF(?,sync_started,covered_from),last_success=UTC_TIMESTAMP(3),
      due=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)),failures=0,lease=NULL,expires=NULL WHERE account_id=?`,[inboxCovered,more?2:120,job.id]));
  } catch (error) {
    if (!(error instanceof LostLease)) {
      const auth = error instanceof NeedsAuthorization || Boolean((error as {authenticationFailed?:boolean}).authenticationFailed);
      const state = signal.aborted ? 'queued' : auth ? 'reauth_required' : 'retry_wait';
      await transaction(async conn=>{
        const [changed]=await conn.execute<ResultSetHeader>(`UPDATE inbox_sync SET state=?,lease=NULL,expires=NULL,
        due=CASE WHEN ?='reauth_required' THEN NULL WHEN ?='queued' THEN UTC_TIMESTAMP(3)
          ELSE TIMESTAMPADD(SECOND,LEAST(1800,30*POW(2,LEAST(failures,6))),UTC_TIMESTAMP(3)) END,
        failures=failures+1 WHERE account_id=? AND lease=?`,[state,state,state,job.id,job.token]);
        if (changed.affectedRows && state==='reauth_required') await pauseAutoReply(conn,job.id);
      });
      console.warn('邮箱同步中断',job.id,state);
    }
  } finally {
    clearInterval(renew); signal.removeEventListener('abort',close); close();
  }
  return true;
}
