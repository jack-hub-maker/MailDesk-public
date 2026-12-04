import { randomBytes } from 'node:crypto';
import { createUser } from './users.js';
import { closeStorage } from './storage.js';

try {
  const username = process.argv[2] ?? '';
  const password = randomBytes(18).toString('base64url');
  await createUser(username, password);
  console.log('用户已创建。请私下交付本次生成的登录密码：' + password);
} catch (error) {
  console.error((error as {code?: string}).code === 'ER_DUP_ENTRY' ? '用户名已存在' : '创建失败，请确认用户名格式、数据库和应用初始化状态');
  process.exitCode = 1;
} finally {
  await closeStorage();
}
