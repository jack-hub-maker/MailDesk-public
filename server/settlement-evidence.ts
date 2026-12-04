import {createHash} from 'node:crypto';

export interface Document {source:string;account:string;sender:string;name:string;key?:string;text:string}
export interface Reference {source:string;name:string;key?:string;quote:string}
export interface Fact {
  ref:Reference; account:string; issuer:string; number:string; month:string; endMonth:string;
  currency:string; cents:bigint; identity:string;
}
export interface Issue {source:string;name:string;reason:string;key?:string}
export interface Period {from:string;through:string}
export type View='total'|'monthly'|'largest';
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const compact=(s:string)=>s.normalize('NFKC').replace(/\s/g,'');
const money=/^-?(?:\d{1,3}(?:,\d{3})+|\d{1,16})(?:\.\d{1,2})?$/;
const denominations:Record<string,RegExp>={
  CNY:/人民币|CNY|RMB|(?<!港|美|欧|日|澳|加|新台|新加坡)元/i,USD:/USD|美元|US\$/i,
  HKD:/HKD|港元|港币/i,EUR:/EUR|欧元|€/i,JPY:/JPY|日元/i,GBP:/GBP|英镑|£/i
};
const label=/结算|应付|应收|实付|實付|应结|實結|settlement|amount\s*(due|payable)|net\s*(amount|pay)/i;
const monthsIn=(s:string)=>Array.from(s.matchAll(/(20\d{2})\s*[-年/.]\s*(1[0-2]|0?[1-9])(?=月|[-/.\s日]|$)/g),m=>m[1]+'-'+m[2].padStart(2,'0'));
export function checkFact(doc:Document,raw:Record<string,unknown>):Fact|null {
  const field=(name:string)=>typeof raw[name]==='string'?raw[name].trim():'';
  const quote=field('quote'), amount=field('amount').normalize('NFKC'), currency=field('currency');
  const source=compact(doc.text), amountEvidence=compact(quote);
  if (!quote || quote.length>600 || !source.includes(amountEvidence) || !money.test(amount) || !label.test(quote)) return null;
  const numericTokens:string[]=quote.normalize('NFKC').match(/-?\d+(?:,\d{3})*(?:\.\d+)?/g)??[];
  if (!numericTokens.includes(amount)) return null;
  const currencyQuote=field('currencyQuote');
  if (!Object.hasOwn(denominations,currency) || !currencyQuote || !source.includes(compact(currencyQuote)) || !denominations[currency].test(currencyQuote)) return null;
  if (/万[元美港欧]|千元|百万元|thousands?|millions?/i.test(quote+' '+currencyQuote)) return null;
  const number=field('number'), issuer=field('issuer'), periodQuote=field('periodQuote');
  if ((number&&!source.includes(compact(number))) || (issuer&&!source.includes(compact(issuer))) || (periodQuote&&!source.includes(compact(periodQuote)))) return null;
  const months=monthsIn(periodQuote);
  const shortEnd=periodQuote.match(/(?:至|到|~|～|—|[日号]\s*-)\s*(1[0-2]|0?[1-9])月/);
  if(shortEnd && months.length===1){
    const end=shortEnd[1].padStart(2,'0');
    const year=Number(months[0].slice(0,4))+(end<months[0].slice(5)?1:0);
    months.push(year+'-'+end);
  }
  const digits=amount.replace(/,/g,'').replace('-','').split('.');
  const cents=(BigInt(digits[0])*100n+BigInt((digits[1]||'').padEnd(2,'0')))*(amount.startsWith('-')?-1n:1n);
  const origin=issuer||doc.sender;
  return {ref:{source:doc.source,name:doc.name,key:doc.key,quote}, account:doc.account,issuer:origin,number,month:months[0]||'',endMonth:months.at(-1)||'',currency,cents,
    identity:number?'id:'+origin.toLowerCase()+'|'+number:'doc:'+digest(source)+'|'+amountEvidence};
}
const format=(v:bigint)=> (v<0n?'-':'')+(v<0n?-v:v).toString().padStart(3,'0').replace(/(\d{2})$/,'.$1');
export function settlementResult(facts:Fact[],issues:Issue[],period:Period,view:View) {
  const groups=new Map<string,Fact[]>();
  for(const f of facts){const group=groups.get(f.identity)??[];group.push(f);groups.set(f.identity,group);}
  const distinct:Fact[]=[];
  let duplicates=0,outside=0;
  for(const group of groups.values()){
    const f=group[0];
    if(group.some(g=>g.cents!==f.cents||g.currency!==f.currency||(g.month&&f.month&&g.month!==f.month)||(g.endMonth&&f.endMonth&&g.endMonth!==f.endMonth))){
      for(const g of group)issues.push({...g.ref,reason:'相同结算单的金额、币种或期间不一致，待核对'});continue;
    }
    duplicates+=group.length-1;
    const dated=group.find(g=>g.month)||f;
    if(period.from||period.through){
      if(!dated.month){issues.push({...f.ref,reason:'缺少可核实的结算期间'});continue;}
      if((period.from && dated.endMonth<period.from)||(period.through&&dated.month>period.through)){outside++;continue;}
      if((period.from&&dated.month<period.from)||(period.through&&dated.endMonth>period.through)){issues.push({...f.ref,reason:'跨期结算，无法分摊到查询期间'});continue;}
    }
    distinct.push(dated);
  }
  const signatures=new Map<string,Fact[]>();
  for(const f of distinct){
    const key=[f.currency,f.cents,f.month,f.endMonth].join('|');
    signatures.set(key,[...(signatures.get(key)||[]),f]);
  }
  const confirmed:Fact[]=[];
  for(const group of signatures.values()){
    const ambiguous=group.length>1 && group.some(f=>!f.number);
    for(const f of group){
      if(ambiguous&&!f.number)issues.push({...f.ref,reason:'同期间有同额记录且缺少单号，待排除重复'});
      else confirmed.push(f);
    }
  }
  const sums=new Map<string,bigint>();
  for(const f of confirmed){
    const bucket=(view==='monthly'?(f.month===f.endMonth?f.month||'期间未知':f.month+' 至 '+f.endMonth)+' · ':'')+f.currency;
    const prior=sums.get(bucket);
    sums.set(bucket,view==='largest'?(prior===undefined||f.cents>prior?f.cents:prior):(prior??0n)+f.cents);
  }
  const title=view==='largest'?'已核实的最大单笔':issues.length?'已核实小计':'合计';
  const answer=sums.size?title+'\n\n'+[...sums.entries()].sort().map(([k,v])=>'- **'+k+' '+format(v)+'**').join('\n'):'没有可计入的已核实金额。';
  const displayed=view==='largest'?confirmed.filter(f=>sums.get(f.currency)===f.cents):confirmed;
  return {answer,issues,duplicates,outside,rows:displayed.map(f=>({...f.ref,month:f.month===f.endMonth?f.month:f.month+' 至 '+f.endMonth,number:f.number,currency:f.currency,amount:format(f.cents)}))};
}
