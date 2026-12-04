import { useCallback, useEffect, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, ArrowRightLeft, Check, ChevronDown, CirclePlus, MessagesSquare, Database, Inbox, LayoutGrid, Layers3, LogOut, Mail, RefreshCw, Server, UserRound } from 'lucide-react';
import { mailProviders } from '../../server/mail-providers';
import { MailboxAsk } from './MailboxAsk';
import { AuthForm } from './AuthForm';
import { Brand, MailArtwork, RepositoryLink } from './Brand';
import './style.css';
import { MailTest } from './MailTest';
import { AddMailbox, MailRegistration } from './MailRegistration';
import { RemoveMailbox } from './RemoveMailbox';
import { MailConnection } from './MailConnection';

import { Inbox as UnifiedInbox, SyncControl, SyncStatus } from './Inbox';
import { AutoReply } from './AutoReply';
import type { InboxAccount } from './Inbox';

interface Status {
  username: string;
  mysql: boolean;
  redis: boolean;
  workerHeartbeat: string | null;
  accounts: InboxAccount[];
}

function post(path: string, body: object) {
  return fetch('/api/' + path, {method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-MailDesk-Request': 'web'
  }, body: JSON.stringify(body)});
}

function AccountControls({username, busy, loggingOut, logout}:{username:string; busy:boolean; loggingOut:boolean; logout:()=>void}) {
  const [open,setOpen]=useState(false);
  const container=useRef<HTMLDivElement>(null);
  const trigger=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    if (!open) return;
    const closeOutside=(event:PointerEvent)=>{
      if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false);
    };
    const layout=window.matchMedia('(max-width: 700px)');
    const close=()=>setOpen(false);
    document.addEventListener('pointerdown',closeOutside);
    layout.addEventListener('change',close);
    return ()=>{
      document.removeEventListener('pointerdown',closeOutside);
      layout.removeEventListener('change',close);
    };
  },[open]);
  return <div className="identity" ref={container}
    onBlur={e=>{if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);}}
    onKeyDown={e=>{if (open && e.key==='Escape') {setOpen(false);trigger.current?.focus();}}}>
    <RepositoryLink placement="desktop"/>
    <span className="avatar desktop-avatar" aria-hidden="true"><UserRound size={16}/></span>
    <button type="button" className="account-trigger" aria-expanded={open} aria-controls="account-actions" ref={trigger}
      onClick={()=>setOpen(!open)}><span className="avatar" aria-hidden="true"><UserRound size={16}/></span>账户<ChevronDown size={13} aria-hidden="true"/></button>
    <div className="identity-actions" id="account-actions">
      <span className="username">{username}</span>
      <RepositoryLink placement="menu"/>
      <button className="logout" onClick={logout} disabled={busy} aria-busy={loggingOut}><LogOut size={16}/>{loggingOut?'退出中…':'退出'}</button>
    </div>
  </div>;
}

