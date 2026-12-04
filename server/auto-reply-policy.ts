// Preserve the distinction between a missing return path, an empty path and a single mailbox.
export interface AutoHeaders {target:string|null; suppressed:boolean}
type HeaderLines=ReadonlyArray<{key:string;line:string}>;
interface DeliveryContext {provider:string;from:string|null}

// NetEase appends its authentication result after the Coremail transaction marker.
// Tie it to the first receiving hop before accepting its verified envelope sender.
function neteaseTarget(lines:HeaderLines,from:string|null) {
  if (!validReturnAddress(from) || lines.filter(h=>h.key==='from').length!==1) return null;
  const trace=lines.find(h=>h.key==='received')?.line;
  const hop=trace?.match(/\r?\n[ \t]+by ([a-z0-9-]+) \(Coremail\) with SMTP id ([a-z0-9._+-]+);/i);
  if (!hop) return null;
  const markers=lines.filter(h=>h.key==='x-cm-transid');
  if (markers.length!==1 || markers[0].line.split(':')[1]?.trim()!==hop[2]) return null;
  const results=lines.filter(h=>h.key==='authentication-results');
  if (results.length!==1 || lines.indexOf(results[0])!==lines.indexOf(markers[0])+1) return null;

  // Coremail wraps even in the middle of an address or mechanism name.
  const raw=results[0].line.slice(results[0].line.indexOf(':')+1);
  const domain=from.split('@')[1].toLowerCase();
  for (const fold of [' ','']) {
    const [host,...checks]=raw.replace(/\r?\n[ \t]+/g,fold).toLowerCase().split(';').map(part=>part.trim());
    if (host!==hop[1].toLowerCase()) return null;
    const spf=checks.filter(part=>/^spf=/.test(part));
    const dkim=checks.filter(part=>/^dkim=/.test(part));
    if (spf.length===1 && /^spf=pass\s+smtp\.mail(?:from)?=(\S+)$/.exec(spf[0])?.[1]===from.toLowerCase() &&
        dkim.length===1 && /^dkim=pass\s+header\.i=@(\S+)$/.exec(dkim[0])?.[1]===domain) return from;
  }
  return null;
}

export function autoHeaders(lines:HeaderLines,delivery?:DeliveryContext):AutoHeaders {
  const values=(name:string)=>lines.filter(line=>line.key.toLowerCase()===name)
    .map(({line})=>line.slice(line.indexOf(':')+1).replace(/\r?\n[ \t]+/g,' ').trim());
  const paths=values('return-path');
  const target=paths.length===1 ? /^<([^<>\s]+)>$/.exec(paths[0])?.[1]??null : null;
  const suppressed=values('auto-submitted').some(v=>v.split(';')[0].trim().toLowerCase()!=='no') ||
    ['list-id','list-post','mailing-list'].some(k=>values(k).length>0) ||
    values('precedence').some(v=>/^(bulk|list|junk)$/i.test(v)) ||
    values('x-auto-response-suppress').some(v=>/\b(all|autoreply|oof)\b/i.test(v)) ||
    values('content-type').some(v=>/multipart\/report|message\/(delivery-status|disposition-notification)/i.test(v));
  if (!paths.length && delivery?.provider==='163' && !suppressed) {
    return {target:neteaseTarget(lines,delivery.from),suppressed};
  }
  return {target,suppressed};
}

export interface Incoming {
  from?:{address?:string}; to?:{address?:string}[]; auto?:AutoHeaders;
}
function validReturnAddress(address:string|null):address is string {
  if (!address || address.length>254) return false;
  const parts=address.split('@');
  if (parts.length!==2) return false;
  const [local,domain]=parts;
  const atom=/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+$/i;
  const label=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  return local.length<=64 && local.split('.').every(part=>atom.test(part)) &&
    domain.includes('.') && domain.split('.').every(part=>label.test(part));
}
export function routingReason(mail:Incoming,address:string) {
  if (!mail.auto) return '缺少可核对的投递信息';
  if (mail.auto.suppressed) return '自动通知、退信或邮件列表';
  if (!mail.to?.some(a=>a.address?.trim().toLowerCase()===address.toLowerCase())) return '未直接发给本邮箱';
  if (!validReturnAddress(mail.auto.target)) return '未取得可核实的自动回信地址';
  const machine=/^(?:mailer-daemon|postmaster|no[-_.]?reply|do[-_.]?not[-_.]?reply)(?:[+@]|$)/i;
  if (!mail.from?.address || [mail.from.address,mail.auto.target].some(a=>machine.test(a))) return '系统发件地址或缺少发件人';
  return '';
}
