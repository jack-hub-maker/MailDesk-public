import type { FastifyInstance } from 'fastify';
import type { RowDataPacket } from 'mysql2/promise';
import { inspectAccount, subject, messageId, type TestAccount as Account } from './mail-inspection.js';
import { db } from './storage.js';
import { checkMailConnection, mailClients } from './mail-connection.js';

import { connectionCredential } from './inbox-store.js';

interface TestRow extends RowDataPacket {
  run_id: string; qq_id: number; netease_id: number; qq_state: string; netease_state: string;
}
interface Pair { qq: number; netease: number }
interface TestInput extends Pair { runId: string; qqCode?: string; neteaseCode?: string }

const pairProps = { qq: { type: 'integer', minimum: 1 }, netease: { type: 'integer', minimum: 1 } };
const code = { type: 'string', minLength: 1, maxLength: 256, pattern: '^\\S+$' };
const testBody = {
  type: 'object', additionalProperties: false, required: ['qq','netease','runId'],
  properties: { ...pairProps, runId: {type: 'string', format: 'uuid'}, qqCode: code, neteaseCode: code }
};

async function deliver(account: Account, recipient: Account, password: string, id: string) {
  const { smtp } = await mailClients(account.provider, account.address, password);
  try {
    await smtp.sendMail({
      from: { name: 'MailDesk', address: account.address }, to: { name: '', address: recipient.address },
      subject: subject(id, account),
      messageId: messageId(id, account),
      text: 'MailDesk 本地收发联调。此邮件用于核对收件箱和已发送副本。'
    });
    return 'accepted';
  } catch (error) {
    const failure = error as { responseCode?: number; code?: string };
    return Number(failure.responseCode) >= 400 || failure.code === 'EAUTH' ? 'rejected' : 'unknown';
  } finally { smtp.close(); }
}

export async function mailTestRoutes(api: FastifyInstance) {
  api.get<{Querystring: Pair}>('/mail-tests/latest', {
    schema: { querystring: { type: 'object', required: ['qq','netease'], properties: pairProps } }
  }, async (request) => {
    const [rows] = await db.execute<TestRow[]>(`SELECT run_id, qq_state, netease_state FROM mail_tests
      WHERE owner_id=? AND qq_id=? AND netease_id=? ORDER BY created_at DESC LIMIT 1`,
      [request.owner!.id, request.query.qq, request.query.netease]);
    return { run: rows[0] ?? null };
  });

  for (const action of ['send', 'inspect'] as const) {
    api.post<{Body: TestInput}>('/mail-tests/' + action, {
      schema: { body: testBody }, config: {rateLimit: {max: action === 'inspect' ? 24 : 10, timeWindow: '1 minute'}}
    }, async (request, reply) => {
      const owner = request.owner!.id;
      const {qq, netease, runId} = request.body;
      const [accounts] = await db.execute<Account[]>(`SELECT a.*,s.credential_source,s.credential,s.state FROM mail_accounts a
        LEFT JOIN inbox_sync s ON s.account_id=a.id WHERE a.user_id=? AND a.id IN (?,?)`, [owner, qq, netease]);
      const a = accounts.find(row => row.id === qq && row.provider === 'qq');
      const b = accounts.find(row => row.id === netease && row.provider === '163');
      if (!a || !b || a.address === b.address) return reply.code(400).send({error: '请选择本人登记的两个不同邮箱'});

      const qqCode = request.body.qqCode ?? connectionCredential(request.owner!.username, a);
      const neteaseCode = request.body.neteaseCode ?? connectionCredential(request.owner!.username, b);
      if (!qqCode || !neteaseCode) return reply.code(400).send({error: '请填写缺少的邮箱授权码'});

      const readRun = async () => {
        const [rows] = await db.execute<TestRow[]>('SELECT run_id,qq_state,netease_state FROM mail_tests WHERE owner_id=? AND run_id=? AND qq_id=? AND netease_id=?', [owner, runId, qq, netease]);
        return rows[0];
      };
      let run = await readRun();
      if (!run && action === 'inspect') return reply.code(404).send({error: '尚未找到这次测试记录'});
      if (!run) {
        const checks = await Promise.all([checkMailConnection('qq', a.address, qqCode), checkMailConnection('163', b.address, neteaseCode)]);
        if (checks.some(check => !check.imap || !check.smtp)) return reply.code(422).send({error: '账号验证失败。请检查两个邮箱对应的授权码和网络后再试。'});
        // A durable claim precedes SMTP. A replay may inspect but must never submit again.
        try {
          await db.execute('INSERT INTO mail_tests (owner_id,run_id,qq_id,netease_id) VALUES (?,?,?,?)', [owner,runId,qq,netease]);
        } catch (error) {
          if ((error as {code?: string}).code !== 'ER_DUP_ENTRY') throw error;
          return reply.code(409).send({error: '该测试已登记，请稍后仅复查'});
        }
        await Promise.all(([['qq_state', a, b, qqCode], ['netease_state', b, a, neteaseCode]] as const).map(async ([column, from, to, password]) => {
          const state = await deliver(from, to, password, runId);
          await db.execute('UPDATE mail_tests SET ' + column + '=? WHERE owner_id=? AND run_id=?', [state, owner, runId]);
        }));
      }
      const [qqFolders, neteaseFolders] = await Promise.all([
        inspectAccount(a, b, qqCode, runId), inspectAccount(b, a, neteaseCode, runId)
      ]);
      run = await readRun();
      return { run, qqFolders, neteaseFolders, checkedAt: new Date().toISOString() };
    });
  }
}
