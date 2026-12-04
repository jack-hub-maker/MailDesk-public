// Build first. Set the storage environment to an isolated, migrated MySQL/Redis
// instance. Only the randomly named user created by this test is removed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';

test('定时回复的改期、提交竞争和回执',async t=>{
  assert.match(process.env.MYSQL_DATABASE??'', /(?:^|_)(?:qa|test)$/i,'使用以 _qa 或 _test 结尾的独立测试库');
  const {db,closeStorage}=await import('../dist/server/storage.js');
  const {seal}=await import('../dist/server/inbox-store.js');
  const {scheduledRoutes}=await import('../dist/server/scheduled-replies.js');
  const {runScheduled,submissionWindow}=await import('../dist/server/scheduled-queue.js');
  const {replyRoutes}=await import('../dist/server/mail-reply.js');
  const name='schedule-'+randomUUID();
  const [user]=await db.execute('INSERT INTO user(username,password_hash) VALUES (?,?)',[name,'unused']);
  const sender=name+'@example.test';
  const app=Fastify();
  t.after(async()=>{
    try {await app.close();await db.execute('DELETE FROM user WHERE id=?',[user.insertId]);}
    finally {await closeStorage();}
  });
  app.addHook('preHandler',async req=>{req.owner={id:user.insertId,username:name};});
  await app.register(scheduledRoutes);
  await app.register(replyRoutes);
  const [account]=await db.execute("INSERT INTO mail_accounts(user_id,address,provider) VALUES (?,?,'qq')",[user.insertId,sender]);
  const accountId=account.insertId;
  await db.execute("INSERT INTO inbox_sync(account_id,credential_source,credential,state) VALUES (?,'encrypted',?,'idle')",
    [accountId,seal({id:accountId,address:sender,user_id:user.insertId,provider:'qq'},'fixture')]);
  await db.execute("INSERT INTO inbox_folders(account_id,folder,generation,visible_generation) VALUES (?,'INBOX',1,1)",[accountId]);
  let uid=0;
  const to=['client@example.test'];
  async function call(url,payload,status=200) {
    const result=await app.inject({method:payload?'POST':'GET',url,payload});
    assert.equal(result.statusCode,status,result.body);return result.json();
  }
  async function plan() {
    const [mail]=await db.execute(`INSERT INTO inbox_messages(account_id,folder,generation,uid,received_at,unread,headers_json,subject,preview,body_text)
      VALUES (?,'INBOX',1,?,UTC_TIMESTAMP(3),1,?,'subject','','')`,[accountId,++uid,JSON.stringify({from:{address:to[0]}})]);
    const messageId=String(mail.insertId),text='confirmed '+randomUUID();
    await db.execute('INSERT INTO mail_drafts(user_id,message_id,version,body,recipients) VALUES (?,?,1,?,?)',[user.insertId,messageId,text,to[0]]);
    const body={requestId:randomUUID(),text,to,previous:null,draftVersion:1,pauseOnReply:false,
      at:new Date(Date.now()+7200000).toISOString(),zone:'Asia/Shanghai'};
    const url='/messages/'+messageId+'/scheduled';
    await call(url,{...body,at:new Date(0).toISOString()},422);
    const original=await call(url,body);
    assert.deepEqual(await call(url,body),original);
    await call(url,{...body,text:'different'},409);
    return original;
  }
  const at=new Date(1000);
  assert.deepEqual([999,1000,901000,901001].map(ms=>submissionWindow(at,new Date(ms))),['early','due','due','missed']);
  const p=await plan();
  const endpoint='/scheduled/'+p.id;
  await call(endpoint,{action:'reschedule',version:p.version,zone:'Asia/Shanghai',at:new Date(0).toISOString()},422);
  const changed=await call(endpoint,{action:'now',version:p.version});
  let submissions=0,entered,release;
  const started=new Promise(resolve=>{entered=resolve;});
  const finish=new Promise(resolve=>{release=resolve;});
  async function deliver(mail,addresses,_password,body) {
    ++submissions;assert.equal(mail.address,sender);assert.deepEqual(addresses,to);assert.equal(body.text,p.text);
    entered();await finish;return {state:'sent',detail:'test accepted'};
  }
  await runScheduled(p,deliver);
  assert.equal(submissions,0);
  const first=runScheduled(changed,deliver);
  try {
    await started;
    await runScheduled(changed,deliver);
    await call(endpoint,{action:'cancel',version:changed.version},409);
    await call('/messages/'+p.messageId+'/reply',{previous:null,requestId:randomUUID(),text:p.text,to},409);
  } finally {release();await first;}
  assert.equal(submissions,1);
  assert.equal((await call(endpoint)).state,'sent');
  const q=await plan();
  const due=await call('/scheduled/'+q.id,{action:'now',version:q.version});
  let attempts=0;
  async function lost(){attempts++;return {state:'unknown',detail:'test response lost'};}
  await runScheduled(due,lost);await runScheduled(due,lost);
  const uncertain=await call('/scheduled/'+q.id);
  assert.equal(attempts,1);assert.equal(uncertain.state,'unknown');
  await call('/scheduled/'+q.id,{action:'now',version:uncertain.version},409);
  const restored=await call('/scheduled/'+q.id,{action:'cancel',checked:true,version:uncertain.version});
  assert.equal(restored.state,'cancelled');
});
