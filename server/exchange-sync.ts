import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { completeAutoBaseline, queueAutoReply } from './auto-replies.js';
import { exchangeClient } from './exchange.js';
import type { ExchangeSettings } from './mail-providers.js';
import { sentRequestId } from './sent-folder.js';

type Commit = <T>(work:(conn:PoolConnection)=>Promise<T>)=>Promise<T>;
type Folder = 'INBOX'|'SENT';

export async function syncExchange(id:number,password:string,commit:Commit,signal:AbortSignal) {
  const account=await commit(async conn=>{
    const [[row]]=await conn.execute<(RowDataPacket & ExchangeSettings)[]>(`SELECT e.*,a.address FROM ews_accounts e
      JOIN mail_accounts a ON a.id=e.account_id WHERE e.account_id=?`,[id]);
    return row;
  });
  const client=await exchangeClient(account,password);

  async function syncFolder(folder:Folder) {
    const progress=await commit(async conn=>{
      await conn.execute(`INSERT INTO inbox_folders(account_id,folder,generation,initial_since,history_done)
        VALUES (?,?,1,UTC_TIMESTAMP(3),1) ON DUPLICATE KEY UPDATE account_id=VALUES(account_id)`,[id,folder]);
      const [[row]]=await conn.execute<RowDataPacket[]>('SELECT * FROM inbox_folders WHERE account_id=? AND folder=?',[id,folder]);
      return row;
    });
    // Keep the existing INBOX token on upgrade. Older workers skipped mail over 30 days old.
    let state:string|null=folder==='INBOX'?account.sync_state:progress.ews_state;
    let generation=Number(progress.generation),baseline=Boolean(progress.initial_since);
    let needsHistory=!progress.history_done;
    async function saveToken(conn:PoolConnection,next:string|null) {
      if (folder==='INBOX') await conn.execute('UPDATE ews_accounts SET sync_state=? WHERE account_id=?',[next,id]);
      else await conn.execute('UPDATE inbox_folders SET ews_state=? WHERE account_id=? AND folder=?',[next,id,folder]);
    }
    async function apply(page:Awaited<ReturnType<typeof client.changes>>,history:boolean) {
      for (const item of page.items) {
        signal.throwIfAborted();
        if (item.kind==='Delete' || item.kind==='ReadFlagChange') {
          if (history) continue;
          const update=item.kind==='Delete'?'m.present=0':'m.unread=?';
          const args=item.kind==='Delete'?[]:[Number(item.unread)];
          await commit(conn=>conn.execute('UPDATE inbox_messages m JOIN ews_items e ON e.account_id=m.account_id AND e.uid=m.uid SET '+update+
            ' WHERE m.account_id=? AND m.folder=? AND m.generation=? AND e.remote_id=?',[...args,id,folder,generation,item.id]));
          continue;
        }
        if (item.kind!=='Create' && item.kind!=='Update') throw new Error('无法识别 Exchange 同步变更');
        if (history) {
          const exists=await commit(async conn=>{
            const [[row]]=await conn.execute<RowDataPacket[]>(`SELECT m.id FROM inbox_messages m JOIN ews_items e
              ON e.account_id=m.account_id AND e.uid=m.uid WHERE m.account_id=? AND m.folder=? AND m.generation=? AND e.remote_id=?`,
              [id,folder,generation,item.id]);
            return Boolean(row);
          });
          if (exists) continue;
        }
        const message=await client.read(item.id,signal,folder);
        if (!message) continue;
        await commit(async conn=>{
          await conn.execute('INSERT INTO ews_items(account_id,remote_id) VALUES (?,?) ON DUPLICATE KEY UPDATE uid=uid',[id,item.id]);
          await conn.execute(`INSERT INTO inbox_messages(account_id,folder,generation,uid,received_at,unread,headers_json,subject,preview,body_text,sent_request_id)
            SELECT account_id,?,?,uid,?,?,?,?,?,?,? FROM ews_items WHERE account_id=? AND remote_id=?
            ON DUPLICATE KEY UPDATE present=1,unread=VALUES(unread),headers_json=VALUES(headers_json),subject=VALUES(subject),
            preview=VALUES(preview),body_text=VALUES(body_text),received_at=VALUES(received_at),sent_request_id=VALUES(sent_request_id)`,
            [folder,generation,message.received,message.unread,JSON.stringify(message.headers),message.subject,message.preview,message.body,
              folder==='SENT'?sentRequestId(message.headers.messageId,account.address):null,id,item.id]);
          if (folder==='INBOX' && !baseline && !history && item.kind==='Create') {
            const [[row]]=await conn.execute<RowDataPacket[]>('SELECT CAST(uid AS CHAR) uid FROM ews_items WHERE account_id=? AND remote_id=?',[id,item.id]);
            await queueAutoReply(conn,id,generation,row.uid);
          }
        });
      }
    }
    for (;;) {
      signal.throwIfAborted();
      let page;
      try {page=await client.changes(state,signal,folder);}
      catch (err) {
        if (!state || (err as {ewsCode?:string}).ewsCode!=='ErrorInvalidSyncStateData') throw err;
        state=null;generation++;baseline=true;needsHistory=false;
        await commit(async conn=>{
          await saveToken(conn,null);
          await conn.execute(`UPDATE inbox_folders SET generation=?,initial_since=UTC_TIMESTAMP(3),history_done=1,history_state=NULL
            WHERE account_id=? AND folder=?`,[generation,id,folder]);
        });
        continue;
      }
      await apply(page,false);
      await commit(async conn=>{
        await saveToken(conn,page.next);
        if (page.last) {
          if (baseline && folder==='INBOX') await completeAutoBaseline(conn,id);
          await conn.execute('UPDATE inbox_folders SET visible_generation=generation,initial_since=NULL WHERE account_id=? AND folder=?',[id,folder]);
        } else if (baseline) {
          await conn.execute('UPDATE inbox_folders SET visible_generation=COALESCE(visible_generation,generation) WHERE account_id=? AND folder=?',[id,folder]);
        }
      });
      if (page.last) break;
      if (baseline) return {covered:false,more:true};
      state=page.next;
    }
    if (!needsHistory) return {covered:true,more:false};
    let page;
    try {page=await client.changes(progress.history_state,signal,folder);}
    catch (err) {
      if (!progress.history_state || (err as {ewsCode?:string}).ewsCode!=='ErrorInvalidSyncStateData') throw err;
      await commit(conn=>conn.execute('UPDATE inbox_folders SET history_state=NULL WHERE account_id=? AND folder=?',[id,folder]));
      return {covered:true,more:true};
    }
    await apply(page,true);
    await commit(conn=>conn.execute('UPDATE inbox_folders SET history_state=?,history_done=? WHERE account_id=? AND folder=?',
      [page.last?null:page.next,page.last,id,folder]));
    return {covered:true,more:!page.last};
  }
  const inbox=await syncFolder('INBOX');
  const sent=await syncFolder('SENT');
  return {more:inbox.more || sent.more,inboxCovered:inbox.covered};
}
