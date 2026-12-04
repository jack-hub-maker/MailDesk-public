import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkFact,settlementResult} from '../dist/server/settlement-evidence.js';

const period={from:'2026-11',through:'2026-11'};
function statement(id,amount='100.20',currency='CNY',number='A01',periodQuote='结算期间 2026年11月'){
  const quote='结算金额 '+currency+' '+amount;
  const fields={number,amount,currency,issuer:'示例公司',currencyQuote:quote,periodQuote,quote};
  const doc={source:id,account:'example',sender:'sender',name:'结算单.pdf',text:[fields.issuer,number,periodQuote,quote].join('\n')};
  return {doc,fields,fact:checkFact(doc,fields)};
}
test('跨邮箱重复单、跨期、缺失金额和多币种分开计算',()=>{
  const pending=[{source:'8',name:'扫描件',reason:'未识别金额'}];
  const facts=[statement('1').fact,statement('2').fact,statement('3','0.10','CNY','A02').fact,
    statement('4','-0.01','CNY','A03').fact,statement('5','25.00','USD','A04').fact,
    statement('6','50','CNY','A05','2026年10月').fact,statement('7','15','CNY','A06','2026年10月 至 2026年11月').fact];
  const r=settlementResult(facts,pending,period,'total');
  assert.match(r.answer,/小计/);assert.match(r.answer,/CNY 100.29/);assert.match(r.answer,/USD 25.00/);
  assert.equal(r.rows.length,4);assert.equal(r.duplicates,1);assert.equal(r.outside,1);assert.equal(r.issues.length,2);
  assert.match(settlementResult(facts,[],period,'largest').answer,/CNY 100.20/);
  assert.match(settlementResult(facts,[],period,'monthly').answer,/2026-11 · CNY 100.29/);
});
test('不采信无出处的金额、币种和单号，冲突版本待核对',()=>{
  const {doc,fields,fact}=statement('1');
  for(const changes of [{amount:'10.20'},{currency:'USD'},{number:'made-up'},{quote:'无此引文'}])
    assert.equal(checkFact(doc,{...fields,...changes}),null);
  const r=settlementResult([fact,statement('2','345').fact],[],period,'total');
  assert.equal(r.rows.length,0);assert.equal(r.issues.length,2);
});
