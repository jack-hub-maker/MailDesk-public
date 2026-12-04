import type { FastifyInstance } from 'fastify';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { ExchangeSettings, MailProvider, MailSettings } from './mail-providers.js';
import { mailProviders } from './mail-providers.js';
import { checkMailConnection, connectionFeedback, credentialBody } from './mail-connection.js';
import { exchangeClient } from './exchange.js';
import { seal, transaction } from './inbox-store.js';
import type { Account } from './inbox-store.js';
import { db } from './storage.js';

export async function exchangeSettings(id:number) {
  const [[row]]=await db.execute<(RowDataPacket & ExchangeSettings)[]>('SELECT url,username,auth FROM ews_accounts WHERE account_id=?',[id]);
  if (!row) throw Object.assign(new Error('请重新登记 Exchange 登录信息'),{statusCode:409});
  return row;
}

export async function queueCredential(conn:PoolConnection,account:Account,password:string) {
  await conn.execute(`INSERT INTO inbox_sync(account_id,credential_source,credential,state,due) VALUES (?,'encrypted',?,'queued',UTC_TIMESTAMP(3))
    ON DUPLICATE KEY UPDATE credential_source='encrypted',credential=VALUES(credential),state='queued',due=UTC_TIMESTAMP(3),lease=NULL,expires=NULL,failures=0`,
    [account.id,seal(account,password)]);
}

interface Login {provider:MailProvider;address:string;code:string;settings?:MailSettings;exchange?:ExchangeSettings}
const exchangeSchema={
  type:'object',additionalProperties:false,required:['url','username','auth'],
  properties:{
    url:{type:'string',minLength:1,maxLength:512},
    username:{type:'string',minLength:1,maxLength:254},
    auth:{enum:['ntlm','basic']}
  }
};
const conflict=(message:string)=>Object.assign(new Error(message),{statusCode:409});
export async function mailLoginRoutes(api:FastifyInstance) {
  api.post<{Body:{exchange:ExchangeSettings;password:string}}>('/exchange/check',{
    config:{rateLimit:{max:5,timeWindow:'1 minute'}},
    schema:{body:{type:'object',additionalProperties:false,required:['exchange','password'],
      properties:{exchange:exchangeSchema,password:{type:'string',minLength:1,maxLength:512}}}}
  },async req=>(await exchangeClient(req.body.exchange,req.body.password)).counts());
  api.post<{Body:Login}>('/accounts/connect',{config:{rateLimit:{max:8,timeWindow:'1 minute'}},
    schema:{body:{type:'object',additionalProperties:false,required:['provider','address','code'],properties:{
      ...credentialBody.properties,provider:{enum:Object.keys(mailProviders)},address:{type:'string',format:'email',maxLength:254},
      exchange:exchangeSchema
    }}}},async(req,reply)=>{
    const {provider,code,settings,exchange}=req.body;
    const address=req.body.address.toLowerCase(),owner=req.owner!.id;
    let counts;
    if (provider==='ews') {
      if (!exchange) return reply.code(400).send({error:'请填写 Exchange 服务器与登录名'});
      counts=await (await exchangeClient(exchange,code)).counts();
    } else {
      const result=await checkMailConnection(provider,address,code,settings);
      if (!result.imap || !result.smtp) {
        return reply.code(422).send({error:connectionFeedback(provider,result)});
      }
    }
    const id=await transaction(async conn=>{
      await conn.execute('INSERT INTO mail_accounts(user_id,provider,address) VALUES (?,?,?) ON DUPLICATE KEY UPDATE id=id',[owner,provider,address]);
      const [[account]]=await conn.execute<Account[]>('SELECT * FROM mail_accounts WHERE user_id=? AND address=? FOR UPDATE',[owner,address]);
      const [[sync]]=await conn.execute<RowDataPacket[]>('SELECT state FROM inbox_sync WHERE account_id=? FOR UPDATE',[account.id]);
      if (account.provider!==provider && !(account.provider==='custom' && provider==='ews' && !sync)) throw conflict('当前邮箱已使用另一种协议登记');
      if (provider==='ews' && exchange) {
        const [[previous]]=await conn.execute<RowDataPacket[]>('SELECT url,username FROM ews_accounts WHERE account_id=?',[account.id]);
        if (previous && (previous.url.toLowerCase()!==exchange.url.toLowerCase() || previous.username.toLowerCase()!==exchange.username.toLowerCase())) throw conflict('此邮箱已绑定其他 Exchange 登录信息');
        await conn.execute(`INSERT INTO ews_accounts(account_id,url,username,auth) VALUES (?,?,?,?)
          ON DUPLICATE KEY UPDATE auth=VALUES(auth)`,[account.id,exchange.url,exchange.username,exchange.auth]);
      }
      await conn.execute('UPDATE mail_accounts SET provider=?,mail_settings=? WHERE id=?',
        [provider,provider==='custom'?JSON.stringify(settings):null,account.id]);
      account.provider=provider;
      await queueCredential(conn,account,code);
      return account.id;
    });
    return {id,registered:true,counts};
  });
}
