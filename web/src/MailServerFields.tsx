import type { MailSettings } from '../../server/mail-providers';

export function MailServerFields({settings}:{settings:MailSettings|null}) {
  return <>
    <label>登录名<input name="username" defaultValue={settings?.username} placeholder="默认使用邮箱地址" maxLength={254} autoComplete="off"/></label>
    <label>IMAP 服务器（SSL，993）<input name="imapHost" defaultValue={settings?.imapHost} placeholder="imap.example.com" autoCapitalize="none" spellCheck={false} required maxLength={253}/></label>
    <label>SMTP 服务器<input name="smtpHost" defaultValue={settings?.smtpHost} placeholder="smtp.example.com" autoCapitalize="none" spellCheck={false} required maxLength={253}/></label>
    <label>SMTP 端口<select name="smtpPort" defaultValue={settings?.smtpPort ?? 465}><option value="465">465 · SSL/TLS</option><option value="587">587 · STARTTLS</option></select></label>
  </>;
}

export function readMailServerFields(form:FormData): MailSettings|undefined {
  if (!form.has('imapHost')) return undefined;
  return {username:String(form.get('username')??'').trim() || undefined,imapHost:String(form.get('imapHost')).trim(),smtpHost:String(form.get('smtpHost')).trim(),
    smtpPort:form.get('smtpPort')==='587' ? 587 : 465};
}
