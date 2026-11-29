'use strict';
const assert=require('node:assert/strict');
const {makeStopGrid}=require('../scripts/act_core.cjs');
const ref='a'.repeat(64),market='TEST-PERP',symbol='TEST_USDC_PERP';
async function scenario(mode){
 let grid={symbol,enabled:true,closePositionsOnStop:true,priceLow:'90',priceHigh:'110',levels:10,allocationUsd:'600'},position=true,pending={},patches=[],durable=[],orderReads=0;
 const io={autoCleanupTrail:true,assertAccount:async()=>{},loadPending:async()=>({pending:structuredClone(pending),corrupt:false}),
 savePending:async(p,o)=>{if(mode==='durable-fail' && p[market]?.riskStop?.phase==='delete-issued')throw Error('fsync failed');pending=structuredClone(p);durable.push(o?.durable===true)},
 getTrailPositionRef:async()=>position?{state:'known',ref}:{state:'flat'},
 getAutomation:async()=>({active:true,params:{symbols:grid?[structuredClone(grid)]:[]}}),
 jget:async path=>path==='/api/v1/orders'?(mode==='malformed-orders'?{}:mode==='open-orders'||(mode==='orders-settle' && ++orderReads===1)?[{symbol}]:[]):(position?[{symbol,netQuantity:'1'}]:[]),
 jpatch:async(_,body,before)=>{if(before)await before();let op=body.params.symbols[0].operation;patches.push(op);
 if(op==='Upsert'){grid={...grid,enabled:false,closePositionsOnStop:true};position=false;if(mode==='changed-grid')grid.priceLow='91';}
 if(op==='Delete'){if(mode==='lost-response')throw Error('timeout');if(mode==='not-gone')return{status:200,body:'{}'};grid=null;}
 return{status:200,body:'{}'}},waitFor:async f=>Boolean(await f()) || (mode==='orders-settle' && Boolean(await f())),sleep:async()=>{}};
 const results=[];const result=await makeStopGrid(io)(market,[90,110],'AUTO_TRAIL: test',results,{trailPositionRef:ref});
 return {result,results,pending,patches,grid,durable,io};
}
(async()=>{
 let s=await scenario('normal');assert.equal(s.result.done,true);assert.deepEqual(s.patches,['Upsert','Delete']);assert.deepEqual(s.pending,{});assert.equal(s.grid,null);assert(s.durable.every(Boolean));
 s=await scenario('orders-settle');assert.equal(s.result.done,true);assert.deepEqual(s.patches,['Upsert','Delete']);
 s=await scenario('changed-grid');assert.equal(s.result.manualRequired,true);assert.deepEqual(s.patches,['Upsert']);assert.equal(s.pending[market].riskStop.phase,'awaiting-grid-review');
 s=await scenario('open-orders');assert.equal(s.result.manualRequired,true);assert.deepEqual(s.patches,['Upsert']);
 s=await scenario('malformed-orders');assert.equal(s.result.manualRequired,true);assert.deepEqual(s.patches,['Upsert']);
 s=await scenario('not-gone');assert.equal(s.result.manualRequired,true);assert.deepEqual(s.patches,['Upsert','Delete']);
 s=await scenario('durable-fail');assert.equal(s.result.manualRequired,true);assert.deepEqual(s.patches,['Upsert']);
 s=await scenario('lost-response');assert.equal(s.result.manualRequired,true);assert.deepEqual(s.patches,['Upsert','Delete']);assert.equal(s.pending[market].riskStop.phase,'delete-issued');
 const results=[];await makeStopGrid(s.io)(market,[90,110],'AUTO_TRAIL: retry',results,{trailPositionRef:ref});assert.deepEqual(s.patches,['Upsert','Delete']);assert.equal(results[0].manualRequired,true);
 console.log('PASS automatic cleanup: confirmed stop, flat/no orders, configuration recheck, durable unknown, no replay');
})().catch(e=>{console.error(e);process.exitCode=1});
