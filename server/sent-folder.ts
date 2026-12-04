import type { ImapFlow } from 'imapflow';

export async function sentFolderPath(imap:ImapFlow) {
  const folders=(await imap.list()).filter(folder=>!folder.flags.has('\\Noselect'));
  const sent=folders.find(folder=>folder.specialUse==='\\Sent' && folder.specialUseSource==='extension') ??
    folders.find(folder=>folder.specialUse==='\\Sent') ??
    folders.find(folder=>/^(已发送|已发邮件|已发送邮件|发件备份|寄件備份|寄件備份匣|sent|sent items|sent messages|sent mail)$/i.test(folder.name));
  return sent?.path??null;
}

// SMTP submissions use <request UUID@sender domain>. Match only inside the sending account.
export function sentRequestId(messageId:string|null|undefined,address:string) {
  const match=messageId?.trim().match(/^<([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})@([^<>@\s]+)>$/i);
  return match && match[2].toLowerCase()===address.split('@').at(-1)?.toLowerCase()?match[1]:null;
}
