'use strict';
// Real planner and actor over disposable account fixtures; exchange I/O is mocked.
const assert=require('node:assert/strict');
const {fixture,market,symbol,identity}=require('./pending_create_recovery.cjs');
const {makeStopGrid}=require('../scripts/act_core.cjs');
const {positionRef}=require('../scripts/position_ref.cjs');
const {hash}=require('../scripts/contracts.cjs');
const operations=r=>r.patches.map(p=>p.operation);
const stops=r=>r.actions.filter(a=>a.act==='stop');
const deadGridReview=(withRef=true)=>({kind:'ordinary_stop',stopProtocol:1,stopIntentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  phase:'prepared',accountKey:identity.accountKey,at:new Date().toISOString(),reason:'DEAD_GRID: no fills',requiresManual:true,
  ...(withRef?{positionRef:positionRef(identity,{symbol,netQuantity:'-1',positionId:'current'})}:{})});
async function check(name,fn){await fn();console.log('PASS '+name);}

(async()=>{
  await check('ordinary stop closes exposure but never deletes a rebuilt flat grid',async()=>{
    const f=fixture(null,{risk:true,recreateAfterDisable:true});try{
      const r=await f.execute();assert.equal(r.exit,2);assert.deepEqual(operations(r),['Upsert']);
      assert.equal(r.liveGrid[0].enabled,true);assert.equal(r.liveGrid[0].priceLow,'60');
      assert.equal(r.pending[market].kind,'stop_review');assert.equal(r.pending[market].riskStop.phase,'awaiting-grid-review');
      assert(r.result.results.some(x=>x.manualRequired));
      f.refreshObserved();const next=await f.execute();assert.equal(next.exit,2);assert.deepEqual(operations(next),[]);
      assert.equal(next.liveGrid[0].priceLow,'60');
    }finally{f.close();}
  });
  await check('ordinary stop clears only after a read-only absent-grid and flat-position check',async()=>{
    const f=fixture(null,{risk:true});try{
      const first=await f.execute();assert.deepEqual(operations(first),['Upsert']);
      assert.equal(first.pending[market].previousRiskStops[0].kind,'ordinary');
      assert.equal(first.pending[market].previousRiskStops[0].outcome,'unsent');
      f.removeLiveGrid();const next=await f.execute();assert.equal(next.exit,0);assert.deepEqual(operations(next),[]);
      assert(stops(next)[0].verifyOnly);assert.deepEqual(next.pending,{});
    }finally{f.close();}
  });
  await check('ordinary stop review still handles a new position with fresh independent risk',async()=>{
    const f=fixture(null,{risk:true,autoRisk:true});try{
      const first=await f.execute();assert.deepEqual(operations(first),['Upsert']);
      f.setObservedDisabled();f.replacePosition('third-position',{positionLoss:true});const next=await f.execute();
      assert.equal(next.exit,2);assert.match(stops(next)[0].reason,/^AUTO_SL:/);assert.deepEqual(operations(next),['Upsert']);
      assert.equal(next.pending[market].riskStop.phase,'awaiting-grid-review');
    }finally{f.close();}
  });
  await check('a disable applied with lost response does not suppress a new disabled-grid position stop-loss',async()=>{
    const f=fixture(null,{risk:true,autoRisk:true,stopResponseLostAfterApplyOnce:true});try{
      const first=await f.execute();assert.equal(first.pending[market].phase,'issued');assert.equal(first.liveGrid[0].enabled,false);
      f.setObservedDisabled();f.replacePosition('third-position',{positionLoss:true});const next=await f.execute();
      assert.match(stops(next)[0].reason,/^AUTO_SL:/);assert.deepEqual(operations(next),['Upsert']);
      assert.equal(next.pending[market].previousRiskStops[0].outcome,'unknown');
      assert.equal(next.pending[market].riskStop.phase,'awaiting-grid-review');
    }finally{f.close();}
  });
  await check('a lost disable response does not suppress fresh risk without a position ID',async()=>{
    const f=fixture(null,{risk:true,autoRisk:true,positionId:null,stopResponseLostAfterApplyOnce:true});try{
      const first=await f.execute();assert.equal(first.pending[market].phase,'issued');assert.equal(first.liveGrid[0].enabled,false);
      f.setObservedDisabled();f.replacePosition(null,{positionLoss:true});const next=await f.execute();
      assert.match(stops(next)[0].reason,/^AUTO_SL:/);assert.deepEqual(operations(next),['Upsert']);
      assert.equal(next.pending[market].previousRiskStops[0].outcome,'unknown');
    }finally{f.close();}
  });
  await check('a lost disable response does not blindly replay on a safe disabled replacement',async()=>{
    const f=fixture(null,{risk:true,autoRisk:true,stopResponseLostAfterApplyOnce:true});try{
      await f.execute();f.setObservedDisabled();f.replacePosition('third-position',{gridLoss:true});const next=await f.execute();
      assert.equal(stops(next).length,0);assert.deepEqual(operations(next),[]);assert.equal(next.pending[market].phase,'issued');
    }finally{f.close();}
  });
  await check('an issued review stop on a disabled grid permits a newly observed position stop-loss',async()=>{
    const old={accountKey:identity.accountKey,at:new Date().toISOString(),reason:'SL: prior unknown'};
    const f=fixture(old,{autoRisk:true,stopResponseLostAfterApplyOnce:true});try{
      const first=await f.execute();assert.equal(first.pending[market].riskStop.phase,'disable-issued');assert.equal(first.liveGrid[0].enabled,false);
      f.setObservedDisabled();f.replacePosition('third-position',{positionLoss:true});const next=await f.execute();
      assert.match(stops(next)[0].reason,/^AUTO_SL:/);assert.deepEqual(operations(next),['Upsert']);
      assert(next.pending[market].previousRiskStops.some(record=>record.outcome==='unknown'));
    }finally{f.close();}
  });
  await check('an explicit manual hold still blocks a fresh position stop on a disabled uncertain grid',async()=>{
    const f=fixture(null,{risk:true,autoRisk:true,stopResponseLostAfterApplyOnce:true});try{
      await f.execute();f.setObservedDisabled();f.replacePosition('third-position',{positionLoss:true});f.setManualHold();
      const next=await f.execute();assert.equal(stops(next).length,0);assert.deepEqual(operations(next),[]);
      assert.equal(next.pending[market].phase,'issued');
    }finally{f.close();}
  });
  await check('acknowledged ordinary grid stop rechecks the same position when it did not close',async()=>{
    const f=fixture(null,{risk:true,stopTimeoutOnce:true,keepPositionOnTimeout:true});try{
      const first=await f.execute();assert.equal(first.pending[market].phase,'acknowledged');f.setObservedDisabled();
      const next=await f.execute();assert.match(stops(next)[0].reason,/^backstop fired/);
      assert.equal(stops(next)[0].reviewStop,true);assert.deepEqual(operations(next),['Upsert']);
      assert.equal(next.pending[market].previousRiskStops[0].outcome,'acknowledged');
    }finally{f.close();}
  });
  await check('an acknowledged stop followed by a replacement retains the uncertain prior effect',async()=>{
    const f=fixture(null,{risk:true,autoRisk:true,stopTimeoutOnce:true,keepPositionOnTimeout:true});try{
      const first=await f.execute();assert.equal(first.pending[market].phase,'acknowledged');f.setObservedDisabled();
      f.replacePosition('third-position',{positionLoss:true});const next=await f.execute();
      assert.match(stops(next)[0].reason,/^AUTO_SL:/);assert.deepEqual(operations(next),['Upsert']);
      assert.equal(next.pending[market].previousRiskStops[0].outcome,'unknown');
      f.removeLiveGrid();const verified=await f.execute();assert.deepEqual(operations(verified),[]);
      assert.equal(verified.pending[market].riskStop.status,'completed');assert(verified.result.results.some(x=>x.manualRequired));
    }finally{f.close();}
  });
  await check('unsent dead-grid review keeps the matching position grid stop-loss active',async()=>{
    const f=fixture(deadGridReview(),{risk:true});try{
      const next=await f.execute();assert.match(stops(next)[0].reason,/^SL:/);assert.equal(stops(next)[0].reviewStop,true);
      assert.deepEqual(operations(next),['Upsert']);assert.equal(next.pending[market].previousRiskStops[0].outcome,'unsent');
    }finally{f.close();}
  });
  await check('a fresh position stop-loss takes priority over an unsent dead-grid grid-loss review',async()=>{
    const f=fixture(deadGridReview(),{risk:true,autoRisk:true});try{const next=await f.execute();
      assert.match(stops(next)[0].reason,/^AUTO_SL:/);assert.deepEqual(operations(next),['Upsert']);
    }finally{f.close();}
  });
  await check('disabled dead-grid review still handles a fresh position stop-loss',async()=>{
    const f=fixture(deadGridReview(),{risk:true,autoRisk:true});try{f.disableLiveAndObserved();const next=await f.execute();
      assert.match(stops(next)[0].reason,/^AUTO_SL:/);assert.deepEqual(operations(next),['Upsert']);
    }finally{f.close();}
  });
  await check('a prepared ordinary stop does not hide fresh risk on a disabled grid',async()=>{
    const intent={...deadGridReview(),reason:'SL: unsent',requiresManual:false};
    const f=fixture(intent,{autoRisk:true});try{f.disableLiveAndObserved();const next=await f.execute();
      assert.match(stops(next)[0].reason,/^AUTO_SL:/);assert.deepEqual(operations(next),['Upsert']);
    }finally{f.close();}
  });
  await check('an unsent dead-grid review never applies old grid loss to a replacement position',async()=>{
    const f=fixture(deadGridReview(),{risk:true});try{
      f.replacePosition('third-position',{gridLoss:true});const next=await f.execute();
      assert.equal(stops(next).length,0);assert.deepEqual(operations(next),[]);assert.equal(next.pending[market].phase,'prepared');
    }finally{f.close();}
  });
  await check('an unbound dead-grid review does not plan a grid-only stop',async()=>{
    const f=fixture(deadGridReview(false),{risk:true,positionId:null});try{
      const next=await f.execute({afterPlan:()=>f.replacePosition('third-position',{gridLoss:true})});
      assert.equal(stops(next).length,0);assert.deepEqual(operations(next),[]);
      assert.equal(next.pending[market].phase,'prepared');
    }finally{f.close();}
  });
  await check('an unsent dead-grid review revalidates the current grid loss before stopping',async()=>{
    const f=fixture(deadGridReview(),{risk:true});try{
      const next=await f.execute({afterPlan:()=>f.clearRisk()});assert.equal(stops(next)[0].riskKind,'grid_sl');
      assert.deepEqual(operations(next),[]);assert.equal(next.pending[market].phase,'prepared');
    }finally{f.close();}
  });
  await check('an unsent dead-grid review refuses a rebuilt grid even when its ledger also loses',async()=>{
    const f=fixture(deadGridReview(),{risk:true});try{
      const next=await f.execute({afterPlan:()=>f.rebuildGridWithLoss()});assert.deepEqual(operations(next),[]);
      assert.equal(next.liveGrid[0].priceLow,'60');assert.equal(next.pending[market].riskStop.phase,'prepared');
    }finally{f.close();}
  });
  await check('an unsent dead-grid stop refuses a same-range rebuilt grid with different allocation',async()=>{
    const f=fixture(deadGridReview(),{risk:true});try{
      const next=await f.execute({afterPlan:()=>f.rebuildSameRangeDifferentAllocation()});
      assert.deepEqual(operations(next),[]);assert.equal(next.liveGrid[0].allocationUsd,'1200');
      assert.equal(next.pending[market].riskStop.phase,'prepared');
    }finally{f.close();}
  });
  await check('an earlier unknown stop cannot become a safe dead-grid advisory',async()=>{
    const p={...deadGridReview(),priorStop:{accountKey:identity.accountKey,at:new Date().toISOString(),reason:'SL: unknown'}};
    const f=fixture(p,{risk:true});try{const next=await f.execute();assert.equal(stops(next).length,0);assert.deepEqual(operations(next),[]);
      assert.deepEqual(next.pending[market],p);
    }finally{f.close();}
  });
  await check('an unsent dead-grid review restores protection on the same current grid',async()=>{
    const f=fixture(deadGridReview());try{f.setProtectionMissing();const next=await f.execute();
      assert(next.actions.some(a=>a.act==='protect'));assert.deepEqual(operations(next),['Upsert']);
      assert.equal(next.liveGrid[0].enabled,true);assert.equal(next.pending[market].phase,'prepared');
    }finally{f.close();}
  });
  await check('protection recovery refuses a grid rebuilt after planning',async()=>{
    const f=fixture(deadGridReview());try{f.setProtectionMissing();
      const next=await f.execute({afterPlan:()=>f.rebuildGridWithLoss()});assert(next.actions.some(a=>a.act==='protect'));
      assert.deepEqual(operations(next),[]);assert.equal(next.liveGrid[0].priceLow,'60');assert.equal(next.pending[market].phase,'prepared');
    }finally{f.close();}
  });
  await check('protection recovery refuses a same-range grid with different allocation',async()=>{
    const f=fixture(deadGridReview());try{f.setProtectionMissing();
      const next=await f.execute({afterPlan:()=>f.rebuildSameRangeDifferentAllocation()});
      assert(next.actions.some(a=>a.act==='protect'));assert.deepEqual(operations(next),[]);
      assert.equal(next.liveGrid[0].allocationUsd,'1200');
    }finally{f.close();}
  });
  await check('protection recovery refuses a changed pending intent',async()=>{
    const f=fixture(deadGridReview());try{f.setProtectionMissing();const next=await f.execute({mutateAfterPlan:true});
      assert(next.actions.some(a=>a.act==='protect'));assert.deepEqual(operations(next),[]);
      assert.equal(next.pending[market].intentId,'replacement-intent');
    }finally{f.close();}
  });
  await check('unbound dead-grid review does not plan protection on an unidentified position',async()=>{
    const f=fixture(deadGridReview(false),{positionId:null});try{f.setProtectionMissing();
      const next=await f.execute({afterPlan:()=>f.replacePosition('third-position')});
      assert(!next.actions.some(a=>a.act==='protect'));assert.deepEqual(operations(next),[]);
      assert.equal(next.pending[market].phase,'prepared');
    }finally{f.close();}
  });
  await check('a rebuilt grid appearing after read-only planning is never touched or cleared',async()=>{
    const f=fixture(null,{risk:true});try{
      await f.execute();f.removeLiveGrid();const next=await f.execute({afterPlan:()=>f.recreateLiveGrid()});
      assert.equal(next.exit,2);assert(stops(next)[0].verifyOnly);assert.deepEqual(operations(next),[]);
      assert.equal(next.liveGrid[0].enabled,true);assert.equal(next.pending[market].kind,'stop_review');
    }finally{f.close();}
  });
  await check('grid rebuilt while verifying a flat position keeps acknowledged review across rounds',async()=>{
    const f=fixture(null,{risk:true,stopTimeoutOnce:true,keepPositionOnTimeout:true});try{
      const first=await f.execute();assert.equal(first.pending[market].phase,'acknowledged');f.removeLiveGrid();
      f.rebuildDuringNextPositionRead();const raced=await f.execute();assert(stops(raced)[0].verifyOnly);
      assert.deepEqual(operations(raced),[]);assert.equal(raced.liveGrid[0].enabled,true);assert.equal(raced.pending[market].phase,'acknowledged');
      f.removeLiveGrid();const next=await f.execute();assert(stops(next)[0].verifyOnly);assert.deepEqual(next.pending,{});
      assert.deepEqual(operations(next),[]);
    }finally{f.close();}
  });
  await check('grid rebuilt while verifying an awaiting review also keeps the pending record',async()=>{
    const f=fixture(null,{risk:true});try{
      await f.execute();f.removeLiveGrid();f.rebuildDuringNextPositionRead();const raced=await f.execute();
      assert(stops(raced)[0].verifyOnly);assert.deepEqual(operations(raced),[]);assert.equal(raced.liveGrid[0].enabled,true);
      assert.equal(raced.pending[market].riskStop.phase,'awaiting-grid-review');
    }finally{f.close();}
  });
  await check('an acknowledged ordinary stop clears after later absent-grid and flat-position verification',async()=>{
    const f=fixture(null,{risk:true,stopTimeoutOnce:true,keepPositionOnTimeout:true});try{
      const first=await f.execute();assert.equal(first.pending[market].phase,'acknowledged');f.removeLiveGrid();
      const next=await f.execute();assert(stops(next)[0].verifyOnly);assert.deepEqual(operations(next),[]);assert.deepEqual(next.pending,{});
    }finally{f.close();}
  });
  await check('acknowledged ordinary stop verification retains any earlier unknown outcome',async()=>{
    const prior={accountKey:identity.accountKey,at:new Date().toISOString(),reason:'SL: prior unknown'};
    const intent={kind:'ordinary_stop',stopProtocol:1,stopIntentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      stopAttemptId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',phase:'acknowledged',accountKey:identity.accountKey,
      at:new Date().toISOString(),reason:'SL: later acknowledged',priorStop:prior};
    const f=fixture(intent,{present:false});try{const next=await f.execute();assert(stops(next)[0].verifyOnly);
      assert.deepEqual(operations(next),[]);assert.equal(next.pending[market].riskStop.status,'completed');
      assert.equal(next.pending[market].previousRiskStops[0].outcome,'unknown');assert(next.result.results.some(x=>x.manualRequired));
    }finally{f.close();}
  });
  await check('malformed acknowledged ordinary stop is never automatically verified or cleared',async()=>{
    const base={kind:'ordinary_stop',stopProtocol:1,stopIntentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      stopAttemptId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',phase:'acknowledged',accountKey:identity.accountKey,
      at:new Date().toISOString(),reason:'SL: malformed'};
    for(const intent of [{...base,stopAttemptId:null},{...base,requiresManual:true},
      {...base,riskStop:{phase:'disable-issued'}},{...base,previousRiskStops:[{outcome:'unknown'}]}, {...base,positionRef:'invalid'}]){
      const f=fixture(intent,{present:false});try{const next=await f.execute();assert.equal(stops(next).length,0);
        assert.deepEqual(operations(next),[]);assert.deepEqual(next.pending[market],intent);
      }finally{f.close();}
    }
  });
  await check('acknowledged verification preserves evidence for malformed automation results',async()=>{
    const intent={kind:'ordinary_stop',stopProtocol:1,stopIntentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      stopAttemptId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',phase:'acknowledged',accountKey:identity.accountKey,
      at:new Date().toISOString(),reason:'SL: acknowledged'};
    for(const symbols of [null,[null],[{}],[{symbol:'OTHER'},{symbol:'OTHER'}]]){
      const pending={[market]:structuredClone(intent)};let writes=0;
      const io={loadPending:async()=>({pending,corrupt:false}),savePending:async()=>{writes++;},
        getAutomation:async()=>({params:{symbols}}),jget:async()=>[]};
      await assert.rejects(makeStopGrid(io)(market,null,'verify',[],{independentRisk:true,reviewStop:true,
        verifyOnly:true,expectedPendingHash:hash(intent)}),/automation response malformed/);
      assert.equal(writes,0);assert.deepEqual(pending[market],intent);
    }
  });
  await check('a grid rebuilt during final account verification remains latched',async()=>{
    const intent={kind:'ordinary_stop',stopProtocol:1,stopIntentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      stopAttemptId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',phase:'acknowledged',accountKey:identity.accountKey,
      at:new Date().toISOString(),reason:'SL: acknowledged'};
    const pending={[market]:structuredClone(intent)};let writes=0,accounts=0,grid=false;
    const io={assertAccount:async()=>{if(++accounts===2)grid=true;},loadPending:async()=>({pending,corrupt:false}),
      savePending:async()=>{writes++;},getAutomation:async()=>({params:{symbols:grid?[{symbol}]:[]}}),jget:async()=>[]};
    const result=await makeStopGrid(io)(market,null,'verify',[],{independentRisk:true,reviewStop:true,
      verifyOnly:true,expectedPendingHash:hash(intent)});
    assert(result.skipped);assert.equal(writes,0);assert.deepEqual(pending[market],intent);
  });
  await check('a position reopened during account verification remains latched',async()=>{
    const intent={kind:'ordinary_stop',stopProtocol:1,stopIntentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      stopAttemptId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',phase:'acknowledged',accountKey:identity.accountKey,
      at:new Date().toISOString(),reason:'SL: acknowledged'};
    const pending={[market]:structuredClone(intent)};let writes=0,accounts=0,reopened=false;
    const io={assertAccount:async()=>{if(++accounts===2)reopened=true;},loadPending:async()=>({pending,corrupt:false}),
      savePending:async()=>{writes++;},getAutomation:async()=>({params:{symbols:[]}}),
      jget:async()=>reopened?[{symbol,netQuantity:'1'}]:[]};
    const result=await makeStopGrid(io)(market,null,'verify',[],{independentRisk:true,reviewStop:true,
      verifyOnly:true,expectedPendingHash:hash(intent)});
    assert(result.skipped);assert.equal(writes,0);assert.deepEqual(pending[market],intent);
  });
  await check('an ordinary bound grid stop holds a position replacement after planning',async()=>{
    const f=fixture(null,{risk:true,autoRisk:true});try{
      f.replacePosition('current',{gridLoss:true});
      const first=await f.execute({afterPlan:()=>f.replacePosition('third-position')});
      assert.equal(first.exit,2);assert.deepEqual(operations(first),[]);
      assert.equal(first.pending[market].kind,'ordinary_stop');assert.equal(first.pending[market].phase,'prepared');
      assert.equal(first.pending[market].manualReason,'grid-risk-review');assert(!Object.hasOwn(first.pending[market],'stopAttemptId'));
      const next=await f.execute();assert.equal(next.exit,2);assert.deepEqual(operations(next),[]);
      assert(!next.actions.some(a=>a.act==='clear-prepared-stop'));assert.deepEqual(next.pending[market],first.pending[market]);
      f.replacePosition('third-position',{positionLoss:true});const risky=await f.execute();
      assert.match(stops(risky)[0].reason,/^AUTO_SL:/);assert.deepEqual(operations(risky),['Upsert']);
    }finally{f.close();}
  });
  await check('an unbound ordinary stop rechecks risk and clears a definitely-unsent intent',async()=>{
    const f=fixture(null,{autoRisk:true,positionId:null});try{
      const first=await f.execute({afterPlan:()=>f.replacePosition('third-position')});
      assert.equal(first.exit,2);assert.deepEqual(operations(first),[]);assert.equal(first.pending[market].phase,'prepared');
      const next=await f.execute();assert.equal(next.exit,0);assert.deepEqual(operations(next),[]);
      assert(next.actions.some(a=>a.act==='clear-prepared-stop'));assert.deepEqual(next.pending,{});
    }finally{f.close();}
  });
  await check('an unbound ordinary stop still executes when current position risk is confirmed',async()=>{
    const f=fixture(null,{autoRisk:true,positionId:null});try{
      const r=await f.execute();assert.equal(r.exit,2);assert.deepEqual(operations(r),['Upsert']);
      assert.equal(r.pending[market].riskStop.phase,'awaiting-grid-review');
    }finally{f.close();}
  });
  await check('an unbound ordinary take-profit holds for review without an exchange write',async()=>{
    const f=fixture(null,{positionId:null});try{f.setGridProfit();const r=await f.execute();
      assert.equal(r.exit,2);assert.match(stops(r)[0].reason,/^TP:/);assert.deepEqual(operations(r),[]);
      assert.equal(r.pending[market].manualReason,'unbound-grid-risk');
    }finally{f.close();}
  });
  await check('a stale take-profit cannot stop a rebuilt grid whose profit is gone',async()=>{
    const f=fixture(null,{positionId:null});try{f.setGridProfit();const r=await f.execute({afterPlan:()=>f.rebuildGridWithoutLoss()});
      assert.equal(r.exit,2);assert.deepEqual(operations(r),[]);assert.equal(r.liveGrid[0].priceLow,'60');
      assert.equal(r.pending[market].phase,'prepared');
    }finally{f.close();}
  });
  await check('ordinary stop refuses a different grid configuration before disable',async()=>{
    const f=fixture(null,{risk:true,recreateAtAutomationRead:4});try{
      const r=await f.execute();assert.equal(r.exit,2);assert.deepEqual(operations(r),[]);
      assert.equal(r.liveGrid[0].priceLow,'60');assert.equal(r.pending[market].phase,'prepared');
    }finally{f.close();}
  });
  await check('ordinary stop refuses a same-range rebuilt grid with different allocation',async()=>{
    const f=fixture(null,{risk:true});try{
      const next=await f.execute({afterPlan:()=>f.rebuildSameRangeDifferentAllocation()});
      assert.deepEqual(operations(next),[]);assert.equal(next.liveGrid[0].allocationUsd,'1200');
      assert.equal(next.pending[market].phase,'prepared');
    }finally{f.close();}
  });
  await check('a failed issued write after rename stays uncertain across rounds',async()=>{
    const f=fixture(null,{risk:true});try{
      const first=await f.execute({afterPlan:()=>f.failDurableAfterRenameOnce()});
      assert.equal(first.exit,2);assert.deepEqual(operations(first),[]);assert.equal(first.pending[market].phase,'issued');
      f.clearRisk();const next=await f.execute();assert.equal(next.exit,2);assert.deepEqual(operations(next),[]);
      assert(!next.actions.some(a=>a.act==='clear-prepared-stop'));assert.equal(next.pending[market].phase,'issued');
    }finally{f.close();}
  });
  await check('lease loss during ordinary issued persistence sends no stop and retains uncertainty',async()=>{
    const f=fixture(null,{risk:true});try{
      const first=await f.execute({afterPlan:()=>f.revokeLeaseDuringOrdinaryIssuedFsync()});
      assert.match(first.error,/EXECUTION_LEASE_REVOKED/);assert.deepEqual(operations(first),[]);
      assert.equal(first.pending[market].phase,'issued');f.clearRisk();
      const next=await f.execute();assert.equal(next.exit,2);assert.deepEqual(operations(next),[]);
      assert.equal(next.pending[market].phase,'issued');assert(next.result.results.some(x=>x.manualRequired));
    }finally{f.close();}
  });
  await check('ordinary stop refuses a rebuilt grid even if its current ledger is also losing',async()=>{
    const f=fixture(null,{risk:true});try{
      const r=await f.execute({afterPlan:()=>f.rebuildGridWithLoss()});
      assert.equal(r.exit,2);assert.deepEqual(operations(r),[]);assert.equal(r.liveGrid[0].priceLow,'60');
      assert.equal(r.pending[market].phase,'prepared');
    }finally{f.close();}
  });
  await check('ordinary stop holds without sending if planned grid range cannot be confirmed',async()=>{
    const f=fixture(null,{risk:true});try{
      const r=await f.execute({afterPlan:()=>f.removeGridIdentity()});
      assert.equal(r.exit,2);assert.deepEqual(operations(r),[]);assert.equal(r.pending[market].phase,'prepared');
      assert(r.result.results.some(x=>/grid (?:range changed or unavailable|configuration changed)/.test(x.error||'')));
    }finally{f.close();}
  });
  await check('duplicate same-market grid entries cannot authorize an ordinary stop',async()=>{
    const f=fixture(null,{tripBreaker:true});try{
      const r=await f.execute({afterPlan:()=>f.duplicateLiveGrid()});
      assert.equal(r.exit,2);assert.deepEqual(operations(r),[]);assert.equal(r.pending[market].phase,'prepared');
      assert(r.result.results.some(x=>/duplicate grid identity/.test(x.error||'')));
    }finally{f.close();}
  });
  await check('ordinary stop with lost response never replays on a safe replacement',async()=>{
    const f=fixture(null,{risk:true,autoRisk:true,stopResponseLostOnce:true});try{
      const first=await f.execute();assert.equal(first.exit,2);assert.deepEqual(operations(first),['Upsert']);
      assert.equal(first.pending[market].kind,'ordinary_stop');assert.equal(first.pending[market].phase,'issued');
      f.replacePosition('third-position',{gridLoss:true});const held=await f.execute();
      assert.equal(held.exit,2);assert.deepEqual(operations(held),[]);assert.equal(stops(held).length,0);
      assert.equal(held.pending[market].phase,'issued');assert(held.result.results.some(x=>x.manualRequired));
      f.replacePosition('third-position',{positionLoss:true});const risky=await f.execute();
      assert.match(stops(risky)[0].reason,/^AUTO_SL:/);assert.deepEqual(operations(risky),['Upsert']);
      assert.equal(risky.pending[market].riskStop.phase,'awaiting-grid-review');
      assert.equal(risky.pending[market].previousRiskStops[0].outcome,'unknown');
      f.removeLiveGrid();const verified=await f.execute();assert.equal(verified.exit,2);assert.deepEqual(operations(verified),[]);
      assert.equal(verified.pending[market].riskStop.status,'completed');assert(verified.result.results.some(x=>x.manualRequired));
    }finally{f.close();}
  });
  await check('legacy ordinary pending is held without automatic exchange writes',async()=>{
    const old={accountKey:identity.accountKey,at:new Date().toISOString(),reason:'SL: old unknown'};
    const f=fixture(old);try{const r=await f.execute();assert.equal(r.exit,2);assert.deepEqual(operations(r),[]);
      assert.equal(stops(r).length,0);assert.deepEqual(r.pending[market],old);assert(r.result.results.some(x=>x.manualRequired));
    }finally{f.close();}
  });
  await check('malformed or attempt-bearing prepared ordinary records are not cleared',async()=>{
    for(const invalid of [
      {kind:'ordinary_stop',stopProtocol:1,stopIntentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',phase:'prepared',at:'invalid',reason:'SL: prior',accountKey:identity.accountKey},
      {kind:'ordinary_stop',stopProtocol:1,stopIntentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',phase:'prepared',at:new Date().toISOString(),reason:'SL: prior',stopAttemptId:'unconfirmed',accountKey:identity.accountKey},
    ]){
      const f=fixture(invalid);try{const r=await f.execute();assert.equal(r.exit,2);assert.deepEqual(operations(r),[]);
        assert.deepEqual(r.pending[market],invalid);assert(r.result.results.some(x=>x.manualRequired));
      }finally{f.close();}
    }
  });
  await check('a prepared ordinary stop cannot erase an earlier unknown stop',async()=>{
    const old={kind:'ordinary_stop',stopProtocol:1,stopIntentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      phase:'prepared',at:new Date().toISOString(),reason:'SL: retry',accountKey:identity.accountKey,
      priorStop:{accountKey:identity.accountKey,at:new Date().toISOString(),reason:'SL: earlier unknown'}};
    const f=fixture(old);try{const r=await f.execute();assert.equal(r.exit,2);assert.deepEqual(operations(r),[]);
      assert.deepEqual(r.pending[market],old);assert(r.result.results.some(x=>x.manualRequired));
    }finally{f.close();}
  });
  await check('legacy ordinary pending does not block a freshly observed position stop-loss',async()=>{
    const old={accountKey:identity.accountKey,at:new Date().toISOString(),reason:'SL: old unknown'};
    const f=fixture(old,{autoRisk:true});try{const r=await f.execute();assert.equal(r.exit,2);
      assert.match(stops(r)[0].reason,/^AUTO_SL:/);assert.deepEqual(operations(r),['Upsert']);
      assert.equal(r.pending[market].riskStop.phase,'awaiting-grid-review');
      assert.equal(r.pending[market].previousRiskStops[0].outcome,'unknown');
    }finally{f.close();}
  });
  await check('legacy ordinary pending does not block the account breaker',async()=>{
    const old={accountKey:identity.accountKey,at:new Date().toISOString(),reason:'SL: old unknown'};
    const f=fixture(old,{tripBreaker:true});try{const r=await f.execute();assert.equal(r.exit,2);
      assert.match(stops(r)[0].reason,/^circuit breaker:/);assert.deepEqual(operations(r),['Upsert']);
      assert.equal(r.pending[market].previousRiskStops[0].outcome,'unknown');
    }finally{f.close();}
  });
  await check('dead-grid rotation holds locally when grid instance identity is unavailable',async()=>{
    let pending={},writes=0;const io={loadPending:async()=>({pending,corrupt:false}),savePending:async p=>{pending=p;},
      getAutomation:async()=>({params:{symbols:[{symbol,enabled:true}]}}),jget:async()=>[],
      jpatch:async(_url,_body,before)=>{await before();writes++;return{status:200,body:'{}'};}};
    const r=await makeStopGrid(io)(market,null,'DEAD_GRID: old activity',[],{});
    assert(r.manualRequired);
    assert.equal(writes,0);assert.equal(pending[market].phase,'prepared');assert.equal(pending[market].requiresManual,true);
  });
})().catch(error=>{console.error(error);process.exitCode=1;});
