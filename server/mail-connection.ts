import { ImapFlow } from 'imapflow';
import { lookup } from 'node:dns/promises';
import ipaddr from 'ipaddr.js';
import { mailProviders } from './mail-providers.js';
import type { MailProvider, MailSettings } from './mail-providers.js';
import nodemailer from 'nodemailer';

const hostname = {type:'string', format:'hostname', maxLength:253, pattern:'^[a-zA-Z0-9-]+(?:\\.[a-zA-Z0-9-]+)*\\.[a-zA-Z][a-zA-Z0-9-]*$'};
export const credentialBody = {
  type:'object', additionalProperties:false,
  properties:{
    code:{type:'string', minLength:1, maxLength:512},
    settings:{type:'object',additionalProperties:false,required:['imapHost','smtpHost','smtpPort'],
      properties:{username:{type:'string',minLength:1,maxLength:254,pattern:'^[^\\x00-\\x1f\\x7f]+$'},imapHost:hostname,smtpHost:hostname,smtpPort:{type:'integer',enum:[465,587]}}}
  }
};
export interface CredentialInput {code?:string; settings?:MailSettings}

export async function publicAddress(host:string) {
  const addresses = await lookup(host+'.',{all:true}).catch(()=>[]);
  const usable = addresses.filter(({address})=>ipaddr.parse(address).range()==='unicast');
  const resolved = usable.find(a=>a.family===4) ?? usable[0];
  if (!resolved) throw Object.assign(new Error('请填写能解析到公网的邮件服务器域名'),{statusCode:422});
  return resolved.address;
}

export function localTestCode(username: string, account: {provider: MailProvider; address: string}) {
  if (account.provider !== 'qq' && account.provider !== '163') return undefined;
  if (username !== (process.env.MAILDESK_USER ?? 'admin')) return undefined;
  const prefix = account.provider === 'qq' ? 'MAILDESK_TEST_QQ' : 'MAILDESK_TEST_163';
  if (process.env[prefix + '_ADDRESS']?.toLowerCase() !== account.address.toLowerCase()) return undefined;
  return process.env[prefix + '_CODE'] || undefined;
}

export async function mailClients(provider: MailProvider, address: string, code: string, custom?:MailSettings|null) {
  if (provider==='ews') throw Object.assign(new Error('请选择 Exchange 登录'),{statusCode:400});
  const domain = mailProviders[provider].domain;
  const settings = domain ? {imapHost:'imap.'+domain, smtpHost:'smtp.'+domain, smtpPort:465} : custom;
  if (!settings) throw Object.assign(new Error('请填写 IMAP 和 SMTP 服务器设置'),{statusCode:400});
  const {imapHost,smtpHost,smtpPort} = settings;
  // Pin custom destinations to the checked address while verifying TLS against the original name.
  const [imapAddress,smtpAddress] = domain ? [imapHost,smtpHost] :
    await Promise.all([publicAddress(imapHost),publicAddress(smtpHost)]);
  const proxy = provider==='gmail' ? process.env.MAILDESK_GMAIL_SMTP_PROXY || undefined : undefined;
  const pass = provider==='gmail' && /^\s*(?:[a-zA-Z]{4}\s+){3}[a-zA-Z]{4}\s*$/.test(code)
    ? code.replace(/\s/g,'') : code;
  const auth = { user: domain ? address : custom?.username || address, pass };
  const imap = new ImapFlow({
    host: imapAddress, servername: imapHost, port: 993, secure: true, auth, logger: false,
    clientInfo: { name: 'MailDesk', version: '0.1.0' }, disableAutoIdle: true,
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000
  });
  // Socket errors after connect must not terminate the web process.
  imap.on('error', () => imap.close());
  const smtp = nodemailer.createTransport({
    host: smtpAddress, tls: {servername:smtpHost}, port: smtpPort, secure: smtpPort===465, requireTLS: smtpPort===587, forceAuth: true, auth, proxy,
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000
  });
  return { imap, smtp };
}

export async function checkMailConnection(provider: MailProvider, address: string, code: string, settings?:MailSettings|null) {
  const { imap, smtp } = await mailClients(provider, address, code, settings);
  async function checkInbox() {
    try {
      await imap.connect();
      await imap.mailboxOpen('INBOX', { readOnly: true });
    } finally {
      imap.close();
    }
  }
  const [inbox, submission] = await Promise.allSettled([checkInbox(), smtp.verify()]);
  smtp.close();
  const authenticationFailed = [inbox, submission].some(result => result.status === 'rejected' &&
    (result.reason?.authenticationFailed || result.reason?.code === 'EAUTH'));
  return { authenticationFailed, imap: inbox.status === 'fulfilled', smtp: submission.status === 'fulfilled' };
}

export function connectionFeedback(provider:MailProvider, result:Awaited<ReturnType<typeof checkMailConnection>>) {
  const status=[result.imap?'收信验证成功':'收信验证失败',result.smtp?'发信验证成功':'发信验证失败'].join('，');
  if (result.authenticationFailed) {
    const credential=['qq','163','126'].includes(provider)?'请核对该邮箱生成的客户端授权码。':'请核对该邮箱的登录凭据。';
    return status+'。'+credential;
  }
  return status+'。请确认邮箱已开启对应服务，稍后重试。';
}
