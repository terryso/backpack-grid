'use strict';
const assert=require('node:assert/strict');
const {makeStopGrid}=require('../scripts/act_core.cjs'),{hash}=require('../scripts/contracts.cjs');
const market='UNI-PERP',symbol='UNI_USDC_PERP',A='a'.repeat(64),B='b'.repeat(64);
let pending={[market]:{accountKey:'fixture-3',at:new Date().toISOString(),reason:'AUTO_TRAIL: old',trailPositionRef:A,trailPhase:'issued'}};
const io={loadPending:async()=>({pending:structuredClone(pending),corrupt:false}),savePending:async p=>{pending=structuredClone(p);},
 getTrailPositionRef:async()=>({state:'known',ref:B}),getAutomation:async()=>({params:{symbols:[{symbol,enabled:true,priceLow:'90',priceHigh:'110'}]}}),
 confirmCurrentRisk:async()=>true,
 jpatch:async(_url,_body,before)=>{await before();throw Error('fixture response lost');}};
(async()=>{
 for(let i=0;i<288;i++){
  const entry=pending[market],reason=i?'pending risk stop retry ('+entry.riskStop.reason+')':'SL: initial';
  await assert.rejects(makeStopGrid(io)(market,[90,110],reason,[],{independentRisk:true,reviewStop:true,
    expectedPendingHash:hash(entry),riskPositionRef:B,riskKind:'grid_sl',...(i?{retryPendingRisk:true}:{})}),/response lost/);
 }
 const size=Buffer.byteLength(JSON.stringify(pending));
 assert.equal(pending[market].riskStop.reason,'SL: initial');
 assert.equal(pending[market].previousRiskStops.length,288);
 assert(pending[market].previousRiskStops.every((entry,i)=>i===0||entry.entry.reason==='SL: initial'));
 assert(size<200000,`unexpected pending growth: ${size}`);
 console.log('PASS repeated unknown stop attempts retain each result with linear-sized reasons');
 const nested='pending risk stop retry (pending risk stop retry (SL: migrated))';
 pending[market].riskStop.reason=nested;
 const entry=pending[market];
 await assert.rejects(makeStopGrid(io)(market,[90,110],'pending risk stop retry ('+nested+')',[],{independentRisk:true,reviewStop:true,
   expectedPendingHash:hash(entry),riskPositionRef:B,riskKind:'grid_sl',retryPendingRisk:true}),/response lost/);
 assert.equal(pending[market].riskStop.reason,'SL: migrated');
 assert.equal(pending[market].previousRiskStops.at(-1).entry.reason,nested);
 console.log('PASS old nested reasons normalize without discarding prior evidence');
})().catch(error=>{console.error(error);process.exitCode=1;});
