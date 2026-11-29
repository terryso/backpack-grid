'use strict';
// Real planner and actor over disposable fixtures; exchange access is mocked.
const assert=require('node:assert/strict');
const {fixture,market,identity}=require('./pending_create_recovery.cjs');
const {positionRef}=require('../scripts/position_ref.cjs');
const {makeStopGrid}=require('../scripts/act_core.cjs');
const {hash}=require('../scripts/contracts.cjs');
const ops=r=>r.patches.map(p=>p.operation);
const stops=r=>r.actions.filter(a=>a.act==='stop');
const oldPending=()=>({accountKey:identity.accountKey,at:new Date().toISOString(),reason:'SL: legacy outcome unknown'});
const deadGrid=()=>({kind:'ordinary_stop',stopProtocol:1,stopIntentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  phase:'prepared',accountKey:identity.accountKey,at:new Date().toISOString(),reason:'DEAD_GRID: no fills',requiresManual:true});
async function check(name,fn){await fn();console.log('PASS '+name);}

(async()=>{
  for(const id of ['third-position',null]) await check(`unbound ordinary grid loss cannot close replacement ${id||'without ID'} across rounds`,async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{
      const first=await f.execute({afterPlan:()=>f.replacePosition(id,{gridLoss:true})});
      assert.match(stops(first)[0].reason,/^SL:/);assert.deepEqual(ops(first),[]);
      assert.equal(first.pending[market].phase,'prepared');assert.equal(first.pending[market].requiresManual,true);
      assert.equal(first.pending[market].manualReason,'unbound-grid-risk');assert(first.result.results.some(x=>x.manualRequired));
      const next=await f.execute();assert.deepEqual(ops(next),[]);assert.equal(stops(next).length,0);
      assert.equal(next.pending[market].manualReason,'unbound-grid-risk');
      f.removeLiveGrid();const cleared=await f.execute();assert(stops(cleared)[0].verifyOnly);
      assert.deepEqual(ops(cleared),[]);assert.deepEqual(cleared.pending,{});
    }finally{f.close();}
  });
  await check('unbound open position with grid-only loss holds for review even without visible replacement',async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{const r=await f.execute();
      assert.deepEqual(ops(r),[]);assert.equal(r.pending[market].manualReason,'unbound-grid-risk');
      assert(r.result.results.some(x=>x.manualRequired));
    }finally{f.close();}
  });
  await check('unbound grid review leaves missing native protection visible for manual checking',async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{f.setProtectionMissing();const r=await f.execute();
      assert.deepEqual(ops(r),[]);assert.equal(r.liveGrid[0].stopLossPercentage,null);
      assert.equal(r.pending[market].manualReason,'unbound-grid-risk');assert.equal(r.pending[market].protectionUnconfirmed,true);
      assert(r.result.results.some(x=>x.manualRequired&&/protection is also unconfirmed/.test(x.error||'')));
      const next=await f.execute();assert.deepEqual(ops(next),[]);
      assert(next.result.results.some(x=>/protection is also unconfirmed/.test(x.error||'')));
    }finally{f.close();}
  });
  await check('the first durable unbound intent already carries its manual-review marker',async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{
      const first=await f.execute({beforePlan:()=>f.failDurableAfterRenameOnce()});assert.deepEqual(ops(first),[]);
      assert.equal(first.pending[market].phase,'prepared');assert.equal(first.pending[market].requiresManual,true);
      assert.equal(first.pending[market].manualReason,'unbound-grid-risk');
      f.replacePosition('third-position',{gridLoss:true});const next=await f.execute();
      assert.deepEqual(ops(next),[]);assert.equal(stops(next).length,0);assert.equal(next.pending[market].requiresManual,true);
    }finally{f.close();}
  });
  await check('the unbound review barrier survives an unavailable browser executor across rounds',async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{
      const first=await f.execute({skipAct:true});assert.deepEqual(ops(first),[]);
      assert.equal(first.pending[market].manualReason,'unbound-grid-risk');assert(first.actions.some(a=>a.preparedGridReviewId));
      f.replacePosition('third-position',{gridLoss:true});const next=await f.execute();
      assert.equal(stops(next).length,0);assert.deepEqual(ops(next),[]);assert.equal(next.pending[market].requiresManual,true);
    }finally{f.close();}
  });
  await check('unbound dead-grid advisory is persisted before an unavailable executor',async()=>{
    const f=fixture(null,{positionId:null});try{f.forceDeadGrid();f.setProtectionMissing();
      const first=await f.execute({skipAct:true});assert.match(stops(first)[0].reason,/^DEAD_GRID:/);
      assert.equal(first.pending[market].manualReason,'dead-grid-review');assert.equal(first.pending[market].protectionUnconfirmed,true);
      assert.deepEqual(ops(first),[]);f.replacePosition('third-position',{gridLoss:true});const next=await f.execute();
      assert.equal(stops(next).length,0);assert.deepEqual(ops(next),[]);assert.equal(next.pending[market].requiresManual,true);
      f.removeLiveGrid();const cleared=await f.execute();assert(stops(cleared)[0].verifyOnly);assert.deepEqual(cleared.pending,{});
    }finally{f.close();}
  });
  await check('bound dead-grid advisory keeps its original position through an unavailable executor',async()=>{
    const f=fixture(null,{positionId:'current'});try{f.forceDeadGrid();
      const first=await f.execute({skipAct:true});assert.match(stops(first)[0].reason,/^DEAD_GRID:/);
      assert.equal(first.pending[market].manualReason,'dead-grid-review');assert.match(first.pending[market].positionRef,/^[a-f0-9]{64}$/);
      f.replacePosition('third-position',{gridLoss:true});const next=await f.execute();
      assert.equal(stops(next).length,0);assert.deepEqual(ops(next),[]);assert.equal(next.pending[market].requiresManual,true);
    }finally{f.close();}
  });
  await check('a review marker write failure is reported and sends no exchange request',async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{
      const r=await f.execute({beforePlan:()=>f.failDurableWrites(),skipAct:true});
      assert.match(r.decideOutput,/could not persist grid review/);assert.deepEqual(r.pending,{});
      assert.deepEqual(ops(r),[]);assert(!stops(r)[0].preparedGridReviewId);
    }finally{f.close();}
  });
  await check('an unpersisted review marker makes the executor fail closed',async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{f.setProtectionMissing();
      const r=await f.execute({beforePlan:()=>f.failDurableWrites()});
      assert.equal(r.exit,2);assert.deepEqual(ops(r),[]);assert.deepEqual(r.pending,{});
      assert(stops(r)[0].gridReviewPreflightFailed);assert(r.result.results.some(x=>x.manualRequired&&/protection is also unconfirmed/.test(x.error||'')));
    }finally{f.close();}
  });
  await check('failed planning cannot clear a newer stop intent even if storage recovers',async()=>{
    const replacement={kind:'ordinary_stop',stopProtocol:1,stopIntentId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      phase:'prepared',accountKey:identity.accountKey,at:new Date().toISOString(),reason:'SL: newer intent',positionRef:'a'.repeat(64)};
    const f=fixture(null,{risk:true,positionId:null});try{f.removePosition();
      const r=await f.execute({beforePlan:()=>f.failDurableWrites(),afterPlan:()=>{f.replaceIntent(replacement);f.restorePendingStore();}});
      assert(stops(r)[0].gridReviewPreflightFailed);assert.deepEqual(ops(r),[]);assert.deepEqual(r.pending[market],replacement);
      assert(r.result.results.some(x=>x.manualRequired));
    }finally{f.close();}
  });
  await check('dry-run planning does not persist an unbound review intent',async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{const r=await f.execute({skipAct:true,dryRun:true});
      assert(stops(r).length);assert(!stops(r)[0].preparedGridReviewId);assert.deepEqual(r.pending,{});assert.deepEqual(ops(r),[]);
    }finally{f.close();}
  });
  await check('a stale planned unbound marker cannot overwrite a newer pending stop',async()=>{
    const replacement=oldPending(),f=fixture(null,{risk:true,positionId:null});try{
      const r=await f.execute({afterPlan:()=>f.replaceIntent(replacement)});assert.deepEqual(ops(r),[]);
      assert.deepEqual(r.pending[market],replacement);assert(r.result.results.some(x=>x.manualRequired));
    }finally{f.close();}
  });
  await check('planning preserves a definitely-unsent create when marking unbound grid risk',async()=>{
    const create={kind:'create',phase:'prepared',accountKey:identity.accountKey,intentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      planId:'fixture-plan',runId:'fixture-run',at:new Date().toISOString(),reason:'create not sent'};
    const f=fixture(create,{risk:true,positionId:null});try{
      const first=await f.execute({skipAct:true});assert.deepEqual(ops(first),[]);
      assert.equal(first.pending[market].manualReason,'unbound-grid-risk');assert.deepEqual(first.pending[market].priorStop,create);
      assert(!first.actions.some(a=>a.act==='clear-prepared-create'));
      f.replacePosition('third-position',{gridLoss:true});const next=await f.execute();
      assert.equal(stops(next).length,0);assert.deepEqual(ops(next),[]);assert.deepEqual(next.pending[market].priorStop,create);
    }finally{f.close();}
  });
  await check('an unavailable account endpoint cannot erase the local unbound review barrier',async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{
      const first=await f.execute({afterPlan:()=>{f.replacePosition('third-position',{gridLoss:true});f.setAccountUnavailable(true);}});
      assert.deepEqual(ops(first),[]);assert.equal(first.pending[market].manualReason,'unbound-grid-risk');
      assert(first.result.results.some(x=>x.manualRequired));f.setAccountUnavailable(false);
      const next=await f.execute();assert.equal(stops(next).length,0);assert.deepEqual(ops(next),[]);
      assert.equal(next.pending[market].requiresManual,true);
    }finally{f.close();}
  });
  await check('lease loss during initial unbound intent persistence cannot authorize a later stop',async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{
      const first=await f.execute({beforePlan:()=>f.revokeLeaseDuringUnboundPreparedFsync()});
      assert.match(first.error,/EXECUTION_LEASE_REVOKED/);assert.deepEqual(ops(first),[]);
      assert.equal(first.pending[market].manualReason,'unbound-grid-risk');
      f.replacePosition('third-position',{gridLoss:true});const next=await f.execute();
      assert.deepEqual(ops(next),[]);assert.equal(stops(next).length,0);assert.equal(next.pending[market].requiresManual,true);
    }finally{f.close();}
  });
  await check('older unbound prepared grid intent is held instead of clearing into a new position',async()=>{
    const p={kind:'ordinary_stop',stopProtocol:1,stopIntentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',phase:'prepared',
      accountKey:identity.accountKey,at:new Date().toISOString(),reason:'SL: older unbound stop'};
    const f=fixture(p,{risk:true,autoRisk:true,positionId:null});try{f.replacePosition(null,{gridLoss:true});
      const first=await f.execute();assert.deepEqual(ops(first),[]);assert(!first.actions.some(a=>a.act==='clear-prepared-stop'));
      assert.deepEqual(first.pending[market],p);f.replacePosition(null,{positionLoss:true});const next=await f.execute();
      assert.match(stops(next)[0].reason,/^AUTO_SL:/);assert.deepEqual(ops(next),['Upsert']);
      assert.equal(next.pending[market].previousRiskStops[0].outcome,'unsent');
    }finally{f.close();}
  });
  await check('unbound grid take-profit also cannot close an unidentified position',async()=>{
    const f=fixture(null,{positionId:null});try{f.setGridProfit();const r=await f.execute();
      assert.match(stops(r)[0].reason,/^TP:/);assert.deepEqual(ops(r),[]);
      assert.equal(r.pending[market].manualReason,'unbound-grid-risk');
    }finally{f.close();}
  });
  await check('a grid-only exit can proceed without an ID when the position stays flat',async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{f.removePosition();const r=await f.execute();
      assert.match(stops(r)[0].reason,/^SL:/);assert.deepEqual(ops(r),['Upsert']);
      assert.equal(r.pending[market].riskStop.phase,'awaiting-grid-review');
    }finally{f.close();}
  });
  await check('a flat unbound intent interrupted during its first write recovers only after read-only verification',async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{f.removePosition();
      const first=await f.execute({beforePlan:()=>f.failDurableAfterRenameOnce()});assert.deepEqual(ops(first),[]);
      assert.equal(first.pending[market].manualReason,'unbound-grid-risk');
      const held=await f.execute();assert.deepEqual(ops(held),[]);assert.equal(held.pending[market].requiresManual,true);
      f.removeLiveGrid();const cleared=await f.execute();assert(stops(cleared)[0].verifyOnly);
      assert.deepEqual(ops(cleared),[]);assert.deepEqual(cleared.pending,{});
    }finally{f.close();}
  });
  await check('a newly opened position invalidates a flat grid-only stop',async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{f.removePosition();
      const r=await f.execute({afterPlan:()=>f.replacePosition(null,{gridLoss:true})});
      assert.deepEqual(ops(r),[]);assert.equal(r.pending[market].phase,'prepared');
      assert.equal(r.pending[market].manualReason,'unbound-grid-risk');
      const next=await f.execute();assert.deepEqual(ops(next),[]);assert.equal(stops(next).length,0);
      f.removeLiveGrid();const cleared=await f.execute();assert.deepEqual(ops(cleared),[]);assert.deepEqual(cleared.pending,{});
    }finally{f.close();}
  });
  await check('unbound manual review never blocks a fresh independent position stop-loss',async()=>{
    const f=fixture(null,{risk:true,positionId:null,autoRisk:true});try{
      f.clearRisk();f.replacePosition(null,{gridLoss:true});const first=await f.execute();
      assert.deepEqual(ops(first),[]);assert.equal(first.pending[market].manualReason,'unbound-grid-risk');
      f.replacePosition(null,{positionLoss:true});const next=await f.execute();
      assert.match(stops(next)[0].reason,/^AUTO_SL:/);assert.deepEqual(ops(next),['Upsert']);
      assert.equal(next.pending[market].previousRiskStops[0].outcome,'unsent');
      f.removeLiveGrid();const cleared=await f.execute();assert.deepEqual(ops(cleared),[]);assert.deepEqual(cleared.pending,{});
    }finally{f.close();}
  });
  for(const id of ['third-position',null]) await check(`unbound dead-grid review holds replacement ${id||'without ID'} with old grid loss`,async()=>{
    const f=fixture(deadGrid(),{risk:true,positionId:null});try{
      f.replacePosition(id,{gridLoss:true});const first=await f.execute();
      assert.equal(stops(first).length,0);assert.deepEqual(ops(first),[]);assert.equal(first.pending[market].phase,'prepared');
      const second=await f.execute();assert.equal(stops(second).length,0);assert.deepEqual(ops(second),[]);
    }finally{f.close();}
  });
  await check('unbound dead-grid review still permits a new position stop-loss',async()=>{
    const f=fixture(deadGrid(),{autoRisk:true,positionId:null});try{const r=await f.execute();
      assert.match(stops(r)[0].reason,/^AUTO_SL:/);assert.deepEqual(ops(r),['Upsert']);
      assert.equal(r.pending[market].previousRiskStops[0].outcome,'unsent');
    }finally{f.close();}
  });
  await check('a newer pending stop cannot assign an older position grid loss to the current position',async()=>{
    const refFor=id=>positionRef(identity,{symbol:'UNI_USDC_PERP',netQuantity:'-1',positionId:id});
    const oldRef=refFor('old-position'),currentRef=refFor('current'),at=new Date().toISOString();
    const p={kind:'stop_review',accountKey:identity.accountKey,at,reason:'review',
      previousRiskStops:[{kind:'trail',outcome:'unknown',entry:{accountKey:identity.accountKey,at,
        reason:'AUTO_TRAIL: old',trailPositionRef:oldRef,trailPhase:'issued'}}],
      riskStop:{at,reason:'SL: old grid loss',status:'pending',phase:'prepared',positionRef:currentRef,reviewProtocol:1}};
    const f=fixture(p,{risk:true,autoRisk:true});try{f.replacePosition('current',{gridLoss:true});
      const held=await f.execute();assert.equal(stops(held).length,0);assert.deepEqual(ops(held),[]);
      assert.deepEqual(held.pending[market],p);
      f.replacePosition('current',{positionLoss:true});const risky=await f.execute();
      assert.match(stops(risky)[0].reason,/^AUTO_SL:/);assert.deepEqual(ops(risky),['Upsert']);
      assert.equal(risky.pending[market].previousRiskStops[0].outcome,'unknown');
    }finally{f.close();}
  });
  await check('the actor itself refuses a stale grid-risk plan bound to a replacement position',async()=>{
    const oldRef='a'.repeat(64),currentRef='b'.repeat(64),at=new Date().toISOString();
    const prior={accountKey:identity.accountKey,at,reason:'AUTO_TRAIL: old',trailPositionRef:oldRef,trailPhase:'issued'};
    let saves=0,patches=0;const pending={[market]:prior};
    const io={loadPending:async()=>({pending,corrupt:false}),savePending:async()=>{saves++;},
      getAutomation:async()=>{throw Error('untrusted grid risk must stop before reads');},jpatch:async()=>{patches++;}};
    const results=[],r=await makeStopGrid(io)(market,[90,110],'SL: stale grid loss',results,
      {independentRisk:true,reviewStop:true,expectedPendingHash:hash(prior),riskPositionRef:currentRef,riskKind:'grid_sl'});
    assert(r.manualRequired);assert.equal(saves,0);assert.equal(patches,0);assert.deepEqual(pending[market],prior);
  });
  await check('the actor refuses a stale grid-risk plan while create outcome is unknown',async()=>{
    const currentRef='b'.repeat(64),at=new Date().toISOString();
    const prior={kind:'create',phase:'issued',accountKey:identity.accountKey,intentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      planId:'fixture-plan',runId:'fixture-run',at,reason:'create outcome unknown'};
    let saves=0,patches=0;const pending={[market]:prior};
    const io={loadPending:async()=>({pending,corrupt:false}),savePending:async()=>{saves++;},
      getAutomation:async()=>{throw Error('untrusted grid risk must stop before reads');},jpatch:async()=>{patches++;}};
    const results=[],r=await makeStopGrid(io)(market,[90,110],'SL: stale grid loss',results,
      {independentRisk:true,reviewStop:true,expectedPendingHash:hash(prior),riskPositionRef:currentRef,riskKind:'grid_sl'});
    assert(r.manualRequired);assert.equal(saves,0);assert.equal(patches,0);assert.deepEqual(pending[market],prior);
  });
  for(const id of ['current',null]) await check(`disabled legacy stop preserves current position stop-loss ${id||'without ID'}`,async()=>{
    const f=fixture(oldPending(),{autoRisk:true,positionId:id});try{f.disableLiveAndObserved();const r=await f.execute();
      assert.match(stops(r)[0].reason,/^AUTO_SL:/);assert.deepEqual(ops(r),['Upsert']);
      assert.equal(r.pending[market].previousRiskStops[0].outcome,'unknown');
      f.removeLiveGrid();const next=await f.execute();assert.deepEqual(ops(next),[]);
      assert.equal(next.pending[market].riskStop.status,'completed');assert(next.result.results.some(x=>x.manualRequired));
    }finally{f.close();}
  });
  for(const phase of ['issued','acknowledged']) await check(`disabled ${phase} create intent does not hide current position stop-loss`,async()=>{
    const p={kind:'create',phase,accountKey:identity.accountKey,intentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      planId:'fixture-plan',runId:'fixture-run',at:new Date().toISOString(),reason:'create outcome unknown'};
    const f=fixture(p,{autoRisk:true,positionId:null});try{f.disableLiveAndObserved();const r=await f.execute();
      assert.match(stops(r)[0].reason,/^AUTO_SL:/);assert.deepEqual(ops(r),['Upsert']);
      assert.equal(r.pending[market].riskStop.phase,'awaiting-grid-review');
      assert(r.result.results.some(x=>x.manualRequired));
    }finally{f.close();}
  });
  await check('legacy disabled stop still respects an explicit hold',async()=>{
    const p=oldPending(),f=fixture(p,{autoRisk:true});try{f.disableLiveAndObserved();f.setManualHold();const r=await f.execute();
      assert.equal(stops(r).length,0);assert.deepEqual(ops(r),[]);assert.deepEqual(r.pending[market],p);
    }finally{f.close();}
  });
  await check('legacy disabled trailing stop does not hide a new position stop-loss',async()=>{
    const p={...oldPending(),reason:'AUTO_TRAIL: legacy',trailPositionRef:'a'.repeat(64),trailPhase:'issued'};
    const f=fixture(p,{autoRisk:true});try{f.disableLiveAndObserved();const r=await f.execute();
      assert.match(stops(r)[0].reason,/^AUTO_SL:/);assert.deepEqual(ops(r),['Upsert']);
      assert.equal(r.pending[market].previousRiskStops[0].outcome,'unknown');
    }finally{f.close();}
  });
  await check('liquidation danger takes priority over a grid-loss stop that later recovers',async()=>{
    const f=fixture(null,{risk:true});try{f.setLiquidation(105);
      const r=await f.execute({afterPlan:()=>f.clearRisk()});assert.match(stops(r)[0].reason,/^LIQ_DANGER:/);
      assert.deepEqual(ops(r),['Upsert']);assert.equal(r.pending[market].riskStop.phase,'awaiting-grid-review');
    }finally{f.close();}
  });
  await check('liquidation danger takes priority even if a losing grid is rebuilt',async()=>{
    const p={...deadGrid(),positionRef:positionRef(identity,{symbol:'UNI_USDC_PERP',netQuantity:'-1',positionId:'current'})};
    const f=fixture(p,{risk:true});try{f.setLiquidation(105);
      const r=await f.execute({afterPlan:()=>f.rebuildGridWithLoss()});assert.match(stops(r)[0].reason,/^LIQ_DANGER:/);
      assert.deepEqual(ops(r),['Upsert']);assert.equal(r.liveGrid[0].enabled,false);
    }finally{f.close();}
  });
  await check('unbound liquidation stop refuses a replacement whose danger has cleared',async()=>{
    const f=fixture(null,{risk:true,positionId:null});try{f.setLiquidation(105);
      const r=await f.execute({afterPlan:()=>f.replacePosition('third-position',{gridLoss:true})});
      assert.match(stops(r)[0].reason,/^LIQ_DANGER:/);assert.deepEqual(ops(r),[]);
      assert.equal(r.pending[market].phase,'prepared');
    }finally{f.close();}
  });
  await check('fresh position stop-loss takes priority over an unbound grid loss',async()=>{
    const f=fixture(null,{risk:true,autoRisk:true,positionId:null});try{const r=await f.execute();
      assert.match(stops(r)[0].reason,/^AUTO_SL:/);assert.deepEqual(ops(r),['Upsert']);
    }finally{f.close();}
  });
})().catch(error=>{console.error(error);process.exitCode=1;});
