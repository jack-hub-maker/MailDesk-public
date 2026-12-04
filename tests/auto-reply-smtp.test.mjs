import assert from 'node:assert/strict';
import { test } from 'node:test';
import nodemailer from 'nodemailer';

test('163 自动回复使用授权信封发件人，并保留 SMTP 拒绝阶段',async t=>{
  const {submitReply}=await import('../dist/server/mail-reply.js');
  const {closeStorage}=await import('../dist/server/storage.js');
  t.after(closeStorage);
  const mail={provider:'163',address:'team-163@example.test',subject:'确认',headers:{from:{address:'client@example.test'}}};
  const to=['client@example.test'],body={automatic:true,text:'已收到',requestId:'test'};
  const attempts=[];
  t.mock.method(nodemailer,'createTransport',()=>({
    async sendMail(message) {
      attempts.push(message);
      if (attempts.length===2) throw Object.assign(new Error('recipient refused'),{responseCode:550,command:'RCPT TO'});
      return {rejected:[]};
    },close(){}
  }));
  assert.equal((await submitReply(mail,to,'fixture',body)).state,'sent');
  assert.deepEqual(attempts[0].envelope,{from:mail.address,to});
  assert.equal(attempts[0].headers['Auto-Submitted'],'auto-replied');
  const refused=await submitReply(mail,to,'fixture',body);
  assert.equal(refused.state,'failed');assert.match(refused.detail,/SMTP 550.*收件人/);
  assert.equal((await submitReply({...mail,provider:'qq',address:'team-qq@example.test'},to,'fixture',body)).state,'sent');
  assert.deepEqual(attempts[2].envelope,{from:'',to});
});
