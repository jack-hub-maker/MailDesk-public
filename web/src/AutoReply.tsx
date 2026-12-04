import { useEffect, useRef, useState } from 'react';
import { CalendarDays, Reply } from 'lucide-react';
import type { InboxAccount } from './Inbox';
import { request } from './inbox-request';
import { OriginalMail } from './OriginalMail';
import './auto-reply.css';

type Audience='important'|'all';
interface Rule {enabled:boolean;version:number;audience:Audience;text:string;starts:string|null;ends:string|null;notice:string}
interface Event {originalAvailable:boolean;text:string|null;messageId:string;subject:string;version:number;target:string|null;updated:string;state:keyof typeof states;detail:string}
interface Data {rule:Rule;baselineReady:boolean;events:Event[]}
interface Sample {id:string;subject:string;from:{address:string}}
const states={pending:'待处理',skipped:'已跳过',sending:'提交中',sent:'已回复',failed:'发送失败',unknown:'结果待核对',submitted:'已提交'};
const showTime=(value:string)=>new Date(value).toLocaleString('zh-CN',{hour12:false});
const ruleTime=new Intl.DateTimeFormat('zh-CN',{
  year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'
});
function formatRuleTime(value:string) {return ruleTime.format(new Date(value));}

function RuleTimeField({label,empty,value,onChange}:{
  label:string;empty:string;value:string;onChange:(value:string)=>void;
}) {
  return <label>{label}<span className="rule-time-field">
    <input type="datetime-local" step={60} value={value} onChange={e=>onChange(e.target.value)}
      aria-label={label} aria-describedby="auto-reply-time-hint"/>
    <span className="rule-time-display" data-empty={!value} aria-hidden="true">
      {value?formatRuleTime(value):empty}<CalendarDays size={16}/>
    </span>
  </span></label>;
}
function localInput(value:string|null) {
  if (!value) return '';
  const date=new Date(value);
  return new Date(+date-date.getTimezoneOffset()*60000).toISOString().slice(0,16);
}
const post=(body:unknown)=>({method:'POST',headers:{'X-MailDesk-Request':'web','Content-Type':'application/json'},body:JSON.stringify(body)});
type Props={account:InboxAccount;onExpired:()=>void;reload:()=>Promise<void>};

