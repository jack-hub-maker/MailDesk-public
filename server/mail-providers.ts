// Shared by the registration form and the server's provider allowlist.
export const mailProviders = {
  qq: {label: 'QQ 邮箱', badge: 'QQ', domain: 'qq.com'},
  '163': {label: '网易 163 邮箱', badge: '163', domain: '163.com'},
  '126': {label: '网易 126 邮箱', badge: '126', domain: '126.com'},
  gmail: {label: 'Gmail', badge: 'G', domain: 'gmail.com'},
  ews: {label: '企业 Exchange（EWS）', badge: 'EX', domain: null},
  custom: {label: '其他邮箱（IMAP / SMTP）', badge: '@', domain: null}
} as const;

export type MailProvider = keyof typeof mailProviders;
export interface MailSettings {imapHost:string; smtpHost:string; smtpPort:465|587; username?:string}

export interface ExchangeSettings {url:string; username:string; auth:'ntlm'|'basic'}
