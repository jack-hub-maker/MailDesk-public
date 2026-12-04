import { migrateAutoReplies } from './auto-replies.js';
import { autoReplyRoutes } from './auto-reply-routes.js';
import { migrateOutgoingHtml } from './outgoing-html.js';
import { fileURLToPath } from 'node:url';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { mailProviders } from './mail-providers.js';
import type { MailProvider } from './mail-providers.js';
import type { CredentialInput } from './mail-connection.js';
import { credentialBody, checkMailConnection, localTestCode } from './mail-connection.js';
import { mailTestRoutes } from './mail-tests.js';
import Fastify, { type FastifyReply } from 'fastify';
import { registrationRoutes } from './registration.js';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import staticFiles from '@fastify/static';
import { closeStorage, db, heartbeatKey, pingDatabase, redis, required } from './storage.js';
import { authenticate, createSession, ensureInitialUser, ensureSchema, sessionSeconds, sessionUser, tokenHash } from './users.js';

import { connectionCredential, enableConfiguredInboxes, migrateInboxV1, queueDefaultSync, syncStatus, transaction } from './inbox-store.js';
import type { Account, CredentialAccount, SyncRow } from './inbox-store.js';
import { mailChatRoutes, migrateMailChat } from './mail-chat.js';
import { draftRoutes, migrateDrafts } from './mail-draft.js';
import { batchRoutes, migrateBatches } from './summary-batches.js';
import { migrateSummaries } from './mail-summary.js';
import { mailLoginRoutes, exchangeSettings } from './mail-login.js';
import { exchangeClient } from './exchange.js';
import { migrateReplies, replyRoutes } from './mail-reply.js';
import { migrateTasks, taskRoutes } from './mail-tasks.js';
import { mailboxAskRoutes } from './mailbox-ask.js';
import { attachmentRoutes } from './mail-attachments.js';
import { composeRoutes, migrateCompose } from './mail-compose.js';
import { folderRoutes } from './mail-folders.js';
import { migrateScheduledReplies, scheduledRoutes } from './scheduled-replies.js';
import { inboxRoutes } from './inbox-routes.js';

const app = Fastify({ logger: false, bodyLimit: 16384 });
await app.register(cookie);
await app.register(rateLimit, { global: false });
const sessionName = 'maildesk_session';
const cookieOptions = {
  httpOnly: true, sameSite: 'strict', path: '/', secure: process.env.COOKIE_SECURE === 'true'
} as const;

await ensureSchema();
await migrateInboxV1();
await migrateSummaries();
await migrateBatches();
await migrateMailChat();
await migrateTasks();
await migrateReplies();
await migrateDrafts();
await migrateCompose();
await migrateScheduledReplies();
await migrateOutgoingHtml();
await migrateAutoReplies();
await ensureInitialUser(process.env.MAILDESK_USER ?? 'admin', required('MAILDESK_PASSWORD'));
await enableConfiguredInboxes();

app.addHook('onRequest', async (request, reply) => {
  if (!request.url.startsWith('/api/')) return;
  reply.header('Cache-Control', 'no-store');
  if (['POST','PATCH','DELETE'].includes(request.method) && request.headers['x-maildesk-request'] !== 'web') {
    return reply.code(403).send({ error: '请求来源无效' });
  }
});

function signIn(reply: FastifyReply, token: string, username: string) {
  return reply.setCookie(sessionName, token, { ...cookieOptions, maxAge: sessionSeconds }).send({ username });
}

registrationRoutes(app, signIn);

app.post<{Body: {username: string; password: string}}>('/api/login', {
  config: { rateLimit: { max: 12, timeWindow: '1 minute' } },
  schema: { body: { type: 'object', additionalProperties: false, required: ['username', 'password'],
    properties: { username: {type: 'string', minLength: 1, maxLength: 254}, password: {type: 'string', minLength: 1, maxLength: 256} } } }
}, async (request, reply) => {
  const user = await authenticate(request.body.username, request.body.password);
  if (!user) return reply.code(401).send({ error: '账号或密码有误' });
  const token = await createSession(user.id);
  return signIn(reply, token, user.username);
});

async function dependencies() {
  const [mysql, cache] = await Promise.allSettled([pingDatabase(), redis.ping()]);
  return { mysql: mysql.status === 'fulfilled', redis: cache.status === 'fulfilled' };
}
app.get('/healthz', async (_, reply) => {
  const { mysql, redis } = await dependencies();
  return reply.code(mysql && redis ? 200 : 503).send({ ready: mysql && redis });
});

declare module 'fastify' {
  interface FastifyRequest { owner: {id: number; username: string} | null }
}

