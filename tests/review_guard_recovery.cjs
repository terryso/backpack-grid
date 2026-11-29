'use strict';
// The real planner/actor run against temporary files and a mocked exchange.
const assert=require('node:assert/strict');
const {fixture,market}=require('./pending_create_recovery.cjs');
const ops=r=>r.patches.map(p=>p.operation);
const stops=r=>r.actions.filter(a=>a.act==='stop');
async function check(name,fn){await fn();console.log('PASS '+name);}

(async()=>{
  await check('a failed review write keeps grid exits blocked after executor loss and replacement',async()=>{
    const f=fixture(null,{risk:true,autoRisk:true,positionId:null});try{
      f.replacePosition(null,{gridLoss:true});
      const first=await f.execute({beforePlan:()=>f.failDurableWrites(),skipAct:true});
      assert.deepEqual(first.pending,{});assert(stops(first).some(a=>a.gridReviewPreflightFailed));
      assert(f.hasPendingGuard());assert.deepEqual(ops(first),[]);
      f.restorePendingStore();f.replacePosition('third-position',{gridLoss:true});const second=await f.execute();
      assert.equal(stops(second).length,0);assert.deepEqual(ops(second),[]);assert(f.hasPendingGuard());
      f.replacePosition('third-position',{positionLoss:true});const third=await f.execute();
      assert.match(stops(third)[0].reason,/^AUTO_SL:/);assert.deepEqual(ops(third),['Upsert']);
      assert(f.hasPendingGuard());
    }finally{f.close();}
  });
  await check('a failed fallback is carried in plans until storage recovers',async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{
      const first=await f.execute({beforePlan:()=>f.failReviewAndGuardWrites(),skipAct:true});
      assert(!f.hasPendingGuard());assert(stops(first).some(a=>a.gridReviewPreflightFailed));assert.deepEqual(first.pending,{});
      f.replacePosition('third-position',{gridLoss:true});const second=await f.execute({skipAct:true});
      assert(!f.hasPendingGuard());assert(stops(second).some(a=>a.gridReviewPreflightFailed));
      assert(!stops(second).some(a=>/^SL:/.test(a.reason||'')));assert.deepEqual(ops(second),[]);
      f.restorePendingStore();const third=await f.execute({skipAct:true});assert(f.hasPendingGuard());
      assert(!stops(third).some(a=>/^SL:/.test(a.reason||'')));assert.deepEqual(ops(third),[]);
    }finally{f.close();}
  });
  await check('a renamed but unsynced guard retains the failure plan until durability is confirmed',async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{
      const first=await f.execute({beforePlan:()=>f.failReviewAndGuardSync(),skipAct:true});
      assert(f.hasPendingGuard());assert(stops(first).some(a=>a.gridReviewPreflightFailed));
      f.replacePosition('third-position',{gridLoss:true});const second=await f.execute({skipAct:true});
      assert(stops(second).some(a=>a.gridReviewPreflightFailed));assert.deepEqual(ops(second),[]);
      f.restorePendingStore();const third=await f.execute({skipAct:true});assert(f.hasPendingGuard());
      assert(!stops(third).some(a=>a.gridReviewPreflightFailed));assert(!stops(third).some(a=>/^SL:/.test(a.reason||'')));
    }finally{f.close();}
  });
  await check('late review-write failure does not suppress another disabled position stop-loss',async()=>{
    const f=fixture(null,{risk:true,autoRisk:true,positionId:null});try{
      f.replacePosition(null,{gridLoss:true});f.addDisabledRiskMarket();
      const r=await f.execute({beforePlan:()=>f.failDurableWrites(),skipAct:true});
      assert(f.hasPendingGuard());assert(stops(r).some(a=>a.market===market&&a.gridReviewPreflightFailed));
      assert(stops(r).some(a=>a.market==='BTC-PERP'&&/^AUTO_SL:/.test(a.reason)));assert.deepEqual(ops(r),[]);
    }finally{f.close();}
  });
  await check('a corrupt pending ledger blocks grid-only plans but not current position risk',async()=>{
    const f=fixture(null,{risk:true,autoRisk:true,positionId:null});try{
      f.replacePosition(null,{gridLoss:true});f.setPendingRaw('[]');const held=await f.execute({skipAct:true});
      assert(!stops(held).some(a=>/^SL:/.test(a.reason||'')));assert.deepEqual(ops(held),[]);
      f.replacePosition(null,{positionLoss:true});const risky=await f.execute({skipAct:true});
      assert(stops(risky).some(a=>/^AUTO_SL:/.test(a.reason||'')));assert.deepEqual(ops(risky),[]);
    }finally{f.close();}
  });
  await check('an interrupted prior decision creates a guard before old grid loss can affect a replacement',async()=>{
    const f=fixture(null,{risk:true,autoRisk:true,positionId:null});try{
      f.replacePosition('third-position',{gridLoss:true});const held=await f.execute({previousPlanUncertain:true,skipAct:true});
      assert(f.hasPendingGuard());assert(!stops(held).some(a=>/^SL:/.test(a.reason||'')));assert.deepEqual(ops(held),[]);
      f.replacePosition('third-position',{positionLoss:true});const risky=await f.execute();
      assert.match(stops(risky)[0].reason,/^AUTO_SL:/);assert.deepEqual(ops(risky),['Upsert']);assert(f.hasPendingGuard());
    }finally{f.close();}
  });
  await check('a bound grid plan survives executor loss without transferring old loss to a replacement',async()=>{
    const f=fixture(null,{risk:true,positionId:'current'});try{
      const first=await f.execute({skipAct:true});assert.equal(first.pending[market].manualReason,'grid-risk-review');
      assert.match(first.pending[market].positionRef,/^[a-f0-9]{64}$/);assert.deepEqual(ops(first),[]);
      f.replacePosition('third-position',{gridLoss:true});const held=await f.execute();
      assert(!stops(held).some(a=>/^SL:/.test(a.reason||'')));assert.deepEqual(ops(held),[]);
      assert.equal(held.pending[market].manualReason,'grid-risk-review');
    }finally{f.close();}
  });
  await check('a bound grid plan survives an unavailable account endpoint',async()=>{
    const f=fixture(null,{risk:true,positionId:'current'});try{
      const first=await f.execute({afterPlan:()=>f.setAccountUnavailable(true)});assert.deepEqual(ops(first),[]);
      assert.equal(first.pending[market].manualReason,'grid-risk-review');f.setAccountUnavailable(false);
      f.replacePosition('third-position',{gridLoss:true});const held=await f.execute();
      assert(!stops(held).some(a=>/^SL:/.test(a.reason||'')));assert.deepEqual(ops(held),[]);
    }finally{f.close();}
  });
  await check('a bound grid plan can recover against the same position and fresh grid risk',async()=>{
    const f=fixture(null,{risk:true,positionId:'current'});try{
      const first=await f.execute({skipAct:true});assert.equal(first.pending[market].manualReason,'grid-risk-review');
      const next=await f.execute();assert(stops(next).some(a=>/^SL:/.test(a.reason||'')));assert.deepEqual(ops(next),['Upsert']);
      assert.equal(next.pending[market].previousRiskStops[0].outcome,'unsent');
    }finally{f.close();}
  });
})().catch(error=>{console.error(error);process.exitCode=1;});
