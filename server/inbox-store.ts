import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { db, required } from './storage.js';
import type { MailProvider, MailSettings } from './mail-providers.js';
import { localTestCode } from './mail-connection.js';

import { mailBodyText } from './mail-body.js';

const visibleFolder = ` FROM inbox_messages m JOIN mail_accounts a ON a.id=m.account_id
  JOIN inbox_folders f ON f.account_id=m.account_id AND f.folder=m.folder AND f.visible_generation=m.generation
  WHERE a.user_id=? AND m.present=1`;

export const visibleMail = visibleFolder+" AND m.folder='INBOX'";
export const visibleSent = visibleFolder+" AND m.folder='SENT'";

// A saved reply can outlive its source's membership in the synchronized INBOX.
export const hasDraft = "(CHAR_LENGTH(TRIM(d.body))>0 OR CHAR_LENGTH(TRIM(d.recipients))>0)";
export const editableMail = ` FROM inbox_messages m JOIN mail_accounts a ON a.id=m.account_id
  JOIN inbox_folders f ON f.account_id=m.account_id AND f.folder=m.folder
  WHERE a.user_id=? AND m.folder='INBOX' AND ((m.present=1 AND f.visible_generation=m.generation)
    OR EXISTS(SELECT 1 FROM mail_drafts d WHERE d.message_id=m.id AND d.user_id=a.user_id AND ${hasDraft})
    OR EXISTS(SELECT 1 FROM scheduled_replies p WHERE p.message_id=m.id AND p.user_id=a.user_id AND p.state NOT IN ('sent','cancelled'))
    OR EXISTS(SELECT 1 FROM mail_chat_turns c JOIN mail_tasks t ON t.turn_id=c.id
      WHERE c.message_id=m.id AND c.user_id=a.user_id AND t.saved_at IS NOT NULL))`;

export interface MailSource extends RowDataPacket {
  account_id:number; subject:string; body_text:string; parsing:number; sender:{name?:string;address?:string}|null;
}
export async function readMailSource(conn:PoolConnection, user:number, id:string, lock=false) {
  const [rows] = await conn.execute<(MailSource & {body_html:string|null})[]>(`SELECT m.account_id,m.subject,m.body_text,m.body_html,m.received_at,m.headers_json->'$.from' AS sender,
    EXISTS(SELECT 1 FROM inbox_body_retries r WHERE r.message_id=m.id) AS parsing`+
    editableMail+' AND m.id=?'+(lock?' FOR UPDATE OF m':''),[user,id]);
  const mail = rows[0];
  if (mail) mail.body_text = mailBodyText(mail.body_text, mail.body_html);
  return mail;
}

export interface Account extends RowDataPacket {
  id: number; user_id: number; provider: MailProvider; address: string; mail_settings: MailSettings|null;
}
export interface CredentialAccount extends Account {
  credential_source:'encrypted'|'local_test'|null; credential:string|null; state:string|null;
}

export function connectionCredential(username:string, account:CredentialAccount) {
  if (account.state==='reauth_required') return undefined;
  if (account.credential_source==='encrypted') return account.credential ? unseal(account,account.credential) : undefined;
  return localTestCode(username,account);
}

export interface SyncRow extends RowDataPacket {
  state: string | null; last_success: Date | null; due: Date | null;
}

export function syncStatus(row: SyncRow) {
  return { historyPending:Boolean(row.history_pending), sentUnavailable:Boolean(row.sent_unavailable), state: row.state ?? 'unconfigured', lastSuccessAt: row.last_success ?? null,
    retryAt: row.state === 'retry_wait' ? row.due : null };
}