function App() {
  const [status, setStatus] = useState<Status | null>(null);
  const [action,setAction]=useState<'refresh'|'logout'|null>('refresh');
  const busy=action!==null;
  const [error, setError] = useState('');
  const [removed,setRemoved]=useState('');

  const [initializing, setInitializing] = useState(true);

  const [path,setPath] = useState(() => location.pathname);
  useEffect(() => {
    const readPath = () => setPath(location.pathname);
    window.addEventListener('popstate', readPath);
    return () => window.removeEventListener('popstate', readPath);
  }, []);

  function navigate(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const target = event.currentTarget.pathname;
    if (location.pathname === target && !location.hash && !location.search) return;
    history.pushState(null, '', target);
    setPath(target);
    window.scrollTo(0, 0);
  }

  const latest = useRef(0);
  const expired = useCallback(() => {
    latest.current++; setStatus(null); setRemoved('');
  }, []);
  const load = useCallback(async () => {
    const version = ++latest.current;
    const response = await fetch('/api/status', {cache: 'no-store'});
    if (version !== latest.current) return;
    if (response.status === 401) { expired(); return; }
    if (!response.ok) throw new Error('获取状态失败，请重试');
    const data:Status = await response.json();
    if (version === latest.current) setStatus(data);
  }, [expired]);
  const session = status?.username;
  const syncing = status?.accounts.some(a=>['queued','syncing'].includes(a.sync.state));
  useEffect(() => {
    if (!session) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void load().catch(()=>{});
    }, syncing ? 2500 : 15000);
    return () => clearInterval(timer);
  }, [session,syncing,load]);

  async function perform(run: () => Promise<void>, kind:'refresh'|'logout'='refresh') {
    setAction(kind);
    setError('');
    try { await run(); } catch (failure) {
      setError(failure instanceof Error ? failure.message : '请求失败，请重试');
    } finally { setAction(null); }
  }

  useEffect(() => { void perform(load).finally(() => setInitializing(false)); }, []);

  async function logout() {
    await perform(async () => {
      const response = await post('logout', {});
      if (!response.ok && response.status !== 401) throw new Error('退出失败，请重试');
      expired();
      history.replaceState(null, '', '/');
      setPath('/');
    },'logout');
  }

  const defaultInbox = location.hash !== '#ews-check' && status?.accounts.some(a=>a.sync.state!=='unconfigured');
  const entry = path === '/' || path === '/index.html';
  const inboxOpen = path === '/inbox' || (entry && Boolean(defaultInbox));
  useEffect(() => {
    if (status && entry && location.pathname === path) {
      const target = inboxOpen ? '/inbox' : '/workspace';
      history.replaceState(null, '', target + location.search + location.hash);
      setPath(target);
    }
  }, [status, entry, inboxOpen, path]);

  if (initializing) return <main className="loading"><Brand/><span role="status">正在打开工作台…</span></main>;

  if (!status) return <main className="login-page">
    <div className="login-shell">
      <div className="login-visual dark-surface">
        <Brand/>
        <MailArtwork/>
        <div className="login-intro"><h2>邮箱工作台</h2><p>在一处管理你的多个邮箱。</p></div>
      </div>
      <div className="login-panel">
        <AuthForm post={post} onSignedIn={load} initialError={error}/>
      </div>
    </div>
  </main>;

  const services = [
    {name: 'MySQL', Icon: Database, online: status.mysql},
    {name: 'Redis', Icon: Layers3, online: status.redis},
    {name: 'Worker', Icon: Server, online: !!status.workerHeartbeat}
  ];

  return <>
    <header className="topbar"><div className="topbar-inner">
      <Brand/>
      <nav className="workspace-nav" aria-label="主导航">
        <a href="/workspace" aria-current={!inboxOpen && path!=='/ask' ? 'page' : undefined} onClick={navigate}><LayoutGrid size={15}/>工作台</a>
        <a href="/inbox" aria-current={inboxOpen ? 'page' : undefined} onClick={navigate}><Inbox size={16}/>统一收件箱</a>
        <a href="/ask" aria-current={path==='/ask' ? 'page' : undefined} onClick={navigate}><MessagesSquare size={16}/>问邮箱</a>
      </nav>
      <AccountControls key={path} username={status.username} busy={busy} loggingOut={action==='logout'} logout={logout}/>
    </div></header>
    {path==='/ask' ? <MailboxAsk key={status.username} onExpired={expired}/> : inboxOpen ? <UnifiedInbox username={status.username} accounts={status.accounts} reload={load} onExpired={expired}/> : !status.accounts.length ? <main className="dashboard first-connection">
      <section className="card registration" id="ews-check">
        <div className="card-heading"><h1><CirclePlus size={22}/>连接你的第一个邮箱</h1></div>
        {removed && <p className="empty" role="status">已移除 {removed}</p>}
        <MailRegistration key={status.username} username={status.username} accounts={status.accounts} reload={load}/>
      </section>
    </main> : <main className="dashboard">
      <div className="hero">
        <div className="hero-copy"><h1>邮箱工作台</h1><p>管理邮箱账号，检查连接与邮件收发。</p>
          <div className="hero-meta"><span><Mail/>已登记 {status.accounts.length} 个邮箱</span><span><Activity/>{services.filter(service => service.online).length} / 3 服务在线</span></div>
        </div>
        <MailArtwork/>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="dashboard-grid">
        <div className="card-column">
        <section className="card accounts">
          <div className="card-heading"><h2><span className="section-icon"><Inbox/></span>已登记邮箱</h2>
            <button className="quiet" aria-busy={action==='refresh'} disabled={busy} onClick={() => perform(load)}><RefreshCw size={14}/>{action==='refresh' ? '刷新中…' : '刷新'}</button></div>
          <AddMailbox key={status.username} username={status.username} accounts={status.accounts} reload={load}/>
          {removed && !status.accounts.some(a=>a.address===removed) && <p className="empty" role="status">已移除 {removed}</p>}
          {status.accounts.map(account => <div className="account-row" key={account.id}>
            <div className="account-id">
              <span className={'provider '+account.provider} aria-hidden="true">{mailProviders[account.provider].badge}</span>
              <div className="account-copy">
                <strong title={account.address}>{account.address}</strong>
                <div className="account-meta">
                  <small>{account.provider==='custom' ? account.address.split('@').pop() : mailProviders[account.provider].label}</small>
                  <SyncStatus sync={account.sync} compact/>
                  {account.autoStatus && <small className="account-rule-status">自动回复 · {account.autoStatus}</small>}
                </div>
              </div>
            </div>
            <div className="account-actions">
              <SyncControl account={account} reload={load} onExpired={expired} showStatus={false}/>
              <MailConnection account={account}/>
              <AutoReply account={account} onExpired={expired} reload={load}/>
              <RemoveMailbox account={account} onExpired={expired} onRemoved={()=>{
                latest.current++;
                setStatus(current=>current && {...current,accounts:current.accounts.filter(a=>a.id!==account.id)});
                setRemoved(account.address);
              }}/>
            </div>
          </div>)}
        </section>
        <section className="card tests">
          <div className="card-heading"><h2><span className="section-icon"><ArrowRightLeft/></span>双向收发测试</h2></div>
          <MailTest accounts={status.accounts}/>
        </section>
        </div>
        <div className="card-column">
        <section className="card services">
          <div className="card-heading"><h2><span className="section-icon"><Activity/></span>基础服务</h2></div>
          {services.map(({name, Icon, online}) => <div className="service" key={name}>
            <span><Icon size={16}/>{name}</span><span className={'status '+(online ? 'up' : '')}>{online && <Check size={12}/>} {online ? '在线' : '未就绪'}</span>
          </div>)}
        </section>
        </div>
      </div>
    </main>}
  </>;
}

createRoot(document.getElementById('root')!).render(<App />);