await app.register(async (api) => {
  api.decorateRequest('owner', null);
  api.addHook('preHandler', async (request, reply) => {
    request.owner = await sessionUser(request.cookies[sessionName]);
    if (!request.owner) return reply.code(401).send({error: '请先登录'});
  });
  await api.register(mailTestRoutes);
  await api.register(inboxRoutes);
  await api.register(folderRoutes);
  await api.register(composeRoutes);
  await api.register(taskRoutes);
  await api.register(attachmentRoutes);
  await api.register(mailboxAskRoutes);
  await api.register(batchRoutes);
  await api.register(mailChatRoutes);
  await api.register(replyRoutes);
  await api.register(autoReplyRoutes);
  await api.register(scheduledRoutes);
  await api.register(draftRoutes);
  await api.register(mailLoginRoutes);
  api.get('/status', async (request) => {
    const services = await dependencies();
    const heartbeat = services.redis ? await redis.get(heartbeatKey).catch(() => null) : null;
    const [accounts] = await db.execute<(Account & SyncRow & {has_credential:number;credential_source:string|null})[]>(`SELECT a.id,a.provider,a.address,a.mail_settings,s.credential_source,(s.credential IS NOT NULL) AS has_credential,s.state,s.due,s.last_success,
      (f.history_done=0 OR f.initial_since IS NOT NULL OR COALESCE(sf.history_done,1)=0 OR sf.initial_since IS NOT NULL) history_pending,
      (sf.account_id IS NOT NULL AND sf.visible_generation IS NULL AND sf.initial_since IS NULL) sent_unavailable,
      CASE WHEN ar.notice<>'' THEN '需重新启用' WHEN ar.enabled=1 THEN CASE
        WHEN ar.ends<=UTC_TIMESTAMP(3) THEN '已到期' WHEN ar.starts>UTC_TIMESTAMP(3) THEN '待生效'
        WHEN f.visible_generation IS NULL OR f.initial_since IS NOT NULL THEN '等待首次同步' ELSE '生效中' END END autoStatus
      FROM mail_accounts a LEFT JOIN inbox_sync s ON s.account_id=a.id LEFT JOIN auto_reply_rules ar ON ar.account_id=a.id
      LEFT JOIN inbox_folders f ON f.account_id=a.id AND f.folder='INBOX'
      LEFT JOIN inbox_folders sf ON sf.account_id=a.id AND sf.folder='SENT' WHERE a.user_id=? ORDER BY a.id`, [request.owner!.id]);
    return { ...services, workerHeartbeat: heartbeat, username: request.owner!.username,
      accounts: accounts.map(a => ({id: a.id, address: a.address, provider: a.provider, settings: a.mail_settings,autoStatus:a.autoStatus,
        canTestWithCredential: a.state!=='reauth_required' && (a.credential_source==='encrypted' ? Boolean(a.has_credential) : Boolean(localTestCode(request.owner!.username,a))),
        hasTestCode: Boolean(localTestCode(request.owner!.username,a)), sync: syncStatus(a)})) };
  });
  api.post<{Params: {id: number}; Body: CredentialInput}>('/accounts/:id/check', {
    config: { rateLimit: { max: 8, timeWindow: '1 minute' } },
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'integer', minimum: 1 } } },
      body: credentialBody
    }
  }, async (request, reply) => {
    const [[account]] = await db.execute<CredentialAccount[]>(`SELECT a.*,s.credential_source,s.credential,s.state
      FROM mail_accounts a LEFT JOIN inbox_sync s ON s.account_id=a.id WHERE a.id=? AND a.user_id=?`, [request.params.id,request.owner!.id]);
    if (!account) return reply.code(404).send({error:'邮箱未登记'});
    const {code:supplied,settings}=request.body;
    if (!supplied && settings) return reply.code(400).send({error:'测试其他服务器设置时，请输入对应的邮箱凭据'});
    const code=supplied ?? connectionCredential(request.owner!.username,account);
    if (!code) return reply.code(409).send({code:'CREDENTIAL_REQUIRED',error:'请提供有效的邮箱密码或授权码'});
    if (account.provider==='ews') return {ews:await (await exchangeClient(await exchangeSettings(account.id),code)).counts()};
    return checkMailConnection(account.provider,account.address,code,settings ?? account.mail_settings);
  });
  api.post('/logout', async (request, reply) => {
    await db.execute('DELETE FROM sessions WHERE token_hash = ?', [tokenHash(request.cookies[sessionName]!)]);
    return reply.clearCookie(sessionName, cookieOptions).code(204).send();
  });
  const impactSql="SELECT COUNT(*) total,COUNT(CASE WHEN state='unknown' THEN 1 END) uncertain FROM scheduled_replies WHERE account_id=? AND user_id=? AND state NOT IN ('sent','cancelled')";
  api.get<{Params:{id:number}}>('/accounts/:id/removal-impact',{schema:{params:{type:'object',properties:{id:{type:'integer',minimum:1}}}}},
    async req=>{
      const [[impact]]=await db.execute<RowDataPacket[]>(impactSql,[req.params.id,req.owner!.id]);
      return impact;
    });
  api.delete<{Params:{id:number};Querystring:{scheduled?:number;uncertain?:number}}>('/accounts/:id', {
    schema:{params:{type:'object',required:['id'],properties:{id:{type:'integer',minimum:1}}},querystring:{type:'object',properties:{scheduled:{type:'integer',minimum:0},uncertain:{type:'integer',minimum:0}}}}
  }, async (request,reply) => {
    // Foreign keys remove this account's local mail, credentials and queued work atomically.
    const removed=await transaction(async conn=>{
      await conn.execute('SELECT id FROM mail_accounts WHERE id=? AND user_id=? FOR UPDATE',[request.params.id,request.owner!.id]);
      const [[automatic]]=await conn.execute<RowDataPacket[]>(`SELECT e.message_id FROM auto_reply_events e JOIN mail_replies r
        ON r.message_id=e.message_id AND r.request_id=e.request_id JOIN mail_accounts a ON a.id=e.account_id
        WHERE a.id=? AND a.user_id=? AND r.state='sending' AND r.started>=UTC_TIMESTAMP(3)-INTERVAL 3 MINUTE LIMIT 1 FOR UPDATE`,[request.params.id,request.owner!.id]);
      if (automatic) return '自动回复正在提交，请等待发送结果后再移除。';
      const [[submitting]]=await conn.execute<RowDataPacket[]>("SELECT id FROM composed_mail WHERE account_id=? AND user_id=? AND state='sending' AND updated_at>=UTC_TIMESTAMP(3)-INTERVAL 3 MINUTE LIMIT 1 FOR UPDATE",[request.params.id,request.owner!.id]);
      if (submitting) return '新邮件正在提交，请等待发送结果后再移除。';
      const [[active]]=await conn.execute<RowDataPacket[]>("SELECT id FROM scheduled_replies WHERE account_id=? AND user_id=? AND state='sending' LIMIT 1 FOR UPDATE",[request.params.id,request.owner!.id]);
      if (active) return '定时回复正在提交，请等待发送结果后再移除。';
      const [[impact]]=await conn.execute<RowDataPacket[]>(impactSql,[request.params.id,request.owner!.id]);
      if (impact.total!==(request.query.scheduled??0) || impact.uncertain!==(request.query.uncertain??0))
        return '受影响的定时回复已变更，请重新打开移除窗口核对。';
      await conn.execute('DELETE FROM mail_accounts WHERE id=? AND user_id=?',[request.params.id,request.owner!.id]);
      return null;
    },'READ COMMITTED');
    if (removed) return reply.code(409).send({error:removed});
    return reply.code(204).send();
  });
  api.post<{Body: {provider: MailProvider; address: string}}>('/accounts', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['provider', 'address'],
      properties: {provider: {type: 'string', enum: Object.keys(mailProviders).filter(p=>p!=='ews')}, address: {type: 'string', format: 'email', maxLength: 254}} } }
  }, async (request, reply) => {
    const {provider, address} = request.body;
    try {
      const owner = request.owner!;
      const normalized = address.toLowerCase();
      await transaction(async conn => {
        const [result] = await conn.execute<ResultSetHeader>('INSERT INTO mail_accounts (user_id, provider, address) VALUES (?, ?, ?)',
          [owner.id, provider, normalized]);
        await queueDefaultSync(conn, owner.username, {id:result.insertId, provider, address:normalized});
      });
    } catch (error) {
      if ((error as {code?: string}).code !== 'ER_DUP_ENTRY') throw error;
      return reply.code(409).send({error: '当前用户已登记此邮箱'});
    }
    return reply.code(201).send({registered: true});
  });
}, {prefix: '/api'});

await app.register(staticFiles, { root: fileURLToPath(new URL('../web/', import.meta.url)) });
for (const path of ['/workspace', '/inbox', '/ask']) {
  app.get(path, (_, reply) => reply.sendFile('index.html'));
  app.get(path + '/', (_, reply) => reply.redirect(path));
}
app.addHook('onClose', closeStorage);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { void app.close(); });
}
await app.listen({ host: process.env.HOST ?? '127.0.0.1', port: Number(process.env.PORT ?? process.env.MAILDESK_PORT ?? 4180) });