export async function transaction<T>(work: (conn: PoolConnection) => Promise<T>, isolation?:'READ COMMITTED') {
  const conn = await db.getConnection();
  try {
    if (isolation==='READ COMMITTED') await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await conn.beginTransaction();
    const result = await work(conn);
    await conn.commit();
    return result;
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally { conn.release(); }
}

export async function queueDefaultSync(conn: PoolConnection, username: string, account: Pick<Account, 'id'|'provider'|'address'>) {
  if (!localTestCode(username, account)) return;
  await conn.execute(`INSERT INTO inbox_sync(account_id,credential_source,state,due)
    VALUES (?,'local_test','queued',UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE account_id=?`, [account.id,account.id]);
}

export async function enableConfiguredInboxes() {
  await transaction(async conn => {
    const [accounts] = await conn.execute<(Account & {username:string})[]>(`SELECT a.id,a.provider,a.address,u.username
      FROM mail_accounts a JOIN user u ON u.id=a.user_id LEFT JOIN inbox_sync s ON s.account_id=a.id
      WHERE u.username=? AND s.account_id IS NULL`, [process.env.MAILDESK_USER ?? 'admin']);
    for (const account of accounts) await queueDefaultSync(conn,account.username,account);
  });
}

// Additive v1 migration.
export async function migrateInboxV1() {
  await db.query(`CREATE TABLE IF NOT EXISTS inbox_sync (
    account_id INT UNSIGNED PRIMARY KEY,
    credential_source ENUM('local_test','encrypted') NOT NULL,
    credential TEXT, state ENUM('queued','syncing','idle','reauth_required','retry_wait') NOT NULL,
    due DATETIME(3), last_success DATETIME(3), failures INT UNSIGNED NOT NULL DEFAULT 0,
    lease CHAR(36) CHARACTER SET ascii, expires DATETIME(3),
    INDEX (due), FOREIGN KEY(account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS inbox_folders (
    account_id INT UNSIGNED NOT NULL, folder VARCHAR(100) NOT NULL,
    generation BIGINT UNSIGNED NOT NULL, visible_generation BIGINT UNSIGNED,
    checkpoint BIGINT UNSIGNED NOT NULL DEFAULT 0, initial_since DATETIME(3),
    PRIMARY KEY(account_id,folder), FOREIGN KEY(account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS inbox_messages (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, account_id INT UNSIGNED NOT NULL,
    folder VARCHAR(100) NOT NULL, generation BIGINT UNSIGNED NOT NULL, uid BIGINT UNSIGNED NOT NULL,
    received_at DATETIME(3) NOT NULL, unread BOOLEAN NOT NULL, present BOOLEAN NOT NULL DEFAULT TRUE,
    headers_json JSON NOT NULL, subject TEXT NOT NULL, preview TEXT NOT NULL,
    body_text LONGTEXT NOT NULL, body_html LONGTEXT,
    UNIQUE(account_id,folder,generation,uid), INDEX(account_id,present,received_at,id),
    FOREIGN KEY(account_id,folder) REFERENCES inbox_folders(account_id,folder) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS ews_accounts (
    account_id INT UNSIGNED PRIMARY KEY, url VARCHAR(512) NOT NULL, username VARCHAR(254) NOT NULL,
    auth ENUM('ntlm','basic') NOT NULL, sync_state MEDIUMTEXT,
    FOREIGN KEY(account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS ews_items (
    uid BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, account_id INT UNSIGNED NOT NULL, remote_id VARBINARY(1024) NOT NULL,
    UNIQUE(account_id, remote_id), FOREIGN KEY(account_id) REFERENCES ews_accounts(account_id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS inbox_body_retries (
    message_id BIGINT UNSIGNED PRIMARY KEY, retry_at DATETIME(3) NOT NULL,
    FOREIGN KEY(message_id) REFERENCES inbox_messages(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  for (const [table,column,definition] of [
    ['inbox_folders','remote_path','remote_path TEXT'],
    ['inbox_folders','ews_state','ews_state MEDIUMTEXT'],
    ['inbox_folders','history_state','history_state MEDIUMTEXT'],
    ['inbox_folders','history_done','history_done BOOLEAN NOT NULL DEFAULT FALSE'],
    ['inbox_messages','sent_request_id','sent_request_id CHAR(36) CHARACTER SET ascii, ADD INDEX(account_id,sent_request_id)']
  ]) {
    const [columns]=await db.query<RowDataPacket[]>('SHOW COLUMNS FROM '+table+' WHERE Field=?',[column]);
    if (columns.length) continue;
    try {await db.query('ALTER TABLE '+table+' ADD '+definition);}
    catch (e) {if ((e as {code?:string}).code!=='ER_DUP_FIELDNAME') throw e;}
  }
}

function key() {
  const hex = required('MAILDESK_CREDENTIAL_KEY');
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('邮箱凭据密钥格式错误');
  return Buffer.from(hex, 'hex');
}
function associated(account: Account) {
  return Buffer.from(['v1', account.user_id, account.id, account.provider, account.address].join('/'));
}
export function seal(account: Account, password: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), nonce);
  cipher.setAAD(associated(account));
  const bytes = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]);
  return ['v1', nonce.toString('base64'), cipher.getAuthTag().toString('base64'), bytes.toString('base64')].join('.');
}
export function unseal(account: Account, value: string) {
  const [version, nonce, tag, bytes] = value.split('.');
  if (version !== 'v1') throw new Error('凭据版本无效');
  const cipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(nonce,'base64'));
  cipher.setAAD(associated(account));
  cipher.setAuthTag(Buffer.from(tag,'base64'));
  return Buffer.concat([cipher.update(Buffer.from(bytes,'base64')), cipher.final()]).toString('utf8');
}
