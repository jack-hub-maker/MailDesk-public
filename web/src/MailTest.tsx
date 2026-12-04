import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';

import type { InboxAccount as Account } from './Inbox';
interface Run { run_id: string; qq_state: string; netease_state: string }
interface Folders { inbox: number | null; sent: number | null; sentPath: string | null }
interface Report { checkedAt: string; run: Run; qqFolders: Folders; neteaseFolders: Folders }

const submission: Record<string,string> = {accepted: 'SMTP 已接受', unknown: '提交结果待确认', rejected: 'SMTP 已拒绝'};
function count(value: number | null) {
  if (value === null) return '无法核实';
  return value === 0 ? '暂未查到' : value + ' 封';
}

const pollIntervalMs = 3_000;
const pollWindowMs = 30_000;

function waitForPoll(delay: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal.aborted) return resolve();
    function finish() {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    const timer = window.setTimeout(finish, delay);
    signal.addEventListener('abort', finish, {once: true});
  });
}

function PairTest({qq, netease}: {qq: Account; netease: Account}) {
  const [id, setId] = useState(() => crypto.randomUUID() as string);
  const [existing, setExisting] = useState(false);
  const [run, setRun] = useState<Run | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [busy, setBusy] = useState(true);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');

  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  useEffect(() => {
    const controller = new AbortController();
    async function latest() {
      try {
        const response = await fetch('/api/mail-tests/latest?qq=' + qq.id + '&netease=' + netease.id, {signal: controller.signal});
        if (!response.ok) throw new Error();
        const {run: saved} = await response.json();
        if (saved) {setRun(saved); setId(saved.run_id); setExisting(true);}
        setReady(true);
      } catch { if (!controller.signal.aborted) setError('读取测试记录失败，请重新加载页面'); }
      finally { if (!controller.signal.aborted) setBusy(false); }
    }
    void latest();
    return () => controller.abort();
  }, [qq.id, netease.id]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const form = event.currentTarget;
    const data = new FormData(form);
    form.reset();
    const body = JSON.stringify({qq: qq.id, netease: netease.id, runId: id,
      qqCode: String(data.get('qqCode') ?? '').trim() || undefined, neteaseCode: String(data.get('neteaseCode') ?? '').trim() || undefined});
    setBusy(true);
    setError('');
    let deadlineTimer: number | undefined;
    let startedAt = 0;
    let nextTick = 0;
    let action = existing ? 'inspect' : 'send';
    try {
      while (!controller.signal.aborted) {
        const response = await fetch('/api/mail-tests/' + action, {
          method: 'POST', headers: {'Content-Type':'application/json','X-MailDesk-Request':'web'},
          body, signal: controller.signal
        });
        if (!response.ok) {
          if (response.status === 409 || response.status >= 500) setExisting(true);
          const info = await response.json();
          throw new Error(info.error ?? '测试请求失败');
        }
        const result: Report = await response.json();
        setRun(result.run); setReport(result); setExisting(true);
        const counts = [result.qqFolders.inbox, result.neteaseFolders.inbox, result.qqFolders.sent, result.neteaseFolders.sent];
        if (!counts.includes(0)) break;
        action = 'inspect';
        if (deadlineTimer === undefined) {
          startedAt = performance.now();
          deadlineTimer = window.setTimeout(() => controller.abort(), pollWindowMs);
        }
        // Skip missed ticks when an IMAP check takes longer than one interval.
        const elapsed = performance.now() - startedAt;
        nextTick = Math.max(nextTick + pollIntervalMs, (Math.floor(elapsed / pollIntervalMs) + 1) * pollIntervalMs);
        if (nextTick >= pollWindowMs) break;
        await waitForPoll(Math.ceil(nextTick - elapsed), controller.signal);
        if (performance.now() - startedAt >= pollWindowMs) break;
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof TypeError) setExisting(true);
        setError(failure instanceof TypeError ? '连接中断，请复查同一测试编号' :
          failure instanceof Error ? failure.message : '请求失败');
      }
    } finally {
      window.clearTimeout(deadlineTimer);
      active.current = null;
      setBusy(false);
    }
  }

  return <>
    <p className="test-note">{existing ? '复查本轮测试的收件箱和已发送文件夹。' : '所选的两个邮箱会各向对方发送一封带测试编号的邮件。'}</p>
    <form className="pair-form" onSubmit={submit}>
      {qq.canTestWithCredential ? <small>{qq.address} 使用已配置的邮箱凭据</small> :
        <label>{qq.address} 的授权码<input name="qqCode" type="password" autoComplete="off" required maxLength={256}/></label>}
      {netease.canTestWithCredential ? <small>{netease.address} 使用已配置的邮箱凭据</small> :
        <label>{netease.address} 的授权码<input name="neteaseCode" type="password" autoComplete="off" required maxLength={256}/></label>}
      <button aria-busy={busy} disabled={!ready || busy} className="primary">
        {busy ? '处理中…' : existing ? '仅复查收件箱和已发送' : '确认互发两封测试邮件'}
      </button>
    </form>
    {error && <p role="alert">{error}</p>}
    {(existing || run) && <div className="test-report" aria-live="polite">
      <small>测试编号 {id}</small>
      {run && <><p>{qq.address} → {netease.address} · {submission[run.qq_state]}<br/>{netease.address} → {qq.address} · {submission[run.netease_state]}</p></>}
      {report && <table className="mail-results">
        <caption>最近检查 · {new Date(report.checkedAt).toLocaleTimeString()}</caption>
        <thead><tr><th>邮箱</th><th>收到对方邮件</th><th>自己的已发送副本</th></tr></thead>
        <tbody>{([[qq.address,report.qqFolders],[netease.address,report.neteaseFolders]] as const).map(([name,folders]) =>
          <tr key={name}><th>{name}</th><td>{count(folders.inbox)}</td><td>{count(folders.sent)}{folders.sentPath && ' · '+folders.sentPath}</td></tr>)}</tbody>
      </table>}
      <small>投递或文件夹索引可能延迟。可稍后复查，也可在邮箱官网搜索测试编号。</small>
      <button type="button" disabled={busy} onClick={() => {
        setId(crypto.randomUUID()); setRun(null); setExisting(false); setReport(null); setError('');
      }}>准备新一轮测试</button>
    </div>}
  </>;
}

export function MailTest({accounts}: {accounts: Account[]}) {
  const qqs = accounts.filter(a => a.provider === 'qq'), neteaseAccounts = accounts.filter(a => a.provider === '163');
  const [qqId,setQq] = useState(0), [neteaseId,setNetease] = useState(0);
  const qq = qqs.find(a => a.id === qqId) ?? qqs[0];
  const netease = neteaseAccounts.find(a => a.id === neteaseId) ?? neteaseAccounts[0];
  if (!qq || !netease) return <p className="empty">{accounts.length<2?'登记至少两个邮箱后，可在这里查看可用的测试组合。':'当前没有可用的双向测试组合。你可以在「已登记邮箱」中分别测试连接。'}</p>;
  return <>
    <div className="pair-selectors">
      <label>测试邮箱一<select value={qq.id} onChange={e => setQq(Number(e.target.value))}>{qqs.map(a => <option key={a.id} value={a.id}>{a.address}</option>)}</select></label>
      <label>测试邮箱二<select value={netease.id} onChange={e => setNetease(Number(e.target.value))}>{neteaseAccounts.map(a => <option key={a.id} value={a.id}>{a.address}</option>)}</select></label>
    </div>
    <PairTest key={qq.id+'-'+netease.id} qq={qq} netease={netease}/>
  </>;
}
