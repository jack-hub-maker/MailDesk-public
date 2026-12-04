import type { FastifyInstance } from 'fastify';
import type { RowDataPacket } from 'mysql2/promise';
import { db } from './storage.js';
import { readMailSource, transaction, visibleMail } from './inbox-store.js';
import { summaryForMail } from './mail-summary.js';

export async function migrateBatches() {
  await db.query(`CREATE TABLE IF NOT EXISTS summary_batches (
    user_id INT UNSIGNED NOT NULL, id CHAR(36) CHARACTER SET ascii NOT NULL, selection JSON NOT NULL,
    created DATETIME(3) NOT NULL, PRIMARY KEY(user_id,id), INDEX(user_id,created),
    FOREIGN KEY(user_id) REFERENCES user(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS summary_batch_items (
    user_id INT UNSIGNED NOT NULL, batch_id CHAR(36) CHARACTER SET ascii NOT NULL,
    message_id BIGINT UNSIGNED NOT NULL, account_id INT UNSIGNED NOT NULL,
    version CHAR(64) CHARACTER SET ascii NOT NULL, round INT UNSIGNED NOT NULL, error VARCHAR(200),
    PRIMARY KEY(user_id,batch_id,message_id),
    FOREIGN KEY(user_id,batch_id) REFERENCES summary_batches(user_id,id) ON DELETE CASCADE,
    FOREIGN KEY(message_id) REFERENCES inbox_messages(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
}
const uuid={type:'string',format:'uuid'};
const messageId={type:'string',pattern:'^[1-9][0-9]{0,19}$'};
const jobJoin=` LEFT JOIN mail_summaries s ON s.user_id=i.user_id AND s.account_id=i.account_id
  AND s.message_id=i.message_id AND s.version=i.version AND s.round=i.round`;
const missing={error:'批次或邮件不存在'};
function problem(statusCode:number,message:string) {return Object.assign(new Error(message),{statusCode});}

export async function batchRoutes(api:FastifyInstance) {
  api.get('/summary-batches',async req=>{
    const [batches]=await db.execute<RowDataPacket[]>(`SELECT id,created,JSON_LENGTH(selection) AS total FROM summary_batches
      WHERE user_id=? ORDER BY created DESC,id DESC LIMIT 50`,[req.owner!.id]);
    return {batches};
  });
  api.post<{Body:{requestId:string;messageIds:string[]}}>('/summary-batches',{
    schema:{body:{type:'object',required:['requestId','messageIds'],additionalProperties:false,properties:{
      requestId:uuid,messageIds:{type:'array',minItems:1,maxItems:100,uniqueItems:true,items:messageId}
    }}}
  },async(req,reply)=>{
    const user=req.owner!.id,{requestId:id,messageIds}=req.body;
    const ids=[...messageIds].sort((a,b)=>a.length-b.length || a.localeCompare(b));
    await transaction(async conn=>{
      const placeholders=ids.map(()=>'?').join(',');
      const [owned]=await conn.execute<RowDataPacket[]>('SELECT m.id'+visibleMail+
        ' AND m.id IN ('+placeholders+') ORDER BY m.id FOR UPDATE OF m',[user,...ids]);
      if (owned.length!==ids.length) throw problem(404,missing.error);
      await conn.execute(`INSERT INTO summary_batches(user_id,id,selection,created) VALUES (?,?,?,UTC_TIMESTAMP(3))
        ON DUPLICATE KEY UPDATE id=summary_batches.id`,[user,id,JSON.stringify(ids)]);
      const [[batch]]=await conn.execute<RowDataPacket[]>('SELECT selection FROM summary_batches WHERE user_id=? AND id=? FOR UPDATE',[user,id]);
      if (JSON.stringify(batch.selection)!==JSON.stringify(ids)) throw problem(409,'该批次对应的选中邮件已变更。');
      const [existing]=await conn.execute<RowDataPacket[]>('SELECT 1 FROM summary_batch_items WHERE user_id=? AND batch_id=? LIMIT 1 FOR UPDATE',[user,id]);
      if (existing.length) return;
      for (const message of ids) {
        const mail=await readMailSource(conn,user,message,true);
        if (!mail) throw problem(404,missing.error);
        const job=await summaryForMail(conn,user,message,mail,'batch');
        await conn.execute(`INSERT INTO summary_batch_items(user_id,batch_id,message_id,account_id,version,round,error)
          VALUES (?,?,?,?,?,?,?)`,[user,id,message,mail.account_id,job.version,job.round,job.round?null:job.disabled]);
      }
    },'READ COMMITTED');
    return reply.code(202).send({id});
  });
  api.get<{Params:{id:string}}>('/summary-batches/:id',{schema:{params:{type:'object',properties:{id:uuid}}}},async(req,reply)=>{
    const args=[req.owner!.id,req.params.id];
    const [batch]=await db.execute<RowDataPacket[]>('SELECT id FROM summary_batches WHERE user_id=? AND id=?',args);
    if (!batch.length) return reply.code(404).send(missing);
    const [items]=await db.execute<RowDataPacket[]>(`SELECT CAST(i.message_id AS CHAR) AS id,m.subject,m.account_id AS accountId,m.unread,
      m.received_at AS receivedAt,m.headers_json->'$.from' AS sender,
      COALESCE(s.state,'failed') AS state,COALESCE(s.error,i.error) AS error,s.summary AS text
      FROM summary_batch_items i JOIN inbox_messages m ON m.id=i.message_id`+jobJoin+
      ' WHERE i.user_id=? AND i.batch_id=? ORDER BY m.received_at DESC,i.message_id DESC',args);
    return {id:req.params.id,items:items.map(item=>({...item,unread:Boolean(item.unread)}))};
  });
  api.post<{Params:{id:string;message:string}}>('/summary-batches/:id/items/:message/retry',{
    schema:{params:{type:'object',properties:{id:uuid,message:messageId}}}
  },async(req,reply)=>{
    const user=req.owner!.id,{id,message}=req.params;
    const ok=await transaction(async conn=>{
      const mail=await readMailSource(conn,user,message,true);
      if (!mail) return false;
      const args=[user,id,message];
      const [[item]]=await conn.execute<RowDataPacket[]>(`SELECT COALESCE(s.state,'failed') AS state
        FROM summary_batch_items i`+jobJoin+' WHERE i.user_id=? AND i.batch_id=? AND i.message_id=? FOR UPDATE OF i',args);
      if (!item) return false;
      if (item.state==='failed') {
        const job=await summaryForMail(conn,user,message,mail,'retry');
        await conn.execute('UPDATE summary_batch_items SET version=?,round=?,error=? WHERE user_id=? AND batch_id=? AND message_id=?',
          [job.version,job.round,job.round?null:job.disabled,...args]);
      }
      return true;
    },'READ COMMITTED');
    return ok?{id}:reply.code(404).send(missing);
  });
}
