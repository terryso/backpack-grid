'use strict';
// Synthetic data only. The research module has no order or live-account I/O.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { evaluateWindow, utcSecond, EVIDENCE } = require('../scripts/trail_window_research.cjs');

const start = Date.parse('2026-01-01T00:00:00Z'), ref = 'a'.repeat(64);
const timestamp = n => new Date(n).toISOString().slice(0, 19).replace('T', ' ');
function fixture() {
  return {
    symbol:'BTC_USDC_PERP',positionRef:ref,fromMs:start,toMs:start+300000,observedAtMs:start+301000,
    dataCompleteThroughMs:start+300000,candleSource:'backpack-mark-1s',
    candleSemantics:'utc-start-inclusive-end-exclusive',markRequest:{symbol:'BTC_USDC_PERP',priceType:'Mark',interval:'1s',fromMs:start,toMs:start+300000},
    evidence:Object.fromEntries(EVIDENCE.map(k=>[k,'verified'])),
    segments:[{fromUs:start*1000,toUs:(start+300000)*1000,positionRef:ref,quantity:'-2',netExposureQuantity:'2',breakEvenPrice:'100',leverage:10}],
    candles:Array.from({length:300},(_,i)=>({start:timestamp(start+i*1000),end:timestamp(start+(i+1)*1000),
      open:'100',high:'101',low:'99',close:'100'})),
  };
}
let count=0;
function check(name,fn){fn();count++;console.log('PASS '+name);}
function unknown(x,reason){const r=evaluateWindow(x);assert.equal(r.status,'unknown');assert.equal(r.reason,reason);assert.equal(r.usableForAutoExit,false);}

