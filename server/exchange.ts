import { autoHeaders } from './auto-reply-policy.js';
import { createHash } from 'node:crypto';
import { attachmentName } from './attachment-info.js';
import { execFile } from 'node:child_process';
import { DOMParser } from '@xmldom/xmldom';
import type { Element } from '@xmldom/xmldom';
import { publicAddress } from './mail-connection.js';
import type { ExchangeSettings } from './mail-providers.js';

const messages = 'http://schemas.microsoft.com/exchange/services/2006/messages';
const types = 'http://schemas.microsoft.com/exchange/services/2006/types';
const inbox = '<t:DistinguishedFolderId Id="inbox"/>';
const invalid = () => {throw Object.assign(new Error('Exchange 返回了无效的收件箱响应'),{statusCode:502});};
const badInput = (message:string) => Object.assign(new Error(message),{statusCode:400});
const escapeXml = (value:string) => value.replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const fieldUri=(name:string)=>'<t:FieldURI FieldURI="'+name+'"/>';
const fields = (...names:string[]) => '<t:AdditionalProperties>'+names.map(fieldUri).join('')+'</t:AdditionalProperties>';
function elements(parent:Element, name:string, ns=types) {
  return Array.from(parent.getElementsByTagNameNS(ns,name));
}
function value(parent:Element,name:string,ns=types) {
  return elements(parent,name,ns)[0]?.textContent ?? '';
}

function attachmentList(item:Element) {
  const group=elements(item,'Attachments')[0];
  if (!group) return [];
  return (Array.from(group.childNodes).filter(node=>node.nodeType===1) as Element[]).flatMap(node=>{
    if (!['FileAttachment','ItemAttachment'].includes(node.localName??'')) return [];
    const remoteId=elements(node,'AttachmentId')[0]?.getAttribute('Id') || invalid();
    const key=createHash('sha256').update(remoteId).digest('hex');
    return [{remoteId,key,name:attachmentName(value(node,'Name')),size:Number(value(node,'Size')),item:node.localName==='ItemAttachment'}];
  });
}

