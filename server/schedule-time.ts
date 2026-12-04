// Use the selected zone's wall clock, including half-hour offsets and DST transitions.
export function nextScheduleHour(now:number,zone:string) {
  const clock=new Intl.DateTimeFormat('en-GB',{timeZone:zone,minute:'2-digit'});
  let instant=Math.floor(now/60_000)*60_000+60_000;
  while (Number(clock.format(instant))!==0) instant+=60_000;
  return instant;
}
