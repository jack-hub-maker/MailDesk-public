import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import { autoHeaders, routingReason } from '../dist/server/auto-reply-policy.js';

test('投递头解析和防循环',async()=>{
  const read=async headers=>autoHeaders((await simpleParser(headers.join('\r\n')+'\r\n\r\n正文')).headerLines);
  const path='Return-Path: <client@example.test>';
  const from={address:'client@example.test'},to=[{address:'team@example.test'}];
  const reason=async headers=>routingReason({from,to,auto:await read(headers)},to[0].address);
  assert.equal(await reason([path,'Auto-Submitted: no']),'');
  for (const line of ['Auto-Submitted: auto-replied','List-Id: <list.test>','X-Auto-Response-Suppress: OOF, AutoReply',
    'Precedence: bulk','Content-Type: multipart/report; report-type=delivery-status']) assert.match(await reason([path,line]),/自动通知/);
  for (const headers of [[],['Return-Path: <>'],['Return-Path: <user@-bad.test>'],[path,path]]) assert.match(await reason(headers),/可核实/);
  assert.match(routingReason({from,to:[],auto:await read([path])},to[0].address),/直接/);
});

test('163 从同次收件的验证结果识别信封发件人',async()=>{
  const target='sender@example.test',delivery={provider:'163',from:target};
  const trace='Received: from mail.example.test (unknown [192.0.2.1])\r\n\tby gzmx7 (Coremail) with SMTP id abc123.1S3; Tue, 1 Dec 2026 17:20:25 +0800';
  const marker='X-CM-TRANSID:abc123.1S3';
  const result='Authentication-Results: gzmx7; spf=pass smtp.mail=sender@example.test; dkim=pass header.i=@example.test';
  const read=async(list,ctx=delivery)=>autoHeaders((await simpleParser(list.join('\r\n')+'\r\n\r\n')).headerLines,ctx).target;
  const source='From: '+target;
  for (const auth of [result,result.replace('sender@','sen\r\n\tder@'),result.replace('dkim','dki\r\n\tm')]) {
    assert.equal(await read([trace,source,marker,auth]),target);
  }
  for(const variants of [[trace,source,result],[trace,source,marker,result,result],
    [trace,source,source,marker,result],[trace,source,marker,result,'Return-Path: <>'],
    [trace,source,marker,result.replace('smtp.mail=sender','smtp.mail=other')],
    [trace,source,marker,result.replace('dkim=pass','dkim=fail')],
    [trace,source,marker,result.replace('gzmx7','another')],[trace,source,marker+'x',result]]) {
    assert.equal(await read(variants),null);
  }
  assert.equal(await read([trace,source,marker,result],{provider:'custom',from:target}),null);
});

