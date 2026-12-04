import { randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const template = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
const keyLine = 'MAILDESK_CREDENTIAL_KEY=' + randomBytes(32).toString('hex');
const settings = template.replace(/^MAILDESK_CREDENTIAL_KEY=$/m, keyLine).replace(/^(MAILDESK_PASSWORD|MYSQL_PASSWORD|MYSQL_ROOT_PASSWORD)=$/gm,
  (_, key) => key + '=' + randomBytes(24).toString('hex'));
try {
  writeFileSync(new URL('../.env', import.meta.url), settings, { flag: 'wx', mode: 0o600 });
  console.log('已创建本地 .env。网页登录凭据见 MAILDESK_USER 和 MAILDESK_PASSWORD。');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  const path = new URL('../.env', import.meta.url);
  const current = readFileSync(path, 'utf8');
  if (/^MAILDESK_CREDENTIAL_KEY=$/m.test(current)) {
    writeFileSync(path, current.replace(/^MAILDESK_CREDENTIAL_KEY=$/m, keyLine));
  } else if (!/^MAILDESK_CREDENTIAL_KEY=/m.test(current)) {
    appendFileSync(path, '\n' + keyLine + '\n');
  }
  console.log('已保留本地配置。');
}
