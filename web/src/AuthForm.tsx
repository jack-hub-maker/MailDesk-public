import { useEffect, useRef, useState } from 'react';
import { RepositoryLink } from './Brand';
import type { FormEvent } from 'react';
import { ArrowRight, Eye, EyeOff, LockKeyhole, Mail, UserRound } from 'lucide-react';

export function AuthForm({ post, onSignedIn, initialError }: {
  post: (path: string, data: object) => Promise<Response>;
  onSignedIn: () => Promise<void>;
  initialError: string;
}) {
  const [register, setRegister] = useState(false);
  const [busy, setBusy] = useState<'code' | 'submit' | null>(null);
  const [error, setError] = useState(initialError);
  const [notice, setNotice] = useState('');
  const [visible, setVisible] = useState(false);
  const [remaining, setRemaining] = useState(0);
  const identity = useRef<HTMLInputElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!remaining) return;
    const id = window.setTimeout(() => setRemaining(remaining - 1), 1000);
    return () => clearTimeout(id);
  }, [remaining]);

  function switchMode() {
    setRegister(!register);
    setVisible(false);
    setNotice('');
    setError('');
  }

  async function sendCode() {
    const input = identity.current;
    if (!input?.reportValidity()) return;
    setBusy('code');
    setError('');
    setNotice('');
    try {
      const response = await post('register/code', { email: input.value.trim() });
      const data = await response.json();
      const retry = Number(data.retryAfter ?? response.headers.get('Retry-After'));
      if (retry > 0) setRemaining(retry);
      if (!response.ok) throw new Error(response.status === 429 ? '发送过于频繁，请稍后重试' : data.error || '验证码发送失败');
      setNotice(data.message);
      codeInput.current?.focus();
    } catch (e) {
      setError(e instanceof Error ? e.message : '网络请求失败，请重试');
    } finally { setBusy(null); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(event.currentTarget));
    setBusy('submit');
    setError('');
    try {
      const response = await post(register ? 'register' : 'login', body);
      if (response.status === 429) throw new Error('尝试次数较多，请稍后重试');
      if (!response.ok) throw new Error((await response.json()).error || '提交失败');
      await onSignedIn();
    } catch (e) {
      setError(e instanceof Error ? e.message : '网络请求失败，请重试');
    } finally { setBusy(null); }
  }

  return <div className="login-content">
    <h1>{register ? '注册一笺账号' : '登录一笺'}</h1>
    <p className="subtitle">{register ? '验证邮箱后，即可创建自己的工作台。' : '使用你的 MailDesk 账号进入工作台。'}</p>
    <form key={String(register)} onSubmit={submit}>
      <label>{register ? '邮箱' : '邮箱或用户名'}<span className="input-wrap">
        {register ? <Mail/> : <UserRound/>}
        <input ref={identity} type={register ? 'email' : 'text'} name={register ? 'email' : 'username'}
          autoComplete={register ? 'email' : 'username'} autoCapitalize="none" spellCheck={false}
          readOnly={busy !== null} placeholder={register ? '输入接收验证码的邮箱' : '输入邮箱或用户名'} required maxLength={254}/>
      </span></label>
      {register && <>
        <label htmlFor="registration-code">邮箱验证码</label>
        <div className="verification-row">
          <input id="registration-code" ref={codeInput} name="code" inputMode="numeric" pattern="[0-9]{6}"
            autoComplete="one-time-code" maxLength={6} required placeholder="6 位数字"/>
          <button type="button" aria-busy={busy==='code'} disabled={busy !== null || remaining > 0} onClick={sendCode}>
            {busy === 'code' ? '发送中…' : remaining ? remaining + ' 秒后重发' : '获取验证码'}</button>
        </div>
        {notice && <small role="status">{notice}</small>}
      </>}
      <label htmlFor="auth-password">{register ? '设置密码' : '密码'}</label>
      <div className="input-wrap password-wrap"><LockKeyhole/>
        <input id="auth-password" name="password" type={visible ? 'text' : 'password'}
          autoComplete={register ? 'new-password' : 'current-password'} minLength={register ? 8 : 1}
          placeholder={register ? '至少 8 个字符' : '输入密码'} required maxLength={256}/>
        <button type="button" className="reveal" aria-label={visible ? '隐藏密码' : '显示密码'}
          aria-pressed={visible} onClick={() => setVisible(!visible)}>{visible ? <EyeOff/> : <Eye/>}</button>
      </div>
      {error && <p role="alert">{error}</p>}
      <button className="primary login-action" aria-busy={busy==='submit'} disabled={busy !== null}>
        {busy === 'submit' ? (register ? '正在注册…' : '正在登录…') : (register ? '注册并登录' : '登录')}<ArrowRight size={17}/>
      </button>
    </form>
    <button type="button" className="auth-switch" disabled={busy !== null} onClick={switchMode}>
      {register ? '已有账号？去登录' : '没有账号？注册账号'}</button>
    <RepositoryLink placement="login"/>
  </div>;
}
