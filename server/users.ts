import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { db } from './storage.js';
import { transaction } from './inbox-store.js';

const derive = promisify(scrypt);
export const sessionSeconds = 12 * 60 * 60;

async function migrateUserTable() {
  const conn = await db.getConnection();
  const lock = 'maildesk.user.' + createHash('sha256').update(process.env.MYSQL_DATABASE ?? 'maildesk').digest('hex').slice(0, 32);
  try {
    const [[row]] = await conn.execute<RowDataPacket[]>('SELECT GET_LOCK(?, 30) AS acquired', [lock]);
    if (row.acquired !== 1) throw new Error('等待用户表迁移超时');
    const [tables] = await conn.query<RowDataPacket[]>(
      "SELECT TABLE_NAME AS name FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN ('user','users')");
    if (tables.some(table => table.name === 'users')) {
      await conn.query('RENAME TABLE users TO user');
    }
    await conn.query(`CREATE TABLE IF NOT EXISTS user (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(64) CHARACTER SET ascii COLLATE ascii_general_ci UNIQUE,
      email VARCHAR(254) CHARACTER SET ascii COLLATE ascii_general_ci UNIQUE,
      email_verified_at DATETIME,
      password_hash CHAR(97) CHARACTER SET ascii NOT NULL
    ) ENGINE=InnoDB`);
    const [email] = await conn.query<RowDataPacket[]>("SHOW COLUMNS FROM user LIKE 'email'");
    if (!email.length) {
      await conn.query(`ALTER TABLE user
        MODIFY username VARCHAR(64) CHARACTER SET ascii COLLATE ascii_general_ci NULL,
        ADD email VARCHAR(254) CHARACTER SET ascii COLLATE ascii_general_ci UNIQUE,
        ADD email_verified_at DATETIME`);
    }
  } finally {
    try { await conn.execute('SELECT RELEASE_LOCK(?)', [lock]); }
    finally { conn.release(); }
  }
}

export async function ensureSchema() {
  await migrateUserTable();
  await db.query(`CREATE TABLE IF NOT EXISTS sessions (
    token_hash BINARY(32) PRIMARY KEY,
    user_id INT UNSIGNED NOT NULL,
    expires_at DATETIME NOT NULL,
    INDEX (expires_at),
    FOREIGN KEY (user_id) REFERENCES user(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS mail_accounts (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id INT UNSIGNED NOT NULL,
    provider VARCHAR(32) NOT NULL,
    mail_settings JSON,
    address VARCHAR(254) NOT NULL,
    UNIQUE KEY owner_address (user_id, address),
    FOREIGN KEY (user_id) REFERENCES user(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS important_contacts (
    user_id INT UNSIGNED NOT NULL,
    address VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    PRIMARY KEY(user_id,address), FOREIGN KEY(user_id) REFERENCES user(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  const [columns] = await db.query<RowDataPacket[]>("SHOW COLUMNS FROM mail_accounts LIKE 'mail_settings'");
  if (!columns.length) {
    await db.query('ALTER TABLE mail_accounts MODIFY provider VARCHAR(32) NOT NULL, ADD mail_settings JSON');
  }
  await db.query(`CREATE TABLE IF NOT EXISTS mail_tests (
    owner_id INT UNSIGNED NOT NULL, run_id CHAR(36) CHARACTER SET ascii NOT NULL,
    qq_id INT UNSIGNED NOT NULL, netease_id INT UNSIGNED NOT NULL,
    qq_state ENUM('unknown','accepted','rejected') NOT NULL DEFAULT 'unknown',
    netease_state ENUM('unknown','accepted','rejected') NOT NULL DEFAULT 'unknown',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (owner_id, run_id), INDEX (owner_id, qq_id, netease_id, created_at),
    FOREIGN KEY (owner_id) REFERENCES user(id) ON DELETE CASCADE,
    FOREIGN KEY (qq_id) REFERENCES mail_accounts(id) ON DELETE CASCADE,
    FOREIGN KEY (netease_id) REFERENCES mail_accounts(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
}

export function validUsername(username: string) {
  return /^[a-zA-Z0-9_.-]{1,64}$/.test(username);
}

export async function createUser(username: string, password: string) {
  if (!validUsername(username)) throw new Error('用户名需由 1–64 个字母、数字、点、下划线或连字符组成');
  await db.execute('INSERT INTO user (username, password_hash) VALUES (?, ?)', [username, await hashPassword(password)]);
}

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  const hash = await derive(password, salt, 32) as Buffer;
  return salt + '.' + hash.toString('hex');
}

export async function registerEmailUser(email: string, password: string) {
  const hash = await hashPassword(password);
  return transaction(async conn => {
    const [user] = await conn.execute<ResultSetHeader>(
      'INSERT INTO user (email, email_verified_at, password_hash) VALUES (?, UTC_TIMESTAMP(), ?)', [email, hash]);
    return createSession(user.insertId, conn);
  });
}

export async function ensureInitialUser(username: string, password: string) {
  const [rows] = await db.execute<RowDataPacket[]>('SELECT id FROM user WHERE username = ?', [username]);
  if (rows.length) return;
  try {
    await createUser(username, password);
  } catch (error) {
    if ((error as {code?: string}).code !== 'ER_DUP_ENTRY') throw error;
  }
}

interface UserRow extends RowDataPacket { id: number; username: string }
export async function authenticate(username: string, password: string) {
  const [rows] = await db.execute<(UserRow & { password_hash: string })[]>(
    'SELECT id, COALESCE(username, email) AS username, password_hash FROM user WHERE username = ? OR email = ?',
    [username.trim(), username.trim().toLowerCase()]);
  const row = rows[0];
  const [salt, hash] = row?.password_hash.split('.') ?? ['maildesk-unknown', '0'.repeat(64)];
  const candidate = await derive(password, salt, 32) as Buffer;
  if (!timingSafeEqual(candidate, Buffer.from(hash, 'hex')) || !row) return null;
  return { id: row.id, username: row.username };
}

export const tokenHash = (token: string) => createHash('sha256').update(token).digest();
export async function createSession(userId: number, conn: PoolConnection | typeof db = db) {
  const token = randomBytes(32).toString('hex');
  await conn.execute('DELETE FROM sessions WHERE expires_at <= UTC_TIMESTAMP()');
  await conn.execute('INSERT INTO sessions VALUES (?, ?, TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP()))',
    [tokenHash(token), userId, sessionSeconds]);
  return token;
}

export async function sessionUser(token: string | undefined) {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const [rows] = await db.execute<UserRow[]>(`SELECT u.id, COALESCE(u.username, u.email) AS username FROM sessions s
    JOIN user u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP()`,
    [tokenHash(token)]);
  return rows[0] ?? null;
}