test('规则、试算、并发提交和恢复',async t=>{
  assert.match(process.env.MYSQL_DATABASE??'',/(?:^|_)(?:qa|test)$/);
  const {db,closeStorage}=await import('../dist/server/storage.js');
  const {transaction,seal}=await import('../dist/server/inbox-store.js');
  const {queueAutoReply,runAutoReply,pauseAutoReply}=await import('../dist/server/auto-replies.js');
  const {autoReplyRoutes}=await import('../dist/server/auto-reply-routes.js');
  const {folderRoutes}=await import('../dist/server/mail-folders.js');
  const {localHistory}=await import('../dist/server/mail-thread.js');
  const name='auto-'+randomUUID(), sender=name+'@example.test',client='client@example.test';
  const [owner]=await db.execute('INSERT INTO user(username,password_hash) VALUES (?,?)',[name,'unused']);
  const app=Fastify();
  t.after(async()=>{try {await app.close();await db.execute('DELETE FROM user WHERE id=?',[owner.insertId]);} finally {await closeStorage();}});
  const user=owner.insertId;
  app.addHook('preHandler',async req=>{req.owner={username:name,id:req.headers['x-other']?0:user};});
  const {mailLoginRoutes}=await import('../dist/server/mail-login.js');
  await app.register(mailLoginRoutes);
  await app.register(autoReplyRoutes);await app.register(folderRoutes);
  const [account]=await db.execute("INSERT INTO mail_accounts(user_id,address,provider) VALUES (?,?,'qq')",[user,sender]);
  const id=account.insertId,path='/accounts/'+id+'/auto-reply';
  await db.execute("INSERT INTO inbox_sync(account_id,credential_source,credential,state) VALUES (?,'encrypted',?,'idle')",
    [id,seal({id,address:sender,user_id:user,provider:'qq'},'fixture')]);
  await db.execute("INSERT INTO inbox_folders(account_id,folder,generation,visible_generation) VALUES (?,'INBOX',1,1)",[id]);
  async function call(url,payload,code=200,other=false) {
    const response=await app.inject({method:payload?'POST':'GET',url,payload,headers:other?{'x-other':'1'}:{}});
    assert.equal(response.statusCode,code,response.body);return response.json();
  }
  let uid=0;
  async function incoming(target=client,minutes=0) {
    return transaction(async conn=>{
      uid++;
      const headers={from:{address:target},to:[{address:sender}],replyTo:[{address:'other@example.test'}],
        messageId:'<'+uid+'@example.test>',auto:{target,suppressed:false}};
      const [row]=await conn.execute(`INSERT INTO inbox_messages(account_id,folder,generation,uid,received_at,unread,headers_json,subject,preview,body_text)
        VALUES (?,'INBOX',1,?,TIMESTAMPADD(MINUTE,?,UTC_TIMESTAMP(3)),1,?,'测试主题','','')`,[id,uid,-minutes,JSON.stringify(headers)]);
      await queueAutoReply(conn,id,1,uid);
      return String(row.insertId);
    });
  }
  const history=async message=>(await call(path)).events.find(event=>event.messageId===message);
  const old=await incoming();
  const settings={version:0,enabled:true,audience:'important',text:'已收到，我会跟进。',starts:null,ends:null};
  await call(path,settings);await call(path,settings,409);await call(path,undefined,404,true);
  assert.equal(await runAutoReply(),false);
  const preview=()=>call(path+'/preview',{audience:'important',messageId:old});
  assert.match((await preview()).reason,/联系人/);
  await db.execute('INSERT INTO important_contacts(user_id,address) VALUES (?,?)',[user,client]);
  assert.deepEqual(await preview(),{reason:'',target:client});
  await call(path+'/preview',{audience:'all',messageId:old},404,true);
  assert.equal((await call(path)).events.length,0);

  const first=await incoming(),second=await incoming();
  await transaction(conn=>queueAutoReply(conn,id,1,uid));
  const sent=[];
  const stream=nodemailer.createTransport({streamTransport:true,buffer:true});
  const mock=t.mock.method(nodemailer,'createTransport',()=>({
    async sendMail(opts) {sent.push({...await stream.sendMail(opts),opts});return {rejected:[]};},close(){}
  }));
  await Promise.all([runAutoReply(),runAutoReply()]);
  while(await runAutoReply()) {}
  mock.mock.restore();
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0].opts.envelope,{from:'',to:[client]});
  const mime=await simpleParser(sent[0].message);
  assert.equal(mime.headers.get('auto-submitted'),'auto-replied');
  assert.equal(mime.to.value[0].address,client);assert.equal(mime.from.value[0].address,sender);
  assert.equal(mime.inReplyTo,'<2@example.test>');assert.equal(mime.text.trim(),settings.text);
  assert.equal((await history(first)).state,'sent');assert.match((await history(second)).detail,/24 小时/);
  assert.ok((await call('/folders/sent')).items[0].automatic);
  assert.ok((await localHistory(user,id,first)).some(e=>e.automatic));

  const blocked=await incoming('draft@example.test');
  await db.execute("INSERT INTO mail_drafts(user_id,message_id,version,body) VALUES (?,?,1,'草稿')",[user,blocked]);
  const all={...settings,version:1,audience:'all'};
  await call(path,all);
  assert.match((await history(blocked)).detail,/修改/);
  assert.match((await call(path+'/preview',{audience:'all',messageId:blocked})).reason,/草稿/);
  const deliver=async()=>({state:'unknown',detail:'结果待核对',needsAuthorization:false});
  const unknown=await incoming('unknown@example.test');
  assert.equal(await runAutoReply(deliver),true);assert.equal(await runAutoReply(deliver),false);
  assert.equal((await history(unknown)).state,'unknown');
  const uncertainAgain=await incoming('unknown@example.test');
  await runAutoReply(deliver);assert.match((await history(uncertainAgain)).detail,/24 小时/);
  const refused=await incoming('reject@example.test');
  await runAutoReply(async()=>({state:'failed',detail:'明确拒绝'}));
  assert.equal((await history(refused)).state,'failed');
  const retry=await incoming('reject@example.test');await runAutoReply(deliver);
  assert.equal((await history(retry)).state,'unknown');

  const stale=await incoming();
  await db.execute('UPDATE inbox_messages SET received_at=UTC_TIMESTAMP(3)-INTERVAL 16 MINUTE WHERE id=?',[stale]);
  await runAutoReply(deliver);assert.match((await history(stale)).detail,/过期/);
  const disabled=await incoming('another@example.test');await call(path,{...all,version:2,enabled:false});
  assert.match((await history(disabled)).detail,/停用/);
  await incoming();assert.equal(await runAutoReply(deliver),false);
  await call(path,{...all,version:3,starts:new Date(Date.now()+3600000).toISOString()});
  await incoming();assert.equal(await runAutoReply(deliver),false);
  await transaction(conn=>pauseAutoReply(conn,id));
  const paused=(await call(path)).rule;
  assert.equal(paused.enabled,false);assert.match(paused.notice,/重新授权/);

  await t.test('人工处理优先、邮箱总量和限频到期',async()=>{
    await call(path,{...all,version:paused.version});
    const draftId=await incoming('drafted@example.test');
    await db.execute("INSERT INTO mail_drafts(user_id,message_id,version,body) VALUES (?,?,1,'人工回复')",[user,draftId]);
    await runAutoReply(deliver);
    assert.match((await history(draftId)).detail,/草稿/);
    const planned=await incoming('scheduled@example.test');
    await db.execute(`INSERT INTO scheduled_replies(id,fingerprint,user_id,account_id,message_id,sender,recipients,body,draft_version,
      scheduled_at,zone,pause_on_reply,watch_since,dispatch_at,submission)
      VALUES (?,?,?, ?,?,?,JSON_ARRAY(?),'稍后回复',1,UTC_TIMESTAMP(3)+INTERVAL 1 DAY,'UTC',0,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),?)`,
      [randomUUID(),'f'.repeat(64),user,id,planned,sender,'scheduled@example.test',randomUUID()]);
    await runAutoReply(deliver);assert.match((await history(planned)).detail,/定时/);
    await db.execute('UPDATE auto_reply_events SET reserved=UTC_TIMESTAMP(3)-INTERVAL 24 HOUR WHERE account_id=? AND reserved IS NOT NULL',[id]);
    for (let i=0;i<100;i++) {
      await incoming('client'+i+'@example.test');
      await runAutoReply(async()=>({state:'sent',detail:'已接受'}));
    }
    const limited=await incoming('new@example.test');await runAutoReply(deliver);
    assert.match((await history(limited)).detail,/100 封/);
    await db.execute('UPDATE auto_reply_events SET reserved=UTC_TIMESTAMP(3)-INTERVAL 24 HOUR WHERE account_id=? AND target=?',[id,'client0@example.test']);
    const allowed=await incoming('client0@example.test');await runAutoReply(deliver);
    assert.equal((await history(allowed)).state,'unknown');
  });

  await t.test('IMAP 首次导入、增量同步、状态刷新与重建',async sub=>{
    const {ImapFlow}=await import('imapflow');
    const {Readable}=await import('node:stream');
    const {syncOne}=await import('../dist/server/inbox-sync.js');
    const inbox='imap@example.test';
    const [created]=await db.execute("INSERT INTO mail_accounts(user_id,address,provider) VALUES (?,?,'qq')",[user,inbox]);
    const accountId=created.insertId;
    await db.execute("INSERT INTO inbox_sync(account_id,credential_source,credential,state) VALUES (?,'encrypted',?,'idle')",
      [accountId,seal({id:accountId,address:inbox,user_id:user,provider:'qq'},'fixture')]);
    const url='/accounts/'+accountId+'/auto-reply';
    await call(url,{...settings,audience:'all'});
    let count=1,generation=1,received,folder;
    const copied=randomUUID(),sentUids=new Set(Array.from({length:52},(_,i)=>i+1));
    const sentPage='/folders/sent?accountId='+accountId;
    await db.execute(`INSERT INTO composed_mail(user_id,account_id,draft_key,request_id,version,subject,recipients,body,state,updated_at)
      VALUES (?,?,?,?,1,'sent 52',?,'local','sent',UTC_TIMESTAMP(3))`,[user,accountId,randomUUID(),copied,client]);
    const methods={
      connect:async()=>{},close(){},
      list:async()=>[{name:'已发送',path:'nested/sent',flags:new Set(),specialUse:'\\Sent'}],
      mailboxOpen:async(path,options)=>{
        assert.equal(options.readOnly,true);
        folder=path;
        return {uidValidity:generation,exists:path==='INBOX'?count:sentUids.size};
      },
      fetch:async function*(){
        const ids=folder==='INBOX'?Array.from({length:count},(_,i)=>i+1):sentUids;
        for(const uid of ids) yield {uid,flags:new Set()};
      },
      fetchOne:async uid=>{
        const sent=folder!=='INBOX';
        return {uid:Number(uid),internalDate:sent?new Date('2020-01-01'):received,flags:new Set(),
          envelope:{from:[{address:sent?inbox:client}],to:[{address:sent?client:inbox}],
            subject:sent?'sent '+uid:'确认',messageId:'<'+(uid==='52'?copied:uid)+'@example.test>'}};
      },
      download:async()=>({content:Readable.from(['Return-Path: <'+client+'>\r\nFrom: '+client+'\r\nTo: '+inbox+'\r\n\r\nHello'])})
    };
    for(const [method,impl] of Object.entries(methods)) sub.mock.method(ImapFlow.prototype,method,impl);
    async function sync() {
      const [[clock]]=await db.query('SELECT UTC_TIMESTAMP(3) received');
      received=clock.received;
      await db.execute("UPDATE inbox_sync SET state='queued',due='2000-01-01' WHERE account_id=?",[accountId]);
      assert.equal(await syncOne(new AbortController().signal),true);
      const [[row]]=await db.execute('SELECT state FROM inbox_sync WHERE account_id=?',[accountId]);
      assert.equal(row.state,'idle');
    }
    await sync();assert.deepEqual((await call(url)).events,[]);
    let sent=(await call(sentPage)).items;
    assert.equal(sent.length,50);
    assert.ok(sent.every(mail=>mail.remoteId && mail.to===client));
    const first=sent[0];
    assert.equal((await call('/folders/sent/'+first.id)).text.trim(),'Hello');
    await call('/folders/sent/'+first.id,undefined,404,true);
    assert.equal((await call('/folders/counts?accountId='+accountId)).unread,1);
    count=2;await sync();await sync();
    const page=await call(sentPage);
    sent=[...page.items,...(await call(sentPage+'&cursor='+encodeURIComponent(page.nextCursor))).items];
    assert.equal(new Set(sent.map(mail=>mail.subject)).size,52);
    assert.equal(sent.length,52);
    assert.equal((await call('/folders/counts?accountId='+accountId)).unread,2);
    sentUids.delete(52);await sync();
    const next=await call(sentPage);
    assert.ok(![...next.items,...(await call(sentPage+'&cursor='+encodeURIComponent(next.nextCursor))).items].some(mail=>mail.subject==='sent 52'));
    const pending=(await call(url)).events;assert.equal(pending.length,1);assert.equal(pending[0].state,'pending');
    await runAutoReply(async(mail,to)=>{assert.equal(mail.address,inbox);assert.deepEqual(to,[client]);return {state:'sent',detail:'已接受'};});
    generation++;await sync();
    const after=(await call(url)).events;assert.equal(after.length,1);assert.equal(after[0].state,'sent');
  });

  await t.test('Exchange 首次同步、增量来信与 MIME 发件',async sub=>{
    const {syncExchange}=await import('../dist/server/exchange-sync.js');
    const endpoint='https://mail.example.test/EWS/Exchange.asmx';
    const previousEndpoint=process.env.MAILDESK_PRIVATE_EWS_URL;
    process.env.MAILDESK_PRIVATE_EWS_URL=endpoint;
    sub.after(()=>{
      if (previousEndpoint===undefined) delete process.env.MAILDESK_PRIVATE_EWS_URL;
      else process.env.MAILDESK_PRIVATE_EWS_URL=previousEndpoint;
    });
    const {default:childProcess}=await import('node:child_process');
    const {syncBuiltinESMExports}=await import('node:module');
    const {Writable}=await import('node:stream');
    const ews='exchange@example.test';
    const [created]=await db.execute("INSERT INTO mail_accounts(user_id,address,provider) VALUES (?,?,'ews')",[user,ews]);
    const accountId=created.insertId;
    await db.execute("INSERT INTO ews_accounts(account_id,url,username,auth) VALUES (?,?,?,'basic')",[accountId,endpoint,ews]);
    await db.execute("INSERT INTO inbox_sync(account_id,credential_source,credential,state) VALUES (?,'encrypted',?,'idle')",
      [accountId,seal({id:accountId,address:ews,user_id:user,provider:'ews'},'fixture')]);
    const url='/accounts/'+accountId+'/auto-reply';
    await call(url,{...settings,audience:'all'});
    const sequences={inbox:0,sentitems:0};
    let receivedMime,received=new Date(0);
    const mock=sub.mock.method(childProcess,'execFile',(file,args,options,callback)=>{
      assert.equal(file,'curl');
      let input='';
      return {stdin:new Writable({write(chunk,_encoding,done){input+=chunk;done();},final(done){
        const action=args.find(arg=>arg.startsWith('SOAPAction:')).split('/').at(-1).replace('"','');
        let content='';
        if (action==='GetFolder') {
          assert.equal(args.at(-1),endpoint);
          content='<m:Folders><t:Folder><t:TotalCount>3</t:TotalCount><t:UnreadCount>1</t:UnreadCount></t:Folder></m:Folders>';
        } else if (action==='SyncFolderItems') {
          const folder=input.includes('sentitems')?'sentitems':'inbox';
          const sequence=++sequences[folder];
          if (sequence>1) assert.ok(input.includes('<m:SyncState>'+folder+(sequence-1)+'</m:SyncState>'));
          content='<m:SyncState>'+folder+sequence+'</m:SyncState><m:IncludesLastItemInRange>'+(sequence>1)+'</m:IncludesLastItemInRange><m:Changes>'+
            '<t:Create><t:Message><t:ItemId Id="'+folder+sequence+'"/></t:Message></t:Create></m:Changes>';
        } else if (action==='GetItem') {
          const mailbox=v=>'<t:Mailbox><t:EmailAddress>'+v+'</t:EmailAddress></t:Mailbox>';
          content='<m:Items><t:Message><t:DateTimeReceived>'+received.toISOString()+'</t:DateTimeReceived>'+
            '<t:ExtendedProperty><t:ExtendedFieldURI PropertyTag="0x7d" PropertyType="String"/><t:Value>Return-Path: &lt;'+client+'&gt;</t:Value></t:ExtendedProperty>'+
            '<t:InternetMessageId>&lt;exchange-original@example.test&gt;</t:InternetMessageId>'+
            '<t:Subject>报价</t:Subject><t:From>'+mailbox(client)+'</t:From><t:ToRecipients>'+mailbox(ews)+'</t:ToRecipients>'+
            '<t:ReplyTo>'+mailbox('wrong@example.test')+'</t:ReplyTo></t:Message></m:Items>';
        } else {
          assert.equal(action,'CreateItem');assert.match(input,/SendAndSaveCopy/);
          receivedMime=Buffer.from(input.match(/<t:MimeContent[^>]*>([^<]+)</)[1],'base64');
        }
        const xml='<m:'+action+'ResponseMessage xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" '+
          'xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types" ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode>'+
          content+'</m:'+action+'ResponseMessage>';
        callback(null,xml+'\n200');done();
      }})};
    });
    syncBuiltinESMExports();
    try {
      const check=await call('/exchange/check',{exchange:{url:endpoint,username:ews,auth:'basic'},password:'fixture'});
      assert.deepEqual(check,{total:3,unread:1});
      received=(await db.query('SELECT UTC_TIMESTAMP(3) clock'))[0][0].clock;
      const first=await syncExchange(accountId,'fixture',transaction,new AbortController().signal);
      assert.deepEqual(first,{more:true,inboxCovered:false});
      assert.equal((await call('/folders/sent?accountId='+accountId)).items.length,1);
      assert.equal((await call(url)).events.length,0);
      const second=await syncExchange(accountId,'fixture',transaction,new AbortController().signal);
      assert.deepEqual(second,{more:false,inboxCovered:true});
      assert.equal((await call(url)).events.length,0);
      received=(await db.query('SELECT UTC_TIMESTAMP(3) clock'))[0][0].clock;
      await syncExchange(accountId,'fixture',transaction,new AbortController().signal);
      assert.deepEqual(sequences,{inbox:3,sentitems:3});
      const sent=(await call('/folders/sent?accountId='+accountId)).items;
      assert.equal(sent.length,3);assert.ok(sent.every(mail=>mail.remoteId));
      assert.equal((await call(url)).events.length,1);
      assert.equal((await call(url)).events[0].state,'pending');
      await runAutoReply();
      assert.equal((await call(url)).events[0].state,'sent');
      const reply=await simpleParser(receivedMime);
      assert.equal(reply.to.value[0].address,client);
      assert.equal(reply.headers.get('auto-submitted'),'auto-replied');
      assert.equal(reply.inReplyTo,'<exchange-original@example.test>');
      assert.equal(reply.text.trim(),settings.text);
    } finally {mock.mock.restore();syncBuiltinESMExports();}
  });
});
