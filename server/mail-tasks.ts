import type { FastifyInstance } from 'fastify';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { db } from './storage.js';
import { transaction } from './inbox-store.js';
import { ModelError } from './mail-ai.js';

export const taskInstructions='用户正在提取原信要求收件人处理的事项。仅输出 JSON 数组，每个元素包含 title（一个独立、简短的具体行动）和 dueDate（原信明确给出的截止日，格式 YYYY-MM-DD，否则为 null）和 dateQuote（含该事项截止日期的原文短句，无日期时为空）。相对日期以收信时间为基准，不明确时留空。没有待办时返回 []。';
interface Candidate {title:string;dueDate:string|null}
export function parseCandidates(answer:string,source:string):Candidate[] {
  try {
    const data=JSON.parse(answer.replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi,''));
    if (!Array.isArray(data) || data.length>100) throw new Error();
    return data.map(item=>{
      if (typeof item?.title!=='string' || !item.title.trim() || item.title.length>500) throw new Error();
      const date=item.dueDate;
      const valid=typeof item.dateQuote==='string' && item.dateQuote.trim().length>0 && source.includes(item.dateQuote.trim())
        && typeof date==='string' && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(date)
        && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0,10)===date;
      return {title:item.title.trim(),dueDate:valid?date:null};
    });
  } catch {throw new ModelError('待办提取结果不完整，请重新提取。');}
}

export async function migrateTasks() {
  await db.query(`CREATE TABLE IF NOT EXISTS mail_tasks (
    id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT, turn_id BIGINT UNSIGNED NOT NULL,
    position SMALLINT UNSIGNED NOT NULL, title VARCHAR(500) NOT NULL, due_date DATE,
    saved_at DATETIME(3), completed BOOLEAN NOT NULL DEFAULT FALSE,
    UNIQUE(turn_id,position), FOREIGN KEY(turn_id) REFERENCES mail_chat_turns(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
}

export async function insertCandidates(conn:PoolConnection,turn:string,items:Candidate[]) {
  if (items.length) await conn.query('INSERT INTO mail_tasks(turn_id,position,title,due_date) VALUES ?',
    [items.map((item,index)=>[turn,index,item.title,item.dueDate])]);
}

const taskFields="CAST(t.id AS CHAR) id, t.title, DATE_FORMAT(t.due_date,'%Y-%m-%d') dueDate";
export async function turnCandidates(conn:PoolConnection,turnIds:string[]) {
  if (!turnIds.length) return [];
  const [rows]=await conn.query<RowDataPacket[]>(`SELECT ${taskFields},CAST(t.turn_id AS CHAR) turnId,t.saved_at IS NOT NULL AS saved
    FROM mail_tasks t WHERE t.turn_id IN (?) ORDER BY t.position`,[turnIds]);
  return rows;
}

const id={type:'string',pattern:'^[1-9][0-9]{0,19}$'};
const date={anyOf:[{type:'string',format:'date',pattern:'^[1-9][0-9]{3}-'},{type:'null'}]};
const joins=' FROM mail_tasks t JOIN mail_chat_turns c ON c.id=t.turn_id JOIN inbox_messages m ON m.id=c.message_id JOIN mail_accounts a ON a.id=m.account_id';
const owned='a.user_id=? AND c.user_id=a.user_id';
export async function taskRoutes(api:FastifyInstance) {
  api.post<{Params:{turn:string};Body:{ids:string[]}}>('/chat/:turn/tasks',{schema:{
    params:{type:'object',properties:{turn:id}},body:{type:'object',required:['ids'],properties:{
      ids:{type:'array',items:id,uniqueItems:true,minItems:1,maxItems:100}}}
  }},async(req,reply)=>{
    const {ids}=req.body;
    const saved=await transaction(async conn=>{
      const [rows]=await conn.query<RowDataPacket[]>('SELECT t.id'+joins+' WHERE '+owned+' AND c.id=? AND t.id IN (?) FOR UPDATE OF t',[req.owner!.id,req.params.turn,ids]);
      if (rows.length!==ids.length) return false;
      await conn.query('UPDATE mail_tasks SET saved_at=COALESCE(saved_at,UTC_TIMESTAMP(3)) WHERE id IN (?)',[ids]);
      return true;
    });
    return saved?{saved}:reply.code(404).send({error:'未找到所选事项'});
  });
  api.get<{Querystring:{accountId?:number}}>('/tasks',{schema:{querystring:{type:'object',properties:{accountId:{type:'integer',minimum:1}}}}},async req=>{
    const args=[req.owner!.id];
    if (req.query.accountId) args.push(req.query.accountId);
    const [items]=await db.execute<RowDataPacket[]>(`SELECT ${taskFields},t.completed,CAST(m.id AS CHAR) messageId,m.subject,a.id accountId,m.unread`+
      joins+' WHERE '+owned+' AND t.saved_at IS NOT NULL'+(req.query.accountId?' AND a.id=?':'')+
      ' ORDER BY t.completed,t.saved_at DESC,t.id',args);
    return {items};
  });
  api.patch<{Params:{id:string};Body:{dueDate?:string|null;completed?:boolean}}>('/tasks/:id',{schema:{
    params:{type:'object',properties:{id}},body:{type:'object',minProperties:1,additionalProperties:false,properties:{dueDate:date,completed:{type:'boolean'}}}
  }},async(req,reply)=>{
    const changes:string[]=[],args:(string|boolean|number|null)[]=[];
    if ('dueDate' in req.body) {changes.push('t.due_date=?');args.push(req.body.dueDate??null);}
    if (req.body.completed!==undefined) {changes.push('t.completed=?');args.push(req.body.completed);}
    if (!changes.length) return reply.code(400).send({error:'请选择要更新的待办字段'});
    const found=await transaction(async conn=>{
      const [rows]=await conn.execute<RowDataPacket[]>('SELECT t.id'+joins+' WHERE '+owned+' AND t.saved_at IS NOT NULL AND t.id=? FOR UPDATE OF t',[req.owner!.id,req.params.id]);
      if (!rows.length) return false;
      await conn.execute('UPDATE mail_tasks t SET '+changes.join(',')+' WHERE t.id=?',[...args,req.params.id]);
      return true;
    });
    return found?{updated:true}:reply.code(404).send({error:'待办不存在'});
  });
}
