import { Queue, Worker } from 'bullmq';
import type { RowDataPacket } from 'mysql2/promise';
import { db } from './storage.js';
import { summarizeOne, type SummaryKey } from './mail-summary.js';

export async function startSummaryQueue(signal:AbortSignal) {
  const name='maildesk-summaries';
  const connection={host:process.env.REDIS_HOST??'127.0.0.1',port:Number(process.env.REDIS_PORT??6379)};
  const queue=new Queue<SummaryKey>(name,{connection});
  await queue.setGlobalConcurrency(2);
  const worker=new Worker<SummaryKey>(name,job=>summarizeOne(job.data,signal),{connection,concurrency:2});
  worker.on('error',()=>console.error('摘要队列暂时不可用'));
  queue.on('error',()=>console.error('摘要任务投递中断'));
  // Due rows are the durable outbox, including expired leases from a stopped worker.
  async function dispatch() {
    const [jobs]=await db.query<(SummaryKey & RowDataPacket)[]>(`SELECT user_id,account_id,
      CAST(message_id AS CHAR) AS message_id,version,round FROM mail_summaries
      WHERE due<=UTC_TIMESTAMP(3) ORDER BY due LIMIT 64`);
    if (jobs.length) await queue.addBulk(jobs.map(job=>({
      name:'summarize',data:job,opts:{jobId:[job.user_id,job.account_id,job.message_id,job.version,job.round].join('-'),
        removeOnComplete:true,removeOnFail:true}
    })));
    return false;
  }
  return {dispatch,close:async()=>{await worker.close();await queue.close();}};
}
