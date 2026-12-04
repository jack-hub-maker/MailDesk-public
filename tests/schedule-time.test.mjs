import assert from 'node:assert/strict';
import {test} from 'node:test';
import {nextScheduleHour} from '../dist/server/schedule-time.js';

test('按发送时区取下一个整点，含整点、跨日与夏令时',()=>{
  for (const [zone,now,expected] of [
    ['Asia/Shanghai','2026-12-01T15:45:00+08:00','2026-12-01T16:00:00+08:00'],
    ['Asia/Shanghai','2026-12-01T16:00:00+08:00','2026-12-01T17:00:00+08:00'],
    ['Asia/Shanghai','2026-12-01T23:59:59+08:00','2026-12-02T00:00:00+08:00'],
    ['Asia/Kathmandu','2026-12-01T15:45:00+05:45','2026-12-01T16:00:00+05:45'],
    ['America/New_York','2026-03-08T01:45:00-05:00','2026-03-08T03:00:00-04:00'],
    ['America/New_York','2026-11-01T01:45:00-04:00','2026-11-01T01:00:00-05:00'],
  ]) assert.equal(nextScheduleHour(Date.parse(now),zone),Date.parse(expected));
});
