'use strict';
// Real planner and actor over disposable account fixtures; exchange I/O is mocked.
const assert=require('node:assert/strict');
const {fixture,market,symbol,identity}=require('./pending_create_recovery.cjs');
const {makeStopGrid}=require('../scripts/act_core.cjs');
const operations=r=>r.patches.map(p=>p.operation);
const stops=r=>r.actions.filter(a=>a.act==='stop');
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
  await check('a rebuilt grid appearing after read-only planning is never touched or cleared',async()=>{
    const f=fixture(null,{risk:true});try{
      await f.execute();f.removeLiveGrid();const next=await f.execute({afterPlan:()=>f.recreateLiveGrid()});
      assert.equal(next.exit,2);assert(stops(next)[0].verifyOnly);assert.deepEqual(operations(next),[]);
      assert.equal(next.liveGrid[0].enabled,true);assert.equal(next.pending[market].kind,'stop_review');
    }finally{f.close();}
  });
  await check('an ordinary bound stop refuses a position replacement after planning',async()=>{
    const f=fixture(null,{risk:true});try{
      const first=await f.execute({afterPlan:()=>f.replacePosition('third-position')});
      assert.equal(first.exit,2);assert.deepEqual(operations(first),[]);
      assert.equal(first.pending[market].kind,'ordinary_stop');assert.equal(first.pending[market].phase,'prepared');
      assert(!Object.hasOwn(first.pending[market],'stopAttemptId'));
      const next=await f.execute();assert.equal(next.exit,0);assert.deepEqual(operations(next),[]);
      assert(next.actions.some(a=>a.act==='clear-prepared-stop'));assert.deepEqual(next.pending,{});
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
  await check('an unbound ordinary take-profit is revalidated against the current grid ledger',async()=>{
    const f=fixture(null,{positionId:null});try{f.setGridProfit();const r=await f.execute();
      assert.equal(r.exit,2);assert.match(stops(r)[0].reason,/^TP:/);assert.deepEqual(operations(r),['Upsert']);
      assert.equal(r.pending[market].riskStop.phase,'awaiting-grid-review');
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
  await check('failure after preparing an ordinary stop is safely cleared across rounds',async()=>{
    const f=fixture(null,{risk:true});try{
      const first=await f.execute({afterPlan:()=>f.failDurableAfterRenameOnce()});
      assert.equal(first.exit,2);assert.deepEqual(operations(first),[]);assert.equal(first.pending[market].phase,'prepared');
      f.clearRisk();const next=await f.execute();assert.equal(next.exit,0);assert.deepEqual(operations(next),[]);
      assert(next.actions.some(a=>a.act==='clear-prepared-stop'));assert.deepEqual(next.pending,{});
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
      assert(r.result.results.some(x=>/grid range changed or unavailable/.test(x.error||'')));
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
    await assert.rejects(makeStopGrid(io)(market,null,'DEAD_GRID: old activity',[],{}),/manual review required/);
    assert.equal(writes,0);assert.equal(pending[market].phase,'prepared');assert.equal(pending[market].requiresManual,true);
  });
})().catch(error=>{console.error(error);process.exitCode=1;});
