import { useEffect, useMemo, useState } from 'react';
import { nextScheduleHour } from '../../server/schedule-time';

export function scheduledLink(id:string,accountId:number) {
  return '/inbox?folder=scheduled&account='+accountId+'&plan='+encodeURIComponent(id);
}
export interface Timing {at:string;zone:string;pauseOnReply:boolean}
export function formatScheduled(at:string,zone:string) {
  return new Intl.DateTimeFormat('zh-CN',{timeZone:zone,year:'numeric',month:'long',day:'numeric',
    hour:'2-digit',minute:'2-digit',hour12:false,timeZoneName:'shortOffset'}).format(new Date(at));
}
const two=(n:number)=>String(n).padStart(2,'0');
function localDay(d:Date) {
  return [d.getFullYear(),two(d.getMonth()+1),two(d.getDate())].join('-');
}
function preset(monday:boolean) {
  const date=new Date();
  date.setDate(date.getDate()+(monday?(8-date.getDay())%7||7:1));
  date.setHours(9,0,0,0);
  return +date;
}
interface Hour {start:number;label:string;minutes:number[]}
function availableHours(day:string,earliest:number) {
  const start=new Date(day+'T00:00'),end=new Date(start);
  if (!Number.isFinite(+start) || day!==localDay(start)) return [];
  end.setDate(end.getDate()+1);
  end.setHours(0,0,0,0);
  const hours:Hour[]=[];
  // Group real local minutes. Skipped hours disappear and a repeated hour has two distinct instants.
  for (let t=Math.max(+start,earliest);t<+end;t+=60_000) {
    const date=new Date(t),previous=hours.at(-1);
    if (!previous || date.getHours()!==new Date(previous.start).getHours() || date.getTimezoneOffset()!==new Date(previous.start).getTimezoneOffset()) {
      hours.push({start:t,label:two(date.getHours()),minutes:[]});
    }
    hours[hours.length-1].minutes.push(t);
  }
  return hours;
}
export function ScheduleTime({initial,allowPause,busy,onConfirm,onClose}:{
  initial?:string;allowPause:boolean;busy:boolean;onConfirm:(value:Timing)=>void;onClose:()=>void;
}) {
  const zone=Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [earliest,setEarliest]=useState(()=>nextScheduleHour(Date.now(),zone));
  const [at,setAt]=useState(()=>initial && Date.parse(initial)>=earliest?Math.floor(Date.parse(initial)/60_000)*60_000:earliest);
  const [day,setDay]=useState(()=>localDay(new Date(at)));
  const [pause,setPause]=useState(false);
  useEffect(()=>{
    function refresh() {setEarliest(nextScheduleHour(Date.now(),zone));}
    const timer=window.setTimeout(refresh,Math.max(0,earliest-Date.now()));
    window.addEventListener('focus',refresh);
    document.addEventListener('visibilitychange',refresh);
    return ()=>{clearTimeout(timer);window.removeEventListener('focus',refresh);document.removeEventListener('visibilitychange',refresh);};
  },[earliest,zone]);
  const hours=useMemo(()=>availableHours(day,earliest),[day,earliest]);
  const hour=hours.find(h=>h.minutes.includes(at));
  const compact=(instant:number)=>new Intl.DateTimeFormat('zh-CN',{timeZone:zone,month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}).format(instant);
  function choose(instant:number) {setAt(instant);setDay(localDay(new Date(instant)));}
  function changeDay(value:string) {
    setDay(value);
    const choices=availableHours(value,earliest);
    const old=new Date(at);
    const target=choices.find(h=>new Date(h.start).getHours()===old.getHours())??choices[0];
    if (target) setAt(target.minutes.find(t=>new Date(t).getMinutes()===old.getMinutes())??target.start);
  }
  function confirm() {
    const min=nextScheduleHour(Date.now(),zone);
    setEarliest(min);
    if (hour && at>=min) onConfirm({at:new Date(at).toISOString(),zone,pauseOnReply:pause});
  }
  return <fieldset className="schedule-time" disabled={busy} onKeyDown={e=>{
    if (e.key==='Escape') {e.stopPropagation();e.preventDefault();onClose();}
    if (e.key==='Enter' && e.target instanceof HTMLInputElement) e.preventDefault();
  }}>
    <legend className="schedule-legend">发送时间</legend>
    <div className="schedule-header"><strong aria-hidden="true">发送时间</strong><small>{zone}</small></div>
    <div className="schedule-presets">{([[earliest,'最近整点'],[preset(false),'明早 09:00'],[preset(true),'下周一 09:00']] as const).map(([time,label])=>
      <button type="button" key={label} aria-pressed={Boolean(hour && at===time)} onClick={()=>choose(time)}>{label}</button>)}</div>
    <div className="schedule-fields"><label>日期<input type="date" min={localDay(new Date(earliest))} value={day} onChange={e=>changeDay(e.target.value)}/></label>
      <label>小时<select value={hour?.start??''} onChange={e=>{
        const h=hours.find(item=>item.start===Number(e.target.value));
        if (h) setAt(h.minutes.find(t=>new Date(t).getMinutes()===new Date(at).getMinutes())??h.start);
      }}>
        {!hour && <option value="">请选择</option>}{hours.map(h=><option key={h.start} value={h.start}>{h.label}
          {hours.some(other=>other!==h && other.label===h.label)?' '+new Intl.DateTimeFormat('en',{timeZone:zone,timeZoneName:'shortOffset'}).formatToParts(h.start).find(p=>p.type==='timeZoneName')?.value:''}</option>)}</select></label>
      <label>分钟<select value={hour?at:''} disabled={!hour} onChange={e=>setAt(Number(e.target.value))}>
        {!hour && <option value="">—</option>}{hour?.minutes.map(t=><option key={t} value={t}>{two(new Date(t).getMinutes())}</option>)}</select></label></div>
    <small className="schedule-hint" role="status">最早可选 {compact(earliest)}</small>
    {allowPause && <label className="schedule-pause"><input type="checkbox" checked={pause} onChange={e=>setPause(e.target.checked)}/>
      <span>若同一会话有新回信，暂停发送{pause && <small>发送前会同步此邮箱，无法核查时也会暂停。</small>}</span></label>}
    <div className="schedule-actions"><button type="button" onClick={onClose}>返回</button>
      <button type="button" className="primary" disabled={!hour} onClick={confirm}>
        {busy?'正在保存…':hour?'安排在 '+compact(at)+' 发送':'确认安排'}</button></div>
  </fieldset>;
}
