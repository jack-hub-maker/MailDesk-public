import { createPool } from 'mysql2/promise';
import { Redis } from 'ioredis';

export function required(name: string) {
  const value = process.env[name];
  if (!value?.trim()) throw new Error('缺少配置 ' + name);
  return value;
}

export const db = createPool({
  socketPath: process.env.MYSQL_SOCKET,
  host: process.env.MYSQL_HOST ?? '127.0.0.1',
  port: Number(process.env.MYSQL_PORT ?? 3306),
  database: process.env.MYSQL_DATABASE ?? 'maildesk',
  user: process.env.MYSQL_USER ?? 'maildesk',
  password: required('MYSQL_PASSWORD'),
  timezone: 'Z',
  connectionLimit: 6,
  connectTimeout: 2500
});

export const redis = new Redis({
  host: process.env.REDIS_HOST ?? '127.0.0.1',
  port: Number(process.env.REDIS_PORT ?? 6379),
  connectTimeout: 2500,
  commandTimeout: 3000,
  maxRetriesPerRequest: 1
});
redis.on('error', () => console.error('Redis 连接失败'));
export const heartbeatKey = 'maildesk:worker:heartbeat';

export async function pingDatabase() {
  await db.query({ sql: 'SELECT 1', timeout: 2500 });
}

export async function closeStorage() {
  redis.disconnect();
  await db.end();
}