function Settings({account,onExpired,reload,close}:Props & {close:()=>void}) {
  const modal=useRef<HTMLDialogElement>(null);
  const path='accounts/'+account.id+'/auto-reply';
  const [data,setData]=useState<Data|null>(null),[samples,setSamples]=useState<Sample[]>([]);
  const [audience,setAudience]=useState<Audience>('important'),[text,setText]=useState('');
  const [starts,setStarts]=useState(''),[ends,setEnds]=useState('');
  const [sample,setSample]=useState(''),[preview,setPreview]=useState<{reason:string;target:string|null}|null>(null);
  const [original,setOriginal]=useState(''),[review,setReview]=useState(false);
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [revision,refresh]=useState(0);
  const zone=Intl.DateTimeFormat().resolvedOptions().timeZone;
  useEffect(()=>{modal.current?.showModal();},[]);
  useEffect(()=>{
    const controller=new AbortController();
    const options={signal:controller.signal};
    Promise.all([request<Data>(path,onExpired,options),request<{items:Sample[]}>('messages?accountId='+account.id+'&limit=50',onExpired,options)])
      .then(([view,list])=>{
        if (controller.signal.aborted) return;
        setData(view);setSamples(list.items);setText(view.rule.text);setAudience(view.rule.audience);
        setStarts(view.rule.starts && Date.parse(view.rule.starts)>Date.now()?localInput(view.rule.starts):'');setEnds(localInput(view.rule.ends));
      }).catch(e=>{if (!controller.signal.aborted) setError(e.message);});
    return ()=>controller.abort();
  },[path,account.id,onExpired,revision]);
  async function save(enabled:boolean) {
    if (!data || busy) return;
    setBusy(true);setError('');
    try {
      await request(path,onExpired,post({version:data.rule.version,enabled,audience,text,
        starts:starts?new Date(starts).toISOString():null,ends:ends?new Date(ends).toISOString():null}));
      setReview(false);setPreview(null);setNotice(enabled?'规则已保存':'自动回复已停用');
      setData(null);refresh(n=>n+1);await reload();
    } catch(e) {setError((e as Error).message);}
    finally {setBusy(false);}
  }
  async function simulate() {
    setBusy(true);setError('');setPreview(null);
    try {setPreview(await request(path+'/preview',onExpired,post({messageId:sample,audience})));}
    catch(e) {setError((e as Error).message);}
    finally {setBusy(false);}
  }
  return <dialog className="auto-reply-dialog" ref={modal} aria-labelledby="auto-reply-title" onClose={close} onCancel={e=>{if (busy) e.preventDefault();}}>
    <header><div><h2 id="auto-reply-title">自动回复</h2><small>{account.address}</small></div><button disabled={busy} onClick={close}>关闭</button></header>
    {error && <p role="alert">{error} <button disabled={busy} onClick={()=>{setError('');setReview(false);refresh(n=>n+1);}}>重新读取设置</button></p>}
    {notice && <p role="status">{notice}</p>}
    {!data && !error && <p role="status">正在读取设置…</p>}
    {data && <>{data.rule.notice && <p role="status">{data.rule.notice}</p>}
      {data.rule.enabled && data.rule.starts && <p>已保存的生效时间 · {formatRuleTime(data.rule.starts)} 至 {data.rule.ends?formatRuleTime(data.rule.ends):'手动停用'}（{zone}）</p>}
      <form onSubmit={e=>{
        e.preventDefault();setError('');
        if (ends && +new Date(ends)<=Math.max(Date.now(),starts?+new Date(starts):0)) {setError('结束时间须晚于生效时间');return;}
        if (review) void save(true);else setReview(true);
      }}>
        {review?<section aria-label="确认规则">
          <h3>确认自动回复规则</h3>
          <p>{audience==='important'?'仅重要联系人':'所有直接来信'} · 每个回信地址 24 小时内最多一次，全邮箱最多 100 封</p>
          <p>{starts?formatRuleTime(starts):'立即生效'} 至 {ends?formatRuleTime(ends):'手动停用'}（{zone}）</p>
          <div className="auto-reply-text">{text}</div>
        </section>:<fieldset disabled={busy} onChange={()=>{setPreview(null);setNotice('');}}>
          <label>回复对象<select value={audience} onChange={e=>setAudience(e.target.value as Audience)}><option value="important">仅重要联系人</option><option value="all">所有直接来信</option></select></label>
          <small>仅处理直接发给本邮箱的新信。每个回信地址 24 小时内最多一次，每个邮箱同期最多 100 封。</small>
          <div className="auto-reply-times">
            <RuleTimeField label="开始时间" empty="立即生效" value={starts} onChange={setStarts}/>
            <RuleTimeField label="结束时间" empty="手动停用" value={ends} onChange={setEnds}/>
          </div>
          <small id="auto-reply-time-hint">时区 {zone}。开始留空即生效，结束留空则持续到手动停用。{!data.baselineReady && '首次收信完成后开始处理新信。'}</small>
          <label>回复正文<textarea value={text} onChange={e=>setText(e.target.value)} required maxLength={4000} rows={4}/></label>
          <details><summary>用历史来信试算</summary>
            <label>最近来信<select value={sample} onChange={e=>setSample(e.target.value)}><option value="">选择一封来信</option>
              {samples.map(m=><option key={m.id} value={m.id}>{m.subject||'无主题'} · {m.from?.address}</option>)}</select></label>
            <small>按当前设置检查匹配条件，忽略历史来信的时间。试算不会发信。</small>
            <button type="button" disabled={!sample||!text.trim()} onClick={()=>void simulate()}>试算</button>
            {preview && <div role="status">{preview.reason?'会跳过 · '+preview.reason:'会回复给 '+preview.target}
              {!preview.reason && <div className="auto-reply-text">{text}</div>}</div>}
          </details>
        </fieldset>}
        <div className="auto-reply-actions">
          {review && <button disabled={busy} type="button" onClick={()=>setReview(false)}>返回编辑</button>}
          {data.rule.enabled && !review && <button disabled={busy} type="button" onClick={()=>void save(false)}>停用规则</button>}
          <button className="primary" disabled={busy||!text.trim()}>{review?'确认启用':data.rule.enabled?'核对修改':'核对并启用'}</button>
        </div>
      </form>
      <section><header><h3>最近记录</h3><button disabled={busy} onClick={async()=>{
        setBusy(true);try {const view=await request<Data>(path,onExpired);setData({...data,events:view.events});}
        catch(e){setError((e as Error).message);}finally{setBusy(false);}
      }}>刷新记录</button></header>
      {!data.events.length && <p>暂无处理记录</p>}
      {data.events.map(event=><article key={event.messageId}><strong>{states[event.state]} · {event.subject||'无主题'}</strong>
        <small>{showTime(event.updated)} · 规则 v{event.version}{event.target?' · '+event.target:''}</small>
        {event.detail && event.state!=='sending' && <p>{event.detail}</p>}
        {event.text && <details><summary>查看回复正文</summary><div className="auto-reply-text">{event.text}</div></details>}
        <button disabled={!event.originalAvailable} onClick={()=>setOriginal(original===event.messageId?'':event.messageId)}>{!event.originalAvailable?'原信已移出收件箱':original===event.messageId?'收起原信':'查看原信'}</button>
        {original===event.messageId && <OriginalMail id={original} onExpired={onExpired}/>}</article>)}</section>
    </>}
  </dialog>;
}

export function AutoReply(props:Props) {
  const [open,setOpen]=useState(false);
  return <><button type="button" className="account-auto-reply" aria-haspopup="dialog" onClick={()=>setOpen(true)}><Reply size={14} aria-hidden="true"/>自动回复</button>
    {open && <Settings {...props} close={()=>setOpen(false)}/>}</>;
}