check('short peak uses the intra-window mark low, not either observed endpoint',()=>{
  const x=fixture();x.candles[111].low='95';const r=evaluateWindow(x);
  assert.equal(r.status,'conditional');assert.equal(r.peakRoiPct,'52.63');assert.equal(r.peakMarkPrice,'95');
  assert.deepEqual(r.peakSecond,{fromMs:start+111000,toMs:start+112000});assert.equal(r.dataLagMs,1000);assert.equal(r.usableForAutoExit,false);
});
check('an intra-window arm and retracement can be missed by the two five-minute samples',()=>{
  const x=fixture();x.candles[299].close='99.4';const r=evaluateWindow(x);
  const startSample=0,currentSample=Number((((100-99.4)/99.4)*1000).toFixed(2));
  assert(startSample<10&&currentSample<10);assert.equal(r.peakRoiPct,'10.10');
  assert(currentSample>0&&Number(r.peakRoiPct)-currentSample>=4);assert.equal(r.usableForAutoExit,false);
});
check('long peak uses the mark high and a mark-dependent margin',()=>{
  const x=fixture();x.segments[0].quantity='2';x.candles[177].high='105';const r=evaluateWindow(x);
  assert.equal(r.status,'conditional');assert.equal(r.peakRoiPct,'47.62');assert.notEqual(r.peakRoiPct,'50.00');
});
check('a same-position adjustment at an attested second boundary uses the correct historical parameters',()=>{
  const x=fixture(),first=x.segments[0];x.segments=[{...first,toUs:(start+150000)*1000},{...first,fromUs:(start+150000)*1000,quantity:'-4',netExposureQuantity:'4',breakEvenPrice:'110'}];
  x.candles[100].low='95';const r=evaluateWindow(x);assert.equal(r.status,'conditional');assert.equal(r.peakRoiPct,'111.11');
  assert(r.peakSecond.fromMs>=start+150000);
});
check('a change inside a one-second candle is unknown even if the position id is unchanged',()=>{
  const x=fixture(),s=x.segments[0],event=(start+150000)*1000+1;x.segments=[{...s,toUs:event},{...s,fromUs:event,quantity:'-3',netExposureQuantity:'3'}];
  unknown(x,'intrasecond-position-change');
});
check('millisecond-only state boundaries cannot masquerade as exact microseconds',()=>{
  const x=fixture(),s=x.segments[0];delete s.fromUs;delete s.toUs;s.fromMs=start;s.toMs=start+300000;
  unknown(x,'incomplete-position-timeline');
  const y=fixture();y.segments[0].fromUs=Number.MAX_SAFE_INTEGER+1;unknown(y,'incomplete-position-timeline');
});
check('replacement position and side reversal never inherit a previous peak',()=>{
  const x=fixture(),s=x.segments[0];x.segments=[{...s,toUs:(start+150000)*1000},{...s,fromUs:(start+150000)*1000,positionRef:'b'.repeat(64)}];unknown(x,'position-changed');
  x.segments[1].positionRef=ref;x.segments[1].quantity='2';unknown(x,'position-changed');
});
check('missing exact history coverage never promotes an estimate to a peak',()=>{
  for(const k of EVIDENCE){const x=fixture();delete x.evidence[k];const r=evaluateWindow(x);assert.equal(r.status,'unknown');assert.equal(r.reason,'unverified-evidence');assert(r.detail.includes(k));assert.equal(r.usableForAutoExit,false);}
});
check('a source or boundary assumption is required independently of candle values',()=>{
  let x=fixture();x.candleSource='last-price-1s';unknown(x,'unverified-candle-source-or-semantics');
  x=fixture();x.candleSemantics='unknown';unknown(x,'unverified-candle-source-or-semantics');
  x=fixture();x.markRequest.symbol='SOL_USDC_PERP';unknown(x,'unverified-candle-source-or-semantics');
  x=fixture();x.markRequest.priceType='Last';unknown(x,'unverified-candle-source-or-semantics');
  x=fixture();x.markRequest.toMs++;unknown(x,'unverified-candle-source-or-semantics');
});
check('gaps, duplicates, out-of-order and wrong-width candles fail closed',()=>{
  let x=fixture();x.candles.pop();unknown(x,'incomplete-mark-candles');
  x=fixture();x.candles[5]=structuredClone(x.candles[4]);unknown(x,'mark-candle-gap-or-order');
  x=fixture();[x.candles[5],x.candles[6]]=[x.candles[6],x.candles[5]];unknown(x,'mark-candle-gap-or-order');
  x=fixture();x.candles[5].end=x.candles[7].end;unknown(x,'mark-candle-gap-or-order');
});
check('a candle outside the requested interval cannot introduce a prior or future peak',()=>{
  let x=fixture();x.candles[0].start=timestamp(start-1000);unknown(x,'mark-candle-gap-or-order');
  x=fixture();x.candles[299].end=timestamp(start+301000);unknown(x,'mark-candle-gap-or-order');
});
check('OHLC prices must be finite positive and internally consistent',()=>{
  for(const [key,value] of [['high','NaN'],['high','Infinity'],['low','0'],['low','-1'],['open','102'],['close','98']]){
    const x=fixture();x.candles[3][key]=value;unknown(x,'invalid-mark-candle');
  }
  const x=fixture();x.candles[3].low='102';unknown(x,'invalid-mark-candle');
});
check('partial, stale or future watermark and non-five-minute windows fail closed',()=>{
  let x=fixture();x.dataCompleteThroughMs=x.toMs-1;unknown(x,'invalid-window-or-watermark');
  x=fixture();x.dataCompleteThroughMs=x.observedAtMs+1;unknown(x,'invalid-window-or-watermark');
  x=fixture();x.fromMs++;unknown(x,'invalid-window-or-watermark');
  x=fixture();x.toMs+=1000;unknown(x,'invalid-window-or-watermark');
});
check('gaps, overlaps and unordered position states are unknown',()=>{
  const x=fixture(),s=x.segments[0];x.segments=[{...s,toUs:(start+149000)*1000},{...s,fromUs:(start+150000)*1000}];unknown(x,'incomplete-position-timeline');
  x.segments=[{...s,toUs:(start+151000)*1000},{...s,fromUs:(start+150000)*1000}];unknown(x,'incomplete-position-timeline');
  x.segments=[{...s,fromUs:(start+150000)*1000},{...s,toUs:(start+150000)*1000}];unknown(x,'incomplete-position-timeline');
});
check('invalid quantity, exposure, break-even and leverage are never interpreted as zero',()=>{
  for(const [key,value] of [['quantity',0],['quantity',null],['netExposureQuantity','1'],['breakEvenPrice',0],['leverage',0],['leverage',101]]){
    const x=fixture();x.segments[0][key]=value;unknown(x,'invalid-position-state');
  }
});
check('decimal threshold rounding is deterministic and does not depend on binary floats',()=>{
  const x=fixture();x.segments[0]={...x.segments[0],quantity:'1',netExposureQuantity:'1',breakEvenPrice:'19999',leverage:1};
  for(const c of x.candles)c.open=c.high=c.low=c.close='20000';
  assert.equal(evaluateWindow(x).peakRoiPct,'0.01');
  x.segments[0].quantity='-1';assert.equal(evaluateWindow(x).peakRoiPct,'-0.01');
  x.candles[0].low=19999.9;unknown(x,'invalid-mark-candle');
});
check('replay agrees with an independent brute-force oracle across varying long and short segments',()=>{
  let seed=27,checked=0;const rand=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
  for(let run=0;run<80;run++){
    const x=fixture(),side=run%2===0?1:-1,first=x.segments[0];
    const s1={...first,toUs:(start+150000)*1000,quantity:(side*1.25).toFixed(2),netExposureQuantity:'1.80',breakEvenPrice:'100.21',leverage:10};
    const s2={...first,fromUs:(start+150000)*1000,quantity:(side*2.75).toFixed(2),netExposureQuantity:'3.10',breakEvenPrice:'101.34',leverage:5};
    x.segments=[s1,s2];let expected=-Infinity;
    for(let i=0;i<300;i++){
      const low=90+(rand()%1500)/100,high=low+1+(rand()%300)/100;
      const c=x.candles[i];c.low=low.toFixed(2);c.high=high.toFixed(2);c.open=c.close=((low+high)/2).toFixed(2);
      const s=i<150?s1:s2;
      for(const point of [c.open,c.high,c.low,c.close]){
        const p=Number(point),roi=((p-Number(s.breakEvenPrice))*Number(s.quantity))/((Number(s.netExposureQuantity)*p)/Number(s.leverage))*100;
        expected=Math.max(expected,roi);
      }
    }
    if(Math.abs(expected*100-(Math.floor(expected*100)+0.5))<1e-7)continue;
    const r=evaluateWindow(x);assert.equal(r.status,'conditional');assert.equal(Number(r.peakRoiPct),Number(expected.toFixed(2)));checked++;
  }
  assert(checked>=75);
});
check('identity, input shape and UTC calendar validation fail closed',()=>{
  let x=fixture();x.positionRef='invalid';unknown(x,'invalid-identity');
  x=fixture();x.symbol='BTC_USDC';unknown(x,'invalid-identity');
  x=fixture();x.symbol='kPEPE_USDC_PERP';x.markRequest.symbol=x.symbol;assert.equal(evaluateWindow(x).status,'conditional');
  assert.equal(utcSecond('2026-02-30 00:00:00'),null);assert.equal(utcSecond('2026-01-01T00:00:00Z'),null);
  assert.equal(utcSecond('2026-01-01 00:00:00'),start);unknown(null,'invalid-input');
});
check('conditional estimates are research-only even when all assumptions are asserted',()=>{
  const x=fixture(),r=evaluateWindow(x);assert.equal(r.status,'conditional');assert.equal(r.usableForAutoExit,false);assert.match(r.assumption,/not independently proven/);
});
check('CLI reads a local synthetic fixture and has no exchange dependency',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'trail-window-fixture-'));
  try{const file=path.join(dir,'input.json');fs.writeFileSync(file,JSON.stringify(fixture()));
    const r=spawnSync(process.execPath,[path.join(__dirname,'../scripts/trail_window_research.cjs'),file],{encoding:'utf8',timeout:5000});
    assert.equal(r.status,0,r.stderr);const result=JSON.parse(r.stdout);assert.equal(result.status,'conditional');assert.equal(result.usableForAutoExit,false);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
console.log(count+' research window scenarios passed');
