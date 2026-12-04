import { sentFolderPath } from './sent-folder.js';
import type { FetchMessageObject, ImapFlow } from 'imapflow';
import { db } from './storage.js';
import { mailClients } from './mail-connection.js';
import { connectionCredential, type CredentialAccount } from './inbox-store.js';

export interface TestAccount extends CredentialAccount { provider:'qq'|'163' }
export interface FolderCheck {
  address:string;folder:'收件箱'|'已发送';path:string|null;checkedAt:string;count:number|null;
}
export interface Inspection {runId:string;folders:FolderCheck[]}

export function subject(id: string, sender: TestAccount) {
  return 'MailDesk 收发测试 · ' + sender.address + ' · ' + id;
}

export function messageId(id: string, sender: TestAccount) {
  return '<' + id + '.' + sender.provider + '@' + sender.address.split('@').pop() + '>';
}

async function countMatches(imap: ImapFlow, path: string, runId: string, sender: TestAccount) {
  const folder = await imap.mailboxOpen(path, { readOnly: true });
  if (folder.exists === 0) return 0;
  const expectedId = messageId(runId, sender);
  const markers = new Set([
    subject(runId, sender),
    'MailDesk test ' + runId + ' ' + (sender.provider === 'qq' ? 'QQ-to-163' : '163-to-QQ')
  ]);
  const first = Math.max(1, folder.exists - 49);
  // Sequence numbers address the last 50 envelopes even when UIDs have gaps.
  const recent = await imap.fetchAll(first + ':' + folder.exists, {envelope: true}).catch(() => null);
  const matches = new Set<number>();
  function collect(messages: FetchMessageObject[]) {
    for (const {uid, envelope} of messages) {
      if (envelope?.messageId === expectedId || markers.has(envelope?.subject?.replace(/\s+/g, ' ').trim() ?? '')) matches.add(uid);
    }
  }
  if (recent) collect(recent);
  if (!recent || first > 1) {
    // Older test runs may have moved outside the recent window.
    const indexed = await imap.search({subject: runId}, {uid: true}).catch(() => null);
    if (!Array.isArray(indexed)) return matches.size || null;
    const inspected = new Set(recent?.map(message => message.uid));
    const remaining = indexed.filter(uid => !inspected.has(uid));
    if (remaining.length) collect(await imap.fetchAll(remaining, {envelope: true}, {uid: true}));
  }
  return matches.size;
}

export async function inspectAccount(account: TestAccount, other: TestAccount, password: string|undefined, runId:string,signal?:AbortSignal) {
  let inbox:number|null=null,sent:number|null=null,sentPath:string|null=null,inboxAt:string|undefined;
  if (password && !signal?.aborted) {
    const {imap,smtp}=await mailClients(account.provider,account.address,password);
    const stop=()=>imap.close();
    signal?.addEventListener('abort',stop,{once:true});
    try {
      signal?.throwIfAborted();
      await imap.connect();
      inbox=await countMatches(imap,'INBOX',runId,other).catch(()=>null);
      inboxAt=new Date().toISOString();
      sentPath=await sentFolderPath(imap);
      if (sentPath) {
        sent=await countMatches(imap,sentPath,runId,account);
      }
    } catch { /* A failure in Sent must preserve the INBOX observation. */ }
    finally {signal?.removeEventListener('abort',stop);stop();smtp.close();}
  }
  const sentAt=new Date().toISOString();
  return {inbox,sent,sentPath,inboxAt:inboxAt??sentAt,sentAt};
}

export async function inspectOwnedRun(user:number,runId:string,signal:AbortSignal):Promise<Inspection|null> {
  const [accounts]=await db.execute<(TestAccount & {username:string;run_id:string})[]>(`SELECT a.*,r.run_id,
    COALESCE(u.username,u.email) username,s.credential_source,s.credential,s.state
    FROM mail_tests r JOIN user u ON u.id=r.owner_id JOIN mail_accounts a ON a.user_id=r.owner_id
    AND ((a.id=r.qq_id AND a.provider='qq') OR (a.id=r.netease_id AND a.provider='163'))
    LEFT JOIN inbox_sync s ON s.account_id=a.id WHERE r.owner_id=? AND r.run_id=?`,[user,runId]);
  const qq=accounts.find(a=>a.provider==='qq'),netease=accounts.find(a=>a.provider==='163');
  if (!qq || !netease) return null;
  const storedId=qq.run_id;
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(24000)]);
  async function check(account:TestAccount & {username:string},other:TestAccount):Promise<FolderCheck[]> {
    let password:string|undefined;
    try {password=connectionCredential(account.username,account);} catch { /* Invalidated credential. */ }
    const result=await inspectAccount(account,other,password,storedId,deadline);
    return [
      {address:account.address,folder:'收件箱',path:'INBOX',checkedAt:result.inboxAt,count:result.inbox},
      {address:account.address,folder:'已发送',path:result.sentPath,checkedAt:result.sentAt,count:result.sent}
    ];
  }
  const folders=await Promise.all([check(qq,netease),check(netease,qq)]);
  return {runId:storedId,folders:folders.flat()};
}

export function inspectionSummary(report:Inspection) {
  return report.folders.map(({address,folder,path,count,checkedAt})=>{
    const status=count===null?'未能核实':count===0?'暂未查到副本':'查到 '+count+' 封副本';
    return address+' 的'+folder+(path?'（'+path+'）':'')+'：'+status+'（'+checkedAt+'）。';
  }).join('\n');
}
export function inspectionDraft(report:Inspection) {
  return '您好，\n\n关于双向收发测试 '+report.runId+'，本次复查结果如下：\n'+inspectionSummary(report);
}
