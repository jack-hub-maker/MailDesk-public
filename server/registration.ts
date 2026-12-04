import { createHash, createHmac, randomInt, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { RowDataPacket } from 'mysql2/promise';
import nodemailer from 'nodemailer';
import { db, redis } from './storage.js';
import { registerEmailUser } from './users.js';

const codeLifetime = 600;
const resendDelay = 60;

// Only the request that acquired the cooldown may publish its delivered code.
const publishCode = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  redis.call('HSET', KEYS[2], 'digest', ARGV[2], 'attempts', 5)
  redis.call('EXPIRE', KEYS[2], ARGV[3])
  return 1`;
const consumeCode = `
  local digest = redis.call('HGET', KEYS[1], 'digest')
  if not digest then return 0 end
  if digest == ARGV[1] then
    redis.call('DEL', KEYS[1])
    return 1
  end
  if redis.call('HINCRBY', KEYS[1], 'attempts', -1) <= 0 then redis.call('DEL', KEYS[1]) end
  return 0`;

function normalizedEmail(input: string) {
  const email = input.trim().toLowerCase();
  const [local, domain, extra] = email.split('@');
  if (extra !== undefined || !domain || email.length > 254 || local.length > 64 ||
      !/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(local) ||
      !domain.includes('.') || !domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return email;
}

function registrationSettings() {
  const host = process.env.REGISTRATION_SMTP_HOST?.trim();
  const user = process.env.REGISTRATION_SMTP_USER?.trim();
  const pass = process.env.REGISTRATION_SMTP_PASSWORD;
  const port = Number(process.env.REGISTRATION_SMTP_PORT || 465);
  const from = normalizedEmail(process.env.REGISTRATION_SMTP_FROM || user || '');
  if (!host || !user || !pass || !from || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port, user, pass, from };
}

function codeKeys(email: string) {
  const key = 'maildesk:registration:' + createHash('sha256').update(email).digest('hex');
  return { cooldown: key + ':cooldown', challenge: key + ':code' };
}

function digest(email: string, code: string, secret: string) {
  return createHmac('sha256', secret).update('maildesk:registration:' + email + ':' + code).digest('hex');
}

const emailField = { type: 'string', minLength: 3, maxLength: 320 };
export function registrationRoutes(app: FastifyInstance, signIn: (reply: FastifyReply, token: string, name: string) => FastifyReply) {
  app.post<{Body: {email: string}}>('/api/register/code', {
    config: { rateLimit: { max: 8, timeWindow: '10 minutes' } },
    schema: { body: { type: 'object', additionalProperties: false, required: ['email'], properties: { email: emailField } } }
  }, async (request, reply) => {
    const email = normalizedEmail(request.body.email);
    if (!email) return reply.code(400).send({ error: '请输入有效的邮箱地址' });
    const settings = registrationSettings();
    if (!settings) return reply.code(503).send({ error: '注册发件邮箱尚未配置，请联系管理员' });
    const keys = codeKeys(email);
    const delivery = randomUUID();
    if (!await redis.set(keys.cooldown, delivery, 'EX', resendDelay, 'NX')) {
      const seconds = Math.max(1, await redis.ttl(keys.cooldown));
      return reply.header('Retry-After', seconds).code(429).send({ error: '发送过于频繁，请稍后重试', retryAfter: seconds });
    }

    const [existing] = await db.execute<RowDataPacket[]>('SELECT id FROM user WHERE email = ?', [email]);
    if (!existing.length) {
      const code = randomInt(0, 1000000).toString().padStart(6, '0');
      const smtp = nodemailer.createTransport({
        host: settings.host, port: settings.port, secure: settings.port === 465, requireTLS: true,
        auth: { user: settings.user, pass: settings.pass }, connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 15000
      });
      try {
        await smtp.sendMail({ from: settings.from, to: email, subject: '一笺 MailDesk 注册验证码',
          text: '你的注册验证码是 ' + code + '，10 分钟内有效。若非本人操作，请忽略此邮件。' });
      } catch {
        return reply.code(503).send({ error: '验证码邮件发送失败，请稍后重试' });
      } finally { smtp.close(); }
      const published = await redis.eval(publishCode, 2, keys.cooldown, keys.challenge, delivery,
        digest(email, code, settings.pass), codeLifetime);
      if (!published) return reply.code(503).send({ error: '发送已超时，请重新获取验证码' });
    }
    return { message: '如该邮箱可注册，验证码将发送至邮箱。已有账号可直接登录。', retryAfter: resendDelay };
  });

  app.post<{Body: {email: string; code: string; password: string}}>('/api/register', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', additionalProperties: false, required: ['email', 'code', 'password'],
      properties: { email: emailField, code: { type: 'string', pattern: '^[0-9]{6}$' },
        password: { type: 'string', minLength: 8, maxLength: 256 } } } }
  }, async (request, reply) => {
    const { code, password } = request.body;
    const email = normalizedEmail(request.body.email);
    if (!email) return reply.code(400).send({ error: '请输入有效的邮箱地址' });
    const settings = registrationSettings();
    if (!settings) return reply.code(503).send({ error: '注册发件邮箱尚未配置，请联系管理员' });
    const valid = await redis.eval(consumeCode, 1, codeKeys(email).challenge, digest(email, code, settings.pass));
    if (!valid) return reply.code(400).send({ error: '验证码错误或已失效，请核对或重新获取' });
    try {
      const token = await registerEmailUser(email, password);
      return signIn(reply.code(201), token, email);
    } catch (error) {
      if ((error as {code?: string}).code === 'ER_DUP_ENTRY') return reply.code(409).send({ error: '该邮箱已注册，请登录' });
      return reply.code(503).send({ error: '注册暂时失败，请重新获取验证码后重试' });
    }
  });
}
