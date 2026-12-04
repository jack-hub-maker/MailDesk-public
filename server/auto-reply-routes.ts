import type { FastifyInstance } from 'fastify';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { transaction } from './inbox-store.js';
import { candidate, evaluate } from './auto-replies.js';
import { ReplyProblem } from './mail-reply.js';

type Params={id:number};
type Audience='important'|'all';
type RuleInput={enabled:boolean;version:number;audience:Audience;text:string;starts:string|null;ends:string|null};
const params={type:'object',properties:{id:{type:'integer',minimum:1}}};
const audience={enum:['important','all']};
const instant={anyOf:[{type:'string',format:'date-time'},{type:'null'}]};
async function owned(conn:PoolConnection,user:number,id:number,lock=false) {
  const [[account]]=await conn.execute<RowDataPacket[]>('SELECT id FROM mail_accounts WHERE user_id=? AND id=?'+(lock?' FOR UPDATE':''),[user,id]);
  if (!account) throw new ReplyProblem(404,'未找到邮箱');
}

const history=`SELECT CAST(e.message_id AS CHAR) messageId,m.subject,e.version,e.target,e.updated,r.body AS text,(m.present=1 AND m.generation=f.visible_generation) originalAvailable,
  CASE WHEN r.state='sending' AND r.started<UTC_TIMESTAMP(3)-INTERVAL 3 MINUTE THEN 'unknown'
    ELSE COALESCE(r.state,e.state) END state,COALESCE(r.detail,e.detail) detail
  FROM auto_reply_events e JOIN inbox_messages m ON m.id=e.message_id
  JOIN inbox_folders f ON f.account_id=m.account_id AND f.folder=m.folder
  LEFT JOIN mail_replies r ON r.message_id=e.message_id AND r.request_id=e.request_id
  WHERE e.account_id=? ORDER BY e.updated DESC,e.message_id DESC LIMIT 30`;

export async function autoReplyRoutes(api:FastifyInstance) {
  api.setErrorHandler((err,_req,res)=>{
    if (err instanceof ReplyProblem) return res.code(err.statusCode).send({error:err.message});
    throw err;
  });
  const path='/accounts/:id/auto-reply';
  api.get<{Params:Params}>(path,{schema:{params}},req=>transaction(async conn=>{
    const id=req.params.id;
    await owned(conn,req.owner!.id,id);
    const [[rule]]=await conn.execute<RowDataPacket[]>('SELECT enabled,version,audience,body AS text,starts,ends,notice FROM auto_reply_rules WHERE account_id=?',[id]);
    const [[folder]]=await conn.execute<RowDataPacket[]>("SELECT initial_since IS NULL AND visible_generation=generation ready FROM inbox_folders WHERE account_id=? AND folder='INBOX'",[id]);
    const [events]=await conn.execute<RowDataPacket[]>(history,[id]);
    return {rule:rule?{...rule,enabled:Boolean(rule.enabled)}:{enabled:false,version:0,audience:'important',text:'',starts:null,ends:null,notice:''},
      baselineReady:Boolean(folder?.ready),events};
  }));
  api.post<{Params:Params;Body:RuleInput}>(path,{schema:{params,body:{type:'object',additionalProperties:false,
    required:['enabled','version','audience','text','starts','ends'],properties:{enabled:{type:'boolean'},version:{type:'integer',minimum:0},
      audience,text:{type:'string',maxLength:4000},starts:instant,ends:instant}}}},req=>transaction(async conn=>{
    const id=req.params.id,b=req.body;
    await owned(conn,req.owner!.id,id,true);
    const [[old]]=await conn.execute<RowDataPacket[]>('SELECT version FROM auto_reply_rules WHERE account_id=? FOR UPDATE',[id]);
    if ((old?.version??0)!==b.version) throw new ReplyProblem(409,'规则已在其他窗口更新，请重新打开后核对。');
    if (!b.enabled && old) {
      await conn.execute("UPDATE auto_reply_rules SET enabled=0,version=version+1,notice='' WHERE account_id=?",[id]);
    } else {
      if (!b.enabled || !b.text.trim()) throw new ReplyProblem(422,'请填写回复正文。');
      const [[sync]]=await conn.execute<RowDataPacket[]>('SELECT state,UTC_TIMESTAMP(3) clock FROM inbox_sync WHERE account_id=?',[id]);
      if (!sync || sync.state==='reauth_required') throw new ReplyProblem(409,'请先授权并开启该邮箱的收信。');
      const start=new Date(Math.max(+sync.clock,b.starts?Date.parse(b.starts):0));
      const end=b.ends?new Date(b.ends):null;
      if (end && end<=start) throw new ReplyProblem(422,'结束时间须晚于生效时间。');
      await conn.execute(`INSERT INTO auto_reply_rules(account_id,version,enabled,audience,body,starts,ends) VALUES (?,1,1,?,?,?,?)
        ON DUPLICATE KEY UPDATE version=version+1,enabled=1,audience=VALUES(audience),body=VALUES(body),starts=VALUES(starts),ends=VALUES(ends),notice=''`,
        [id,b.audience,b.text,start,end]);
    }
    await conn.execute("UPDATE auto_reply_events SET state='skipped',detail=?,updated=UTC_TIMESTAMP(3) WHERE account_id=? AND state='pending'",
      [b.enabled?'规则已修改':'规则已停用',id]);
    return {version:b.version+1};
  }));
  api.post<{Params:Params;Body:{messageId:string;audience:Audience}}>(path+'/preview',{schema:{params,body:{type:'object',additionalProperties:false,
    required:['messageId','audience'],properties:{messageId:{type:'string',pattern:'^[1-9][0-9]{0,19}$'},audience}}}},req=>transaction(async conn=>{
    const mail=await candidate(conn,req.owner!.id,req.params.id,req.body.messageId);
    if (!mail) throw new ReplyProblem(404,'未找到该邮箱中的原信');
    return {target:mail.headers.auto?.target??null,reason:await evaluate(conn,mail,req.body.audience)};
  }));
}
