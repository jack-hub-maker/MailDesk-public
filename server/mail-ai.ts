import { createHash, randomUUID } from 'node:crypto';
import { redis } from './storage.js';
export interface ChatMessage { role:'system'|'user'|'assistant'; content:string }
export const mailModel = process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-flash';

export class ModelError extends Error {
  constructor(message:string, readonly retryable=false) { super(message); }
}
export class QuotaWait extends ModelError {
  constructor(readonly waitMs:number) {super('模型请求额度已用完，请稍后再试。',true);}
}

const limit=Number(process.env.DEEPSEEK_REQUESTS_PER_MINUTE??60);
const reserve=Number(process.env.DEEPSEEK_INTERACTIVE_RESERVE||Math.min(5,limit-1));
if (!Number.isSafeInteger(limit) || limit<1 || !Number.isSafeInteger(reserve) || reserve<0 || reserve>=limit)
  throw new Error('DeepSeek 每分钟额度必须为正整数，交互预留应介于 0 与总额度减一之间。');

// Redis time and an atomic sliding window coordinate every caller using this API key.
const takeQuota=`
local t=redis.call('TIME')
local now=t[1]*1000+math.floor(t[2]/1000)
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now-60000)
local count=redis.call('ZCARD',KEYS[1])
local cap=tonumber(ARGV[1])
if count>=cap then
  local expiry=redis.call('ZRANGE',KEYS[1],count-cap,count-cap,'WITHSCORES')
  return tonumber(expiry[2])+60001-now
end
redis.call('ZADD',KEYS[1],now,ARGV[2])
redis.call('PEXPIRE',KEYS[1],60001)
return 0`;

export async function completeMail(messages: ChatMessage[], maxTokens:number, signal:AbortSignal, lane:'interactive'|'summary'='interactive') {
  const key=process.env.DEEPSEEK_API_KEY?.trim();
  if (!key) throw new ModelError('请配置 DeepSeek API Key。');
  const bucket='maildesk:quota:'+createHash('sha256').update(key).digest('hex');
  const wait=Number(await redis.eval(takeQuota,1,bucket,lane==='summary'?limit-reserve:limit,randomUUID()));
  if (wait>0) throw new QuotaWait(wait);
  const response=await fetch('https://api.deepseek.com/chat/completions',{
    method:'POST', redirect:'error', signal:AbortSignal.any([signal,AbortSignal.timeout(60_000)]),
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
    body:JSON.stringify({model:mailModel,thinking:{type:'disabled'},stream:false,max_tokens:maxTokens,messages})
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status===429) throw new ModelError('DeepSeek 请求受限，请稍后重试。',true);
    if (response.status>=500) throw new ModelError('DeepSeek 暂时不可用，请稍后重试。',true);
    if (response.status===401 || response.status===403) throw new ModelError('DeepSeek 拒绝访问，请检查服务端密钥。');
    if (response.status===402) throw new ModelError('DeepSeek 账户余额不足。');
    throw new ModelError('DeepSeek 未接受请求，请检查模型配置。');
  }
  const choice=(await response.json()).choices?.[0];
  const text=choice?.message?.content;
  if (choice?.finish_reason!=='stop' || typeof text!=='string' || !text.trim() || Buffer.byteLength(text)>60_000)
    throw new ModelError('DeepSeek 未返回完整内容，请重试。');
  return text.trim();
}
