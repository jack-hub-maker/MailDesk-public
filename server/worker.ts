import { runAutoReply } from './auto-replies.js';
import { closeStorage, heartbeatKey, pingDatabase, redis } from './storage.js';
import { answerMailChat } from './mail-chat.js';
import { startScheduledQueue } from './scheduled-queue.js';
import { startSummaryQueue } from './summary-queue.js';
import { syncOne } from './inbox-sync.js';
import { setTimeout } from 'node:timers/promises';

if (process.argv.includes('--check')) {
  try {
    process.exitCode = (await redis.exists(heartbeatKey)) ? 0 : 1;
  } finally {
    await closeStorage();
  }
} else {
  const stop = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => stop.abort());
  }
  async function poll(work: typeof syncOne, failure: string) {
    while (!stop.signal.aborted) {
      try { if (await work(stop.signal)) continue; }
      catch { console.error(failure); }
      await setTimeout(2000, undefined, {signal:stop.signal}).catch(() => {});
    }
  }
  const dispatchers = Array.from({length:2}, () => poll(syncOne,'领取邮箱同步任务失败'));
  dispatchers.push(poll(()=>runAutoReply(),'自动回复处理失败'));
  const scheduled=startScheduledQueue();
  dispatchers.push(poll(scheduled.dispatch,'定时回复补排失败'));
  let summaries:Awaited<ReturnType<typeof startSummaryQueue>>|undefined;
  if (process.env.DEEPSEEK_API_KEY?.trim()) {
    dispatchers.push(poll(answerMailChat,'领取邮件对话任务失败'));
    summaries=await startSummaryQueue(stop.signal);
    dispatchers.push(poll(summaries.dispatch,'摘要队列补排失败'));
  }
  console.log('后台收信进程已启动。');
  try {
    while (!stop.signal.aborted) {
      try {
        await pingDatabase();
        await redis.set(heartbeatKey, new Date().toISOString(), 'EX', 35);
      } catch {
        console.error('后台进程无法更新心跳，将在下一轮重试');
      }
      await setTimeout(10_000, undefined, { signal: stop.signal }).catch(() => {});
    }
  } finally {
    stop.abort();
    await Promise.allSettled(dispatchers);
    await scheduled.close();
    await summaries?.close();
    await closeStorage();
  }
}