export async function exchangeClient(settings:ExchangeSettings,password:string) {
  let url:URL;
  try {url = new URL(settings.url);} catch {throw badInput('请输入有效的 EWS HTTPS 地址');}
  if (url.protocol!=='https:' || url.port || url.username || url.password || url.search || url.hash ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*$/i.test(url.hostname) || !/^\/ews\/exchange\.asmx$/i.test(url.pathname)) {
    throw badInput('请输入形如 https://mail.example.com/EWS/Exchange.asmx 的服务地址');
  }
  if (!settings.username || /[:\x00-\x1f\x7f]/.test(settings.username) || /[\x00-\x1f\x7f]/.test(password)) throw badInput('登录名或密码含有不支持的字符');
  // Only the private endpoint explicitly configured by the operator can use internal DNS.
  const pin:string[]=[];
  if (url.href.toLowerCase()!==process.env.MAILDESK_PRIVATE_EWS_URL?.trim().toLowerCase()) {
    const ip=await publicAddress(url.hostname);
    pin.push('--resolve',url.hostname+':443:'+(ip.includes(':')?'['+ip+']':ip));
  }
  async function request(action:string,body:string,signal?:AbortSignal) {
    const xml='<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="'+messages+'" xmlns:t="'+types+'"><s:Header><t:RequestServerVersion Version="'+(action==='GetConversationItems'?'Exchange2013':'Exchange2010_SP2')+'"/></s:Header><s:Body><m:'+action+(action==='CreateItem'?' MessageDisposition="SendAndSaveCopy"':'')+'>'+body+'</m:'+action+'></s:Body></s:Envelope>';
    const maxBytes=action==='GetAttachment'?64*1024*1024:16*1024*1024;
    const args=['-q','--config','-',settings.auth==='ntlm'?'--ntlm':'--basic','--http1.1','--proto','=https','--noproxy','*',...pin,
      '--silent','--show-error','--connect-timeout','8','--max-time','40','--max-filesize',String(maxBytes),'--header','Content-Type: text/xml; charset=utf-8',
      '--header','SOAPAction: "'+messages+'/'+action+'"','--write-out','\n%{http_code}',url.href];
    const output=await new Promise<string>((resolve,reject)=>{
      const fail=()=>reject(Object.assign(new Error('无法连接 EWS，请检查服务器地址、网络和 TLS 证书'),{statusCode:503}));
      const child=execFile('curl',args,{signal,timeout:42000,maxBuffer:maxBytes+1024,encoding:'utf8'},(err,out)=>err?fail():resolve(out));
      child.stdin?.on('error',fail);
      const configValue=(v:string)=>v.replace(/[\\"]/g,'\\$&').replace(/\r/g,'\\r').replace(/\n/g,'\\n');
      child.stdin?.end('user = "'+configValue(settings.username+':'+password)+'"\ndata-binary = "'+configValue(xml)+'"\n');
    });
    const end=output.lastIndexOf('\n'),status=output.slice(end+1);
    if (status==='401'||status==='403') throw Object.assign(new Error('Exchange 拒绝登录，请核对登录名、密码、认证方式和 EWS 权限'),{statusCode:422,authenticationFailed:true});
    if (status!=='200') throw Object.assign(new Error('EWS 返回 HTTP '+status),{statusCode:502});
    const data=output.slice(0,end);
    if (/<!DOCTYPE/i.test(data)) invalid();
    const doc=new DOMParser({onError:invalid}).parseFromString(data,'text/xml');
    const results=Array.from(doc.getElementsByTagNameNS(messages,action+'ResponseMessage'));
    if (!results.length) invalid();
    for (const item of results) {
      const code=value(item,'ResponseCode',messages);
      if (action==='GetItem' && code==='ErrorItemNotFound') continue;
      if (code!=='NoError' || item.getAttribute('ResponseClass')!=='Success') {
        throw Object.assign(new Error('Exchange 无法完成收件箱操作'),{statusCode:422,ewsCode:code,authenticationFailed:code==='ErrorAccessDenied'});
      }
    }
    return results;
  }
  return {
    async attachments(id:string) {
      const [res]=await request('GetItem','<m:ItemShape><t:BaseShape>IdOnly</t:BaseShape>'+fields('item:Attachments')+
        '</m:ItemShape><m:ItemIds><t:ItemId Id="'+escapeXml(id)+'"/></m:ItemIds>');
      if (value(res,'ResponseCode',messages)==='ErrorItemNotFound') throw Object.assign(new Error('原信已移除'),{statusCode:404});
      return attachmentList(res);
    },
    async downloadAttachment(attachment:ReturnType<typeof attachmentList>[number]) {
      if (attachment.size>47*1024*1024) throw Object.assign(new Error('此附件超过当前 Exchange 下载上限（47 MiB）'),{statusCode:413});
      const [res]=await request('GetAttachment',(attachment.item?'<m:AttachmentShape><t:IncludeMimeContent>true</t:IncludeMimeContent></m:AttachmentShape>':'')+
        '<m:AttachmentIds><t:AttachmentId Id="'+escapeXml(attachment.remoteId)+'"/></m:AttachmentIds>');
      const content=elements(res,attachment.item?'MimeContent':'Content')[0];
      if (!content) invalid();
      return Buffer.from(content.textContent??'','base64');
    },
    async conversation(remoteId:string,knownId?:string) {
      let conversationId = knownId;
      if (!conversationId) {
        const [item] = await request('GetItem','<m:ItemShape><t:BaseShape>IdOnly</t:BaseShape>'+
          fields('item:ConversationId')+'</m:ItemShape><m:ItemIds><t:ItemId Id="'+escapeXml(remoteId)+'"/></m:ItemIds>');
        conversationId = elements(item,'ConversationId')[0]?.getAttribute('Id') || undefined;
      }
      if (!conversationId) throw new Error('Exchange 未返回会话标识');
      const [result] = await request('GetConversationItems','<m:ItemShape><t:BaseShape>IdOnly</t:BaseShape><t:BodyType>Text</t:BodyType>'+
        fields('item:Subject','item:UniqueBody','item:Body','item:DateTimeReceived','message:From','message:ToRecipients')+'</m:ItemShape>'+
        '<m:FoldersToIgnore><t:DistinguishedFolderId Id="deleteditems"/><t:DistinguishedFolderId Id="drafts"/></m:FoldersToIgnore>'+
        '<m:SortOrder>TreeOrderDescending</m:SortOrder><m:Conversations><t:Conversation><t:ConversationId Id="'+
        escapeXml(conversationId)+'"/></t:Conversation></m:Conversations>');
      // Exchange groups the sent and received copies of the same message in one node.
      return elements(result,'ConversationNode').flatMap(node=>{
          const group=elements(node,'Items')[0];
          if (!group) return [];
          const copies=Array.from(group.childNodes).filter(child=>child.nodeType===1) as Element[];
          const item=copies.find(copy=>elements(copy,'ItemId')[0]?.getAttribute('Id')===remoteId) ?? copies[0];
          if (!item) return [];
          const id=elements(item,'ItemId')[0]?.getAttribute('Id') || invalid();
          const address=(element:Element)=>value(element,'Name') || value(element,'EmailAddress');
          const from=elements(item,'From')[0], to=elements(item,'ToRecipients')[0];
          return {id,copyIds:copies.flatMap(copy=>elements(copy,'ItemId').slice(0,1).map(itemId=>itemId.getAttribute('Id'))),
            fromAddress:from?value(from,'EmailAddress'):'',subject:value(item,'Subject'),time:value(item,'DateTimeReceived'),from:from?address(from):'',
            to:to?elements(to,'Mailbox').map(address):[],body:value(item,'UniqueBody')||value(item,'Body'),current:id===remoteId};
      });
    },
    async sendMime(buffer:Buffer) {
      await request('CreateItem','<m:SavedItemFolderId><t:DistinguishedFolderId Id="sentitems"/></m:SavedItemFolderId>'+
        '<m:Items><t:Message><t:MimeContent CharacterSet="UTF-8">'+buffer.toString('base64')+'</t:MimeContent></t:Message></m:Items>');
    },
    async sendMessage(subject:string,to:string[],text:string,html?:string|null) {
      const targets=to.map(address=>'<t:Mailbox><t:EmailAddress>'+escapeXml(address)+'</t:EmailAddress></t:Mailbox>').join('');
      await request('CreateItem','<m:SavedItemFolderId><t:DistinguishedFolderId Id="sentitems"/></m:SavedItemFolderId>'+
        '<m:Items><t:Message><t:Subject>'+escapeXml(subject)+'</t:Subject><t:Body BodyType="'+(html?'HTML':'Text')+'">'+escapeXml(html||text)+
        '</t:Body><t:ToRecipients>'+targets+'</t:ToRecipients></t:Message></m:Items>');
    },
    async prepareReply(id:string,to:string[]) {
      const [item]=await request('GetItem','<m:ItemShape><t:BaseShape>IdOnly</t:BaseShape>'+
        '</m:ItemShape><m:ItemIds><t:ItemId Id="'+escapeXml(id)+'"/></m:ItemIds>');
      const key=elements(item,'ItemId')[0]?.getAttribute('ChangeKey');
      if (!key) throw new Error('Exchange 原信已更改，请重新同步');
      const targets=to.map(address=>'<t:Mailbox><t:EmailAddress>'+escapeXml(address)+'</t:EmailAddress>'+
        (/^\/o=/i.test(address)?'<t:RoutingType>EX</t:RoutingType>':'')+'</t:Mailbox>').join('');
      return async (text:string,html?:string|null)=>{
        await request('CreateItem','<m:Items><t:ReplyToItem><t:ToRecipients>'+targets+'</t:ToRecipients><t:ReferenceItemId Id="'+escapeXml(id)+'" ChangeKey="'+escapeXml(key)+'"/>'+
          '<t:NewBodyContent BodyType="'+(html?'HTML':'Text')+'">'+escapeXml(html||text)+'</t:NewBodyContent></t:ReplyToItem></m:Items>');
      };
    },
    async counts() {
      const [res]=await request('GetFolder','<m:FolderShape><t:BaseShape>IdOnly</t:BaseShape>'+fields('folder:TotalCount','folder:UnreadCount')+'</m:FolderShape><m:FolderIds>'+inbox+'</m:FolderIds>');
      const total=value(res,'TotalCount'), unread=value(res,'UnreadCount');
      if (!/^\d+$/.test(total)||!/^\d+$/.test(unread)) invalid();
      return {total:Number(total),unread:Number(unread)};
    },
    async changes(state:string|null,signal:AbortSignal,folder:'INBOX'|'SENT'='INBOX') {
      const [res]=await request('SyncFolderItems','<m:ItemShape><t:BaseShape>IdOnly</t:BaseShape>'+fields('item:DateTimeReceived')+'</m:ItemShape><m:SyncFolderId>'+
        (folder==='SENT'?'<t:DistinguishedFolderId Id="sentitems"/>':inbox)+'</m:SyncFolderId>'+
        (state?'<m:SyncState>'+escapeXml(state)+'</m:SyncState>':'')+'<m:MaxChangesReturned>100</m:MaxChangesReturned>',signal);
      const next=value(res,'SyncState',messages),last=value(res,'IncludesLastItemInRange',messages);
      const changes=elements(res,'Changes',messages)[0];
      if (!next || !['true','false'].includes(last) || !changes) invalid();
      const items=Array.from(changes.childNodes).filter(node=>node.nodeType===1).map(node=>{
        const element=node as Element;
        const id=elements(element,'ItemId')[0]?.getAttribute('Id') || invalid();
        return {kind:element.localName,id,date:value(element,'DateTimeReceived'),unread:value(element,'IsRead')==='false'};
      });
      return {next,last:last==='true',items};
    },
    async read(id:string,signal:AbortSignal,folder:'INBOX'|'SENT'='INBOX') {
      const [res]=await request('GetItem','<m:ItemShape><t:BaseShape>IdOnly</t:BaseShape><t:BodyType>Text</t:BodyType>'+
        '<t:AdditionalProperties><t:ExtendedFieldURI PropertyTag="0x007D" PropertyType="String"/>'+
        ['item:Attachments','item:ConversationId','message:InternetMessageId','item:Subject','item:Body','item:DateTimeReceived','item:DateTimeSent','message:From','message:ToRecipients','message:CcRecipients','message:BccRecipients','message:ReplyTo','message:IsRead'].map(fieldUri).join('')+'</t:AdditionalProperties>'+
        '</m:ItemShape><m:ItemIds><t:ItemId Id="'+escapeXml(id)+'"/></m:ItemIds>',signal);
      if (value(res,'ResponseCode',messages)==='ErrorItemNotFound') return null;
      const recipients=(name:string)=>elements(res,name).flatMap(group=>elements(group,'Mailbox')).map(m=>({name:value(m,'Name'),address:value(m,'EmailAddress')}));
      const received=new Date((folder==='SENT' && value(res,'DateTimeSent')) || value(res,'DateTimeReceived'));
      if (!Number.isFinite(received.getTime())) invalid();
      const body=value(res,'Body');
      // InternetMessageHeaders may omit standard headers. Read the full transport header block.
      const transport=elements(res,'ExtendedProperty').find(property=>
        Number(elements(property,'ExtendedFieldURI')[0]?.getAttribute('PropertyTag'))===0x007d);
      const lines=transport?value(transport,'Value').replace(/\r?\n[ \t]+/g,' ').split(/\r?\n/).map(line=>({
        key:line.slice(0,line.indexOf(':')).toLowerCase(),line
      })):null;
      return {received,subject:value(res,'Subject'),body,preview:body.replace(/\s+/g,' ').trim().slice(0,180),unread:value(res,'IsRead')==='false',
        headers:{auto:lines?autoHeaders(lines):undefined,attachments:attachmentList(res).map(({key,name,size})=>({key,name,size})),conversationId:elements(res,'ConversationId')[0]?.getAttribute('Id'),messageId:value(res,'InternetMessageId'),from:recipients('From')[0]??{name:'',address:''},to:recipients('ToRecipients'),cc:recipients('CcRecipients'),bcc:recipients('BccRecipients'),replyTo:recipients('ReplyTo')}};
    }
  };
}
