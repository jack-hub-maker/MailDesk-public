import sanitizeHtml from 'sanitize-html';
import type { RowDataPacket } from 'mysql2/promise';
import { db } from './storage.js';

export const htmlField={anyOf:[{type:'string',maxLength:160000},{type:'null'}]};
export function cleanOutgoingHtml(value?:string|null) {
  if (!value) return null;
  return sanitizeHtml(value,{
    allowedTags:['p','br','strong','em','u','s','h1','h2','h3','h4','h5','h6','blockquote','ol','ul','li','pre','code','hr','a','table','tbody','thead','tr','td','th'],
    allowedAttributes:{a:['href'],ol:['start'],td:['colspan','rowspan'],th:['colspan','rowspan']},
    allowedSchemes:['http','https','mailto'],allowProtocolRelative:false
  }) || null;
}

export async function migrateOutgoingHtml() {
  for (const table of ['mail_drafts','composed_mail','mail_replies','scheduled_replies']) {
    const [columns]=await db.query<RowDataPacket[]>(`SHOW COLUMNS FROM ${table} LIKE 'body_html'`);
    if (!columns.length) {
      try {await db.query(`ALTER TABLE ${table} ADD body_html MEDIUMTEXT NULL`);}
      catch(e) {if ((e as {code?:string}).code!=='ER_DUP_FIELDNAME') throw e;}
    }
  }
}
